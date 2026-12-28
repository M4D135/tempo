//! Badgeuse et corrections. Chaque écriture relit l'état après le contrôle d'accès.
use super::{clocking::*, *};
use crate::attendance::AttendancePoint;
use axum::{Form, extract::Query, response::Redirect};
use chrono::{DateTime, NaiveTime, Timelike, Utc};
use maud::{Markup, html};
use sqlx::PgConnection;
use std::collections::HashMap;
use std::time::Duration;

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Selection {
    team_id: Option<String>,
    user_id: Option<String>,
    date: Option<String>,
    vue: Option<String>,
    result: Option<String>,
}
type Fields = HashMap<String, String>;
fn field<'a>(f: &'a Fields, k: &str) -> &'a str {
    f.get(k).map_or("", String::as_str)
}
fn invalid() -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "validation_error", "Vérifiez les valeurs du formulaire.")
}
fn optional_number(s: &str) -> Result<Option<i32>> {
    if s.is_empty() { Ok(None) } else { Ok(Some(s.parse().map_err(|_| invalid())?)) }
}
fn minutes(s: &str) -> Result<Option<i32>> {
    if s.is_empty() {
        return Ok(None);
    }
    let t = NaiveTime::parse_from_str(s, "%H:%M").map_err(|_| invalid())?;
    if s.len() != 5 {
        return Err(invalid());
    }
    Ok(Some((t.num_seconds_from_midnight() / 60) as i32))
}
fn version(f: &Fields, min: i32) -> Result<i32> {
    optional_number(field(f, "version"))?.filter(|v| *v >= min && *v < i32::MAX).ok_or_else(invalid)
}
// Pendant le retour à l’heure d’hiver, seule une heure déjà enregistrée
// ou publiée peut être reprise telle quelle avec son décalage d’origine.
fn editable_time(at: i64, zone: &str) -> String {
    let mut stamp = local(at, zone, "%Y-%m-%dT%H:%M:%S%.3f");
    if let (Ok(tz), Some(t)) = (zone.parse::<chrono_tz::Tz>(), DateTime::from_timestamp_millis(at))
        && t.with_timezone(&tz).naive_local().and_local_timezone(tz).single().is_none()
    {
        stamp.push_str(&local(at, zone, "%:z"));
    }
    stamp
}

fn correction_time(stamp: &str, day: &Value) -> Result<i64> {
    let zone = text(day, "timeZone");
    if let Ok(saved) = DateTime::parse_from_rfc3339(stamp) {
        let at = saved.timestamp_millis();
        let known = list(day, "points").iter().any(|p| p["at"] == at)
            || ["plannedStartAt", "plannedEndAt"].iter().any(|key| day["expected"][key] == at);
        if known && editable_time(at, zone) == stamp {
            return Ok(at);
        }
        return Err(invalid());
    }
    let (date, time) = stamp.split_once('T').ok_or_else(invalid)?;
    map_domain(crate::attendance_time::attendance_wall_instant(parse_iso_date(date)?, time, zone))
}

fn parse_points(f: &Fields, day: &Value) -> Result<Vec<AttendancePoint>> {
    let raw = field(f, "points");
    if raw.encode_utf16().count() > 6000 {
        return Err(invalid());
    }
    if let Some(encoded) = f.get("pointsJson") {
        if encoded.encode_utf16().count() > 20000 {
            return Err(invalid());
        }
        let mut points = serde_json::from_str::<Vec<AttendancePoint>>(encoded).map_err(|_| invalid())?;
        if points.len() > 64 {
            return Err(invalid());
        }
        for p in &mut points {
            p.id = None;
        }
        return Ok(points);
    }
    raw.lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            let mut parts = s.split_whitespace();
            let kind = serde_json::from_value(json!(parts.next())).map_err(|_| invalid())?;
            let stamp = parts.next().ok_or_else(invalid)?;
            if parts.next().is_some() {
                return Err(invalid());
            }
            let at = correction_time(stamp, day)?;
            Ok(AttendancePoint { id: None, kind, at })
        })
        .collect()
}
async fn apply(tx: &mut PgConnection, u: &User, f: &Fields, settings: bool) -> Result<&'static str> {
    let s = |k: &str| field(f, k);
    let team = s("teamId");
    let date = s("workDate");
    let fingerprint = s("fingerprint").to_owned();
    let correction = s("correctionId").to_owned();
    if settings {
        if s("operation") != "policy" {
            return Err(invalid());
        }
        let input = SavePolicyInput {
            effective_from: s("effectiveFrom").into(),
            time_zone: s("timeZone").into(),
            attendance_enabled: s("attendanceEnabled") == "on",
            web_clock_enabled: s("webClockEnabled") == "on",
            work_day_start_minutes: minutes(s("workDayStart"))?.ok_or_else(invalid)?,
            attendance_tolerance_minutes: optional_number(s("attendanceToleranceMinutes"))?.unwrap_or(0),
            reminder_enabled: Some(s("reminderEnabled") == "on"),
            reminder_delay_minutes: optional_number(s("reminderDelayMinutes"))?,
            reminder_quiet_start_minutes: minutes(s("reminderQuietStart"))?,
            reminder_quiet_end_minutes: minutes(s("reminderQuietEnd"))?,
            reminder_manager_escalation_minutes: optional_number(s("reminderManagerEscalationMinutes"))?,
        };
        save_attendance_policy(tx, u, team, version(f, 0)?, &input, None).await?;
        return Ok("policy");
    }
    match s("operation") {
        "clock" => {
            let input = RecordWebInput {
                team_id: team.into(),
                kind: serde_json::from_value(json!(s("kind"))).map_err(|_| {
                    Problem::rule(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "invalid_kind",
                        "Choisissez une action de pointage valide.",
                    )
                })?,
                event_id: s("eventId").into(),
                snapshot_token: s("snapshotToken").into(),
            };
            let r = record_web_attendance(tx, u, &input, None).await?;
            return Ok(if r["replayed"] == true { "attendance_replayed" } else { "attendance_recorded" });
        }
        "correction" => {
            let day = get_attendance_day(tx, u, team, &u.id, date).await?;
            let points = parse_points(f, &day)?;
            let input = RequestCorrectionInput {
                team_id: team.into(),
                work_date: date.into(),
                fingerprint,
                points,
                reason: s("reason").into(),
            };
            request_attendance_correction(tx, u, &input, None).await?;
        }
        "review" => {
            let approve = match s("decision") {
                "approve" => true,
                "reject" => false,
                _ => return Err(invalid()),
            };
            review_attendance_correction(
                tx,
                u,
                &ReviewCorrectionInput {
                    correction_id: correction,
                    expected_version: version(f, 1)?,
                    fingerprint,
                    approve,
                    comment: f.get("comment").cloned(),
                },
            )
            .await?;
        }
        "withdraw" => {
            withdraw_attendance_correction(
                tx,
                u,
                &WithdrawCorrectionInput { correction_id: correction, expected_version: version(f, 1)? },
            )
            .await?;
        }
        "approve-day" => {
            approve_attendance_day(
                tx,
                u,
                &ApproveDayInput {
                    team_id: team.into(),
                    user_id: s("userId").into(),
                    work_date: date.into(),
                    fingerprint,
                    expected_version: version(f, 0)?,
                    confirm_long_session: Some(s("confirmLongSession") == "on"),
                },
                None,
            )
            .await?;
        }
        _ => return Err(invalid()),
    }
    Ok("saved")
}
fn enabled_correction(d: &Value) -> bool {
    d["featureActions"]["canRequestCorrection"] == true
        && (d["policy"]["attendanceEnabled"] == true || !list(d, "raw").is_empty())
}

async fn preview_correction(app: &App, u: &User, f: &Fields) -> Result<Response> {
    use crate::attendance_time::attendance_correction_metrics;
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let day = get_attendance_day(&mut tx, u, field(f, "teamId"), &u.id, field(f, "workDate")).await?;
    let input = RequestCorrectionInput {
        team_id: field(f, "teamId").into(),
        work_date: field(f, "workDate").into(),
        fingerprint: field(f, "fingerprint").into(),
        points: map_domain(crate::attendance::validate_correction_points(&parse_points(f, &day)?))?,
        reason: String::new(),
    };
    let snapshot = checked_correction_day(&mut tx, u, &input, chrono::Utc::now().timestamp_millis()).await?;
    tx.commit().await?;
    let before = map_domain(attendance_correction_metrics(&snapshot.points, &snapshot.time_zone))?;
    let after = map_domain(attendance_correction_metrics(&input.points, &snapshot.time_zone))?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(json!({"before":before,"after":after}))).into_response())
}

pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    path: MatchedPath,
    headers: HeaderMap,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    let settings = path.as_str() == "/admin/badgeuses";
    if let Err(delay) = app.limits.take(
        limit::key("attendance", &u.id, path.as_str()),
        if settings { 30 } else { 60 },
        Duration::from_secs(60),
    ) {
        return Ok(limited(delay));
    }
    if !settings && field(&f, "operation") == "preview-correction" {
        return preview_correction(&app, &u, &f).await;
    }
    let args = (u, f, settings);
    let result =
        store::serializable(&app.config.pool, &args, |tx, (u, f, settings)| Box::pin(apply(tx, u, f, *settings)))
            .await?;
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    params.append_pair("result", result);
    for (field_name, name) in [("teamId", "teamId"), ("workDate", "date"), ("userId", "userId")] {
        if let Some(v) = args.1.get(field_name).filter(|v| v.len() <= 128) {
            params.append_pair(name, v);
        }
    }
    let dest = format!("{}?{}", path.as_str(), params.finish());
    if !settings
        && args.1.get("operation").map(String::as_str) == Some("clock")
        && headers.get(header::ACCEPT).is_some_and(|s| s == "application/json")
    {
        return Ok(Json(json!({"path":dest,"replayed":result=="attendance_replayed"})).into_response());
    }
    Ok(Redirect::to(&dest).into_response())
}

fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
fn list<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v[k].as_array().map_or(&[], Vec::as_slice)
}
fn kind_label(k: &str) -> &str {
    match k {
        "IN" => "Entrée",
        "BREAK_START" => "Début de pause",
        "BREAK_END" => "Reprise",
        "OUT" => "Sortie",
        _ => k,
    }
}
pub(super) fn local(at: i64, zone: &str, fmt: &str) -> String {
    DateTime::<Utc>::from_timestamp_millis(at)
        .map(|d| {
            d.with_timezone(&zone.parse::<chrono_tz::Tz>().unwrap_or(chrono_tz::Europe::Paris)).format(fmt).to_string()
        })
        .unwrap_or_default()
}
pub(super) fn duration(millis: i64) -> String {
    let m = millis / 60000;
    format!("{} h {:02}", m / 60, m % 60)
}
fn clock_panel(c: &CurrentClock, result: Option<&str>, viewed: &str) -> Markup {
    use crate::attendance::AttendanceState::*;
    let local_time = |s: &str| {
        DateTime::parse_from_rfc3339(s)
            .map(|d| local(d.timestamp_millis(), &c.time_zone, "%d/%m/%Y %H:%M:%S"))
            .unwrap_or_default()
    };
    let day = c.work_date.parse().map(home::long_date).unwrap_or_else(|_| pages::date_fr(&c.work_date));
    let url = format!("/pointage?teamId={}", url_encode(&c.team_id));
    let (label, hint) = match c.state {
        Working => ("En service", "Vous pouvez commencer une pause ou terminer votre service."),
        Break => ("En pause", "Reprenez votre service ou enregistrez votre sortie."),
        Outside => ("Hors service", "Votre prochaine entrée démarrera un service."),
    };
    html! {section.clock aria-label="Ma badgeuse" id="clock"{
        small{(icons::icon("Clock3"))" Pointer maintenant"}
        h2{(c.team_name)}
        p role="status" id="clock-status"{@if result==Some("attendance_replayed"){"Confirmé par le serveur. Pointage déjà reçu, aucun doublon."}@else if result==Some("attendance_recorded"){"Confirmé par le serveur."}}
        strong class=(match c.state{Working=>"present",Break=>"tentative",Outside=>"outside"}){(label)}
        a.refresh-clock href=(&url) aria-label="Actualiser ma badgeuse" title="Actualiser"{(icons::icon("RefreshCw")) span{"Actualiser"}}
        p.service-date{"Journée de service : " strong{(day)}"."}
        @if c.disabled_reason.is_none(){p{(hint)}}
        @if let Some(point)=&c.last_point{
            p.meta{"Dernière action · "(kind_label(text(point,"kind")))" le "(local_time(text(point,"at")))}
        }@else{p.meta{"Aucune action enregistrée pour cette journée."}}
        @if viewed!=c.work_date{
            p.clock-info{(icons::icon("Info"))"Vous consultez la journée du "(pages::date_fr(viewed))" plus bas. Les boutons de pointage enregistrent l’heure actuelle sur la journée de service du "(pages::date_fr(&c.work_date))"."}
        }
        @if let Some(reason)=&c.disabled_reason {p.clock-info{(icons::icon("Info"))(reason)}}
        @if let Some(other)=&c.open_in_other_team{a href=(format!("/pointage?teamId={}",url_encode(text(other,"id")))){(text(other,"name"))}}
        @if c.stale_session.is_some(){p role="alert"{"Une journée précédente reste ouverte. Vérifiez votre heure de sortie."}}
        @if !c.allowed_kinds.is_empty(){
            form.actions id="punch" method="post" action="/pointage"{
                input type="hidden" name="operation" value="clock";
                input type="hidden" name="teamId" value=(c.team_id);
                input type="hidden" name="eventId" value=(Uuid::new_v4().simple());
                input type="hidden" name="snapshotToken" value=(c.snapshot_token);
                @for k in &c.allowed_kinds{
                    @let key=kind_str(*k);
                    button type="submit" name="kind" value=(key){(kind_label(key))}
                }
            }
            button type="button" id="replay" hidden{"Vérifier et réessayer la même action"}
            a id="reload-clock" href={"/pointage?teamId="(url_encode(&c.team_id))} hidden{"Actualiser ma badgeuse"}
        }
        div.clock-stats{
            div{span{"Temps travaillé"}
                strong data-running-ms=[(c.state==Working).then_some(c.worked_milliseconds)]{(duration(c.worked_milliseconds))" min"}
                span{(if c.state==Outside{"Enregistré pour la journée"}else{"Provisoire · service en cours"})}
            }
            div{span{"Pauses"}
                strong data-running-ms=[(c.state==Break).then_some(c.break_milliseconds)]{(duration(c.break_milliseconds))" min"}
                span{(if c.state==Break{"Provisoire · pause en cours"}else{"Pauses enregistrées"})}
            }
            div{span{"Durée prévue"}
                strong{@if let Some(m)=c.expected["expectedMinutes"].as_f64(){(duration((m*60000.) as i64))" min"}@else{"Non publiée"}}
                span{"Planning publié, absences déduites"}
            }
        }
        p id="clock-stale" role="status" hidden{"La dernière lecture date de plus d’une minute. Les estimations sont arrêtées. Actualisez pour vérifier votre état."}
        @if let (Some(a),Some(b))=(c.expected["plannedStartAt"].as_str(),c.expected["plannedEndAt"].as_str()){
            p{"Service prévu du "(local_time(a))" au "(local_time(b))}
        }
        div.calbar{p.meta{"Heure du serveur · fuseau "(c.time_zone)" · lecture à " time datetime=(&c.server_now){(local_time(&c.server_now))}"."}
            a href={(&url)"&date="(c.work_date)"#journee"}{"Voir cette journée"}
        }
    }}
}

fn context(state: &Value, op: &str) -> Markup {
    html! {
        input type="hidden" name="operation" value=(op);
        input type="hidden" name="teamId" value=(text(state,"teamId"));
        input type="hidden" name="workDate" value=(text(state,"date"));
        input type="hidden" name="userId" value=(text(state,"userId"));
        input type="hidden" name="fingerprint" value=(text(&state["day"],"fingerprint"));
    }
}
fn variance_label(status: &str) -> &'static str {
    match status {
        "NO_PLAN" => "Aucun horaire publié à comparer",
        "MISSING" => "Aucun pointage enregistré pour le service prévu",
        "DISABLED" => "Pointage désactivé pour cette journée",
        "NOT_STARTED" => "Service à venir",
        "INCOMPLETE" => "Journée ouverte : durée provisoire ou sortie à régulariser",
        "MATCH" => "Dans la tolérance configurée",
        "SHORT" => "Durée inférieure au prévu",
        "EXCESS" => "Durée supérieure au prévu",
        _ => "Écart indisponible",
    }
}

fn timeline(points: &[Value], zone: &str) -> Markup {
    html! {
        ol.punch-timeline aria-label="Chronologie des pointages" {
            @for p in points {
                @let at=p["at"].as_i64().unwrap_or_default();
                @let kind=text(p,"kind");
                li {
                    span.punch-symbol{(icons::icon(match kind { "IN"=>"LogIn", "OUT"=>"LogOut","BREAK_START"=>"Pause","BREAK_END"=>"Play", _=>"Clock3" }))}
                    span{(kind_label(kind))
                        @if let Some(source)=p["source"].as_str(){
                            " · "(if source=="WEB"{"Web"}else{"Source historique"})
                        }
                    }
                    time datetime=(local(at,zone,"%+")){(local(at,zone,"%d/%m/%Y %H:%M:%S"))}
                }
            }
        }
    }
}

fn recorded_day(s: &Value, own: bool, current: bool) -> Markup {
    let d = &s["day"];
    let analysis = &d["analysis"];
    let open = analysis["state"] != "OUTSIDE";
    let team = list(s, "teams").iter().find(|t| t["id"] == s["teamId"]);
    let person = list(s, "people").iter().find(|p| p["id"] == s["userId"]);
    let date = text(s, "date");
    let date = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .map(home::long_date)
        .unwrap_or_else(|_| pages::date_fr(date));
    html! {
        h2{"Journée du "(date)}
        p{
            @if own{"Mon pointage"}@else if let Some(person)=person{
                (text(person,"firstName"))" "(text(person,"lastName"))
            }@else{"Pointage individuel"}
            @if let Some(team)=team{" · "(text(team,"name"))}
            " · fuseau "(text(d,"timeZone"))
        }
        div.clock-stats{
            div{
                span{"Temps travaillé enregistré"}
                strong{(duration(analysis["workedMilliseconds"].as_i64().unwrap_or_default()))" min"}
                span{@if open{"Segments terminés uniquement"}@else{"Durée de la journée"}}
            }
            div{
                span{"Durée prévue"}
                strong{@if let Some(m)=d["expected"]["expectedMinutes"].as_f64(){
                    (duration((m*60000.) as i64))" min"
                }@else{"Non publiée"}}
                span{"Planning publié, absences déduites"}
            }
            div{
                span{"Pauses enregistrées"}
                strong{(duration(analysis["breakMilliseconds"].as_i64().unwrap_or_default()))" min"}
                @if analysis["state"]=="BREAK"{span{"Pauses terminées uniquement"}}
            }
        }
        p{(variance_label(text(&d["variance"],"status")))}
        @if open{
            p.clock-info{
                (icons::icon("Info"))
                span{"Cette journée contient un service ouvert. Les segments en cours ne sont pas inclus dans ces durées enregistrées. "
                    @if own && current{"La Badgeuse en haut affiche leur estimation provisoire."}
                    @else{"Vérifiez la sortie avant de proposer une correction."}
                }
            }
        }
        @if !d["approval"].is_null(){
            p{@if d["approval"]["current"]==true{"Journée validée par un responsable."}
                @else{"Validation dépassée : les horaires, règles ou pointages ont changé."}}
        }
    }
}

fn correction_form(s: &Value, points: &[Value], zone: &str) -> Markup {
    let wall = |at| editable_time(at, zone);
    let lines = points
        .iter()
        .filter_map(|p| Some(format!("{} {}", text(p, "kind"), wall(p["at"].as_i64()?))))
        .collect::<Vec<_>>()
        .join("\n");
    let planned = |name: &str| {
        let v = &s["day"]["expected"][name];
        v.as_i64().or_else(|| DateTime::parse_from_rfc3339(v.as_str()?).ok().map(|t| t.timestamp_millis())).map(wall)
    };
    html! {
        section id="correction" {
            details {
                summary{"Proposer une correction justifiée"}
                form method="post" action="/pointage" id="edit-punches" {
                    (context(s,"correction"))
                    p{"Indiquez toute la journée corrigée, dans l’ordre, dans le fuseau "(zone)". Conservez le décalage des heures déjà enregistrées lors du changement d’heure. Toute nouvelle heure ambiguë est refusée."}
                    label id="manual-points"{"Événements en heure locale, un par ligne"
                        textarea name="points" rows="5" maxlength="6000" placeholder="IN 2031-02-11T09:00" {(lines)}
                        span{"Utilisez IN pour une entrée, BREAK_START pour une pause, BREAK_END pour une reprise et OUT pour une sortie."}
                    }
                    div id="punch-editor" hidden {
                        @if !points.is_empty(){
                            details {summary{"Chronologie avant correction"} (timeline(points,zone))}
                            button.secondary type="button" data-original=""{"Reprendre les horaires d’origine"}
                        }
                        @if let (Some(start),Some(end))=(planned("plannedStartAt"),planned("plannedEndAt")){
                            button.secondary type="button" data-start=(start) data-end=(end){"Reprendre le service prévu"}
                            p.meta{"Cette suggestion remplace les lignes du formulaire. Ajoutez vos pauses réelles."}
                        }
                        div id="punch-rows" {}
                        div.punch-row hidden id="punch-model" {
                            label{span{"Événement"}select{
                                @for k in ["IN","BREAK_START","BREAK_END","OUT"]{option value=(k){(kind_label(k))}}
                            }}
                            label{"Date" input type="date";}
                            label{"Heure" input type="time" step="0.001";}
                            button.secondary type="button" data-remove=""{"Retirer"}
                        }
                        button.secondary type="button" data-add=""{"Ajouter un événement"}
                        button.secondary type="button" data-preview=""{"Vérifier la proposition"}
                        div role="status" id="punch-result"{}
                        div.scroll hidden id="punch-preview" {
                            table.attendance-summary{
                                caption{"Comparaison avant transmission"}
                                thead{tr{th scope="col"{"Durées"}th scope="col"{"Avant"}th scope="col"{"Après"}th scope="col"{"Écart"}}}
                                tbody{
                                    @for (label,key) in [("Travail","workedMilliseconds"),("Pauses","breakMilliseconds"),("Entre 22 h et 6 h","nightMilliseconds")]{
                                        tr data-metric=(key){th scope="row"{(label)}td{}td{}td{}}
                                    }
                                }
                            }
                        }
                    }
                    p.meta{"Retirer toutes les lignes propose zéro temps réalisé. Le responsable doit valider la correction."}
                    label{"Justification" textarea name="reason" minlength="3" maxlength="2000" required{}}
                    button type="submit"{"Transmettre au responsable"}
                }
            }
        }
    }
}

fn day_panel(s: &Value, own: bool, current: bool) -> Markup {
    let d = &s["day"];
    if d.is_null() {
        return html! {p{"Aucune journée accessible à cette date."}};
    }
    let zone = text(d, "timeZone");
    let points = list(d, "points");
    let pending = list(d, "corrections").iter().any(|c| c["status"] == "PENDING");
    html! {
        section.recorded-day{
            (recorded_day(s,own,current))
            h3{"Chronologie"}
            @if points.is_empty(){p.empty-day{(icons::icon("Clock3"))"Aucun pointage pour cette journée."}}
            @else{(timeline(points,zone))}
            p.meta{"Les durées sont affichées à la minute écoulée. Les horodatages précis et les enregistrements d’origine sont conservés."}
            @if list(d,"corrections").iter().any(|c|c["status"]=="APPROVED"){
                details{
                    summary{"Enregistrements d’origine conservés"}
                    @if list(d,"raw").is_empty(){p{"Aucun pointage d’origine."}}
                    @else{(timeline(list(d,"raw"),zone))}
                }
            }
            @if own && d["featureActions"]["canRequestCorrection"]!=true{
                p{"Les nouvelles propositions de correction sont désactivées pour cette journée. Les demandes déjà transmises restent consultables et traitables."}
            }
            @if !own && d["featureActions"]["canApproveDay"]!=true{
                p{"La validation de nouvelles journées est désactivée. Vous pouvez toujours traiter les corrections déjà reçues."}
            }
            @if !own && d["featureActions"]["canApproveDay"]==true && !pending{
                form method="post" action="/pointage"{
                    (context(s,"approve-day"))
                    input type="hidden" name="version" value=(d["approval"]["version"].as_i64().unwrap_or(0));
                    @if d["analysis"]["workedMilliseconds"].as_i64().unwrap_or(0)>crate::attendance_review::ATTENDANCE_LONG_SESSION_MINUTES*60000{
                        label{input type="checkbox" name="confirmLongSession" required; "Je confirme la durée inhabituelle après vérification."}
                    }
                    button{"Valider la journée"}
                }
            }
        }
        @if own && !pending && enabled_correction(d){(correction_form(s,points,zone))}
        @for c in list(d,"corrections"){
            section{
                h2{"Correction "(match text(c,"status"){"PENDING"=>"en attente","APPROVED"=>"approuvée","REJECTED"=>"refusée",_=>"retirée"})}
                p{(text(c,"reason"))} (timeline(list(c,"proposedPunches"),zone)) p{(text(c,"reviewComment"))}
                @if c["status"]=="PENDING"{
                    form method="post" action="/pointage"{
                        (context(s,if own{"withdraw"}else{"review"}))
                        input type="hidden" name="correctionId" value=(text(c,"id"));
                        input type="hidden" name="version" value=(c["version"].as_i64().unwrap_or(0));
                        @if own{button{"Retirer la proposition"}}@else{
                            label{"Commentaire" textarea name="comment" maxlength="2000"{}}
                            button name="decision" value="approve"{"Approuver la correction"}
                            button.secondary name="decision" value="reject"{"Refuser"}
                        }
                    }
                }
            }
        }
    }
}
pub(super) fn person_link(team: &str, date: &str, user: &str) -> String {
    format!("/pointage?teamId={}&date={}&userId={}", url_encode(team), url_encode(date), url_encode(user))
}

pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Selection>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let (s, clock, team_view) = store::serializable(&app.config.pool, &(&u, &q), |tx, (u, q)| {
        Box::pin(async move {
            let now = Some(Utc::now().timestamp_millis());
            let requested = q.vue.as_deref() == Some("equipe");
            let s = attendance_workspace(
                tx,
                u,
                q.team_id.as_deref(),
                q.date.as_deref(),
                q.user_id.as_deref(),
                requested,
                now,
            )
            .await?;
            let team_view = requested && list(&s, "managed").iter().any(|t| t["id"] == s["teamId"]);
            let clock = match s["teamId"].as_str() {
                Some(team) if !team_view && s["userId"] == u.id => {
                    Some(get_current_attendance_clock(tx, u, team, now).await?)
                }
                _ => None,
            };
            Ok((s, clock, team_view))
        })
    })
    .await?;
    let team = text(&s, "teamId");
    let date = text(&s, "date");
    let own = s["userId"] == u.id;
    let manage = list(&s, "managed").iter().any(|t| t["id"] == team);
    Ok(pages::layout(
        "Badgeuse",
        html! {
            h1 tabindex="-1"{"Badgeuse"}
            p{"Votre service, vos pauses et votre journée. Chaque action est confirmée avec l’heure du serveur."}
            @if let Some(note)=navigation::current(|p|p.privacy.clone()){(note)}
            @if let Some(message)=match q.result.as_deref(){Some("attendance_recorded")=>Some("Pointage enregistré."),Some("attendance_replayed")=>Some("Ce pointage a déjà été enregistré."),Some("saved")=>Some("Modification enregistrée."),_=>None}{
                p role="status"{(message)}
            }
            @if team.is_empty(){p{"Aucune équipe disponible."}}@else{
                @let personal=clock.is_some() && !manage && list(&s,"people").is_empty();
                form.calfilters.clock-filter aria-label="Choisir mon équipe" method="get" action="/pointage"{
                    label{"Équipe" select name="teamId"{@for t in list(&s,"teams"){option value=(text(t,"id")) selected[t["id"]==team]{(text(t,"name"))}}}}
                    @if !personal{label{"Jour" input type="date" name="date" value=(date) required;}}
                    @if !team_view && !list(&s,"people").is_empty(){
                        label{"Personne" select name="userId"{
                            option value=(u.id) selected[own]{"Moi"}
                            @for p in list(&s,"people"){@if p["id"]!=u.id{option value=(text(p,"id")) selected[p["id"]==s["userId"]]{(text(p,"firstName"))" "(text(p,"lastName"))}}}
                        }}
                    }
                    button.secondary{(if personal{"Choisir"}else{"Afficher"})}
                    @if manage{button.secondary name="vue" value="equipe"{"Vue équipe"}}
                }
                div.calbar.clock-links{
                    @if clock.is_none(){a href=(person_link(team,date,text(&s,"userId"))){"Voir cette journée"}}
                    a href=(format!("/pointage/bilan?teamId={}&date={}",url_encode(team),date)){"Bilan par semaine ou par mois"}
                    @if manage {
                        a href=(format!("/equipe-maintenant?teamId={}",url_encode(team))){"Suivi d’équipe"}
                        a href=(format!("/admin/badgeuses?teamId={}",url_encode(team))){"Régler la badgeuse"}
                    }
                }
                @if team_view{
                    h2{"Présences du "(pages::date_fr(date))}
                    @if list(&s,"overview").is_empty(){p{"Aucune personne à suivre pour cette journée."}}
                    @else{
                        div.scroll{table.attendance-summary{
                            thead{tr{th scope="col"{"Personne"} th scope="col"{"Prévu"} th scope="col"{"Réalisé"} th scope="col"{"Suivi"}}}
                            tbody{@for row in list(&s,"overview"){
                                tr{
                                    th scope="row"{a href=(person_link(team,date,text(row,"userId"))){(text(row,"name"))}}
                                    td{@if let Some(m)=row["expectedMinutes"].as_f64(){(duration((m*60000.) as i64))" min"}@else{"—"}}
                                    td{(duration((row["actualMinutes"].as_f64().unwrap_or_default()*60000.) as i64))" min"}
                                    td{
                                        @if let Some(n)=row["pendingCorrections"].as_u64().filter(|n|*n>0){
                                            (n)@if n==1{" correction en attente · "}@else{" corrections en attente · "}
                                        }
                                        @if row["approved"]==true{"Validée · "}
                                        (variance_label(text(row,"status")))
                                    }
                                }
                            }}
                        }}
                    }
                }@else{
                    @let current=clock.as_ref().is_some_and(|c|c.work_date==date);
                    @if let Some(c)=clock{(clock_panel(&c,q.result.as_deref(),date))}
                    @if personal{
                        section.clock-day aria-label="Choisir la journée consultée"{
                        h2{(icons::icon("CalendarDays"))"Consulter une journée"}
                        p{"Consultez les horaires enregistrés et proposez une correction si nécessaire."}
                        form.calfilters.clock-filter method="get" action="/pointage"{
                            input type="hidden" name="teamId" value=(team);
                            label{"Journée" input type="date" name="date" value=(date) required;}
                            button.secondary{"Afficher"}
                        }
                        }
                    }
                    div id="journee" role="region" aria-label="Journée consultée"{
                        (day_panel(&s,own,current))
                    }
                }
            }
        },
        true,
    ))
}

pub(super) async fn shortcut(c: &Config, u: &User) -> Result<(Option<String>, Option<CurrentClock>)> {
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let now = Some(Utc::now().timestamp_millis());
    let current = get_personal_attendance_current(&mut tx, u, now).await?;
    let target =
        if let Some(clock) = current.as_ref().filter(|c| c.state != crate::attendance::AttendanceState::Outside) {
            Some(clock.team_id.clone())
        } else {
            personal_web_clock_team(&mut tx, u, now).await?.map(|t| text(&t, "teamId").to_owned())
        };
    Ok((target.map(|id| format!("/pointage?teamId={}", url_encode(&id))), current))
}

fn hm(m: Option<i32>) -> String {
    m.map(|n| format!("{:02}:{:02}", n / 60, n % 60)).unwrap_or_default()
}

pub(super) async fn settings(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Selection>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let body = content(&app, u, q.team_id, q.result, true).await?;
    Ok(pages::layout("Paramètres de la badgeuse", body, true))
}
pub(in crate::web) async fn content(
    app: &App,
    u: User,
    wanted: Option<String>,
    result: Option<String>,
    standalone: bool,
) -> Result<maud::Markup> {
    let mut tx = app.config.pool.begin().await?;
    let teams = list_attendance_managed_teams(&mut tx, &u).await?;
    let team = match wanted.as_deref() {
        Some(id) => teams.iter().find(|t| t.id == id),
        None => teams.first(),
    }
    .ok_or_else(|| Problem::denied("Vous ne pouvez pas administrer le pointage de cette équipe."))?;
    let rows=sqlx::query(r#"SELECT * FROM "TeamAttendancePolicy" WHERE "organizationId"=$1 AND "teamId"=$2 ORDER BY "effectiveFrom" DESC,version DESC LIMIT 1001"#)
        .bind(&u.org).bind(&team.id).fetch_all(&mut *tx).await?;
    if rows.len() > 1000 {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "policy_limit",
            "Trop de révisions de pointage. Contactez un administrateur.",
        ));
    }
    let revisions = rows.iter().map(row_policy).collect::<Result<Vec<_>>>()?;
    let reminder=sqlx::query_scalar::<_,PgCivil<chrono::NaiveDateTime>>(r#"SELECT "createdAt" FROM "AuditEvent" WHERE "organizationId"=$1 AND action='attendance.reminder.sent' AND "subjectType"='Team' AND "subjectId"=$2 ORDER BY "createdAt" DESC LIMIT 1"#).bind(&u.org).bind(&team.id).fetch_optional(&mut *tx).await?;
    tx.commit().await?;
    let now = Utc::now();
    let head = revisions.iter().max_by_key(|r| r.version);
    let zone = head.map_or(u.zone.name(), |p| p.time_zone.as_str());
    let today = now.with_timezone(&zone.parse::<chrono_tz::Tz>().unwrap_or(u.zone)).date_naive().to_string();
    let effective = head.map_or(today.as_str(), |p| p.effective_from.as_str().max(&today));
    let zones = [
        "Europe/Paris",
        "Europe/Brussels",
        "Europe/Madrid",
        "Europe/London",
        "America/Montreal",
        "Indian/Reunion",
        "UTC",
    ];
    let policy_date = |p: &PolicyRow| {
        p.effective_from.parse().map(home::long_date).unwrap_or_else(|_| pages::date_fr(&p.effective_from))
    };
    let state = |p: &PolicyRow| {
        if p.attendance_enabled && p.web_clock_enabled { "Badgeuse activée" } else { "Badgeuse désactivée" }
    };
    let future = |r: &PolicyRow| {
        map_domain(crate::attendance::attendance_work_date(
            now.timestamp_millis(),
            &r.time_zone,
            r.work_day_start_minutes,
        ))
        .map(|d| r.effective_from > d.to_string())
    };
    let mut current = None;
    let mut planned = 0;
    let mut history = Vec::new();
    for r in &revisions {
        let label = if future(r)? {
            planned += 1;
            "Programmée"
        } else if current.is_some() {
            "Historique"
        } else {
            current = Some(r);
            "En vigueur"
        };
        history.push((r, label));
    }
    Ok(html! {
        @if standalone{
            (crate::web::pages::back_to_admin())
            h1{"Paramètres de la badgeuse"}
            p{"Une règle par équipe, des changements datés et un historique conservé."}
            div.policy-links{
                a href="/pointage"{"Ma badgeuse"}
                a href=(format!("/equipe-maintenant?teamId={}",url_encode(&team.id))){"Suivi d’équipe"}
            }
        }
        @if result.as_deref()==Some("policy"){p role="status"{"Paramètres enregistrés."}}
        form.policy-team method="get" action="/admin/badgeuses"{
            label{"Équipe" select name="teamId"{@for t in &teams{option value=(t.id) selected[t.id==team.id]{(t.name)}}}}
            button.secondary{"Afficher"}
        }
        @if standalone{
            div.policy-overview role="region" aria-label="Règle actuellement en vigueur"{
                section{
                    p{(icons::icon("Clock3"))"Aujourd’hui"}
                    @if let Some(active)=current{
                        strong{(state(active))}
                        p{"Version "(active.version)" · "(&active.time_zone)}
                    } @else{
                        strong{"Aucune règle en vigueur"}
                        p{"Préparez la première règle de cette équipe."}
                    }
                }
                section{
                    p{(icons::icon("CalendarClock"))"Changement de journée"}
                    strong{@if let Some(active)=current{(hm(Some(active.work_day_start_minutes)))} @else{"À définir"}}
                    p{"Une session ouverte conserve toujours sa journée de service."}
                }
                section{
                    p{(icons::icon("History"))"Changements programmés"}
                    strong{(planned)}
                    p{"Les règles futures ne s’appliquent pas avant leur date."}
                }
            }
        }
        section.policy-editor{
        h2{"Règles de pointage · "(team.name)}
        p{"Préparez une nouvelle révision. Les anciens pointages et leurs règles restent conservés."}
        @if let Some(p)=head{p.policy-last{"Dernière révision : "(p.version)", applicable à partir du "(policy_date(p))". Le formulaire reprend ses valeurs."}}
        form method="post" action="/admin/badgeuses"{
            input type="hidden" name="operation" value="policy";
            input type="hidden" name="teamId" value=(team.id);
            input type="hidden" name="version" value=(head.map_or(0,|p|p.version));
            div.policy-fields{
                label{"Applicable à partir du" input type="date" name="effectiveFrom" required value=(effective);}
                label{"Fuseau horaire" input name="timeZone" list="attendance-timezones" maxlength="100" value=(zone) required;
                    datalist id="attendance-timezones"{
                        option value=(zone){}
                        @for z in zones{ @if z!=zone{option value=(z){}} }
                    }
                }
                label{"Heure de changement de journée" input type="time" name="workDayStart" step="60" required value=(hm(Some(head.map_or(0,|p|p.work_day_start_minutes))));span{"Hors service publié en cours, à 04:00 une entrée à 03:30 est rattachée à la veille. Un service publié en cours conserve sa date de début."}}
                label{"Tolérance d’écart de durée (minutes)" input type="number" name="attendanceToleranceMinutes" required min="0" max="1440" value=(head.map_or(0,|p|p.attendance_tolerance_minutes));span{"Compare le temps réalisé au temps prévu. Elle ne définit ni un retard ni un arrondi des heures."}}
            }
            div.policy-options{
                label{input type="checkbox" name="attendanceEnabled" checked[head.is_some_and(|p|p.attendance_enabled)]; "Activer le pointage pour l’équipe"}
                label{input type="checkbox" name="webClockEnabled" checked[head.is_some_and(|p|p.web_clock_enabled)]; "Autoriser le pointage personnel sur le web"}
                p{"Les deux options activent la badgeuse dans les comptes de cette équipe. Une désactivation empêche les nouvelles entrées ; les personnes déjà en service peuvent toujours terminer leur pointage."}
            }
            fieldset.policy-options{
                legend{"Rappels de sortie oubliée"}
                label{input type="checkbox" name="reminderEnabled" checked[head.is_some_and(|p|p.reminder_enabled)]; "Rappeler aux membres leurs sessions restées ouvertes après un service publié"}
                div.policy-fields{
                    label{"Délai après la fin prévue (minutes)" input type="number" name="reminderDelayMinutes" required min="5" max="1440" value=(head.map_or(30,|p|p.reminder_delay_minutes));}
                    label{"Remontée au responsable après (minutes, facultatif)" input type="number" min="5" max="10080" name="reminderManagerEscalationMinutes" value=(head.and_then(|p|p.reminder_manager_escalation_minutes).map(|m|m.to_string()).unwrap_or_default());}
                    label{"Début du silence (facultatif)" input type="time" name="reminderQuietStart" value=(hm(head.and_then(|p|p.reminder_quiet_start_minutes)));}
                    label{"Fin du silence (facultatif)" input type="time" name="reminderQuietEnd" value=(hm(head.and_then(|p|p.reminder_quiet_end_minutes)));}
                }
                p{"Notifications dans Tempo uniquement, selon la préférence de rappels de chaque destinataire. Les deux heures de silence suivent le fuseau de l’équipe. Sans service publié, aucune heure de fin n’est supposée. Aucune sortie ni absence n’est créée automatiquement. L’activation s’applique aux sessions commencées après cette révision."}
            }
            button{"Enregistrer une nouvelle révision"}
        }
        }
        section.policy-summary aria-label="État des rappels"{
            h2{"Rappels en vigueur"}
            @if let Some(p)=current.filter(|r|r.reminder_enabled){
                p{"Activés : "(p.reminder_delay_minutes)" minutes après la fin publiée"}
                p{
                    @if let Some(m)=p.reminder_manager_escalation_minutes{"Remontée après "(m)" minutes. "}@else{"Aucune remontée au responsable. "}
                    @if p.reminder_quiet_start_minutes.is_some(){"Silence de "(hm(p.reminder_quiet_start_minutes))" à "(hm(p.reminder_quiet_end_minutes))" · "(&p.time_zone)". "}@else{"Aucune plage de silence. "}
                    "Le traitement est vérifié périodiquement ; une session terminée ou corrigée ne déclenche plus de rappel."
                }
            }@else{p{"Désactivés pour cette équipe"}}
            p{
                @if let Some(last)=reminder{
                    @let tz=current.and_then(|p|p.time_zone.parse::<chrono_tz::Tz>().ok()).unwrap_or(u.zone);
                    "Dernier rappel créé le "(last.0.and_utc().with_timezone(&tz).format("%d/%m/%Y %H:%M"))"."
                }@else{"Aucun rappel créé pour cette équipe."}
            }
        }
        section.policy-history{
            h2{"Historique des règles"}
            @if history.is_empty(){
                p{"La première règle apparaîtra ici après enregistrement."}
            }@else{
                details open[history.len()<=5]{
                    summary{(history.len())" révision"@if history.len()>1{"s"}" conservée"@if history.len()>1{"s"}}
                    ul{
                        @for (p,label) in history{
                            li{
                                div{p{"Version "(p.version)" · "(policy_date(p))}
                                    span.live[label=="En vigueur"].scheduled[label=="Programmée"]{(label)}
                                }
                                p{(state(p))" · "(&p.time_zone)}
                                p{"Changement de journée à "(hm(Some(p.work_day_start_minutes)))" · Tolérance de durée : "(p.attendance_tolerance_minutes)" min · Rappels "
                                    @if p.reminder_enabled{"après "(p.reminder_delay_minutes)" min"}@else{"désactivés"}
                                }
                            }
                        }
                    }
                }
            }
        }
        @if !standalone{a href=(format!("/pointage?teamId={}",url_encode(&team.id))){"Voir le pointage"}}
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn correction_preserves_both_occurrences_of_an_autumn_time() {
        let zone = "Europe/Paris";
        let stamps = ["2026-10-25T02:30:00.123+02:00", "2026-10-25T02:30:00.123+01:00"];
        let [first, second] = stamps.map(|s| DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis());
        let mut day = json!({"timeZone":zone,"points":[{"at":first}],"expected":{"plannedEndAt":second}});
        assert_eq!(editable_time(first, zone), stamps[0]);
        assert_eq!(correction_time(stamps[0], &day).ok(), Some(first));
        assert_eq!(correction_time(stamps[1], &day).ok(), Some(second));
        assert_eq!(second - first, 3_600_000);
        day["expected"] = Value::Null;
        assert!(correction_time(stamps[1], &day).is_err());
        assert!(correction_time("2026-10-25T02:30:00.123", &day).is_err());
        assert!(correction_time("2026-03-29T02:30", &day).is_err());
    }
}

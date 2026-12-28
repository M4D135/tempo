//! Bilans personnels et d'équipe. Les totaux portent toujours sur la sélection complète.
use super::{
    clock_batch::Batch,
    clocking::*,
    punches::{duration, person_link},
    *,
};
use crate::{attendance::attendance_work_date, attendance_time::*};
use chrono::{NaiveDate, Utc};
use maud::{Markup, html};
use sqlx::{PgConnection, Row};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Filters {
    team_id: Option<String>,
    date: Option<String>,
    periode: Option<String>,
    vue: Option<String>,
    page: Option<String>,
}

struct Person {
    id: String,
    name: String,
    days: Vec<(NaiveDate, AttendancePeriodTotals)>,
    total: AttendancePeriodTotals,
}

struct Report {
    name: String,
    team_id: String,
    team: bool,
    manager: bool,
    from: NaiveDate,
    to: NaiveDate,
    rows: Vec<Person>,
    totals: AttendancePeriodTotals,
    people: usize,
    page: usize,
    pages: usize,
}

fn invalid() -> Problem {
    Problem::rule(
        StatusCode::UNPROCESSABLE_ENTITY,
        "invalid_attendance_period",
        "Choisissez un périmètre et une page valides.",
    )
}

async fn report(
    tx: &mut PgConnection,
    u: &User,
    f: &Filters,
    period: &AttendancePeriod,
    now: i64,
) -> Result<Option<Report>> {
    let team_scope = match f.vue.as_deref().unwrap_or("self") {
        "self" => false,
        "team" => true,
        _ => return Err(invalid()),
    };
    let number = f.page.as_deref().unwrap_or("1").trim().parse::<f64>().map_err(|_| invalid())?;
    if !(1.0..=1000.0).contains(&number) || number.fract() != 0.0 {
        return Err(invalid());
    }
    let page = number as usize;
    acl::effective(tx, u).await?;
    let team = if let Some(id) = &f.team_id {
        id.clone()
    } else {
        let d = attendance_workspace(tx, u, None, None, None, false, Some(now)).await?;
        let Some(id) = d["teamId"].as_str() else { return Ok(None) };
        id.to_owned()
    };
    let manager = list_attendance_managed_teams(tx, u).await?.iter().any(|t| t.id == team);
    if team_scope && !manager {
        return Err(Problem::denied("Ce bilan d’équipe est réservé à ses responsables."));
    }
    let name = sqlx::query_scalar::<_, String>(r#"SELECT name FROM "Team" WHERE id=$1 AND "organizationId"=$2"#)
        .bind(&team)
        .bind(&u.org)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND, "not_found", "Équipe introuvable."))?;
    let owner = (!team_scope).then_some(u.id.as_str());
    let people=sqlx::query(r#"SELECT u.id,coalesce(u."displayName",u."firstName"||' '||u."lastName") AS name,
        u.status='ACTIVE' AND u."deletedAt" IS NULL AS active,coalesce(u."primaryTeamId"=$2,false) AS main,
        m.id IS NOT NULL AS secondary,m."startDate"::date AS since,m."endDate"::date AS until
        FROM "User" u LEFT JOIN "TeamMembership" m ON m."teamId"=$2 AND m."userId"=u.id
        WHERE u."organizationId"=$1 AND ($5::text IS NULL OR u.id=$5) AND (
            (u.status='ACTIVE' AND u."deletedAt" IS NULL AND (u."primaryTeamId"=$2 OR (m.id IS NOT NULL
              AND (m."startDate" IS NULL OR m."startDate"::date<=$4::text::date) AND (m."endDate" IS NULL OR m."endDate"::date>=$3::text::date))))
            OR EXISTS(SELECT FROM "AttendancePunch" p WHERE p."organizationId"=$1 AND p."teamId"=$2 AND p."userId"=u.id AND p."workDate" BETWEEN $3 AND $4)
            OR EXISTS(SELECT FROM "AttendanceCorrection" c WHERE c."organizationId"=$1 AND c."teamId"=$2 AND c."userId"=u.id AND c."workDate" BETWEEN $3 AND $4)
            OR EXISTS(SELECT FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=$1 AND d."teamId"=$2 AND d.status='PUBLISHED'
                WHERE s."organizationId"=$1 AND s."teamId"=$2 AND s."userId"=u.id AND s.active AND s.date BETWEEN $3 AND $4)
        ) ORDER BY u."lastName",u."firstName",u.id LIMIT 501"#)
        .bind(&u.org).bind(&team).bind(period.from.to_string()).bind(period.to.to_string()).bind(owner).fetch_all(&mut *tx).await?;
    if people.len() > 500 {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "attendance_period_limit",
            "Le bilan dépasse 500 personnes. Choisissez une équipe plus petite.",
        ));
    }
    if people.is_empty() && !team_scope {
        return Err(Problem::denied("Aucun rattachement ni historique personnel accessible sur cette période."));
    }
    let ids = people.iter().map(|r| r.try_get::<String, _>("id")).collect::<std::result::Result<Vec<_>, _>>()?;
    let batch = Batch::load(tx, &u.org, &team, period.from, period.to, owner, &ids).await?;
    let mut totals = empty_attendance_period_totals();
    let mut rows = Vec::new();
    let pages = people.len().div_ceil(20).max(1);
    let page = page.min(pages);
    for (i, p) in people.iter().enumerate() {
        let mut row = Person {
            id: ids[i].clone(),
            name: p.try_get("name")?,
            days: vec![],
            total: empty_attendance_period_totals(),
        };
        let active: bool = p.try_get("active")?;
        let main: bool = p.try_get("main")?;
        let secondary: bool = p.try_get("secondary")?;
        let since: Option<NaiveDate> = p.optional_civil("since")?;
        let until: Option<NaiveDate> = p.optional_civil("until")?;
        for &date in &period.dates {
            let member =
                active && (main || secondary && since.is_none_or(|a| date >= a) && until.is_none_or(|b| date <= b));
            if !member && !batch.has_data(&row.id, date) {
                continue;
            }
            let d = batch.day(&row.id, date, now)?;
            let ended = if let Some(end) = d.expected.planned_end_at {
                end <= now
            } else {
                let (zone, start) =
                    d.policy.as_ref().map_or((u.zone.name(), 0), |p| (p.time_zone.as_str(), p.work_day_start_minutes));
                date < map_domain(attendance_work_date(now, zone, start))?
            };
            let stats = map_domain(attendance_period_day(&AttendancePeriodDayInput {
                points: d.points,
                expected_minutes: d.expected.expected_minutes,
                corrected: d.corrections.iter().any(|c| c["status"] == "APPROVED"),
                approved: d.approval.is_some_and(|a| a["current"] == true),
                pending: d.corrections.iter().any(|c| c["status"] == "PENDING"),
                now,
                ended,
            }))?;
            add_attendance_period_totals(&mut row.total, &stats);
            row.days.push((date, stats));
        }
        add_attendance_period_totals(&mut totals, &row.total);
        if i / 20 == page - 1 {
            rows.push(row);
        }
    }
    Ok(Some(Report {
        name,
        team_id: team,
        team: team_scope,
        manager,
        from: period.from,
        to: period.to,
        totals,
        rows,
        people: people.len(),
        page,
        pages,
    }))
}
fn whole_minutes(minutes: f64) -> String {
    duration(minutes.max(0.).floor() as i64 * 60_000)
}

fn delta(minutes: f64) -> String {
    let sign = if minutes < 0. { "−" } else { "+" };
    format!("{sign}{} min", whole_minutes(minutes.abs()))
}

fn day_count(days: i64) -> Markup {
    html! { data value=(days) { (days) } }
}

fn period_row(team: &str, person: &Person) -> Markup {
    let t = &person.total;
    html! {
        tr{
            th scope="row"{(&person.name)}
            td{(whole_minutes(t.expected_minutes))" min" small{(day_count(t.unpublished_days))" non publié(s)"}}
            td{(duration(t.worked_milliseconds))" min" small{(duration(t.approved_milliseconds))" min validées"}}
            td{(duration(t.break_milliseconds))" min"}
            td{(delta(t.delta_minutes)) small{(day_count(t.comparable_days))" jour(s)"}}
            td{details{
                summary{data value=(t.approved_days){(t.approved_days)" validée(s)"}" · "(day_count(t.open_days))" ouverte(s) · "(day_count(t.unknown_days))" inconnue(s)"}
                ul{
                    @for (date,day) in &person.days{
                        li{
                            a href={(person_link(team,&date.to_string(),&person.id))"#journee"}{(pages::date_fr(&date.to_string()))}
                            span{
                                " · "
                                @if day.unknown_days>0{"Réalisé inconnu"}
                                @else{(duration(day.worked_milliseconds))" min enregistrées"}
                                @if day.approved_days>0{" · Validée"}
                                @else if day.open_days>0{" · Ouverte (+"(duration(day.provisional_milliseconds))" min provisoires)"}
                                @else if day.known_days>0{" · À valider"}
                                @if day.pending_days>0{" · Correction en attente"}
                            }
                        }
                    }
                }
            }}
        }
    }
}

pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    headers: HeaderMap,
    axum::extract::Query(f): axum::extract::Query<Filters>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    match render(&app, &u, &f).await {
        Err(err)
            if accepts_html(&headers)
                && matches!(
                    err.0,
                    StatusCode::BAD_REQUEST
                        | StatusCode::FORBIDDEN
                        | StatusCode::NOT_FOUND
                        | StatusCode::UNPROCESSABLE_ENTITY
                ) =>
        {
            let retry = f
                .team_id
                .as_ref()
                .filter(|id| err.0 != StatusCode::NOT_FOUND && !id.is_empty())
                .map(|id| format!("/pointage/bilan?teamId={}", url_encode(id)))
                .unwrap_or_else(|| "/pointage/bilan".into());
            Ok(pages::layout(
                "Bilan du pointage",
                html! {
                    a.back href="/pointage"{(icons::icon("ArrowLeft"))"Badgeuse"}
                    h1{"Bilan du pointage"}
                    p role="alert"{(err.2)}
                    a href=(retry){"Revenir à mon bilan hebdomadaire"}
                },
                true,
            ))
        }
        other => other,
    }
}

async fn render(app: &App, u: &User, f: &Filters) -> Result<Response> {
    let now = Utc::now();
    let anchor = f.date.as_deref().map(parse_iso_date).transpose()?.unwrap_or(now.with_timezone(&u.zone).date_naive());
    let mode = match f.periode.as_deref().unwrap_or("week") {
        "week" => AttendancePeriodMode::Week,
        "month" => AttendancePeriodMode::Month,
        _ => return Err(invalid()),
    };
    let period = map_domain(attendance_period(anchor, mode))?;
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    sqlx::query("SET LOCAL statement_timeout='20s'").execute(&mut *tx).await?;
    let r = report(&mut tx, u, f, &period, now.timestamp_millis()).await?;
    tx.commit().await?;
    let title = "Bilan du pointage";
    let Some(r) = r else {
        return Ok(pages::layout(title, html! {h1{(title)}p{"Aucune équipe de pointage disponible."}}, true));
    };
    let href = |page: usize| {
        format!(
            "/pointage/bilan?teamId={}&date={}&periode={}&vue={}&page={page}",
            url_encode(&r.team_id),
            r.from,
            if mode == AttendancePeriodMode::Week { "week" } else { "month" },
            if r.team { "team" } else { "self" }
        )
    };
    let t = &r.totals;
    Ok(pages::layout(
        title,
        html! {
            a.back href=(format!("/pointage?teamId={}",url_encode(&r.team_id))){(icons::icon("ArrowLeft"))"Badgeuse"}
            h1{(title)}
            p{(r.name)" · du "(pages::date_fr(&r.from.to_string()))" au "(pages::date_fr(&r.to.to_string()))}
            form method="get" action="/pointage/bilan"{
                input type="hidden" name="teamId" value=(r.team_id);

                label{"Période" select name="periode"{
                    option value="week" selected[mode==AttendancePeriodMode::Week]{"Semaine"}
                    option value="month" selected[mode==AttendancePeriodMode::Month]{"Mois"}
                }}
                label{"Date dans la période" input type="date" name="date" value=(r.from) required;}
                label{"Périmètre" select name="vue"{
                    option value="self" selected[!r.team]{"Mon pointage"}
                    @if r.manager{option value="team" selected[r.team]{"Équipe"}}
                }}
                button.secondary{"Afficher le bilan"}
            }
            div.period-totals{
                section{h2{"Prévu publié"}strong{(whole_minutes(t.expected_minutes))" min"} p{(t.unpublished_days)" journée(s) sans prévu publié"}}
                section{h2{"Travail enregistré"}strong{(duration(t.worked_milliseconds))" min"}p{(duration(t.approved_milliseconds))" min validées · "(t.approved_days)" journée(s)"}}
                section{h2{"Pauses enregistrées"}strong{(duration(t.break_milliseconds))" min"}p{"Segments terminés"}}
                section{h2{"Écart comparable"}strong{(delta(t.delta_minutes))}
                    p{(t.comparable_days)" journée(s) complètes avec prévu"}}
            }
            div.rules-notice.period-notice{
                (icons::icon("Info"))
                span{
                    (day_count(t.open_days))" journée(s) ouverte(s) : "
                    time datetime={"PT"(t.provisional_milliseconds / 60_000)"M"}{(duration(t.provisional_milliseconds))" min"}
                    " supplémentaires estimées à la dernière lecture, exclues du temps enregistré. "
                    (day_count(t.unknown_days))" journée(s) échue(s) sans temps réalisé connu, dont "(day_count(t.missing_days))" service(s) terminé(s) sans aucun pointage ; elles "
                    "ne sont ni des zéros validés ni des absences. Repos et jours à venir n’y figurent pas. Les écarts excluent les journées incomplètes ou sans prévu."
                }
            }
            section.period-report{
                h2{@if r.team{(r.people)" personnes · total de toute l’équipe"}@else{"Ma période"}}
                p.meta{"Les totaux portent sur toutes les personnes de la sélection, quelle que soit la page affichée. "
                    (day_count(t.pending_days))" journée(s) avec correction en attente · "(day_count(t.incomplete_days))" chronologie(s) incohérente(s)."}
                @if r.rows.is_empty(){p{"Aucune personne ni trace sur cette période."}}
                @else{div.scroll{table{
                    thead{tr{
                        @for label in ["Personne","Prévu","Enregistré","Pauses","Écart comparable","Suivi"]{th scope="col"{(label)}}
                    }}
                    tbody{@for row in &r.rows{(period_row(&r.team_id,row))}}
                }}}
            @if r.pages>1{nav.period-pages aria-label="Pages du bilan"{
                @if r.page>1{a href=(href(r.page-1)){"Précédente"}}@else{span{}}
                span{"Page "(r.page)" sur "(r.pages)}
                @if r.page<r.pages{a href=(href(r.page+1)){"Suivante"}}@else{span{}}
            }}
            }
            @let local=now.with_timezone(&u.zone);
            p.meta{"Lecture du " time datetime=(local.format("%Y-%m-%dT%H:%M%:z")){(local.format("%d/%m/%Y %H:%M"))}". Les journées suivent le fuseau de leurs sources ; les services de nuit restent rattachés à leur date de début. Les soldes de congés et la paie ne sont pas modifiés."}
        },
        true,
    ))
}

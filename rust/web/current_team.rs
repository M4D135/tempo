//! Instantané cohérent de la situation de l'équipe, y compris les sessions
//! anciennes non terminées et les corrections en attente sur les autres équipes.
use super::{clocking::*, *};
use crate::{
    attendance::AttendanceKind, attendance_review::normalize_review_name, live::*, membership::TeamMembershipPeriod,
    presence::PresenceRequest,
};
use chrono::{DateTime, NaiveDateTime, Utc};
use maud::{Markup, html};
use sqlx::{PgConnection, Row, postgres::PgRow};
use std::collections::{BTreeMap, HashSet};

fn bounded<T>(v: Vec<T>, limit: usize, what: &str) -> Result<Vec<T>> {
    if v.len() > limit {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "team_now_limit",
            format!(
                "La vue dépasse la limite de {limit} {what}. Aucun résultat partiel n’est affiché. Consultez le suivi par journée."
            ),
        ));
    }
    Ok(v)
}
struct Pending {
    who: String,
    name: String,
    team: String,
    date: String,
}
struct Board {
    team: TeamRef,
    teams: Vec<TeamRef>,
    pending: Vec<Pending>,
    state: TeamNowResult,
    clock_enabled: bool,
}
fn ms(row: &PgRow, key: &str) -> Result<i64> {
    Ok(row.civil::<NaiveDateTime>(key)?.and_utc().timestamp_millis())
}
async fn load(tx: &mut PgConnection, u: &User, id: Option<&str>, now: DateTime<Utc>) -> Result<Board> {
    let teams = list_attendance_managed_teams(tx, u).await?;
    let team = teams
        .iter()
        .find(|t| id.is_none_or(|id| id.is_empty() || t.id == id))
        .cloned()
        .ok_or_else(|| Problem::denied("Cette vue est réservée aux responsables habilités d’une équipe."))?;
    let org = &u.org;
    let flags = store::team_features(tx, org, &team.id).await?.enabled;
    let policies=sqlx::query_as::<_,(i32,String,String,bool,bool,i32)>(r#"SELECT version,"effectiveFrom","timeZone","attendanceEnabled","webClockEnabled","workDayStartMinutes" FROM "TeamAttendancePolicy" WHERE "organizationId"=$1 AND "teamId"=$2 ORDER BY "effectiveFrom" DESC,version DESC LIMIT 1001"#)
        .bind(org).bind(&team.id).fetch_all(&mut *tx).await?;
    let policies = bounded(policies, 1000, "révisions de pointage")?
        .into_iter()
        .map(|(v, effective_from, time_zone, attendance_enabled, web_clock_enabled, work_day_start_minutes)| {
            TeamNowPolicy {
                version: v.into(),
                effective_from,
                time_zone,
                attendance_enabled,
                web_clock_enabled,
                work_day_start_minutes,
            }
        })
        .collect::<Vec<_>>();
    let configs=sqlx::query_as::<_,(String,String)>(r#"SELECT "effectiveFrom","timeZone" FROM "TeamPlanningConfig" WHERE "organizationId"=$1 AND "teamId"=$2 ORDER BY "effectiveFrom" DESC,version DESC LIMIT 1001"#)
        .bind(org).bind(&team.id).fetch_all(&mut *tx).await?;
    let mut fallback = u.zone;
    for (since, tz) in bounded(configs, 1000, "révisions de planning")? {
        let zone = tz.parse::<chrono_tz::Tz>().map_err(|_| Problem::internal())?;
        if since <= now.with_timezone(&zone).date_naive().to_string() {
            fallback = zone;
            break;
        }
    }
    let current = map_domain(team_now_policy_at(&policies, now.timestamp_millis()))?;
    let zone = current
        .as_ref()
        .map(|c| c.policy.time_zone.parse::<chrono_tz::Tz>())
        .transpose()
        .map_err(|_| Problem::internal())?
        .unwrap_or(fallback);
    let civil = now.with_timezone(&zone).date_naive();
    let work = current.map_or(civil, |c| c.work_date);
    let from = work - chrono::Days::new(2);
    let to = civil + chrono::Days::new(1);
    let members=sqlx::query(r#"SELECT u.id,COALESCE(u."displayName",concat_ws(' ',u."firstName",u."lastName")) AS name,
        u."primaryTeamId",m.id IS NOT NULL AS secondary,m."startDate"::date AS since,m."endDate"::date AS until
        FROM "User" u LEFT JOIN "TeamMembership" m ON m."teamId"=$2 AND m."userId"=u.id
        WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND (u."primaryTeamId"=$2 OR (m.id IS NOT NULL
        AND (m."startDate" IS NULL OR m."startDate"::date<=$4) AND (m."endDate" IS NULL OR m."endDate"::date>=$3)))
        ORDER BY u."lastName",u."firstName",u.id LIMIT 501"#)
        .bind(org).bind(&team.id).bind(PgCivil(from)).bind(PgCivil(to)).fetch_all(&mut *tx).await?;
    let mut people = Vec::new();
    for row in bounded(members, 500, "personnes")? {
        let mut memberships = vec![];
        if row.try_get("secondary")? {
            memberships.push(TeamNowMembership {
                team_id: team.id.clone(),
                period: TeamMembershipPeriod {
                    start_date: row.optional_civil("since")?,
                    end_date: row.optional_civil("until")?,
                },
            });
        }
        people.push(TeamNowPerson {
            id: row.try_get("id")?,
            name: row.try_get("name")?,
            primary_team_id: row.try_get("primaryTeamId")?,
            memberships,
        });
    }
    let ids = people.iter().map(|p| p.id.clone()).collect::<Vec<_>>();
    let raw_shifts=sqlx::query(r#"SELECT s."userId",s.date,s."startsAt",s."endsAt",s."timeZone" FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=$1 AND d."teamId"=$2 AND d.status='PUBLISHED' WHERE s."organizationId"=$1 AND s."teamId"=$2 AND s.active AND s."userId"=ANY($3) AND s.date BETWEEN $4 AND $5 LIMIT 50001"#)
        .bind(org).bind(&team.id).bind(&ids).bind(from.to_string()).bind(to.to_string()).fetch_all(&mut *tx).await?;
    let mut shifts = vec![];
    for s in bounded(raw_shifts, 50000, "services")? {
        shifts.push(TeamNowShift {
            user_id: s.try_get("userId")?,
            date: s.try_get("date")?,
            starts_at: ms(&s, "startsAt")?,
            ends_at: ms(&s, "endsAt")?,
            time_zone: s.try_get("timeZone")?,
        });
    }
    let windows=sqlx::query_as::<_,(String,String)>(r#"SELECT "startDate","endDate" FROM "TeamPlanningDraft" WHERE "organizationId"=$1 AND "teamId"=$2 AND status='PUBLISHED' AND "startDate"<=$4 AND "endDate">=$3 LIMIT 1001"#)
        .bind(org).bind(&team.id).bind(from.to_string()).bind(to.to_string()).fetch_all(&mut *tx).await?;
    let windows = bounded(windows, 1000, "fenêtres publiées")?;
    let published_dates = from
        .iter_days()
        .take_while(|d| *d <= to)
        .map(|d| d.to_string())
        .filter(|d| windows.iter().any(|(start, end)| start <= d && end >= d))
        .collect();
    let absences=sqlx::query_as::<_,(String,sqlx::types::Json<PresenceRequest>)>(r#"SELECT "userId",jsonb_build_object('startDate',"startDate",'endDate',"endDate",'startPart',"startPart",'endPart',"endPart",'status',status) FROM "LeaveRequest" WHERE "organizationId"=$1 AND "userId"=ANY($2) AND "startDate"<=$4 AND "endDate">=$3 AND status IN ('APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING') LIMIT 50001"#)
        .bind(org).bind(&ids).bind(from.to_string()).bind(to.to_string()).fetch_all(&mut *tx).await?;
    let mut requests = BTreeMap::<_, Vec<_>>::new();
    for (id, leave) in bounded(absences, 50000, "absences confirmées")? {
        requests.entry(id).or_default().push(leave.0)
    }
    let managed = teams.iter().map(|t| t.id.clone()).collect::<Vec<_>>();
    let rows=sqlx::query(r#"SELECT c."userId",c."teamId",c."workDate",COALESCE(v."displayName",concat_ws(' ',v."firstName",v."lastName")) AS name
        FROM "AttendanceCorrection" c JOIN "User" v ON v.id=c."userId" AND v."organizationId"=$1
        WHERE c."organizationId"=$1 AND c."teamId"=ANY($2) AND c."userId"<>$3 AND c.status='PENDING' ORDER BY c."createdAt",c.id LIMIT 5001"#)
        .bind(org).bind(&managed).bind(&u.id).fetch_all(&mut *tx).await?;
    let mut pending = Vec::new();
    for r in bounded(rows, 5000, "corrections en attente")? {
        pending.push(Pending {
            who: r.try_get("userId")?,
            name: r.try_get("name")?,
            team: r.try_get("teamId")?,
            date: r.try_get("workDate")?,
        });
    }
    // Une lecture indexée par personne préserve les sessions anciennes. Les
    // identifiants des autres équipes restent internes au calcul de présence.
    let mut days=sqlx::query_as::<_,(String,String,String)>(r#"SELECT p.id,t."teamId",t."workDate" FROM unnest($2::text[]) p(id)
        CROSS JOIN LATERAL (
          (SELECT "teamId","workDate" FROM "AttendancePunch" WHERE "organizationId"=$1 AND "userId"=p.id AND "occurredAt"<=$4 ORDER BY "occurredAt" DESC,id DESC LIMIT 1)
          UNION (SELECT "teamId","workDate" FROM "AttendancePunch" WHERE "organizationId"=$1 AND "userId"=p.id AND "teamId"=$3 AND "occurredAt"<=$4 ORDER BY "occurredAt" DESC,id DESC LIMIT 1)
          UNION (SELECT "teamId","workDate" FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "userId"=p.id AND status='APPROVED' ORDER BY "workDate" DESC,"reviewedAt" DESC,"createdAt" DESC,id DESC LIMIT 1)
        ) t"#).bind(org).bind(&ids).bind(&team.id).bind(PgCivil(now.naive_utc())).fetch_all(&mut *tx).await?;
    days.extend(
        pending
            .iter()
            .filter(|p| p.team == team.id && ids.contains(&p.who))
            .map(|p| (p.who.clone(), p.team.clone(), p.date.clone())),
    );
    let days = days.into_iter().collect::<HashSet<_>>();
    let extra_people = days.iter().map(|d| &d.0).collect::<Vec<_>>();
    let extra_teams = days.iter().map(|d| &d.1).collect::<Vec<_>>();
    let extra_dates = days.iter().map(|d| &d.2).collect::<Vec<_>>();
    macro_rules! read {
        ($q:literal,$end:literal,$label:literal)=>{{
            let rows=sqlx::query(concat!($q,r#" WHERE "organizationId"=$1 AND "userId"=ANY($2) AND (("teamId"=$3 AND "workDate" BETWEEN $4 AND $5) OR
                ("userId","teamId","workDate") IN (SELECT * FROM unnest($6::text[],$7::text[],$8::text[]))) "#,$end," LIMIT 50001"))
                .bind(org).bind(&ids).bind(&team.id).bind(from.to_string()).bind(to.to_string())
                .bind(&extra_people).bind(&extra_teams).bind(&extra_dates).fetch_all(&mut *tx).await?;
            bounded(rows,50000,$label)?
        }}
    }
    let mut punches = vec![];
    for r in read!(
        r#"SELECT id,"userId","teamId","workDate","timeZone",kind::text AS kind,"occurredAt","recordedAt" FROM "AttendancePunch""#,
        r#"ORDER BY "occurredAt",id"#,
        "pointages"
    ) {
        punches.push(TeamNowPunch {
            id: r.try_get("id")?,
            user_id: r.try_get("userId")?,
            team_id: r.try_get("teamId")?,
            work_date: r.try_get("workDate")?,
            time_zone: r.try_get("timeZone")?,
            kind: kind_from_str(r.try_get("kind")?)?,
            at: ms(&r, "occurredAt")?,
            recorded_at: ms(&r, "recordedAt")?,
        });
    }
    let mut corrections = vec![];
    for r in read!(
        r#"SELECT id,"userId","teamId","workDate","timeZone",status::text AS status,"createdAt","reviewedAt","proposedPunches" FROM "AttendanceCorrection""#,
        "AND status IN ('PENDING','APPROVED')",
        "corrections"
    ) {
        let user_id: String = r.try_get("userId")?;
        let status: String = r.try_get("status")?;
        if user_id == u.id && status == "PENDING" {
            continue;
        }
        corrections.push(TeamNowCorrection {
            id: r.try_get("id")?,
            user_id,
            team_id: r.try_get("teamId")?,
            work_date: r.try_get("workDate")?,
            time_zone: r.try_get("timeZone")?,
            status,
            created_at: ms(&r, "createdAt")?,
            reviewed_at: r.optional_civil::<NaiveDateTime>("reviewedAt")?.map(|t| t.and_utc().timestamp_millis()),
            proposed_punches: r.try_get("proposedPunches")?,
        });
    }
    let clock_enabled = flags["attendance"] && flags["attendance_web"];
    let state = map_domain(build_team_attendance_now(&TeamNowInput {
        team_id: team.id.clone(),
        now: now.timestamp_millis(),
        clock_enabled,
        fallback_time_zone: fallback.name().into(),
        policies,
        people,
        punches,
        corrections,
        shifts,
        published_dates,
        requests,
        managed_team_names: teams.iter().map(|t| (t.id.clone(), t.name.clone())).collect(),
    }))?;
    Ok(Board { team, teams, state, pending, clock_enabled })
}

#[derive(serde::Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Filters {
    team_id: Option<String>,
    query: String,
    #[serde(deserialize_with = "state_filter")]
    filter: Option<TeamNowState>,
    pending_limit: Option<usize>,
    pub review_from: Option<String>,
    pub review_to: Option<String>,
    pub review_type: Option<String>,
    pub review_page: Option<String>,
    pub review_query: Option<String>,
}
fn state_filter<'de, D: serde::Deserializer<'de>>(input: D) -> std::result::Result<Option<TeamNowState>, D::Error> {
    let value = <String as serde::Deserialize>::deserialize(input)?;
    if value.is_empty() {
        return Ok(None);
    }
    serde_json::from_value(Value::String(value)).map(Some).map_err(serde::de::Error::custom)
}
fn label(s: TeamNowState) -> &'static str {
    use TeamNowState::*;
    match s {
        Working => "En service",
        Break => "En pause",
        Out => "Sorti",
        Expected => "Attendu au planning",
        PlannedAbsence => "Absence prévue",
        Rest => "Repos au planning",
        Unpublished => "Prévu non publié",
        Disabled => "Pointage désactivé",
        Review => "À vérifier",
        OtherTeam => "Session dans une autre équipe",
    }
}
fn source(s: TeamNowSource) -> &'static str {
    use TeamNowSource::*;
    match s {
        Punches => "Pointages enregistrés",
        ApprovedCorrection => "Correction approuvée et pointages",
        PublishedPlanning => "Planning publié",
        ConfirmedLeave => "Absence confirmée dans Tempo",
        Configuration => "Paramètres de l’équipe",
        None => "Aucune source publiée",
    }
}
fn event(k: AttendanceKind) -> &'static str {
    match k {
        AttendanceKind::In => "Entrée",
        AttendanceKind::BreakStart => "Début de pause",
        AttendanceKind::BreakEnd => "Fin de pause",
        AttendanceKind::Out => "Sortie",
    }
}
fn time(t: i64, tz: &str, fmt: &str) -> String {
    let Some((instant, zone)) = DateTime::from_timestamp_millis(t).zip(tz.parse::<chrono_tz::Tz>().ok()) else {
        return "—".into();
    };
    instant.with_timezone(&zone).format(fmt).to_string()
}
fn row(team: &str, r: &TeamNowRow) -> Markup {
    let initials: String = r.name.split_whitespace().take(2).filter_map(|s| s.chars().next()).collect();
    html! {
        section data-state=(json!(r.state).as_str().unwrap_or_default()) data-name=(normalize_review_name(&r.name)) data-pending=(r.pending_corrections){
            div.now-person{
                span aria-hidden="true"{(initials)}
                div{h3{(&r.name)}
                    small{"Service du "(pages::date_fr(&r.work_date))}
                    small{(&r.time_zone)}
                }
            }
            div.now-state{
                strong{(label(r.state))}
                p{(&r.note)}
                small{"Source : "(source(r.source))}
                @if let Some(name)=&r.other_team_name{small{(name)}}
                @if let Some(e)=&r.last_event{small{(event(e.kind))" enregistrée le "(time(e.at,&r.time_zone,"%d/%m/%Y à %H:%M"))}}
            }
            div.now-planned{
                strong{(icons::icon("CalendarDays"))"Service prévu"}
                @if let Some(p)=&r.planned{
                    p{(time(p.starts_at,&p.time_zone,"%H:%M"))" – "(time(p.ends_at,&p.time_zone,"%H:%M"))}
                    small{"Début le "(pages::date_fr(&p.date))" · "(&p.time_zone)}
                }@else{
                    small{@if r.state==TeamNowState::Rest{"Aucun service attribué"}@else{"Aucun horaire publié affichable"}}
                }
                @if let Some(t)=r.worked_milliseconds{small{"Temps calculé · "(punches::duration(t))
                    @if matches!(r.state,TeamNowState::Working|TeamNowState::Break){" · provisoire"}
                }}
            }
            div.now-detail{
                a href=(punches::person_link(team,&r.work_date,&r.user_id)) aria-label={"Voir la journée de "(&r.name)}{"Voir la journée"}
                @for day in &r.correction_dates{a href=(punches::person_link(team,day,&r.user_id)){"Correction du "(pages::date_fr(day))}}
            }
        }
    }
}

fn board(b: &Board, f: &Filters, now: DateTime<Utc>, queue: Markup) -> Markup {
    let query = normalize_review_name(f.query.trim());
    let people = b.state.rows.iter().filter(|r| normalize_review_name(&r.name).contains(&query)).collect::<Vec<_>>();
    let count = |state| people.iter().filter(|r| r.state == state).count();
    let visible = people.iter().filter(|r| f.filter.is_none_or(|s| s == r.state)).count();
    let limit = f.pending_limit.unwrap_or(20).clamp(20, 5000);
    let status =
        |s: TeamNowState| serde_json::to_value(s).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
    let url = |filter: Option<TeamNowState>, limit: usize| {
        let mut s = format!(
            "/equipe-maintenant?teamId={}&query={}&pendingLimit={limit}",
            url_encode(&b.team.id),
            url_encode(&f.query)
        );
        if let Some(state) = filter {
            s.push_str(&format!("&filter={}", status(state)));
        }
        s
    };
    html! {
        h1{"Suivi d’équipe"}
        p{"Pointages constatés, services publiés et absences prévues, réunis pour suivre l’équipe."}
        div.now-links{
            a href=(format!("/pointage/bilan?teamId={}&vue=team",url_encode(&b.team.id))){"Bilan de la période"}
            @if !queue.0.is_empty(){a href="#pointages-a-examiner"{"Pointages à examiner"}}
            a href=(url(f.filter,limit)){(icons::icon("RefreshCw"))"Actualiser"}
        }
        form.team-switch method="get" action="/equipe-maintenant"{
            label{"Équipe" select name="teamId"{@for t in &b.teams{option value=(&t.id) selected[t.id==b.team.id]{(&t.name)}}}}
            button.secondary{"Afficher"}
        }
        p role="status"{"Situation lue le "(time(now.timestamp_millis(),&b.state.time_zone,"%d/%m/%Y %H:%M:%S"))" · "(&b.state.time_zone)}
        div.info-panel{
            @if b.clock_enabled{"Sans entrée enregistrée, la présence reste à confirmer. Chaque état ci-dessous indique sa source."}
            @else{"Le pointage est désactivé pour cette équipe. Les services publiés, les absences confirmées et les traces existantes restent visibles. Aucune entrée manquante n’est déduite du planning."}
        }
        div.now-counts{
            @let working=count(TeamNowState::Working);
            @let paused=count(TeamNowState::Break);
            section{h2{"Sessions ouvertes ici"(icons::icon("UsersRound"))}
                strong id="now-open"{(working+paused)}
                p id="now-present"{(working)" en service · "(paused)" en pause"}
            }
            section{h2{"Attendus sans entrée"(icons::icon("Clock3"))}
                strong id="now-expected"{(count(TeamNowState::Expected))}p{"Selon le planning publié"}
            }
            section{h2{(icons::icon("ClipboardCheck"))"Corrections en attente"}
                strong id="now-pending"{(people.iter().map(|r|r.pending_corrections).sum::<usize>())}
                p{"Personnes de la sélection"}
            }
        }
        form id="team-search" method="get" action="/equipe-maintenant"{
            input type="hidden" name="teamId" value=(b.team.id);
            label{"Rechercher une personne" input type="search" name="query" placeholder="Nom ou prénom" value=(&f.query) maxlength="128";}
            label{"État" select name="filter"{
                option value="" data-label="Tous les états" selected[f.filter.is_none()]{"Tous les états ("(people.len())")"}
                @for state in TEAM_NOW_STATES{
                    option value=(status(state)) data-label=(label(state)) selected[f.filter==Some(state)]{(label(state))" ("(count(state))")"}
                }
            }}
            button.secondary{"Filtrer"}
            @if f.filter.is_some()||!query.is_empty(){
                a href=(format!("/equipe-maintenant?teamId={}",url_encode(&b.team.id))){"Effacer les filtres"}
            }
        }
        p.now-results aria-live="polite"{
            span id="now-visible"{(visible)}" "
            span id="now-caption"{(if visible > 1 { "personnes affichées" } else { "personne affichée" })}
            " sur "(b.state.rows.len())" dans l’équipe. Les compteurs suivent la recherche ; le filtre d’état réduit la liste."
        }
        div id="team-people" role="region" aria-label="Situation des personnes"{
            p role="status" hidden[visible!=0]{
                @if b.state.rows.is_empty(){"Aucune personne rattachée à cette équipe pour la situation actuelle."}
                @else{"Aucune personne ne correspond à cette recherche et à cet état."}
            }
            @for r in &people{@if f.filter.is_none_or(|s|s==r.state){(row(&b.team.id,r))}}
        }
        (queue)
        section id="corrections"{
            h2{(icons::icon("ClipboardCheck"))"Corrections à traiter · équipes gérées"}
            p{(b.pending.len())" correction" @if b.pending.len()>1{"s"} " en attente, toutes dates et équipes autorisées confondues. Vos propres corrections sont confiées à un autre responsable."}
            @if b.pending.is_empty(){
                p.no-corrections{(icons::icon("CircleCheck"))"Aucune correction à traiter."}
            }@else{
                @for p in b.pending.iter().take(limit){
                    @let team=b.teams.iter().find(|t|t.id==p.team).map_or("",|t|t.name.as_str());
                    p{a href=(punches::person_link(&p.team,&p.date,&p.who)){(&p.name)" · "(team)" · "(pages::date_fr(&p.date))}}
                }
                @if b.pending.len()>limit{a href=(format!("{}#corrections",url(f.filter,limit+20))){"Afficher les corrections suivantes"}}
            }
        }
        p.meta{"Les absences proviennent des demandes confirmées ; aucun retard n’est déduit de la tolérance de durée. La situation est relue chaque minute lorsque cet onglet est visible, ainsi qu’à votre retour. Vous pouvez aussi utiliser Actualiser. Vos filtres sont conservés. Une session d’un autre jour est signalée à vérifier, sauf si elle correspond au service de nuit publié encore en cours."}
    }
}

pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    axum::extract::Query(f): axum::extract::Query<Filters>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let now = Utc::now();
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    sqlx::query("SET LOCAL statement_timeout='20s'").execute(&mut *tx).await?;
    let b = load(&mut tx, &u, f.team_id.as_deref(), now).await?;
    let queue = match timestatement::get_review_queue(&mut tx, &u, &b.team, &f, now).await {
        Ok(q) => clock_review::panel(&q, &time(q.as_of.timestamp_millis(), &q.time_zone, "%d/%m/%Y %H:%M")),
        Err(Problem(_, _, _, Some("feature_disabled"))) => html! {},
        Err(Problem(s, _, msg, _)) if s.is_client_error() => html! {section id="pointages-a-examiner"{
            h2{"Pointages à examiner"}p role="alert"{(msg)}
            a href=(format!("/equipe-maintenant?teamId={}#pointages-a-examiner",url_encode(&b.team.id))){"Revenir aux 30 derniers jours"}
        }},
        Err(e) => return Err(e),
    };
    tx.commit().await?;
    Ok(pages::layout("Suivi d’équipe", html! {div id="team-now"{(board(&b,&f,now,queue))}}, true))
}

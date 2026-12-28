//! Pilotage des quatorze prochaines journées civiles.
use super::*;
use crate::{
    agenda::Span,
    live::{PublishedPresence, index_published_presence},
    pilotage::*,
    presence::{CalendarPresenceState, PresenceHalf},
};
use axum::extract::Query;
use chrono::{Days, Utc};
use maud::{Markup, html};
use sqlx::PgConnection;
use std::collections::{HashMap, HashSet};
mod views;

const ACCESS: &[&str] = &[
    "request.approve.team",
    "request.approve.any",
    "balance.adjustment.approve.team",
    "request.record.team",
    "daily-message.manage.team",
    "daily-message.manage.all",
    "projection.view.team",
    "calendar.event.manage.team",
    "calendar.event.manage.all",
    "team.assign.self",
    "team.manage",
    "coverage.rule.manage.assigned",
];
pub(super) const GLOBAL: &[&str] = &[
    "team.manage",
    "request.approve.any",
    "daily-message.manage.all",
    "calendar.event.manage.all",
    "request.view.all",
];
pub(super) fn allowed(p: &HashSet<&str>) -> bool {
    ACCESS.iter().any(|k| p.contains(k))
}
#[derive(serde::Deserialize)]
pub(super) struct Filters {
    vue: Option<String>,
}
struct Board {
    teams: Vec<PilotageTeam>,
    users: Vec<(String, String)>,
    upcoming: bool,
    presence: PilotageWindow,
    skills: PilotageSkillWindow,
    operations: Option<(i64, i64, i64)>,
    unclaimed: i64,
}
async fn operations(tx: &mut PgConnection, u: &User, p: &HashSet<&str>) -> Result<Option<(i64, i64, i64)>> {
    if !p.contains("team.manage") && !p.contains("coverage.rule.manage.assigned") {
        return Ok(None);
    }
    Ok(sqlx::query_as(r#"WITH teams AS (SELECT t.id FROM "Team" t WHERE t."organizationId"=$1 AND t.active AND
          ($3 OR t."managerId"=$2 OR EXISTS(SELECT FROM "TeamRuleEditor" e WHERE e."teamId"=t.id AND e."userId"=$2)))
          SELECT (SELECT count(*) FROM "TeamPlanningDraft" d JOIN teams t ON t.id=d."teamId" WHERE d."organizationId"=$1 AND d.status='DRAFT'),
           (SELECT count(*) FROM "ShiftSwapRequest" s JOIN teams t ON t.id=s."teamId"
            JOIN "TeamShift" a ON a.id=s."offeredShiftId" AND a."organizationId"=$1 AND a."teamId"=t.id
            JOIN "TeamShift" b ON b.id=s."requestedShiftId" AND b."organizationId"=$1 AND b."teamId"=t.id
            WHERE s."organizationId"=$1 AND s.status='MANAGER_PENDING' AND $2 NOT IN (s."requesterId",s."recipientId") AND a.active AND b.active AND a."startsAt">now() AND b."startsAt">now()),
           (SELECT count(*) FROM "AttendanceCorrection" a JOIN teams t ON t.id=a."teamId" WHERE a."organizationId"=$1 AND a.status='PENDING' AND a."userId"<>$2)
          WHERE EXISTS(SELECT FROM teams)"#).bind(&u.org).bind(&u.id).bind(p.contains("team.manage")).fetch_optional(tx).await?)
}
struct Loaded {
    users: Vec<(String, String)>,
    members: Vec<PilotageMember>,
    skilled: Vec<PilotageSkillMember>,
    upcoming: bool,
}
async fn load_people(
    tx: &mut PgConnection,
    org: &str,
    ids: &[String],
    w: Span,
    critical: &HashMap<String, PilotageSkill>,
    exclude_changes: bool,
) -> Result<Loaded> {
    let people = impact::load_members(tx, org, ids, Some(&[]), w.start, w.end, None).await?;
    let users=sqlx::query_as::<_,(String,String)>(r#"SELECT id,coalesce("displayName","firstName"||' '||"lastName") FROM "User" WHERE "organizationId"=$1 AND id=ANY($2) ORDER BY "firstName","lastName",id"#)
            .bind(org).bind(people.iter().map(|m|&m.id).collect::<Vec<_>>()).fetch_all(&mut *tx).await?;
    let plan = grid::load_planning(tx, org, ids, w).await?;
    let mut shifts = HashMap::new();
    for shift in plan.shifts {
        shifts.entry(shift.user_id.clone()).or_insert_with(Vec::new).push(shift)
    }
    let mut members = vec![];
    let mut skilled = vec![];
    let mut upcoming = false;
    for mut m in people {
        if exclude_changes {
            m.requests.retain(|r| r.status != "CHANGES_REQUESTED");
        }
        upcoming |= !m.requests.is_empty();
        let memberships = m
            .memberships
            .into_iter()
            .filter(|a| ids.contains(&a.team_id))
            .map(|a| PilotageMembership { period: a.period, team_id: a.team_id })
            .collect::<Vec<_>>();
        let windows = plan
            .windows
            .iter()
            .filter(|a| {
                Some(&a.team_id) == m.primary_team_id.as_ref() || memberships.iter().any(|s| s.team_id == a.team_id)
            })
            .cloned()
            .collect();
        let published_planning = Some(index_published_presence(&PublishedPresence {
            windows,
            shifts: shifts.remove(&m.id).unwrap_or_default(),
            shift_index: None,
        }));
        let member = PilotageMember {
            id: m.id,
            primary_team_id: m.primary_team_id,
            memberships,
            schedule: m.schedule,
            requests: m.requests,
            holidays: m.holidays.iter().map(ToString::to_string).collect(),
            published_planning,
        };
        let skills = m
            .skill_ids
            .iter()
            .filter_map(|id| {
                let mut s = critical.get(id)?.clone();
                s.validity = m.skill_validity.as_ref().and_then(|v| v.get(id)).filter(|v| !v.is_null()).cloned();
                Some(s)
            })
            .collect::<Vec<_>>();
        if !critical.is_empty() {
            skilled.push(PilotageSkillMember { member: member.clone(), skills })
        }
        members.push(member);
    }
    Ok(Loaded { users, members, skilled, upcoming })
}
pub(super) async fn today(
    tx: &mut PgConnection,
    u: &User,
    date: chrono::NaiveDate,
    summary: bool,
) -> Result<(usize, Markup)> {
    let (_, ids) = prefs::team_scope(tx, u, date, date).await?;
    if ids.is_empty() {
        return Ok((0, html! {}));
    }
    let teams = sqlx::query_scalar::<_, Value>(
        r#"SELECT to_jsonb(t) FROM "Team" t WHERE "organizationId"=$1 AND id=ANY($2) AND active ORDER BY name,id"#,
    )
    .bind(&u.org)
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .map(serde_json::from_value::<PilotageTeam>)
    .collect::<std::result::Result<Vec<_>, _>>()
    .map_err(|_| Problem::internal())?;
    let data = load_people(tx, &u.org, &ids, Span { start: date, end: date }, &HashMap::new(), false).await?;
    let members = data.members.iter().map(|m| (&m.id, m)).collect::<HashMap<_, _>>();
    let d = date.to_string();
    let mut absent = HashSet::new();
    let mut tables = Vec::new();
    for team in &teams {
        let single = HashSet::from([team.id.clone()]);
        let mut rows = Vec::new();
        for (id, name) in &data.users {
            let Some(m) = members.get(id) else { continue };
            let half = |h| classify_pilotage_half(m, &single, &d, h);
            let am = half(PresenceHalf::Morning);
            if am == CalendarPresenceState::OutsideMembership {
                continue;
            }
            let pm = half(PresenceHalf::Afternoon);
            if [am, pm].contains(&CalendarPresenceState::Away) {
                absent.insert(id);
            }
            if !summary {
                rows.push((name, am, pm))
            }
        }
        if summary {
            continue;
        }
        let coverage = |half| {
            summarize_pilotage_team_half(&SummarizePilotageTeamHalfInput {
                team,
                members: &data.members,
                date: &d,
                half,
            })
        };
        let threshold = match team.coverage_threshold_type {
            PilotageThresholdType::Absolute => (team.minimum_available, ""),
            PilotageThresholdType::Percent => (team.minimum_available_percent, " %"),
        };
        tables.push(html! {
            div.activity-team{
                div.activity-label{
                    h3{(team.name)}
                    @if team.coverage_mode!=PilotageCoverageMode::Off && threshold.0>0.0{
                        span{"seuil "(threshold.0)(threshold.1)}
                    }
                    span{(rows.len())}
                }
                (views::today_half("Matin",&coverage(PresenceHalf::Morning),rows.iter().map(|(name,state,_)|(name.as_str(),*state))))
                (views::today_half("Après-midi",&coverage(PresenceHalf::Afternoon),rows.iter().map(|(name,_,state)|(name.as_str(),*state))))
            }
        });
    }
    Ok((
        absent.len(),
        html! {@if !tables.is_empty(){
            div.activity-intro{
                div{
                    h2{"L’équipe aujourd’hui, par activité"}
                    p{"Présences et absences, du matin à l’après-midi. Les motifs restent privés."}
                }
                a href={"/calendrier?mois="(date.format("%Y-%m"))"&affichage=compact&periode=semaine&jour="(d)}{"Ouvrir le calendrier"(icons::icon("ArrowRight"))}
            }
            div.activity-teams{@for table in tables{(table)}}
        }},
    ))
}

impl Board {
    async fn load(tx: &mut PgConnection, u: &User, p: &HashSet<&str>, w: Span, global: bool) -> Result<Self> {
        let org = &u.org;
        let team_rows=sqlx::query_scalar::<_,Value>(r#"SELECT to_jsonb(t) FROM "Team" t WHERE t."organizationId"=$1 AND t.active AND
        ($3 OR t."managerId"=$2 OR EXISTS(SELECT FROM "TeamRuleEditor" e WHERE e."teamId"=t.id AND e."userId"=$2)) ORDER BY name,id"#)
        .bind(org).bind(&u.id).bind(global).fetch_all(&mut *tx).await?;
        let teams = team_rows
            .into_iter()
            .map(serde_json::from_value::<PilotageTeam>)
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|_| Problem::internal())?;
        let ids = teams.iter().map(|t| t.id.clone()).collect::<Vec<_>>();
        let features = store::features_by_team(tx, org, &ids).await?;
        let watch = ids
            .iter()
            .filter(|id| features.get(*id).is_some_and(|s| s.enabled["skills_watch"]))
            .cloned()
            .collect::<Vec<_>>();
        let mut critical = HashMap::new();
        if !watch.is_empty() {
            for row in sqlx::query_scalar::<_,Value>(r#"SELECT to_jsonb(s) FROM "Skill" s WHERE s."organizationId"=$1 AND s.active AND s.criticality=3 AND s.mode<>'OFF' AND s."minimumAvailable">0"#).bind(org).fetch_all(&mut *tx).await?{
                let skill:PilotageSkill=serde_json::from_value(row).map_err(|_|Problem::internal())?;
                critical.insert(skill.id.clone(),skill);
            }
        }
        let Loaded { users, members, skilled, upcoming } = load_people(tx, org, &ids, w, &critical, true).await?;
        let start = &w.start.to_string();
        let end = &w.end.to_string();
        let presence =
            compute_pilotage_window(&ComputePilotageWindowInput { teams: &teams, members: &members, start, end });
        let skills = compute_pilotage_skill_window(&ComputePilotageSkillWindowInput {
            team_ids: &watch,
            members: &skilled,
            start,
            end,
        });
        let operations = operations(tx, u, p).await?;
        let unclaimed = sqlx::query_scalar(
            r#"SELECT count(*) FROM "Team" WHERE "organizationId"=$1 AND active AND "managerId" IS NULL"#,
        )
        .bind(org)
        .fetch_one(tx)
        .await?;
        Ok(Self { teams, users, upcoming, presence, skills, operations, unclaimed })
    }
}
pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Filters>,
) -> Result<Response> {
    let u = User::require(u)?;
    let c = &app.config;
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let p = acl::effective(&mut tx, &u).await?;
    if !allowed(&p) {
        return Err(Problem::denied("Vous ne pouvez pas accéder au pilotage."));
    }
    let global = GLOBAL.iter().any(|k| p.contains(k));
    let start = Utc::now().with_timezone(&u.zone).date_naive();
    let w = Span { start, end: start.checked_add_days(Days::new(13)).ok_or_else(Problem::internal)? };
    let board = Board::load(&mut tx, &u, &p, w, global).await?;
    tx.commit().await?;
    let inbox = validations::inbox(c, &u, Default::default()).await?;
    let ids = board.teams.iter().map(|t| t.id.clone()).collect::<Vec<_>>();
    let daily = banner::scoped(c, &u, Some(&ids)).await?;
    let tab = match q.vue.as_deref() {
        Some(s @ ("decisions" | "presences" | "absences" | "gerer")) => s,
        _ if inbox.total > 0 => "decisions",
        _ if board.upcoming => "absences",
        _ => "presences",
    };
    Ok(pages::layout("Pilotage", views::body(&board, &p, global, tab, start, inbox, daily), true))
}

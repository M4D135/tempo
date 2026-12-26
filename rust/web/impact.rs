//! Comparaison des effectifs publiés avant et après ajout d’une absence.
use super::*;
use crate::{
    coverage::{AlertLevel, CoverageAlert},
    planning::{PlanningMember, PlanningShift, planning_shift_absence},
    planning_settings::{PlanningCoverageMode, TeamPlanningRevision, parse_planned_breaks, planning_settings_at},
    presence::PresenceRequest,
    simulation::{SimulateTeamPlanningInput, simulate_team_planning},
    working_time::working_time_context_days,
};
use chrono::{Days, NaiveDate};
use indexmap::IndexMap;
use sqlx::PgConnection;
use std::collections::BTreeSet;

fn problem(e: crate::DomainError) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, e.code, e.message)
}

pub(super) async fn shifts(
    tx: &mut PgConnection,
    org: &str,
    users: Option<&[String]>,
    team: Option<&str>,
    from: NaiveDate,
    to: NaiveDate,
) -> Result<Vec<PlanningShift>> {
    let rows=sqlx::query_scalar::<_,Value>(r#"SELECT to_jsonb(s) || jsonb_build_object(
      'startsAt',(extract(epoch FROM s."startsAt")*1000)::bigint,'endsAt',(extract(epoch FROM s."endsAt")*1000)::bigint)
      FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=s."organizationId" AND d."teamId"=s."teamId"
      JOIN "User" u ON u.id=s."userId" AND u."organizationId"=s."organizationId"
      JOIN "Team" t ON t.id=s."teamId" AND t."organizationId"=s."organizationId"
      WHERE s."organizationId"=$1 AND s.active AND d.status='PUBLISHED' AND s.date BETWEEN $2 AND $3
        AND ($4::text[] IS NULL OR s."userId"=ANY($4)) AND ($5::text IS NULL OR s."teamId"=$5) ORDER BY s.date,s.id"#)
      .bind(org).bind(from.to_string()).bind(to.to_string()).bind(users).bind(team).fetch_all(tx).await?;
    rows.into_iter()
        .map(|mut row| {
            let breaks = parse_planned_breaks(&row["plannedBreaks"]).map_err(problem)?;
            row["plannedBreaks"] = json!(breaks);
            let ids =
                row["requiredSkillIds"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>();
            row["requiredSkillIds"] = json!(ids);
            serde_json::from_value(row).map_err(|_| Problem::internal())
        })
        .collect()
}

// Chargement groupé des données utiles aux simulations, sans texte de demande ni identité civile.
pub(super) async fn members(
    tx: &mut PgConnection,
    org: &str,
    teams: &[String],
    requester: Option<&str>,
    from: NaiveDate,
    to: NaiveDate,
    exclude: Option<&str>,
) -> Result<Vec<PlanningMember>> {
    load_members(tx, org, teams, requester.as_ref().map(std::slice::from_ref), from, to, exclude).await
}

pub(super) async fn load_members(
    tx: &mut PgConnection,
    org: &str,
    teams: &[String],
    requested: Option<&[&str]>,
    from: NaiveDate,
    to: NaiveDate,
    exclude: Option<&str>,
) -> Result<Vec<PlanningMember>> {
    let rows=sqlx::query_scalar::<_,Value>(r#"SELECT jsonb_build_object(
      'id',u.id,'primaryTeamId',p.id,
      'memberships',COALESCE((SELECT jsonb_agg(jsonb_build_object('teamId',m."teamId",'startDate',m."startDate"::date,
       'endDate',m."endDate"::date) ORDER BY m.id) FROM "TeamMembership" m JOIN "Team" t ON m."teamId"=t.id AND t."organizationId"=$1
       WHERE m."userId"=u.id),'[]'),
      'schedule',(SELECT jsonb_agg(to_jsonb(d) ORDER BY d.weekday) FROM "WorkSchedule" w
       JOIN "WorkScheduleDay" d ON d."workScheduleId"=w.id WHERE w.id=u."workScheduleId" AND w."organizationId"=$1),
      'holidays',ARRAY(SELECT h.date FROM "Site" s JOIN "HolidayCalendar" c ON c.id=s."holidayCalendarId"
       AND c."organizationId"=$1 JOIN "Holiday" h ON h."holidayCalendarId"=c.id WHERE s.id=u."siteId" AND s."organizationId"=$1
       AND h.date BETWEEN $3 AND $4),
      'requests',COALESCE((SELECT jsonb_agg(jsonb_build_object('startDate',r."startDate",'endDate',r."endDate",
       'startPart',r."startPart",'endPart',r."endPart",'status',r.status) ORDER BY r.id) FROM "LeaveRequest" r
       JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1 WHERE r."organizationId"=$1 AND r."userId"=u.id
       AND r."startDate"<=$4 AND r."endDate">=$3 AND r.id IS DISTINCT FROM $5::text
       AND r.status IN ('APPROVED','PENDING','CHANGES_REQUESTED','CANCELLATION_PENDING','SHORTEN_PENDING')),'[]'),
      'skillIds',ARRAY(SELECT s.id FROM "UserSkill" k JOIN "Skill" s ON k."skillId"=s.id WHERE k."userId"=u.id AND s.active AND s."organizationId"=$1),
      'skillValidity',(SELECT jsonb_object_agg(s.id,k.validity) FROM "UserSkill" k JOIN "Skill" s ON k."skillId"=s.id
       WHERE k."userId"=u.id AND s.active AND s."organizationId"=$1))
      FROM "User" u
      LEFT JOIN "Team" p ON p.id=u."primaryTeamId" AND p."organizationId"=$1
      WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND (u.id=ANY($6) OR p.id=ANY($2) OR EXISTS(
       SELECT FROM "TeamMembership" m JOIN "Team" t ON t.id=m."teamId" AND t."organizationId"=$1
       WHERE m."userId"=u.id AND m."teamId"=ANY($2) AND ($6::text[] IS NULL OR
       ((m."startDate" IS NULL OR m."startDate"::date <= $4::text::date) AND (m."endDate" IS NULL OR m."endDate"::date >= $3::text::date))))) ORDER BY u.id"#)
      .bind(org).bind(teams).bind(from.to_string()).bind(to.to_string()).bind(exclude).bind(requested).fetch_all(tx).await?;
    rows.into_iter().map(|v| serde_json::from_value(v).map_err(|_| Problem::internal())).collect()
}

pub(super) async fn published(
    tx: &mut PgConnection,
    org: &str,
    user_id: &str,
    period: crate::duration::Period,
    exclude: Option<&str>,
) -> Result<Vec<CoverageAlert>> {
    period.validate().map_err(problem)?;
    if !sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL)"#)
       .bind(user_id).bind(org).fetch_one(&mut *tx).await?{return Err(Problem::rule(StatusCode::NOT_FOUND,"not_found","Collaborateur introuvable."))}
    let proposal = PresenceRequest {
        start_date: period.start_date.to_string(),
        end_date: period.end_date.to_string(),
        start_part: period.start_part,
        end_part: period.end_part,
        status: "PENDING".into(),
    };
    let first = period.start_date.pred_opt().ok_or_else(Problem::internal)?;
    let mut affected: IndexMap<String, IndexMap<NaiveDate, BTreeSet<(String, String)>>> = IndexMap::new();
    for shift in shifts(tx, org, Some(&[user_id.to_owned()]), None, first, period.end_date).await? {
        if planning_shift_absence(&shift, std::slice::from_ref(&proposal)).map_err(problem)?.is_some() {
            affected
                .entry(shift.team_id)
                .or_default()
                .entry(shift.date)
                .or_default()
                .insert((shift.slot_code, shift.position_code));
        }
    }
    let mut alerts = Vec::new();
    let margin = Days::new(working_time_context_days(&[]) as u64);
    for (team_id, dates) in affected {
        for (date, keys) in dates {
            let Some(snapshot) = sqlx::query_scalar::<_, Value>(
                r#"SELECT "settingsSnapshot" FROM "TeamPlanningDraft"
              WHERE "organizationId"=$1 AND "teamId"=$2 AND status='PUBLISHED' AND $3 BETWEEN "startDate" AND "endDate"
              ORDER BY "publishedAt" DESC,id DESC LIMIT 1"#,
            )
            .bind(org)
            .bind(&team_id)
            .bind(date.to_string())
            .fetch_optional(&mut *tx)
            .await?
            else {
                continue;
            };
            let revisions: Vec<TeamPlanningRevision> =
                serde_json::from_value(snapshot["revisions"].clone()).map_err(|_| Problem::internal())?;
            let settings = planning_settings_at(&revisions, date).map_err(problem)?;
            let start = date.checked_sub_days(margin).ok_or_else(Problem::internal)?;
            let end = date.checked_add_days(margin).ok_or_else(Problem::internal)?;
            let people = members(tx, org, std::slice::from_ref(&team_id), None, start, end, exclude).await?;
            let ids = people.iter().map(|p| p.id.clone()).collect::<Vec<_>>();
            let mut neighbouring = shifts(tx, org, Some(&ids), None, start, end).await?;
            neighbouring.retain(|s| s.team_id != team_id || s.date != date);
            let mut input = SimulateTeamPlanningInput {
                team_id: team_id.clone(),
                start: date,
                end: date,
                settings: settings.clone(),
                revisions: None,
                coverage_dates: None,
                as_of: None,
                shifts: shifts(tx, org, None, Some(&team_id), date, date).await?,
                members: people,
                neighbouring_shifts: Some(neighbouring),
                change_notice: None,
            };
            let before = simulate_team_planning(&input).map_err(problem)?;
            if let Some(person) = input.members.iter_mut().find(|p| p.id == user_id) {
                person.requests.push(proposal.clone())
            }
            let after = simulate_team_planning(&input).map_err(problem)?;
            for coverage in &after.coverage {
                if !keys.contains(&(coverage.slot_code.clone(), coverage.position_code.clone())) || !coverage.below {
                    continue;
                }
                let Some(previous) = before.coverage.iter().find(|row| {
                    row.slot_code == coverage.slot_code
                        && row.position_code == coverage.position_code
                        && row.coverage_id == coverage.coverage_id
                }) else {
                    continue;
                };
                if coverage.available >= previous.available {
                    continue;
                }
                let Some(position) = settings.positions.iter().find(|p| p.code == coverage.position_code) else {
                    continue;
                };
                let Some(slot) = settings.slots.iter().find(|s| s.code == coverage.slot_code) else {
                    continue;
                };
                alerts.push(CoverageAlert { level: if settings.coverage_mode == PlanningCoverageMode::Block { AlertLevel::Block } else { AlertLevel::Warn }, code: "planning_position".to_string(), message: format!("Planning publié du {date} · {}, {} : cette absence laisse {} personne{} disponible{} pour {} requise{}.", position.label, slot.label, coverage.available, if coverage.available > 1 { "s" } else { "" }, if coverage.available > 1 { "s" } else { "" }, coverage.required, if coverage.required > 1 { "s" } else { "" }) });
            }
        }
    }
    Ok(alerts)
}

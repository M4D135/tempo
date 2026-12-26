//! Seuils par équipe, puis compétences et périodes communes sur l’union des personnes.
use super::*;
use crate::{
    coverage::*,
    duration::{Period, default_schedule},
    live::{PublishedPresence, PublishedShift, PublishedWindow, index_published_presence, published_scheduled_half},
    planning::PlanningMember,
    presence::PresenceHalf,
};
use chrono::NaiveDate;
use sqlx::PgConnection;
use std::collections::{BTreeMap, HashSet};

pub(super) async fn load_published_presence(
    tx: &mut PgConnection,
    org: &str,
    team_ids: &[String],
    start: NaiveDate,
    end: NaiveDate,
) -> Result<PublishedPresence> {
    let mut planning = PublishedPresence { shift_index: None, windows: Vec::new(), shifts: Vec::new() };
    if team_ids.is_empty() {
        return Ok(planning);
    }
    for (team_id,start_date,end_date) in sqlx::query_as::<_,(String,String,String)>(r#"SELECT d."teamId",d."startDate",d."endDate"
      FROM "TeamPlanningDraft" d JOIN "Team" t ON t.id=d."teamId" AND t."organizationId"=$1 AND t.active
      WHERE d."organizationId"=$1 AND d."teamId"=ANY($2) AND d.status='PUBLISHED' AND d."startDate"<=$4 AND d."endDate">=$3"#)
      .bind(org).bind(team_ids).bind(start.to_string()).bind(end.to_string()).fetch_all(&mut *tx).await?{
        planning.windows.push(PublishedWindow{team_id,start_date,end_date});
    }
    for (team_id,user_id,date,start_minute,end_minute,end_day_offset) in sqlx::query_as::<_,(String,String,String,i64,i64,i64)>(
      r#"SELECT s."teamId",s."userId",s.date,s."startMinute"::int8,s."endMinute"::int8,s."endDayOffset"::int8
      FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=$1 AND d."teamId"=s."teamId"
      JOIN "Team" t ON t.id=s."teamId" AND t."organizationId"=$1 AND t.active
      JOIN "User" u ON u.id=s."userId" AND u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL
      WHERE s."organizationId"=$1 AND s."teamId"=ANY($2) AND s.active AND d.status='PUBLISHED' AND s.date BETWEEN $3 AND $4"#)
      .bind(org).bind(team_ids).bind(start.pred_opt().ok_or_else(Problem::internal)?.to_string()).bind(end.to_string()).fetch_all(tx).await?{
        planning.shifts.push(PublishedShift{team_id,user_id,date,start_minute,end_minute,end_day_offset});
    }
    Ok(index_published_presence(&planning))
}

fn decode<T: serde::de::DeserializeOwned>(v: Value) -> Result<T> {
    serde_json::from_value(v).map_err(|_| Problem::internal())
}
struct Scope<'a> {
    teams: &'a [String],
    planning: &'a PublishedPresence,
    period: Period,
    names: BTreeMap<String, String>,
}

impl Scope<'_> {
    fn person(&self, m: &PlanningMember, team: Option<&String>) -> Result<Option<CoverageMember>> {
        let mut secondary = None;
        if let Some(id) = team
            && m.primary_team_id.as_ref() != Some(id)
        {
            let Some(link) = m.memberships.iter().find(|l| {
                &l.team_id == id
                    && l.period.start_date.is_none_or(|d| d <= self.period.end_date)
                    && l.period.end_date.is_none_or(|d| d >= self.period.start_date)
            }) else {
                return Ok(None);
            };
            secondary = Some(&link.period)
        }
        let mut planned = BTreeMap::new();
        for date in self.period.start_date.iter_days().take_while(|d| *d <= self.period.end_date) {
            let scope: HashSet<String> = self
                .teams
                .iter()
                .filter(|&id| {
                    team.is_none_or(|t| t == id)
                        && (m.primary_team_id.as_ref() == Some(id)
                            || m.memberships.iter().any(|l| {
                                &l.team_id == id
                                    && l.period.start_date.is_none_or(|d| d <= date)
                                    && l.period.end_date.is_none_or(|d| d >= date)
                            }))
                })
                .cloned()
                .collect();
            let day = date.to_string();
            let scheduled = |half| {
                if !self.teams.is_empty() && scope.is_empty() {
                    Some(false)
                } else {
                    published_scheduled_half(Some(self.planning), &scope, &m.id, &day, half)
                }
            };
            let halves = PlannedHalfDay {
                morning: scheduled(PresenceHalf::Morning),
                afternoon: scheduled(PresenceHalf::Afternoon),
            };
            planned.insert(day, halves);
        }
        let absences = m
            .requests
            .iter()
            .filter(|r| r.status != "CHANGES_REQUESTED")
            .map(|r| decode::<MemberAbsence>(json!(r)))
            .collect::<Result<_>>()?;
        Ok(Some(CoverageMember {
            id: m.id.clone(),
            display_name: self.names.get(&m.id).ok_or_else(Problem::internal)?.clone(),
            schedule: m.schedule.clone().filter(|s| !s.is_empty()).unwrap_or_else(default_schedule),
            holidays: Some(m.holidays.iter().map(ToString::to_string).collect()),
            absences,
            planned_halves: Some(planned),
            active_from: secondary.and_then(|m| m.start_date).map(|d| d.to_string()),
            active_until: secondary.and_then(|m| m.end_date).map(|d| d.to_string()),
        }))
    }
}

pub(super) async fn simulate(
    tx: &mut PgConnection,
    org: &str,
    user_id: &str,
    period: Period,
    exclude: Option<&str>,
) -> Result<CoverageResult> {
    period.validate().map_err(|e| Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message))?;
    let (start, end) = (period.start_date, period.end_date);
    let bounds = (start.to_string(), end.to_string());
    let teams=sqlx::query_as::<_,(String,Value)>(r#"SELECT t.id,jsonb_build_object('name',t.name,'minimumAvailable',t."minimumAvailable",
     'thresholdType',t."coverageThresholdType",'minimumAvailablePercent',t."minimumAvailablePercent",'mode',t."coverageMode")
     FROM "Team" t JOIN "User" u ON u."organizationId"=$1 AND u.id=$2
     WHERE t."organizationId"=$1 AND t.active AND (t.id=u."primaryTeamId" OR EXISTS(SELECT FROM "TeamMembership" m
      WHERE m."userId"=u.id AND m."teamId"=t.id AND (m."startDate" IS NULL OR m."startDate"::date<=$4::text::date)
      AND (m."endDate" IS NULL OR m."endDate"::date>=$3::text::date))) ORDER BY t.name,t.id"#)
      .bind(org).bind(user_id).bind(&bounds.0).bind(&bounds.1).fetch_all(&mut *tx).await?;
    let team_ids: Vec<String> = teams.iter().map(|(id, _)| id.clone()).collect();
    let members = impact::members(tx, org, &team_ids, Some(user_id), start, end, exclude).await?;
    let member_ids: Vec<String> = members.iter().map(|m| m.id.clone()).collect();
    let names = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,coalesce("displayName","firstName"||' '||"lastName") FROM "User"
      WHERE "organizationId"=$1 AND id=ANY($2)"#,
    )
    .bind(org)
    .bind(&member_ids)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .collect();
    let mut skills = Vec::new();
    for (id, name, minimum_available, mode, requester_validity) in
        sqlx::query_as::<_, (String, String, i32, String, Option<Value>)>(
            r#"SELECT s.id,s.name,s."minimumAvailable",s.mode::text,k.validity FROM "UserSkill" k
        JOIN "Skill" s ON k."skillId"=s.id AND s.active AND s.mode<>'OFF' AND s."organizationId"=$1
        JOIN "User" u ON u.id=k."userId" AND u."organizationId"=$1 WHERE u.id=$2 ORDER BY s.id"#,
        )
        .bind(org)
        .bind(user_id)
        .fetch_all(&mut *tx)
        .await?
    {
        let holders: BTreeMap<_, _> =
            members.iter().filter_map(|m| Some((m.id.clone(), m.skill_validity.as_ref()?.get(&id)?.clone()))).collect();
        skills.push(CoverageSkill {
            name,
            minimum_available: minimum_available.into(),
            mode: decode(Value::String(mode))?,
            requester_validity,
            holder_ids: holders.keys().cloned().collect(),
            holder_validity: Some(holders),
        });
    }
    let mut sensitive = Vec::new();
    for (rule,ids,global) in sqlx::query_as::<_,(Value,Vec<String>,bool)>(r#"SELECT to_jsonb(p),ARRAY(SELECT t.id FROM "SensitivePeriodTeam" a
      JOIN "Team" t ON t.id=a."teamId" AND t."organizationId"=$1 WHERE a."sensitivePeriodId"=p.id),
      NOT EXISTS(SELECT FROM "SensitivePeriodTeam" b WHERE b."sensitivePeriodId"=p.id)
      FROM "SensitivePeriod" p WHERE p."organizationId"=$1 AND p.active AND p."startDate"<=$3 AND p."endDate">=$2 ORDER BY p.id"#)
      .bind(org).bind(&bounds.0).bind(&bounds.1).fetch_all(&mut *tx).await?{
        sensitive.push((decode::<SensitivePeriod>(rule)?,ids,global));
    }
    let planning = load_published_presence(tx, org, &team_ids, start, end).await?;
    let scope = Scope { teams: &team_ids, planning: &planning, period, names };
    let run = |id: Option<&String>, team: Option<CoverageTeam>, skills| -> Result<CoverageResult> {
        let members = members.iter().filter_map(|m| scope.person(m, id).transpose()).collect::<Result<_>>()?;
        let sensitive_periods = sensitive
            .iter()
            .filter(|(_, ids, global)| id.map_or(*global, |id| ids.contains(id)))
            .map(|(r, _, _)| r.clone())
            .collect();
        simulate_coverage(CoverageInput {
            start_date: bounds.0.clone(),
            end_date: bounds.1.clone(),
            requester_id: user_id.to_string(),
            requester_start_part: Some(period.start_part),
            requester_end_part: Some(period.end_part),
            members,
            team,
            skills,
            sensitive_periods,
        })
        .map_err(|e| Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, e.code, e.message))
    };
    let mut results = Vec::new();
    for (id, t) in teams {
        results.push(run(Some(&id), Some(decode(t)?), vec![])?)
    }
    results.push(run(None, None, skills)?);
    let mut result = merge_coverage_results(results);
    let extra = impact::published(tx, org, user_id, period, exclude).await?;
    if !extra.is_empty() {
        result.alerts.retain(|a| a.code != "coverage_ok");
        result.blocked |= extra.iter().any(|a| a.level == AlertLevel::Block);
        result.alerts.extend(extra)
    }
    Ok(result)
}

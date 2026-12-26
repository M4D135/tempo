use super::*;
use crate::{
    planning_settings::{PlanningBreak, parse_planned_breaks},
    working_time::working_time_context_days,
};
use chrono::{DateTime, Days, SecondsFormat};
use sha2::{Digest, Sha256};
pub(super) fn digest(value: &impl Serialize) -> Result<String> {
    let bytes = serde_json::to_vec(value).map_err(|_| Problem::internal())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
pub(super) async fn readonly(pool: &sqlx::PgPool) -> Result<sqlx::Transaction<'static, sqlx::Postgres>> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    Ok(tx)
}
#[derive(Serialize, Deserialize, Clone)]
pub(super) struct Stored {
    pub version: i32,
    #[serde(flatten)]
    pub shift: Shift,
}
/// L’ordre des propriétés et les instants UTC en millisecondes font partie
/// du format historique des brouillons repris depuis un planning publié.
pub(super) fn published_fingerprint(rows: &[Stored]) -> Result<String> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SourceRow<'a> {
        id: &'a str,
        version: i32,
        user_id: &'a str,
        date: NaiveDate,
        slot_code: &'a str,
        position_code: &'a str,
        start_minute: i32,
        end_minute: i32,
        end_day_offset: i32,
        break_minutes: i32,
        #[serde(skip_serializing_if = "Option::is_none")]
        planned_breaks: Option<&'a Vec<PlanningBreak>>,
        starts_at: String,
        ends_at: String,
        time_zone: &'a str,
        required_skill_ids: &'a Vec<String>,
    }
    let iso = |t| {
        DateTime::from_timestamp_millis(t)
            .map(|d| d.to_rfc3339_opts(SecondsFormat::Millis, true))
            .ok_or_else(Problem::internal)
    };
    let mut list = Vec::new();
    for row in rows {
        let s = &row.shift;
        list.push(SourceRow {
            id: &s.id,
            version: row.version,
            user_id: &s.user_id,
            date: s.date,
            slot_code: &s.slot_code,
            position_code: &s.position_code,
            start_minute: s.start_minute,
            end_minute: s.end_minute,
            end_day_offset: s.end_day_offset,
            break_minutes: s.break_minutes,
            planned_breaks: s.planned_breaks.as_ref().filter(|v| !v.is_empty()),
            starts_at: iso(s.starts_at)?,
            ends_at: iso(s.ends_at)?,
            time_zone: &s.time_zone,
            required_skill_ids: &s.required_skill_ids,
        })
    }
    list.sort_unstable_by_key(|s| s.id);
    digest(&list)
}
pub(super) async fn shifts(
    tx: &mut PgConnection,
    org: &str,
    team: &str,
    start: NaiveDate,
    end: NaiveDate,
    draft: Option<&str>,
) -> Result<Vec<Stored>> {
    let rows=sqlx::query_scalar::<_,Value>(r#"SELECT to_jsonb(s) || jsonb_build_object(
        'startsAt',(extract(epoch FROM s."startsAt")*1000)::bigint,'endsAt',(extract(epoch FROM s."endsAt")*1000)::bigint)
        FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=s."organizationId" AND d."teamId"=s."teamId"
        JOIN "User" u ON u.id=s."userId" AND u."organizationId"=s."organizationId"
        WHERE s."organizationId"=$1 AND s."teamId"=$2 AND s.date BETWEEN $3 AND $4
        AND (($5::text IS NULL AND s.active AND d.status='PUBLISHED') OR (s."draftId"=$5 AND NOT s.active)) ORDER BY s.id LIMIT 12001"#)
        .bind(org).bind(team).bind(start.to_string()).bind(end.to_string()).bind(draft).fetch_all(tx).await?;
    if rows.len() > 12000 {
        return Err(large());
    }
    rows.into_iter()
        .map(|mut row| {
            let breaks = parse_planned_breaks(&row["plannedBreaks"]).map_err(domain)?;
            row["plannedBreaks"] = json!(breaks);
            serde_json::from_value(row).map_err(|_| Problem::internal())
        })
        .collect()
}
pub(super) async fn published_dates(
    tx: &mut PgConnection,
    org: &str,
    team: &str,
    start: NaiveDate,
    end: NaiveDate,
) -> Result<BTreeSet<NaiveDate>> {
    let rows=sqlx::query_as::<_,(String,String)>(r#"SELECT "startDate","endDate" FROM "TeamPlanningDraft" WHERE "organizationId"=$1 AND "teamId"=$2 AND status='PUBLISHED' AND "startDate"<=$4 AND "endDate">=$3"#)
        .bind(org).bind(team).bind(start.to_string()).bind(end.to_string()).fetch_all(tx).await?;
    let mut dates = BTreeSet::new();
    for (a, b) in rows {
        let from = civil(&a)?.max(start);
        let to = civil(&b)?.min(end);
        dates.extend(from.iter_days().take_while(|d| d <= &to));
    }
    Ok(dates)
}
#[derive(Serialize)]
pub(super) struct TeamData {
    pub members: Vec<Member>,
    pub assignments: Vec<db::RowAssignment>,
    // Les versions servent aussi à invalider une simulation après une
    // correction de demande qui ne change pas encore ses dates.
    requests: Vec<(String, i32)>,
}
pub(super) fn bounds(start: NaiveDate, end: NaiveDate, revs: &[Revision]) -> Result<(NaiveDate, NaiveDate)> {
    let limits = revs.iter().map(|r| r.settings.working_time.clone()).collect::<Vec<_>>();
    let margin = Days::new(working_time_context_days(&limits) as u64);
    Ok((
        start.checked_sub_days(margin).ok_or_else(Problem::internal)?,
        end.checked_add_days(margin).ok_or_else(Problem::internal)?,
    ))
}
pub(super) async fn team_data(
    tx: &mut PgConnection,
    org: &str,
    team: &str,
    start: NaiveDate,
    end: NaiveDate,
    revs: &[Revision],
) -> Result<TeamData> {
    let (a, b) = bounds(start, end, revs)?;
    let mut members = impact::members(tx, org, &[team.to_owned()], None, a, b, None).await?;
    for m in &mut members {
        m.skill_ids.sort()
    }
    let users = members.iter().map(|m| m.id.as_str()).collect::<Vec<_>>();
    let requests=sqlx::query_as::<_,(String,i32)>(r#"SELECT id,version FROM "LeaveRequest" WHERE "organizationId"=$1 AND "userId"=ANY($2) AND "startDate"<=$4 AND "endDate">=$3 AND status IN ('APPROVED','PENDING','CHANGES_REQUESTED','CANCELLATION_PENDING','SHORTEN_PENDING') ORDER BY id"#)
        .bind(org).bind(&users).bind(a.to_string()).bind(b.to_string()).fetch_all(&mut *tx).await?;
    Ok(TeamData { members, assignments: db::assignments(tx, org, team, Some(start), Some(end)).await?, requests })
}
#[derive(Serialize)]
pub(super) struct Inputs {
    pub draft: Draft,
    config: Vec<Revision>,
    pub team: TeamData,
    pub rows: Vec<Stored>,
    pub previous: Vec<Stored>,
    pub neighbours: Vec<Shift>,
    pub published: BTreeSet<NaiveDate>,
}
impl Inputs {
    pub async fn load(tx: &mut PgConnection, u: &User, d: Draft) -> Result<Self> {
        let id = &d.team_id;
        let (start, end) = (d.start_date, d.end_date);
        let config = db::revisions(tx, &u.org, id).await?;
        let revs = &d.settings_snapshot.revisions;
        if db::head(&config) != d.config_version && planning_settings_differ_on(revs, &config, start, end) {
            return Err(config_changed());
        }
        let team = team_data(tx, &u.org, id, start, end, revs).await?;
        let users = team.members.iter().map(|p| p.id.clone()).collect::<Vec<_>>();
        let (a, b) = bounds(start, end, revs)?;
        let mut neighbours = impact::shifts(tx, &u.org, Some(&users), None, a, b).await?;
        neighbours.retain(|s| s.team_id != *id || s.date < start || s.date > end);
        let previous = shifts(tx, &u.org, id, start, end, None).await?;
        if let Some(source) = &d.settings_snapshot.source
            && source.kind == "published"
            && source.fingerprint != published_fingerprint(&previous)?
        {
            return Err(conflict(
                "published_source_changed",
                "Le planning publié a changé depuis sa reprise. Reprenez la dernière version.",
            ));
        }
        let rows = shifts(tx, &u.org, id, start, end, Some(&d.id)).await?;
        let published = published_dates(tx, &u.org, id, start, end).await?;
        Ok(Self { draft: d, config, team, rows, previous, neighbours, published })
    }
}
pub(in crate::web) async fn insert_shifts(
    tx: &mut PgConnection,
    org: &str,
    draft: &str,
    shifts: &[Shift],
) -> Result<()> {
    if shifts.len() > 12000 {
        return Err(large());
    }
    for rows in shifts.chunks(500) {
        let n=sqlx::query(r#"INSERT INTO "TeamShift"(id,"organizationId","draftId","teamId","userId",date,"slotCode","positionCode","startMinute","endMinute","endDayOffset","breakMinutes","timeZone","startsAt","endsAt","requiredSkillIds","plannedBreaks","updatedAt")
            SELECT s.id,$1,$2,s."teamId",s."userId",s.date,s."slotCode",s."positionCode",s."startMinute",s."endMinute",s."endDayOffset",s."breakMinutes",s."timeZone",
            to_timestamp(s."startsAt"/1000.0) AT TIME ZONE 'UTC',to_timestamp(s."endsAt"/1000.0) AT TIME ZONE 'UTC',s."requiredSkillIds",coalesce(s."plannedBreaks",'[]'::jsonb),now()
            FROM jsonb_to_recordset($3) AS s(id text,"teamId" text,"userId" text,date text,"slotCode" text,"positionCode" text,"startMinute" int,"endMinute" int,"endDayOffset" int,"breakMinutes" int,"timeZone" text,"startsAt" bigint,"endsAt" bigint,"requiredSkillIds" jsonb,"plannedBreaks" jsonb)
            JOIN "User" p ON p.id=s."userId" AND p."organizationId"=$1
            JOIN "TeamPlanningDraft" d ON d.id=$2 AND d."teamId"=s."teamId" AND d."organizationId"=$1 AND d.status='DRAFT'"#)
            .bind(org).bind(draft).bind(json!(rows)).execute(&mut *tx).await?.rows_affected();
        if n != rows.len() as u64 {
            return Err(changed());
        }
    }
    Ok(())
}

impl Stored {
    pub(super) fn exchange(self) -> crate::swaps::ExchangeShift {
        let s = self.shift;
        crate::swaps::ExchangeShift {
            id: s.id,
            team_id: s.team_id,
            user_id: s.user_id,
            date: s.date,
            start_minute: s.start_minute,
            end_minute: s.end_minute,
            end_day_offset: s.end_day_offset,
            break_minutes: s.break_minutes,
            planned_breaks: s.planned_breaks,
            starts_at: s.starts_at,
            ends_at: s.ends_at,
            time_zone: s.time_zone,
            required_skill_ids: s.required_skill_ids,
            active: true,
            published: true,
            version: i64::from(self.version),
        }
    }
}

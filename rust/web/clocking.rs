use super::*;
use crate::attendance::*;
use crate::attendance_review::*;

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};

type PgTx<'a> = &'a mut PgConnection;

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}
fn ms_to_naive(ms: i64) -> Result<chrono::NaiveDateTime> {
    DateTime::from_timestamp_millis(ms).map(|d| d.naive_utc()).ok_or_else(Problem::internal)
}
fn naive_to_ms(d: chrono::NaiveDateTime) -> i64 {
    d.and_utc().timestamp_millis()
}
pub(super) fn parse_iso_date(s: &str) -> Result<NaiveDate> {
    s.parse::<NaiveDate>()
        .ok()
        .filter(|d| s.len() == 10 && d.to_string() == s)
        .ok_or_else(|| Problem::rule(StatusCode::BAD_REQUEST, "invalid_date", "Choisissez une date valide."))
}
fn valid_date(s: &str) -> Result<()> {
    parse_iso_date(s)?;
    Ok(())
}
fn today_iso(tz: &str, now: i64) -> String {
    let parsed: chrono_tz::Tz = tz.parse().unwrap_or(chrono_tz::Tz::Europe__Paris);
    DateTime::from_timestamp_millis(now).unwrap_or_else(Utc::now).with_timezone(&parsed).date_naive().to_string()
}
pub(super) fn hash_value(v: &impl Serialize) -> String {
    let mut h = Sha256::new();
    h.update(serde_json::to_vec(v).unwrap_or_default());
    hex_encode(&h.finalize())
}
fn hash_parts(parts: &[String]) -> String {
    hash_value(&json!(parts))
}
fn hex_encode(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
pub(super) fn kind_str(k: AttendanceKind) -> &'static str {
    match k {
        AttendanceKind::In => "IN",
        AttendanceKind::BreakStart => "BREAK_START",
        AttendanceKind::BreakEnd => "BREAK_END",
        AttendanceKind::Out => "OUT",
    }
}
pub(super) fn kind_from_str(s: &str) -> Result<AttendanceKind> {
    match s {
        "IN" => Ok(AttendanceKind::In),
        "BREAK_START" => Ok(AttendanceKind::BreakStart),
        "BREAK_END" => Ok(AttendanceKind::BreakEnd),
        "OUT" => Ok(AttendanceKind::Out),
        _ => Err(Problem::internal()),
    }
}
fn problem_from_domain(e: crate::DomainError) -> Problem {
    let status = if e.code == "forbidden" || e.code == "feature_disabled" {
        StatusCode::FORBIDDEN
    } else if e.code == "not_found" {
        StatusCode::NOT_FOUND
    } else if e.code.starts_with("stale")
        || e.code == "conflict"
        || e.code == "idempotency_conflict"
        || e.code == "event_order"
        || e.code == "other_team_session"
        || e.code == "attendance_overlap"
        || e.code == "pending_correction"
        || e.code == "incomplete_attendance"
        || e.code == "long_session_confirmation"
    {
        StatusCode::CONFLICT
    } else {
        StatusCode::BAD_REQUEST
    };
    Problem::rule(status, e.code, e.message)
}
pub(super) fn map_domain<T>(r: std::result::Result<T, crate::DomainError>) -> Result<T> {
    r.map_err(problem_from_domain)
}
fn denied_msg(m: &str) -> Problem {
    Problem::rule(StatusCode::FORBIDDEN, "forbidden", m)
}
fn conflict_msg(code: &'static str, m: &str) -> Problem {
    Problem::rule(StatusCode::CONFLICT, code, m)
}
fn not_found_msg(what: &str) -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "not_found", format!("{what} introuvable."))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PolicyRow {
    pub id: String,
    pub organization_id: String,
    pub team_id: String,
    pub version: i32,
    pub effective_from: String,
    pub time_zone: String,
    pub attendance_enabled: bool,
    pub web_clock_enabled: bool,
    pub device_clock_enabled: bool,
    pub work_day_start_minutes: i32,
    pub attendance_tolerance_minutes: i32,
    pub reminder_enabled: bool,
    pub reminder_delay_minutes: i32,
    pub reminder_quiet_start_minutes: Option<i32>,
    pub reminder_quiet_end_minutes: Option<i32>,
    pub reminder_manager_escalation_minutes: Option<i32>,
    pub created_by_id: String,
    pub created_at: chrono::NaiveDateTime,
}
impl PolicyRow {
    fn to_attendance_policy(&self) -> AttendancePolicy {
        AttendancePolicy { attendance_enabled: self.attendance_enabled, web_clock_enabled: self.web_clock_enabled }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PunchRow {
    pub id: String,
    pub organization_id: String,
    pub team_id: String,
    pub user_id: String,
    pub kind: String,
    pub occurred_at: chrono::NaiveDateTime,
    pub recorded_at: chrono::NaiveDateTime,
    pub work_date: String,
    pub time_zone: String,
    pub source: String,
    pub source_key: String,
    pub payload_hash: String,
    pub policy_id: String,
    pub device_id: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CorrectionRow {
    pub id: String,
    pub organization_id: String,
    pub team_id: String,
    pub user_id: String,
    pub work_date: String,
    pub time_zone: String,
    pub proposed_punches: Value,
    pub reason: String,
    pub status: String,
    pub requested_by_id: String,
    pub reviewed_by_id: Option<String>,
    pub review_comment: Option<String>,
    pub reviewed_at: Option<chrono::NaiveDateTime>,
    pub version: i32,
    pub created_at: chrono::NaiveDateTime,
    pub source_fingerprint: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ApprovalRow {
    pub id: String,
    pub organization_id: String,
    pub team_id: String,
    pub user_id: String,
    pub work_date: String,
    pub source_fingerprint: String,
    pub approved_milliseconds: i64,
    pub approved_by_id: String,
    pub approved_at: chrono::NaiveDateTime,
    pub version: i32,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExpectedResult {
    pub expected_minutes: Option<f64>,
    pub planned_start_at: Option<i64>,
    pub planned_end_at: Option<i64>,
    pub source: String,
    pub source_fingerprint: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DaySnapshot {
    pub work_date: String,
    pub time_zone: String,
    pub points: Vec<AttendancePoint>,
    pub raw: Vec<Value>,
    pub analysis: AttendanceAnalysis,
    pub expected: ExpectedResult,
    pub policy: Option<PolicyRow>,
    pub fingerprint: String,
    pub variance: Value,
    pub corrections: Vec<Value>,
    pub approval: Option<Value>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CurrentClock {
    pub team_id: String,
    pub team_name: String,
    pub work_date: String,
    pub time_zone: String,
    pub server_now: String,
    pub state: AttendanceState,
    pub snapshot_token: String,
    pub allowed_kinds: Vec<AttendanceKind>,
    pub last_point: Option<Value>,
    pub worked_milliseconds: i64,
    pub break_milliseconds: i64,
    pub expected: Value,
    pub disabled_reason: Option<String>,
    pub open_in_other_team: Option<Value>,
    pub stale_session: Option<Value>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SavePolicyInput {
    pub effective_from: String,
    pub time_zone: String,
    pub attendance_enabled: bool,
    pub web_clock_enabled: bool,
    pub work_day_start_minutes: i32,
    pub attendance_tolerance_minutes: i32,
    pub reminder_enabled: Option<bool>,
    pub reminder_delay_minutes: Option<i32>,
    pub reminder_quiet_start_minutes: Option<i32>,
    pub reminder_quiet_end_minutes: Option<i32>,
    pub reminder_manager_escalation_minutes: Option<i32>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RecordWebInput {
    pub team_id: String,
    pub kind: AttendanceKind,
    pub event_id: String,
    pub snapshot_token: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RequestCorrectionInput {
    pub team_id: String,
    pub work_date: String,
    pub fingerprint: String,
    pub points: Vec<AttendancePoint>,
    pub reason: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReviewCorrectionInput {
    pub correction_id: String,
    pub expected_version: i32,
    pub fingerprint: String,
    pub approve: bool,
    pub comment: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WithdrawCorrectionInput {
    pub correction_id: String,
    pub expected_version: i32,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ApproveDayInput {
    pub team_id: String,
    pub user_id: String,
    pub work_date: String,
    pub fingerprint: String,
    pub expected_version: i32,
    pub confirm_long_session: Option<bool>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TeamRef {
    pub id: String,
    pub name: String,
}

pub(super) fn row_policy(r: &sqlx::postgres::PgRow) -> Result<PolicyRow> {
    Ok(PolicyRow {
        id: r.try_get("id")?,
        organization_id: r.try_get("organizationId")?,
        team_id: r.try_get("teamId")?,
        version: r.try_get("version")?,
        effective_from: r.try_get("effectiveFrom")?,
        time_zone: r.try_get("timeZone")?,
        attendance_enabled: r.try_get("attendanceEnabled")?,
        web_clock_enabled: r.try_get("webClockEnabled")?,
        device_clock_enabled: r.try_get("deviceClockEnabled")?,
        work_day_start_minutes: r.try_get("workDayStartMinutes")?,
        attendance_tolerance_minutes: r.try_get("attendanceToleranceMinutes")?,
        reminder_enabled: r.try_get("reminderEnabled")?,
        reminder_delay_minutes: r.try_get("reminderDelayMinutes")?,
        reminder_quiet_start_minutes: r.try_get("reminderQuietStartMinutes")?,
        reminder_quiet_end_minutes: r.try_get("reminderQuietEndMinutes")?,
        reminder_manager_escalation_minutes: r.try_get("reminderManagerEscalationMinutes")?,
        created_by_id: r.try_get("createdById")?,
        created_at: r.civil("createdAt")?,
    })
}
pub(super) fn row_punch(r: &sqlx::postgres::PgRow) -> Result<PunchRow> {
    Ok(PunchRow {
        id: r.try_get("id")?,
        organization_id: r.try_get("organizationId")?,
        team_id: r.try_get("teamId")?,
        user_id: r.try_get("userId")?,
        kind: r.try_get("kind")?,
        occurred_at: r.civil("occurredAt")?,
        recorded_at: r.civil("recordedAt")?,
        work_date: r.try_get("workDate")?,
        time_zone: r.try_get("timeZone")?,
        source: r.try_get("source")?,
        source_key: r.try_get("sourceKey")?,
        payload_hash: r.try_get("payloadHash")?,
        policy_id: r.try_get("policyId")?,
        device_id: r.try_get("deviceId")?,
    })
}
pub(super) fn row_correction(r: &sqlx::postgres::PgRow) -> Result<CorrectionRow> {
    Ok(CorrectionRow {
        id: r.try_get("id")?,
        organization_id: r.try_get("organizationId")?,
        team_id: r.try_get("teamId")?,
        user_id: r.try_get("userId")?,
        work_date: r.try_get("workDate")?,
        time_zone: r.try_get("timeZone")?,
        proposed_punches: r.try_get("proposedPunches")?,
        reason: r.try_get("reason")?,
        status: r.try_get("status")?,
        requested_by_id: r.try_get("requestedById")?,
        reviewed_by_id: r.try_get("reviewedById")?,
        review_comment: r.try_get("reviewComment")?,
        reviewed_at: r.optional_civil("reviewedAt")?,
        version: r.try_get("version")?,
        created_at: r.civil("createdAt")?,
        source_fingerprint: r.try_get("sourceFingerprint")?,
    })
}
pub(super) fn row_approval(r: &sqlx::postgres::PgRow) -> Result<ApprovalRow> {
    Ok(ApprovalRow {
        id: r.try_get("id")?,
        organization_id: r.try_get("organizationId")?,
        team_id: r.try_get("teamId")?,
        user_id: r.try_get("userId")?,
        work_date: r.try_get("workDate")?,
        source_fingerprint: r.try_get("sourceFingerprint")?,
        approved_milliseconds: r.try_get("approvedMilliseconds")?,
        approved_by_id: r.try_get("approvedById")?,
        approved_at: r.civil("approvedAt")?,
        version: r.try_get("version")?,
    })
}

pub(super) async fn attendance_policy(
    tx: PgTx<'_>,
    org: &str,
    team_id: &str,
    work_date: &str,
) -> Result<Option<PolicyRow>> {
    valid_date(work_date)?;
    let r = sqlx::query(r#"SELECT * FROM "TeamAttendancePolicy" WHERE "organizationId"=$1 AND "teamId"=$2 AND "effectiveFrom"<=$3 ORDER BY "effectiveFrom" DESC, version DESC LIMIT 1"#)
        .bind(org).bind(team_id).bind(work_date).fetch_optional(&mut *tx).await?;
    r.as_ref().map(row_policy).transpose()
}
pub(super) async fn attendance_policy_by_id(tx: PgTx<'_>, org: &str, id: &str) -> Result<Option<PolicyRow>> {
    let r = sqlx::query(r#"SELECT * FROM "TeamAttendancePolicy" WHERE id=$1 AND "organizationId"=$2"#)
        .bind(id)
        .bind(org)
        .fetch_optional(&mut *tx)
        .await?;
    r.as_ref().map(row_policy).transpose()
}
pub(super) async fn policy_for_instant(
    tx: PgTx<'_>,
    org: &str,
    team_id: &str,
    occurred_at_ms: i64,
) -> Result<Option<(PolicyRow, NaiveDate)>> {
    let mut rows = sqlx::query(r#"SELECT * FROM "TeamAttendancePolicy" WHERE "organizationId"=$1 AND "teamId"=$2 ORDER BY "effectiveFrom" DESC, version DESC LIMIT 1001"#).bind(org).bind(team_id).fetch_all(&mut *tx).await?;
    if rows.len() > 1000 {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "policy_limit",
            "Trop de révisions de pointage. Contactez un administrateur.",
        ));
    }
    for r in rows.drain(..) {
        let p = row_policy(&r)?;
        let wd = map_domain(attendance_work_date(occurred_at_ms, &p.time_zone, p.work_day_start_minutes))?;
        if p.effective_from <= wd.to_string() {
            return Ok(Some((p, wd)));
        }
    }
    Ok(None)
}
async fn entry_context(
    tx: PgTx<'_>,
    org: &str,
    team_id: &str,
    user_id: &str,
    occurred_at_ms: i64,
) -> Result<Option<(NaiveDate, Option<NaiveDate>, Option<PolicyRow>)>> {
    let rows = sqlx::query(r#"SELECT date, "startsAt", "endsAt" FROM "TeamShift" JOIN "TeamPlanningDraft" d ON d.id="TeamShift"."draftId" WHERE "TeamShift"."organizationId"=$1 AND "TeamShift"."teamId"=$2 AND "TeamShift"."userId"=$3 AND "TeamShift".active AND d."organizationId"=$1 AND d."teamId"=$2 AND d.status='PUBLISHED' AND "TeamShift"."startsAt"<=$4 AND "TeamShift"."endsAt">$4 ORDER BY "TeamShift"."startsAt" ASC LIMIT 2"#)
        .bind(org).bind(team_id).bind(user_id).bind(PgCivil(ms_to_naive(occurred_at_ms)?)).fetch_all(&mut *tx).await?;
    let mut shifts = Vec::new();
    for r in rows {
        shifts.push(PublishedShift {
            date: parse_iso_date(&r.try_get::<String, _>("date")?)?,
            starts_at: naive_to_ms(r.civil("startsAt")?),
            ends_at: naive_to_ms(r.civil("endsAt")?),
        });
    }
    if let Some(wd) = published_attendance_service_date(&shifts, occurred_at_ms) {
        let pol = attendance_policy(tx, org, team_id, &wd.to_string()).await?;
        return Ok(Some((wd, Some(wd), pol)));
    }
    Ok(policy_for_instant(tx, org, team_id, occurred_at_ms).await?.map(|(p, wd)| (wd, None, Some(p))))
}
async fn current_published_member_teams(tx: PgTx<'_>, org: &str, user_id: &str, now: i64) -> Result<Vec<TeamRef>> {
    let rows=sqlx::query_as::<_,(String,String,bool)>(r#"WITH shifts AS (
        SELECT s."teamId",s.date FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=$1 AND d."teamId"=s."teamId"
        WHERE s."organizationId"=$1 AND s."userId"=$2 AND s.active AND d.status='PUBLISHED' AND s."startsAt"<=$3 AND s."endsAt">$3 LIMIT 101
    ) SELECT t.id,t.name,t.active AND (coalesce(u."primaryTeamId"=t.id,false) OR EXISTS(SELECT FROM "TeamMembership" m
        WHERE m."userId"=u.id AND m."teamId"=t.id AND (m."startDate" IS NULL OR m."startDate"::date<=s.date::date)
        AND (m."endDate" IS NULL OR m."endDate"::date>=s.date::date)))
        FROM shifts s JOIN "Team" t ON t.id=s."teamId" AND t."organizationId"=$1 JOIN "User" u ON u.id=$2 AND u."organizationId"=$1
        ORDER BY t.name,t.id"#).bind(org).bind(user_id).bind(PgCivil(ms_to_naive(now)?)).fetch_all(tx).await?;
    if rows.len() > 100 {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "attendance_limit",
            "Trop de services simultanés. Votre responsable doit vérifier le planning.",
        ));
    }
    let mut out: Vec<_> =
        rows.into_iter().filter(|(_, _, member)| *member).map(|(id, name, _)| TeamRef { id, name }).collect();
    out.dedup_by(|a, b| a.id == b.id);
    Ok(out)
}
pub(super) use super::featureadmin::lock_feature_configuration;
use super::store::team_features as get_feature_state;
pub(super) async fn lock_team_operations(tx: PgTx<'_>, org: &str, team_id: &str, user_ids: &[&str]) -> Result<()> {
    sqlx::query(r#"SELECT pg_advisory_xact_lock(hashtextextended($1,0))"#)
        .bind(format!("tempo:team:{org}:{team_id}"))
        .execute(&mut *tx)
        .await?;
    let mut ids = user_ids.to_vec();
    ids.sort_unstable();
    ids.dedup();
    for id in ids {
        sqlx::query(r#"SELECT pg_advisory_xact_lock(hashtextextended($1,0))"#)
            .bind(format!("tempo:user:{org}:{id}"))
            .execute(&mut *tx)
            .await?;
    }
    Ok(())
}
async fn is_active_user(tx: PgTx<'_>, org: &str, id: &str) -> Result<bool> {
    Ok(sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT 1 FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL)"#).bind(id).bind(org).fetch_one(&mut *tx).await?)
}
async fn require_person(tx: PgTx<'_>, org: &str, id: &str) -> Result<()> {
    if !is_active_user(tx, org, id).await? {
        return Err(Problem::denied("Compte inactif."));
    }
    Ok(())
}

pub(super) async fn list_attendance_managed_teams(tx: PgTx<'_>, u: &User) -> Result<Vec<TeamRef>> {
    if !is_active_user(tx, &u.org, &u.id).await? {
        return Ok(Vec::new());
    }
    let perms = acl::effective(&mut *tx, u).await?;
    if !perms.contains("team.manage") && !perms.contains("coverage.rule.manage.assigned") {
        return Ok(Vec::new());
    }
    let rows = if perms.contains("team.manage") {
        sqlx::query(r#"SELECT id,name FROM "Team" WHERE "organizationId"=$1 AND active ORDER BY name ASC, id ASC"#)
            .bind(&u.org)
            .fetch_all(&mut *tx)
            .await?
    } else {
        sqlx::query(r#"SELECT id,name FROM "Team" WHERE "organizationId"=$1 AND active AND ( "managerId"=$2 OR EXISTS(SELECT 1 FROM "TeamRuleEditor" e WHERE e."teamId"="Team".id AND e."userId"=$2 AND e.role IN ('OWNER','DEPUTY'))) ORDER BY name ASC, id ASC"#).bind(&u.org).bind(&u.id).fetch_all(&mut *tx).await?
    };
    rows.iter().map(team_ref).collect()
}
pub(super) async fn archived_team_for_correction(tx: PgTx<'_>, u: &User, team_id: &str) -> Result<Option<TeamRef>> {
    if !is_active_user(tx, &u.org, &u.id).await? {
        return Ok(None);
    }
    let perms = acl::effective(&mut *tx, u).await?;
    if !perms.contains("team.manage") {
        return Ok(None);
    }
    let r = sqlx::query(r#"SELECT id,name FROM "Team" WHERE id=$1 AND "organizationId"=$2 AND NOT active AND EXISTS(SELECT 1 FROM "AttendanceCorrection" c WHERE c."teamId"=$1 AND c."organizationId"=$2 AND c.status='PENDING') LIMIT 1"#).bind(team_id).bind(&u.org).fetch_optional(&mut *tx).await?;
    r.as_ref().map(team_ref).transpose()
}
pub(super) async fn require_attendance_manager(
    tx: PgTx<'_>,
    u: &User,
    team_id: &str,
    archived: bool,
) -> Result<TeamRef> {
    let managed = list_attendance_managed_teams(tx, u).await?;
    if let Some(t) = managed.into_iter().find(|t| t.id == team_id) {
        return Ok(t);
    }
    if archived && let Some(t) = archived_team_for_correction(tx, u, team_id).await? {
        return Ok(t);
    }
    Err(denied_msg("Vous ne pouvez pas administrer le pointage de cette équipe."))
}
pub(super) async fn require_attendance_member(
    tx: PgTx<'_>,
    org: &str,
    team_id: &str,
    user_id: &str,
    work_date: &str,
) -> Result<()> {
    valid_date(work_date)?;
    let team = sqlx::query(r#"SELECT id FROM "Team" WHERE id=$1 AND "organizationId"=$2 AND active"#)
        .bind(team_id)
        .bind(org)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(_) = team else {
        return Err(not_found_msg("Équipe"));
    };
    let member = sqlx::query(r#"SELECT id FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL AND ( "primaryTeamId"=$3 OR EXISTS(SELECT 1 FROM "TeamMembership" m WHERE m."teamId"=$3 AND m."userId"=$1 AND (m."startDate" IS NULL OR m."startDate"::date<=$4::text::date) AND (m."endDate" IS NULL OR m."endDate"::date>=$4::text::date)))"#).bind(user_id).bind(org).bind(team_id).bind(work_date).fetch_optional(&mut *tx).await?;
    if member.is_none() {
        return Err(denied_msg("Le pointage nécessite un rattachement actif à cette équipe pour cette journée."));
    }
    Ok(())
}
async fn list_active_team_ids_for_user_period(
    tx: PgTx<'_>,
    org: &str,
    user_id: &str,
    date: &str,
) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar(r#"SELECT t.id FROM "Team" t JOIN "User" u ON u.id=$1 AND u."organizationId"=t."organizationId"
    WHERE t."organizationId"=$2 AND t.active AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND (u."primaryTeamId"=t.id OR EXISTS(
      SELECT FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=u.id AND (m."startDate" IS NULL OR m."startDate"::date<=$3::text::date)
      AND (m."endDate" IS NULL OR m."endDate"::date>=$3::text::date)))
    ORDER BY (u."primaryTeamId"=t.id) DESC NULLS LAST,t.name,t.id"#).bind(user_id).bind(org).bind(date).fetch_all(tx).await?)
}
use super::expected::expected_attendance_for_day;
fn day_variance(
    points: &[AttendancePoint],
    analysis: &AttendanceAnalysis,
    expected: &ExpectedResult,
    policy: &Option<PolicyRow>,
    now: i64,
) -> Result<Value> {
    let tol = policy.as_ref().map(|p| p.attendance_tolerance_minutes as f64).unwrap_or(0.0);
    let v = map_domain(attendance_variance(
        expected.expected_minutes,
        analysis.worked_milliseconds,
        tol,
        analysis.complete,
        points.len(),
    ))?;
    let mut out = json!({"expectedMinutes": v.expected_minutes, "actualMinutes": v.actual_minutes, "deltaMinutes": v.delta_minutes, "status": match v.status { AttendanceVarianceStatus::Incomplete=>"INCOMPLETE", AttendanceVarianceStatus::NoPlan=>"NO_PLAN", AttendanceVarianceStatus::Missing=>"MISSING", AttendanceVarianceStatus::Match=>"MATCH", AttendanceVarianceStatus::Short=>"SHORT", AttendanceVarianceStatus::Excess=>"EXCESS" }});
    if policy.as_ref().is_none_or(|p| !p.attendance_enabled) && points.is_empty() {
        out["status"] = json!("DISABLED");
    } else if points.is_empty()
        && let Some(ps) = expected.planned_start_at
        && ps > now
    {
        out["status"] = json!("NOT_STARTED");
    }
    Ok(out)
}
fn correction_payload(v: &Value) -> (Vec<AttendancePoint>, Vec<String>) {
    if let Some(arr) = v.as_array() {
        let mut pts = Vec::new();
        for p in arr {
            if let (Some(k), Some(at)) = (p.get("kind").and_then(Value::as_str), p.get("at").and_then(Value::as_i64))
                && let Ok(kind) = kind_from_str(k)
            {
                pts.push(AttendancePoint { id: None, kind, at });
            }
        }
        return (pts, Vec::new());
    }
    let pts = v.get("points").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut out = Vec::new();
    for p in pts {
        if let (Some(k), Some(at)) = (p.get("kind").and_then(Value::as_str), p.get("at").and_then(Value::as_i64))
            && let Ok(kind) = kind_from_str(k)
        {
            out.push(AttendancePoint { id: None, kind, at });
        }
    }
    let ids = v
        .get("sourcePunchIds")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(|s| s.to_string()).collect())
        .unwrap_or_default();
    (out, ids)
}
pub(super) async fn day_snapshot(
    tx: PgTx<'_>,
    org: &str,
    team_id: &str,
    user_id: &str,
    work_date: &str,
) -> Result<DaySnapshot> {
    valid_date(work_date)?;
    let raw_rows = sqlx::query(r#"SELECT *,kind::text AS kind,source::text AS source FROM "AttendancePunch" WHERE "organizationId"=$1 AND "teamId"=$2 AND "userId"=$3 AND "workDate"=$4 ORDER BY "occurredAt" ASC, id ASC LIMIT 513"#).bind(org).bind(team_id).bind(user_id).bind(work_date).fetch_all(&mut *tx).await?;
    if raw_rows.len() > 512 {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "attendance_limit",
            "Cette journée dépasse la limite de consultation. Contactez un administrateur.",
        ));
    }
    let mut raw = Vec::new();
    for r in raw_rows {
        raw.push(row_punch(&r)?);
    }
    let corr_rows = sqlx::query(r#"SELECT *,status::text AS status FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "teamId"=$2 AND "userId"=$3 AND "workDate"=$4 ORDER BY "reviewedAt" DESC NULLS LAST, "createdAt" DESC, id DESC LIMIT 101"#).bind(org).bind(team_id).bind(user_id).bind(work_date).fetch_all(&mut *tx).await?;
    if corr_rows.len() > 100 {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "attendance_limit",
            "Cette journée dépasse la limite de consultation. Contactez un administrateur.",
        ));
    }
    let mut corrections = Vec::new();
    for r in corr_rows {
        corrections.push(row_correction(&r)?);
    }
    let approval = sqlx::query(r#"SELECT * FROM "AttendanceDayApproval" WHERE "organizationId"=$1 AND "teamId"=$2 AND "userId"=$3 AND "workDate"=$4"#).bind(org).bind(team_id).bind(user_id).bind(work_date).fetch_optional(&mut *tx).await?.as_ref().map(row_approval).transpose()?;
    let policy = if let Some(first) = raw.first() {
        attendance_policy_by_id(tx, org, &first.policy_id).await?.filter(|p| p.team_id == team_id)
    } else {
        attendance_policy(tx, org, team_id, work_date).await?
    };
    let expected = expected_attendance_for_day(tx, org, team_id, user_id, work_date).await?;
    snapshot(work_date, &raw, &corrections, approval.as_ref(), policy, expected, now_ms())
}
pub(super) fn resolved_points(raw: &[PunchRow], approved: Option<&CorrectionRow>) -> Result<Vec<AttendancePoint>> {
    let mut raw_points = Vec::new();
    for p in raw {
        raw_points.push(AttendanceRawPoint {
            id: p.id.clone(),
            kind: kind_from_str(&p.kind)?,
            at: naive_to_ms(p.occurred_at),
            recorded_at: naive_to_ms(p.recorded_at),
        });
    }
    let corr_value = approved
        .as_ref()
        .map(|a| json!({"reviewedAt": a.reviewed_at.map(naive_to_ms), "proposedPunches": a.proposed_punches}));
    map_domain(resolve_attendance_points(&raw_points, corr_value.as_ref()))
}
pub(super) fn snapshot(
    work_date: &str,
    raw: &[PunchRow],
    corrections: &[CorrectionRow],
    approval: Option<&ApprovalRow>,
    policy: Option<PolicyRow>,
    expected: ExpectedResult,
    now: i64,
) -> Result<DaySnapshot> {
    let approved = corrections.iter().find(|c| c.status == "APPROVED");
    let points = resolved_points(raw, approved)?;
    let analysis = map_domain(analyze_attendance(&points, None, true))?;
    let fingerprint = clock_tag::day(raw, approved, policy.as_ref(), &expected);
    let variance = day_variance(&points, &analysis, &expected, &policy, now)?;
    Ok(DaySnapshot {
        work_date: work_date.to_string(),
        time_zone: raw.first().map(|p| p.time_zone.clone()).or_else(|| approved.as_ref().map(|c| c.time_zone.clone())).or_else(|| policy.as_ref().map(|p| p.time_zone.clone())).unwrap_or_else(|| "Europe/Paris".to_string()),
        points: points.clone(),
        raw: raw.iter().map(|p| json!({"id": p.id, "kind": p.kind, "at": naive_to_ms(p.occurred_at), "source": p.source})).collect(),
        analysis, expected, policy, fingerprint:fingerprint.clone(),
        variance,
        corrections: corrections.iter().map(|c| { let (pts, _ids) = correction_payload(&c.proposed_punches); json!({"id": c.id, "reason": c.reason, "status": c.status, "version": c.version, "proposedPunches": pts, "reviewComment": c.review_comment, "sourceFingerprint": c.source_fingerprint}) }).collect(),
        approval: approval.as_ref().map(|a| json!({"id": a.id, "version": a.version, "current": a.source_fingerprint == fingerprint, "approvedAt": expected::iso(a.approved_at)})),
    })
}
async fn require_day_access(tx: PgTx<'_>, u: &User, team_id: &str, user_id: &str, work_date: &str) -> Result<()> {
    valid_date(work_date)?;
    require_person(tx, &u.org, &u.id).await?;
    if u.id != user_id {
        let pending = sqlx::query_scalar::<_, i64>(r#"SELECT COUNT(*) FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "teamId"=$2 AND "userId"=$3 AND "workDate"=$4 AND status='PENDING'"#).bind(&u.org).bind(team_id).bind(user_id).bind(work_date).fetch_one(&mut *tx).await?;
        require_attendance_manager(tx, u, team_id, pending > 0).await?;
    }
    let traces: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "AttendancePunch" WHERE "organizationId"=$1 AND "teamId"=$2 AND "userId"=$3 AND "workDate"=$4"#).bind(&u.org).bind(team_id).bind(user_id).bind(work_date).fetch_one(&mut *tx).await?;
    let corrected: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "teamId"=$2 AND "userId"=$3 AND "workDate"=$4"#).bind(&u.org).bind(team_id).bind(user_id).bind(work_date).fetch_one(&mut *tx).await?;
    if traces == 0 && corrected == 0 {
        require_attendance_member(tx, &u.org, team_id, user_id, work_date).await?;
    } else if !sqlx::query_scalar::<_, bool>(
        r#"SELECT EXISTS(SELECT 1 FROM "User" WHERE id=$1 AND "organizationId"=$2)"#,
    )
    .bind(user_id)
    .bind(&u.org)
    .fetch_one(&mut *tx)
    .await?
    {
        return Err(not_found_msg("Personne"));
    }
    Ok(())
}
async fn attendance_feature_actions(
    tx: PgTx<'_>,
    org: &str,
    team_id: &str,
    user_id: &str,
    work_date: &str,
    day: &DaySnapshot,
    now: i64,
) -> Result<(bool, bool)> {
    let features = get_feature_state(tx, org, team_id).await?;
    let mut historical_published = false;
    if !features.enabled.get("attendance").copied().unwrap_or(false)
        && day.raw.is_empty()
        && day.corrections.is_empty()
        && let Some(Some(disabled_since)) = features.disabled_since.get("attendance")
        && let Ok(cutoff) = DateTime::parse_from_rfc3339(disabled_since)
    {
        let cutoff_ms = cutoff.timestamp_millis();
        let exists = sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT 1 FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" WHERE s."organizationId"=$1 AND s."teamId"=$2 AND s."userId"=$3 AND s.date=$4 AND s.active AND s."startsAt"<$5 AND s."endsAt"<=$6 AND d."organizationId"=$1 AND d."teamId"=$2 AND d.status='PUBLISHED' AND d."publishedAt"<=$5)"#).bind(org).bind(team_id).bind(user_id).bind(work_date).bind(PgCivil(ms_to_naive(cutoff_ms)?)).bind(PgCivil(ms_to_naive(now)?)).fetch_one(&mut *tx).await?;
        historical_published = exists;
    }
    let historical = !day.raw.is_empty() || !day.corrections.is_empty() || historical_published;
    let can_request = can_request_attendance_correction_for_features(&CorrectionRequestFeatures {
        attendance_enabled: features.enabled.get("attendance").copied().unwrap_or(false),
        corrections_enabled: features.configured_enabled.get("attendance_corrections").copied().unwrap_or(false),
        raw_count: day.raw.len(),
        correction_count: day.corrections.len(),
        historical_published_service: Some(historical_published),
    });
    let can_approve = features.configured_enabled.get("attendance_review").copied().unwrap_or(false)
        && (features.enabled.get("attendance").copied().unwrap_or(false) || historical);
    Ok((can_request, can_approve))
}
pub(super) async fn get_attendance_day(
    tx: PgTx<'_>,
    u: &User,
    team_id: &str,
    user_id: &str,
    work_date: &str,
) -> Result<Value> {
    require_day_access(tx, u, team_id, user_id, work_date).await?;
    let day = day_snapshot(tx, &u.org, team_id, user_id, work_date).await?;
    let (can_request, can_approve) =
        attendance_feature_actions(tx, &u.org, team_id, user_id, work_date, &day, now_ms()).await?;
    let out = json!({"workDate": day.work_date, "timeZone": day.time_zone, "points": day.points, "raw": day.raw, "analysis": day.analysis, "expected": day.expected, "policy": day.policy, "fingerprint": day.fingerprint, "variance": day.variance, "corrections": day.corrections, "approval": day.approval, "featureActions": {"canRequestCorrection": can_request, "canApproveDay": can_approve}});
    Ok(out)
}
async fn latest_attendance(tx: PgTx<'_>, org: &str, user_id: &str) -> Result<Option<(PunchRow, DaySnapshot)>> {
    let r = sqlx::query(r#"SELECT *,kind::text AS kind,source::text AS source FROM "AttendancePunch" WHERE "organizationId"=$1 AND "userId"=$2 ORDER BY "occurredAt" DESC, id DESC LIMIT 1"#).bind(org).bind(user_id).fetch_optional(&mut *tx).await?;
    let Some(row) = r else {
        return Ok(None);
    };
    let p = row_punch(&row)?;
    let snap = day_snapshot(tx, org, &p.team_id, user_id, &p.work_date).await?;
    Ok(Some((p, snap)))
}
async fn current_attendance_clock(
    tx: PgTx<'_>,
    u: &User,
    team_id: &str,
    now: i64,
) -> Result<(CurrentClock, Option<(PunchRow, DaySnapshot)>)> {
    require_person(tx, &u.org, &u.id).await?;
    let team_row = sqlx::query(r#"SELECT id,name,active FROM "Team" WHERE id=$1 AND "organizationId"=$2"#)
        .bind(team_id)
        .bind(&u.org)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| not_found_msg("Équipe"))?;
    let team_name: String = team_row.try_get("name")?;
    let team_active: bool = team_row.try_get("active")?;
    let previous = latest_attendance(tx, &u.org, &u.id).await?;
    let resolved = entry_context(tx, &u.org, team_id, &u.id, now).await?;
    let newest_corr = sqlx::query_as::<_,(String,i32)>(r#"SELECT id,version FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "userId"=$2 AND status='APPROVED' ORDER BY "workDate" DESC, "reviewedAt" DESC NULLS LAST, id DESC LIMIT 1"#).bind(&u.org).bind(&u.id).fetch_optional(&mut *tx).await?;
    let open = previous.as_ref().filter(|(_, s)| s.analysis.state != AttendanceState::Outside).cloned();
    let open_here = open.as_ref().filter(|(p, _)| p.team_id == team_id).cloned();
    let work_date = open_here
        .as_ref()
        .map(|(p, _)| p.work_date.clone())
        .or_else(|| resolved.as_ref().map(|(wd, _, _)| wd.to_string()))
        .unwrap_or_else(|| today_iso(&u.zone.to_string(), now));
    let mut membership_problem: Option<String> = None;
    if let Err(e) = require_attendance_member(tx, &u.org, team_id, &u.id, &work_date).await {
        let is_denied = e.0 == StatusCode::FORBIDDEN || (e.0 == StatusCode::NOT_FOUND && !team_active);
        if !is_denied {
            return Err(e);
        }
        let traces: i64 = sqlx::query_scalar(
            r#"SELECT COUNT(*) FROM "AttendancePunch" WHERE "organizationId"=$1 AND "teamId"=$2 AND "userId"=$3"#,
        )
        .bind(&u.org)
        .bind(team_id)
        .bind(&u.id)
        .fetch_one(&mut *tx)
        .await?;
        let corrections: i64 = if traces == 0 {
            sqlx::query_scalar(r#"SELECT COUNT(*) FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "teamId"=$2 AND "userId"=$3"#).bind(&u.org).bind(team_id).bind(&u.id).fetch_one(&mut *tx).await?
        } else {
            0
        };
        if traces == 0 && corrections == 0 {
            let civil = today_iso(
                resolved
                    .as_ref()
                    .and_then(|(_, _, p)| p.as_ref())
                    .map(|p| p.time_zone.as_str())
                    .unwrap_or(&u.zone.to_string()),
                now,
            );
            let current_member = team_active && sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT 1 FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL AND ("primaryTeamId"=$3 OR EXISTS(SELECT 1 FROM "TeamMembership" m WHERE m."teamId"=$3 AND m."userId"=$1 AND (m."startDate" IS NULL OR m."startDate"::date<=$4::text::date) AND (m."endDate" IS NULL OR m."endDate"::date>=$4::text::date))))"#).bind(&u.id).bind(&u.org).bind(team_id).bind(&civil).fetch_one(&mut *tx).await?;
            if !current_member {
                require_attendance_manager(tx, u, team_id, false).await?;
            }
        }
        membership_problem = Some(if !team_active {
            "Cette équipe est archivée. Vos pointages précédents restent consultables dans l’historique.".into()
        } else {
            e.2
        });
    }
    let day = if let Some((_, s)) = &open_here {
        s.clone()
    } else {
        day_snapshot(tx, &u.org, team_id, &u.id, &work_date).await?
    };
    let policy = open_here
        .as_ref()
        .map(|(_, s)| s.policy.clone())
        .unwrap_or_else(|| resolved.as_ref().and_then(|(_, _, p)| p.clone()));
    let live = map_domain(analyze_attendance(&day.points, Some(now), false))?;
    let open_in_other_team = if let Some((p, _)) = open.as_ref().filter(|(p, _)| p.team_id != team_id) {
        sqlx::query_as::<_, (String, String)>(r#"SELECT id,name FROM "Team" WHERE id=$1 AND "organizationId"=$2"#)
            .bind(&p.team_id)
            .bind(&u.org)
            .fetch_optional(&mut *tx)
            .await?
            .map(|(id, name)| json!({"id":id,"name":name,"workDate":p.work_date}))
    } else {
        None
    };
    let features = get_feature_state(tx, &u.org, team_id).await?;
    let new_actions_enabled = features.enabled.get("attendance").copied().unwrap_or(false)
        && features.enabled.get("attendance_web").copied().unwrap_or(false);
    let disabled_reason = if open_here.is_some() {
        None
    } else if let Some(mp) = membership_problem.clone() {
        Some(mp)
    } else if open_in_other_team.is_some() {
        Some("Terminez le pointage déjà ouvert dans l’autre équipe.".into())
    } else if !new_actions_enabled {
        Some("Les nouvelles entrées sont désactivées pour votre périmètre. Votre historique reste consultable.".into())
    } else if policy.as_ref().map(|p| !p.attendance_enabled || !p.web_clock_enabled).unwrap_or(true) {
        Some(
            "Le pointage web est désactivé pour cette équipe. Un responsable peut l’activer dans les paramètres."
                .into(),
        )
    } else {
        None
    };
    let last_point = live.points.last().map(|p| json!({"kind": kind_str(p.kind), "at": DateTime::from_timestamp_millis(p.at).unwrap_or_else(Utc::now).to_rfc3339()}));
    let snapshot_token = hash_value(&clock_tag::Snapshot {
        actor_id: &u.id,
        organization_id: &u.org,
        team_id,
        work_date: &work_date,
        policy_id: policy.as_ref().map(|p| p.id.as_str()),
        latest: previous.as_ref().map(|(p, s)| json!([p.id, p.team_id, s.fingerprint])),
        correction: newest_corr.map(|(id, version)| json!({"id":id,"version":version})),
        day: &day.fingerprint,
        membership: membership_problem.is_none(),
        new_actions_enabled,
    });
    let allowed_kinds = if disabled_reason.is_some() {
        Vec::new()
    } else {
        attendance_kinds_for_features(live.state, new_actions_enabled && membership_problem.is_none())
    };
    let stale_session = open_here.as_ref().and_then(|(p, s)| {
        if let Some((resolved_wd, _, _)) = &resolved
            && p.work_date < resolved_wd.to_string()
            && s.expected.planned_end_at.map(|e| e <= now).unwrap_or(true)
        {
            return Some(json!({"workDate": p.work_date}));
        }
        None
    });
    Ok((
        CurrentClock {
            team_id: team_id.to_string(),
            team_name,
            work_date,
            time_zone: open_here
                .as_ref()
                .map(|(p, _)| p.time_zone.clone())
                .or_else(|| policy.as_ref().map(|p| p.time_zone.clone()))
                .unwrap_or_else(|| day.time_zone.clone()),
            server_now: DateTime::from_timestamp_millis(now).unwrap_or_else(Utc::now).to_rfc3339(),
            state: live.state,
            snapshot_token,
            allowed_kinds,
            last_point,
            worked_milliseconds: live.worked_milliseconds,
            break_milliseconds: live.break_milliseconds,
            expected: json!({"expectedMinutes": day.expected.expected_minutes, "plannedStartAt": day.expected.planned_start_at.map(|ms| DateTime::from_timestamp_millis(ms).map(|d| d.to_rfc3339()).unwrap_or_default()), "plannedEndAt": day.expected.planned_end_at.map(|ms| DateTime::from_timestamp_millis(ms).map(|d| d.to_rfc3339()).unwrap_or_default())}),
            disabled_reason,
            open_in_other_team,
            stale_session,
        },
        previous,
    ))
}
pub(super) async fn get_current_attendance_clock(
    tx: PgTx<'_>,
    u: &User,
    team_id: &str,
    now: Option<i64>,
) -> Result<CurrentClock> {
    Ok(current_attendance_clock(tx, u, team_id, now.unwrap_or_else(now_ms)).await?.0)
}
pub(super) async fn get_personal_attendance_current(
    tx: PgTx<'_>,
    u: &User,
    now: Option<i64>,
) -> Result<Option<CurrentClock>> {
    let now = now.unwrap_or_else(now_ms);
    let primary = sqlx::query_scalar::<_, Option<String>>(r#"SELECT "primaryTeamId" FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL"#).bind(&u.id).bind(&u.org).fetch_optional(&mut *tx).await?.ok_or_else(|| Problem::denied("Compte inactif."))?;
    let latest = latest_attendance(tx, &u.org, &u.id).await?;
    if let Some((p, s)) = &latest
        && s.analysis.state != AttendanceState::Outside
    {
        return Ok(Some(current_attendance_clock(tx, u, &p.team_id, now).await?.0));
    }
    let date = today_iso(&u.zone.to_string(), now);
    let member_teams: Vec<String> = sqlx::query_scalar(r#"SELECT t.id FROM "Team" t WHERE t."organizationId"=$1 AND t.active AND (EXISTS(SELECT 1 FROM "User" u WHERE u.id=$2 AND u."primaryTeamId"=t.id) OR EXISTS(SELECT 1 FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=$2 AND (m."startDate" IS NULL OR m."startDate"::date<=$3::text::date) AND (m."endDate" IS NULL OR m."endDate"::date>=$3::text::date))) ORDER BY t.name,t.id LIMIT 101"#).bind(&u.org).bind(&u.id).bind(&date).fetch_all(&mut *tx).await?;
    let published = current_published_member_teams(tx, &u.org, &u.id, now).await?;
    let mut teams: Vec<String> = member_teams;
    for t in published {
        if !teams.contains(&t.id) {
            teams.push(t.id);
        }
    }
    let selected = teams.iter().find(|id| Some(*id) == primary.as_ref()).cloned().or_else(|| teams.first().cloned());
    Ok(match selected {
        Some(id) => Some(current_attendance_clock(tx, u, &id, now).await?.0),
        None => None,
    })
}
pub(super) async fn personal_web_clock_team(tx: PgTx<'_>, u: &User, now: Option<i64>) -> Result<Option<Value>> {
    let now = now.unwrap_or_else(now_ms);
    let today = today_iso(&u.zone.to_string(), now);
    let team_ids = list_active_team_ids_for_user_period(tx, &u.org, &u.id, &today).await?;
    if team_ids.is_empty() {
        return Ok(None);
    }
    for team_id in team_ids {
        let features = get_feature_state(tx, &u.org, &team_id).await?;
        let policy = attendance_policy(tx, &u.org, &team_id, &today).await?;
        let f = AttendanceFeatures {
            attendance: features.enabled.get("attendance").copied(),
            attendance_web: features.enabled.get("attendance_web").copied(),
        };
        if team_offers_web_clock(Some(&f), policy.as_ref().map(|p| p.to_attendance_policy()).as_ref()) {
            return Ok(Some(
                json!({"teamId": team_id, "primary": team_id == primary_team_id(tx, u).await?.unwrap_or_default()}),
            ));
        }
    }
    Ok(None)
}
async fn primary_team_id(tx: PgTx<'_>, u: &User) -> Result<Option<String>> {
    Ok(sqlx::query_scalar::<_, Option<String>>(
        r#"SELECT "primaryTeamId" FROM "User" WHERE id=$1 AND "organizationId"=$2"#,
    )
    .bind(&u.id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?
    .flatten())
}
pub(super) async fn save_attendance_policy(
    tx: PgTx<'_>,
    u: &User,
    team_id: &str,
    expected_version: i32,
    input: &SavePolicyInput,
    now: Option<i64>,
) -> Result<PolicyRow> {
    let now = now.unwrap_or_else(now_ms);
    let domain_input = AttendancePolicyInput {
        effective_from: parse_iso_date(&input.effective_from)?,
        time_zone: input.time_zone.clone(),
        attendance_enabled: input.attendance_enabled,
        web_clock_enabled: input.web_clock_enabled,
        work_day_start_minutes: input.work_day_start_minutes,
        attendance_tolerance_minutes: input.attendance_tolerance_minutes,
        reminder_enabled: input.reminder_enabled,
        reminder_delay_minutes: input.reminder_delay_minutes,
        reminder_quiet_start_minutes: input.reminder_quiet_start_minutes,
        reminder_quiet_end_minutes: input.reminder_quiet_end_minutes,
        reminder_manager_escalation_minutes: input.reminder_manager_escalation_minutes,
    };
    let config = map_domain(validate_attendance_policy(&domain_input))?;
    lock_feature_configuration(tx, &u.org).await?;
    lock_team_operations(tx, &u.org, team_id, &[&u.id]).await?;
    require_attendance_manager(tx, u, team_id, false).await?;
    let head_version: Option<i32> = sqlx::query_scalar(r#"SELECT version FROM "TeamAttendancePolicy" WHERE "organizationId"=$1 AND "teamId"=$2 ORDER BY version DESC LIMIT 1"#).bind(&u.org).bind(team_id).fetch_optional(&mut *tx).await?;
    if config.effective_from.to_string() < today_iso(&config.time_zone, now) {
        let punches: i64 =
            sqlx::query_scalar(r#"SELECT COUNT(*) FROM "AttendancePunch" WHERE "organizationId"=$1 AND "teamId"=$2"#)
                .bind(&u.org)
                .bind(team_id)
                .fetch_one(&mut *tx)
                .await?;
        let corrections: i64 = sqlx::query_scalar(
            r#"SELECT COUNT(*) FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "teamId"=$2"#,
        )
        .bind(&u.org)
        .bind(team_id)
        .fetch_one(&mut *tx)
        .await?;
        if punches > 0 || corrections > 0 {
            return Err(Problem::rule(
                StatusCode::BAD_REQUEST,
                "past_policy",
                "Une règle de pointage ne peut pas modifier les journées passées. Choisissez aujourd’hui ou une date future.",
            ));
        }
    }
    if head_version.unwrap_or(0) != expected_version {
        return Err(conflict_msg("stale_policy", "Les paramètres ont changé. Rechargez la page."));
    }
    let id = Uuid::new_v4().simple().to_string();
    let saved=sqlx::query(r#"INSERT INTO "TeamAttendancePolicy" ("id","organizationId","teamId",version,"effectiveFrom","timeZone","attendanceEnabled","webClockEnabled","deviceClockEnabled","workDayStartMinutes","attendanceToleranceMinutes","reminderEnabled","reminderDelayMinutes","reminderQuietStartMinutes","reminderQuietEndMinutes","reminderManagerEscalationMinutes","createdById","createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false,$9,$10,$11,$12,$13,$14,$15,$16,now()) RETURNING *"#)
        .bind(&id).bind(&u.org).bind(team_id).bind(expected_version + 1).bind(config.effective_from.to_string()).bind(&config.time_zone)
        .bind(config.attendance_enabled).bind(config.web_clock_enabled).bind(config.work_day_start_minutes).bind(config.attendance_tolerance_minutes)
        .bind(config.reminder_enabled).bind(config.reminder_delay_minutes).bind(config.reminder_quiet_start_minutes).bind(config.reminder_quiet_end_minutes).bind(config.reminder_manager_escalation_minutes).bind(&u.id)
        .fetch_one(&mut *tx).await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "attendance.policy.revised",
        "TeamAttendancePolicy",
        &id,
        json!({"teamId": team_id, "version": expected_version + 1, "effectiveFrom": config.effective_from.to_string()}),
    )
    .await?;
    row_policy(&saved)
}
async fn assert_correction_no_overlap(
    tx: PgTx<'_>,
    org: &str,
    team_id: &str,
    user_id: &str,
    work_date: &str,
    points: &[AttendancePoint],
) -> Result<()> {
    if points.is_empty() {
        return Ok(());
    }
    let mut sessions: Vec<(i64, i64)> = Vec::new();
    let mut start: Option<i64> = None;
    for p in points {
        if p.kind == AttendanceKind::In {
            start = Some(p.at);
        } else if p.kind == AttendanceKind::Out
            && let Some(s) = start.take()
        {
            sessions.push((s, p.at));
        }
    }
    let from = parse_iso_date(work_date)?
        .checked_sub_days(chrono::Days::new(3))
        .unwrap_or(parse_iso_date(work_date)?)
        .to_string();
    let to = parse_iso_date(work_date)?
        .checked_add_days(chrono::Days::new(3))
        .unwrap_or(parse_iso_date(work_date)?)
        .to_string();
    let mut days: Vec<(String, String)> = Vec::new();
    let raw_days = sqlx::query(r#"SELECT DISTINCT "teamId", "workDate" FROM "AttendancePunch" WHERE "organizationId"=$1 AND "userId"=$2 AND "workDate">=$3 AND "workDate"<=$4 LIMIT 101"#).bind(org).bind(user_id).bind(&from).bind(&to).fetch_all(&mut *tx).await?;
    for r in &raw_days {
        days.push((r.try_get("teamId")?, r.try_get("workDate")?));
    }
    let corr_days = sqlx::query(r#"SELECT DISTINCT "teamId", "workDate" FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "userId"=$2 AND "workDate">=$3 AND "workDate"<=$4 AND status='APPROVED' LIMIT 101"#).bind(org).bind(user_id).bind(&from).bind(&to).fetch_all(&mut *tx).await?;
    for r in &corr_days {
        days.push((r.try_get("teamId")?, r.try_get("workDate")?));
    }
    if raw_days.len() > 100 || corr_days.len() > 100 {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "attendance_limit",
            "Trop de journées voisines à vérifier. Contactez un administrateur.",
        ));
    }
    days.sort();
    days.dedup();
    if let Some(latest) = sqlx::query(r#"SELECT "teamId", "workDate" FROM "AttendancePunch" WHERE "organizationId"=$1 AND "userId"=$2 ORDER BY "occurredAt" DESC, id DESC LIMIT 1"#).bind(org).bind(user_id).fetch_optional(&mut *tx).await? {
        let pair = (latest.try_get("teamId")?, latest.try_get("workDate")?); if !days.contains(&pair) { days.push(pair); }
    }
    for (other_team, other_date) in days {
        if other_team == team_id && other_date == work_date {
            continue;
        }
        let day = day_snapshot(tx, org, &other_team, user_id, &other_date).await?;
        let mut begin: Option<i64> = None;
        for p in &day.analysis.points {
            if p.kind == AttendanceKind::In {
                begin = Some(p.at);
            } else if p.kind == AttendanceKind::Out
                && let Some(b) = begin.take()
                && sessions.iter().any(|(a, bb)| *a < p.at && *bb > b)
            {
                return Err(conflict_msg(
                    "attendance_overlap",
                    "La correction chevauche un autre service de cette personne. Corrigez d’abord les horaires concernés.",
                ));
            }
        }
        if let Some(b) = begin
            && sessions.iter().any(|(_, bb)| *bb > b)
        {
            return Err(conflict_msg(
                "attendance_overlap",
                "Un autre service est encore ouvert. Terminez-le ou corrigez-le avant cette proposition.",
            ));
        }
    }
    Ok(())
}
async fn notify_correction_managers(
    tx: PgTx<'_>,
    org: &str,
    team_id: &str,
    user_id: &str,
    work_date: &str,
    correction_id: &str,
) -> Result<()> {
    let mut ids: Vec<String> = Vec::new();
    if let Some(mgr) =
        sqlx::query_scalar::<_, Option<String>>(r#"SELECT "managerId" FROM "Team" WHERE id=$1 AND "organizationId"=$2"#)
            .bind(team_id)
            .bind(org)
            .fetch_optional(&mut *tx)
            .await?
            .flatten()
        && !ids.contains(&mgr)
    {
        ids.push(mgr);
    }
    let editors: Vec<String> = sqlx::query_scalar(r#"SELECT e."userId" FROM "TeamRuleEditor" e JOIN "Team" t ON t.id=e."teamId" AND t."organizationId"=$2 WHERE e."teamId"=$1 AND e.role IN ('OWNER','DEPUTY')"#).bind(team_id).bind(org).fetch_all(&mut *tx).await?;
    for id in editors {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids.retain(|id| id != user_id);
    let mut notified = 0usize;
    for recipient in &ids {
        let active = sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT 1 FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL AND "notifyApprovals")"#).bind(recipient).bind(org).fetch_one(&mut *tx).await?;
        if !active {
            continue;
        }
        let perms = acl::active_permissions(tx, org, recipient, false).await?.unwrap_or_default();
        if !perms.contains("team.manage") && !perms.contains("coverage.rule.manage.assigned") {
            continue;
        }
        notify::notify(
            tx,
            org,
            notify::Notice {
                user_id: recipient,
                kind: "attendance_correction_requested",
                title: "Une correction de pointage attend votre décision",
                body: None,
                url: Some(&format!(
                    "/pointage?teamId={}&date={}&userId={}",
                    url_encode(team_id),
                    work_date,
                    url_encode(user_id)
                )),
                key: Some(&format!("attendance:correction:{correction_id}:requested:{recipient}")),
                email_request_id: None,
            },
        )
        .await?;
        notified += 1;
    }
    if notified > 0 {
        return Ok(());
    }
    let fallback: Vec<String> = sqlx::query_scalar(r#"SELECT id FROM "User" WHERE "organizationId"=$1 AND status='ACTIVE' AND "deletedAt" IS NULL AND "notifyApprovals" AND id<>$2 AND ( "isSuperAdmin" OR EXISTS(SELECT 1 FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" AND r."organizationId"=$1 WHERE a."userId"="User".id AND r.permissions @> jsonb_build_array('team.manage')) OR EXISTS(SELECT 1 FROM "UserPermissionOverride" o WHERE o."userId"="User".id AND o.permission='team.manage' AND o.effect='ALLOW')) ORDER BY id ASC LIMIT 101"#).bind(org).bind(user_id).fetch_all(&mut *tx).await?;
    for recipient in fallback.into_iter().take(100) {
        if acl::active_permissions(tx, org, &recipient, false).await?.unwrap_or_default().contains("team.manage") {
            notify::notify(
                tx,
                org,
                notify::Notice {
                    user_id: &recipient,
                    kind: "attendance_correction_requested",
                    title: "Une correction de pointage attend votre décision",
                    body: None,
                    url: Some(&format!(
                        "/pointage?teamId={}&date={}&userId={}",
                        url_encode(team_id),
                        work_date,
                        url_encode(user_id)
                    )),
                    key: Some(&format!("attendance:correction:{correction_id}:requested:{recipient}")),
                    email_request_id: None,
                },
            )
            .await?;
        }
    }
    Ok(())
}
pub(super) fn url_encode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}
async fn notify_attendance_decision(
    tx: PgTx<'_>,
    org: &str,
    user_id: &str,
    team_id: &str,
    work_date: &str,
    source_key: &str,
    title: &str,
) -> Result<()> {
    let ok = sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT 1 FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL AND "notifyDecisions")"#).bind(user_id).bind(org).fetch_one(&mut *tx).await?;
    if ok {
        notify::notify(
            tx,
            org,
            notify::Notice {
                user_id,
                kind: "attendance_decision",
                title,
                body: None,
                url: Some(&format!("/pointage?teamId={}&date={}", url_encode(team_id), work_date)),
                key: Some(source_key),
                email_request_id: None,
            },
        )
        .await?;
    }
    Ok(())
}
#[allow(clippy::too_many_arguments)]
pub(super) async fn record_attendance_punch(
    tx: PgTx<'_>,
    org: &str,
    team_id: &str,
    user_id: &str,
    kind: AttendanceKind,
    occurred_at_ms: i64,
    source_key: &str,
    payload_hash: &str,
    actor_id: Option<&str>,
) -> Result<Value> {
    let existing = sqlx::query(r#"SELECT *,kind::text AS kind,source::text AS source FROM "AttendancePunch" WHERE "organizationId"=$1 AND "sourceKey"=$2"#).bind(org).bind(source_key).fetch_optional(&mut *tx).await?;
    if let Some(row) = existing {
        let p = row_punch(&row)?;
        if p.payload_hash != payload_hash
            || p.user_id != user_id
            || p.team_id != team_id
            || p.kind != kind_str(kind)
            || p.source != "WEB"
        {
            return Err(conflict_msg(
                "idempotency_conflict",
                "Cet identifiant d’événement a déjà été utilisé avec un autre contenu.",
            ));
        }
        return Ok(
            json!({"id": p.id, "kind": p.kind, "timeZone": p.time_zone, "workDate": p.work_date, "occurredAt": expected::iso(p.occurred_at), "replayed": true}),
        );
    }
    let features = get_feature_state(tx, org, team_id).await?;
    if (!features.enabled.get("attendance").copied().unwrap_or(false)
        || !features.enabled.get("attendance_web").copied().unwrap_or(false))
        && !matches!(kind, AttendanceKind::Out | AttendanceKind::BreakEnd)
    {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "Les nouvelles entrées et pauses sont désactivées. Vous pouvez terminer la session déjà ouverte.",
        ));
    }
    let previous = latest_attendance(tx, org, user_id).await?;
    let newest_corr = sqlx::query(r#"SELECT *,status::text AS status FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "userId"=$2 AND status='APPROVED' ORDER BY "workDate" DESC, "reviewedAt" DESC NULLS LAST, id DESC LIMIT 1"#).bind(org).bind(user_id).fetch_optional(&mut *tx).await?.as_ref().map(row_correction).transpose()?;
    let corrected_last_at = newest_corr
        .as_ref()
        .map(|c| correction_payload(&c.proposed_punches).0.iter().map(|p| p.at).max().unwrap_or(0))
        .unwrap_or(0);
    if occurred_at_ms <= corrected_last_at {
        return Err(conflict_msg(
            "event_order",
            "Cet horaire est déjà couvert par une correction approuvée. Faites une nouvelle correction justifiée.",
        ));
    }
    let open = previous.as_ref().filter(|(_, s)| s.analysis.state != AttendanceState::Outside).cloned();
    if let Some((p, _)) = &open
        && p.team_id != team_id
    {
        return Err(conflict_msg("other_team_session", "Terminez le pointage déjà ouvert dans l’autre équipe."));
    }
    if let Some((p, s)) = &previous
        && occurred_at_ms <= std::cmp::max(naive_to_ms(p.occurred_at), s.analysis.last_at.unwrap_or(0))
    {
        return Err(conflict_msg(
            "event_order",
            "Cet horodatage précède un événement déjà enregistré. Faites une correction justifiée.",
        ));
    }
    map_domain(assert_attendance_transition(
        open.as_ref().map(|(_, s)| s.analysis.state).unwrap_or(AttendanceState::Outside),
        kind,
    ))?;
    let mut policy: Option<PolicyRow> = None;
    let mut work_date: Option<String> = None;
    if let Some((p, _)) = &open {
        policy = attendance_policy_by_id(tx, org, &p.policy_id).await?;
        work_date = Some(p.work_date.clone());
    }
    if open.is_none() {
        if let Some((wd, _, pol)) = entry_context(tx, org, team_id, user_id, occurred_at_ms).await? {
            work_date = Some(wd.to_string());
            policy = pol;
        }
        if policy.as_ref().map(|p| !p.attendance_enabled || !p.web_clock_enabled).unwrap_or(true) {
            return Err(denied_msg("Le pointage par ce canal n’est pas activé pour cette équipe et cette journée."));
        }
    }
    let (Some(policy), Some(work_date)) = (policy, work_date) else {
        return Err(denied_msg("Le pointage n’est pas configuré pour cette journée."));
    };
    if open.is_none() || !matches!(kind, AttendanceKind::Out | AttendanceKind::BreakEnd) {
        require_attendance_member(tx, org, team_id, user_id, &work_date).await?;
    }
    let id = Uuid::new_v4().simple().to_string();
    sqlx::query(r#"INSERT INTO "AttendancePunch" ("id","organizationId","teamId","userId","kind","occurredAt","recordedAt","workDate","timeZone","source","sourceKey","payloadHash","policyId","deviceId") VALUES ($1,$2,$3,$4,$5::text::"AttendancePunchKind",$6,now(),$7,$8,'WEB',$9,$10,$11,NULL)"#)
        .bind(&id).bind(org).bind(team_id).bind(user_id).bind(kind_str(kind)).bind(PgCivil(ms_to_naive(occurred_at_ms)?)).bind(&work_date).bind(open.as_ref().map(|(p, _)| p.time_zone.as_str()).unwrap_or(&policy.time_zone)).bind(source_key).bind(payload_hash).bind(&policy.id)
        .execute(&mut *tx).await?;
    notify::audit(
        tx,
        org,
        actor_id,
        "attendance.punch.recorded",
        "AttendancePunch",
        &id,
        json!({"teamId": team_id, "source": "WEB", "kind": kind_str(kind)}),
    )
    .await?;
    Ok(
        json!({"id": id, "kind": kind_str(kind), "timeZone": open.as_ref().map(|(p, _)| p.time_zone.clone()).unwrap_or(policy.time_zone), "workDate": work_date, "occurredAt": expected::iso(ms_to_naive(occurred_at_ms)?), "replayed": false}),
    )
}
pub(super) async fn record_web_attendance(
    tx: PgTx<'_>,
    u: &User,
    input: &RecordWebInput,
    now: Option<i64>,
) -> Result<Value> {
    let now = now.unwrap_or_else(now_ms);
    if input.event_id.is_empty()
        || input.event_id.len() > 100
        || !input.event_id.chars().all(|c| c.is_ascii_alphanumeric() || "._:-".contains(c))
    {
        return Err(Problem::rule(StatusCode::BAD_REQUEST, "invalid_event_id", "Rechargez la page pour pointer."));
    }
    if input.snapshot_token.len() != 64
        || !input.snapshot_token.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return Err(conflict_msg(
            "stale_clock",
            "Votre état de pointage doit être actualisé. Vérifiez-le avant de choisir une nouvelle action.",
        ));
    }
    lock_feature_configuration(tx, &u.org).await?;
    lock_team_operations(tx, &u.org, &input.team_id, &[&u.id]).await?;
    require_person(tx, &u.org, &u.id).await?;
    let source_key = format!("web:{}:{}", u.id, input.event_id);
    let exists: bool = sqlx::query_scalar(
        r#"SELECT EXISTS(SELECT 1 FROM "AttendancePunch" WHERE "organizationId"=$1 AND "sourceKey"=$2)"#,
    )
    .bind(&u.org)
    .bind(&source_key)
    .fetch_one(&mut *tx)
    .await?;
    if !exists {
        let current = current_attendance_clock(tx, u, &input.team_id, now).await?.0;
        if input.snapshot_token != current.snapshot_token {
            return Err(conflict_msg(
                "stale_clock",
                "Votre pointage a changé depuis l’affichage de cette action. Vérifiez l’état actualisé avant de continuer.",
            ));
        }
    }
    let payload_hash = hash_parts(&[
        input.team_id.clone(),
        u.id.clone(),
        kind_str(input.kind).to_string(),
        input.snapshot_token.clone(),
    ]);
    record_attendance_punch(tx, &u.org, &input.team_id, &u.id, input.kind, now, &source_key, &payload_hash, Some(&u.id))
        .await
}
pub(super) async fn checked_correction_day(
    tx: PgTx<'_>,
    u: &User,
    input: &RequestCorrectionInput,
    now: i64,
) -> Result<DaySnapshot> {
    require_day_access(tx, u, &input.team_id, &u.id, &input.work_date).await?;
    let day = day_snapshot(tx, &u.org, &input.team_id, &u.id, &input.work_date).await?;
    let (can_request, _) =
        attendance_feature_actions(tx, &u.org, &input.team_id, &u.id, &input.work_date, &day, now).await?;
    if !can_request {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "Les nouvelles corrections sont désactivées, ou cette journée ne porte pas de source antérieure à l’arrêt du pointage. Les propositions déjà transmises restent traitables.",
        ));
    }
    if day.policy.as_ref().is_none_or(|p| !p.attendance_enabled) && day.raw.is_empty() {
        return Err(denied_msg("Le pointage n’était pas configuré pour cette journée."));
    }
    if input.work_date > today_iso(&day.time_zone, now) || input.points.iter().any(|p| p.at > now) {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "future_correction",
            "Une correction ne peut pas porter sur des horaires futurs.",
        ));
    }
    for point in input.points.iter().filter(|p| p.kind == AttendanceKind::In) {
        let wd = map_domain(attendance_work_date(
            point.at,
            &day.time_zone,
            day.policy.as_ref().map(|p| p.work_day_start_minutes).unwrap_or(0),
        ))?;
        if wd.to_string() == input.work_date {
            continue;
        }
        if let Some((_, published, _)) = entry_context(tx, &u.org, &input.team_id, &u.id, point.at).await?
            && published.map(|d| d.to_string()).as_deref() == Some(input.work_date.as_str())
        {
            continue;
        }
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "wrong_work_day",
            "Chaque entrée doit appartenir à la journée de travail choisie ou à son service publié.",
        ));
    }
    assert_correction_no_overlap(tx, &u.org, &input.team_id, &u.id, &input.work_date, &input.points).await?;
    if day.fingerprint != input.fingerprint {
        return Err(conflict_msg(
            "stale_attendance",
            "La journée a changé. Rechargez-la avant de proposer une correction.",
        ));
    }
    if day.corrections.iter().any(|c| c.get("status").and_then(Value::as_str) == Some("PENDING")) {
        return Err(conflict_msg(
            "pending_correction",
            "Une correction attend déjà une validation pour cette journée.",
        ));
    }
    Ok(day)
}

pub(super) async fn request_attendance_correction(
    tx: PgTx<'_>,
    u: &User,
    input: &RequestCorrectionInput,
    now: Option<i64>,
) -> Result<Value> {
    let now = now.unwrap_or_else(now_ms);
    let proposal = map_domain(validate_attendance_correction(&input.points, &input.reason))?;
    valid_date(&input.work_date)?;
    lock_feature_configuration(tx, &u.org).await?;
    lock_team_operations(tx, &u.org, &input.team_id, &[&u.id]).await?;
    let day = checked_correction_day(tx, u, input, now).await?;
    let id = Uuid::new_v4().simple().to_string();
    let proposed = json!({"points": proposal.points, "sourcePunchIds": day.raw.iter().filter_map(|r| r.get("id").and_then(Value::as_str)).collect::<Vec<_>>()});
    sqlx::query(r#"INSERT INTO "AttendanceCorrection" ("id","organizationId","teamId","userId","workDate","timeZone","proposedPunches","reason",status,"requestedById","version","createdAt","sourceFingerprint") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,'PENDING',$9,1,now(),$10)"#)
        .bind(&id).bind(&u.org).bind(&input.team_id).bind(&u.id).bind(&input.work_date).bind(&day.time_zone).bind(proposed).bind(&proposal.reason).bind(&u.id).bind(&day.fingerprint)
        .execute(&mut *tx).await?;
    notify_correction_managers(tx, &u.org, &input.team_id, &u.id, &input.work_date, &id).await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "attendance.correction.requested",
        "AttendanceCorrection",
        &id,
        json!({"teamId": input.team_id, "workDate": input.work_date}),
    )
    .await?;
    Ok(json!({"id": id}))
}
pub(super) async fn review_attendance_correction(
    tx: PgTx<'_>,
    u: &User,
    input: &ReviewCorrectionInput,
) -> Result<Value> {
    if input.comment.as_deref().map(|c| c.encode_utf16().count()).unwrap_or(0) > 2000 {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "invalid_comment",
            "Le commentaire est limité à 2 000 caractères.",
        ));
    }
    lock_feature_configuration(tx, &u.org).await?;
    let row = sqlx::query(
        r#"SELECT *,status::text AS status FROM "AttendanceCorrection" WHERE id=$1 AND "organizationId"=$2"#,
    )
    .bind(&input.correction_id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?
    .as_ref()
    .map(row_correction)
    .transpose()?
    .ok_or_else(|| not_found_msg("Correction"))?;
    lock_team_operations(tx, &u.org, &row.team_id, &[&u.id, &row.user_id]).await?;
    require_attendance_manager(tx, u, &row.team_id, row.status == "PENDING").await?;
    if row.user_id == u.id {
        return Err(denied_msg("Une autre personne habilitée doit valider votre correction."));
    }
    if row.version != input.expected_version || row.status != "PENDING" {
        return Err(conflict_msg("stale_correction", "Cette correction a déjà été traitée. Rechargez la page."));
    }
    let day = day_snapshot(tx, &u.org, &row.team_id, &row.user_id, &row.work_date).await?;
    if input.fingerprint != day.fingerprint || (input.approve && row.source_fingerprint != day.fingerprint) {
        return Err(conflict_msg(
            "stale_attendance",
            "Les sources ont changé. Refusez la proposition dépassée après relecture, puis demandez une nouvelle correction.",
        ));
    }
    if input.approve {
        assert_correction_no_overlap(
            tx,
            &u.org,
            &row.team_id,
            &row.user_id,
            &row.work_date,
            &correction_payload(&row.proposed_punches).0,
        )
        .await?;
    }
    sqlx::query(r#"UPDATE "AttendanceCorrection" SET status=$2::text::"AttendanceCorrectionStatus", version=version+1, "reviewedById"=$3, "reviewedAt"=now(), "reviewComment"=$4 WHERE id=$1 AND "organizationId"=$5"#)
        .bind(&row.id).bind(if input.approve { "APPROVED" } else { "REJECTED" }).bind(&u.id).bind(input.comment.as_deref().map(str::trim).filter(|s| !s.is_empty())).bind(&u.org)
        .execute(&mut *tx).await?;
    notify_attendance_decision(
        tx,
        &u.org,
        &row.user_id,
        &row.team_id,
        &row.work_date,
        &format!("attendance:correction:{}:reviewed", row.id),
        if input.approve {
            "Votre correction de pointage est approuvée"
        } else {
            "Votre correction de pointage est refusée"
        },
    )
    .await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        if input.approve { "attendance.correction.approved" } else { "attendance.correction.rejected" },
        "AttendanceCorrection",
        &row.id,
        json!({}),
    )
    .await?;
    Ok(json!({"id": row.id}))
}
pub(super) async fn withdraw_attendance_correction(
    tx: PgTx<'_>,
    u: &User,
    input: &WithdrawCorrectionInput,
) -> Result<Value> {
    let row = sqlx::query(
        r#"SELECT *,status::text AS status FROM "AttendanceCorrection" WHERE id=$1 AND "organizationId"=$2"#,
    )
    .bind(&input.correction_id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?
    .as_ref()
    .map(row_correction)
    .transpose()?
    .filter(|r| r.requested_by_id == u.id)
    .ok_or_else(|| not_found_msg("Correction"))?;
    lock_team_operations(tx, &u.org, &row.team_id, &[&u.id]).await?;
    if row.version != input.expected_version || row.status != "PENDING" {
        return Err(conflict_msg(
            "stale_correction",
            "Cette correction a déjà été traitée ou retirée. Rechargez la page.",
        ));
    }
    sqlx::query(r#"UPDATE "AttendanceCorrection" SET status='WITHDRAWN', version=version+1 WHERE id=$1 AND "organizationId"=$2 AND "userId"=$3"#)
        .bind(&row.id).bind(&u.org).bind(&u.id)
        .execute(&mut *tx)
        .await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "attendance.correction.withdrawn",
        "AttendanceCorrection",
        &row.id,
        json!({"teamId": row.team_id, "workDate": row.work_date}),
    )
    .await?;
    Ok(json!({"id": row.id}))
}
pub(super) async fn approve_attendance_day(
    tx: PgTx<'_>,
    u: &User,
    input: &ApproveDayInput,
    now: Option<i64>,
) -> Result<Value> {
    let now = now.unwrap_or_else(now_ms);
    lock_feature_configuration(tx, &u.org).await?;
    lock_team_operations(tx, &u.org, &input.team_id, &[&u.id, &input.user_id]).await?;
    require_attendance_manager(tx, u, &input.team_id, false).await?;
    if u.id == input.user_id {
        return Err(denied_msg("Une autre personne habilitée doit valider votre journée."));
    }
    require_day_access(tx, u, &input.team_id, &input.user_id, &input.work_date).await?;
    let day = day_snapshot(tx, &u.org, &input.team_id, &input.user_id, &input.work_date).await?;
    let (_, can_approve) =
        attendance_feature_actions(tx, &u.org, &input.team_id, &input.user_id, &input.work_date, &day, now).await?;
    if !can_approve {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "Les nouvelles validations de journée sont désactivées pour cette équipe. Les corrections déjà demandées restent traitables.",
        ));
    }
    if day.fingerprint != input.fingerprint
        || (day.approval.as_ref().and_then(|a| a.get("version").and_then(Value::as_i64)).unwrap_or(0) as i32)
            != input.expected_version
    {
        return Err(conflict_msg("stale_attendance", "La journée a changé. Rechargez-la avant validation."));
    }
    if day.variance.get("status").and_then(Value::as_str) == Some("DISABLED") {
        return Err(denied_msg("Le pointage n’est pas activé pour cette journée."));
    }
    if !day.analysis.complete
        || day.corrections.iter().any(|c| c.get("status").and_then(Value::as_str) == Some("PENDING"))
    {
        return Err(conflict_msg(
            "incomplete_attendance",
            "Terminez les pointages et traitez la correction en attente avant de valider.",
        ));
    }
    if input.work_date > today_iso(&day.time_zone, now) {
        return Err(denied_msg("Une journée future ne peut pas être validée."));
    }
    if day.analysis.worked_milliseconds > ATTENDANCE_LONG_SESSION_MINUTES * 60_000
        && !input.confirm_long_session.unwrap_or(false)
    {
        return Err(conflict_msg(
            "long_session_confirmation",
            &format!(
                "Cette journée compte plus de {} heures de travail : vérifiez une sortie oubliée. Pour la valider telle quelle, confirmez explicitement.",
                ATTENDANCE_LONG_SESSION_MINUTES / 60
            ),
        ));
    }
    let previous = sqlx::query(r#"SELECT * FROM "AttendanceDayApproval" WHERE "organizationId"=$1 AND "teamId"=$2 AND "userId"=$3 AND "workDate"=$4"#).bind(&u.org).bind(&input.team_id).bind(&input.user_id).bind(&input.work_date).fetch_optional(&mut *tx).await?.as_ref().map(row_approval).transpose()?;
    let id = previous.as_ref().map(|p| p.id.clone()).unwrap_or_else(|| Uuid::new_v4().simple().to_string());
    if previous.is_some() {
        sqlx::query(r#"UPDATE "AttendanceDayApproval" SET "sourceFingerprint"=$2, "approvedMilliseconds"=$3, "approvedById"=$4, "approvedAt"=now(), version=$5 WHERE id=$1 AND "organizationId"=$6 AND "teamId"=$7 AND "userId"=$8"#).bind(&id).bind(&day.fingerprint).bind(day.analysis.worked_milliseconds).bind(&u.id).bind(input.expected_version + 1).bind(&u.org).bind(&input.team_id).bind(&input.user_id).execute(&mut *tx).await?;
    } else {
        sqlx::query(r#"INSERT INTO "AttendanceDayApproval" ("id","organizationId","teamId","userId","workDate","sourceFingerprint","approvedMilliseconds","approvedById","approvedAt",version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),$9)"#).bind(&id).bind(&u.org).bind(&input.team_id).bind(&input.user_id).bind(&input.work_date).bind(&day.fingerprint).bind(day.analysis.worked_milliseconds).bind(&u.id).bind(input.expected_version + 1).execute(&mut *tx).await?;
    }
    notify_attendance_decision(
        tx,
        &u.org,
        &input.user_id,
        &input.team_id,
        &input.work_date,
        &format!("attendance:day:{}:approved:{}", id, input.expected_version + 1),
        "Votre journée de pointage est validée",
    )
    .await?;
    notify::audit(tx, &u.org, Some(&u.id), "attendance.day.approved", "AttendanceDayApproval", &id, json!({"teamId": input.team_id, "workDate": input.work_date, "approvedMilliseconds": day.analysis.worked_milliseconds, "sourceFingerprint": day.fingerprint, "version": input.expected_version + 1, "previous": previous.map(|p| json!({"approvedMilliseconds": p.approved_milliseconds, "sourceFingerprint": p.source_fingerprint, "version": p.version}))})).await?;
    Ok(json!({"id": id}))
}
pub(super) async fn attendance_workspace(
    tx: PgTx<'_>,
    u: &User,
    requested_team_id: Option<&str>,
    requested_date: Option<&str>,
    requested_user_id: Option<&str>,
    include_overview: bool,
    now: Option<i64>,
) -> Result<Value> {
    let now = now.unwrap_or_else(now_ms);
    let today = today_iso(&u.zone.to_string(), now);
    let selected = requested_date.filter(|d| parse_iso_date(d).is_ok());
    let explicit_date = selected.is_some();
    let mut date = selected.unwrap_or(&today).to_string();
    let active = sqlx::query(r#"SELECT id,"primaryTeamId" FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL"#).bind(&u.id).bind(&u.org).fetch_optional(&mut *tx).await?.ok_or_else(|| Problem::denied("Compte inactif."))?;
    let primary_team_id: Option<String> = active.try_get("primaryTeamId")?;
    let managed = list_attendance_managed_teams(tx, u).await?;
    let member_teams: Vec<TeamRef> = sqlx::query(r#"SELECT DISTINCT t.id,t.name FROM "Team" t WHERE t."organizationId"=$1 AND t.active AND (EXISTS(SELECT 1 FROM "User" uu WHERE uu.id=$2 AND uu."primaryTeamId"=t.id) OR EXISTS(SELECT 1 FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=$2 AND (m."startDate" IS NULL OR m."startDate"::date<=$3::text::date) AND (m."endDate" IS NULL OR m."endDate"::date>=$3::text::date))) ORDER BY t.name ASC"#).bind(&u.org).bind(&u.id).bind(&date).fetch_all(&mut *tx).await?.iter().map(team_ref).collect::<Result<_>>()?;
    let historic: Vec<String> = sqlx::query_scalar(r#"SELECT DISTINCT "teamId" FROM "AttendancePunch" WHERE "organizationId"=$1 AND "userId"=$2 ORDER BY "teamId" ASC LIMIT 100"#).bind(&u.org).bind(&u.id).fetch_all(&mut *tx).await?;
    let corrected: Vec<String> = sqlx::query_scalar(r#"SELECT DISTINCT "teamId" FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "userId"=$2 ORDER BY "teamId" ASC LIMIT 100"#).bind(&u.org).bind(&u.id).fetch_all(&mut *tx).await?;
    let latest = latest_attendance(tx, &u.org, &u.id).await?;
    let published_teams = current_published_member_teams(tx, &u.org, &u.id, now).await?;
    let archived_review = match requested_team_id {
        Some(tid) if !managed.iter().any(|t| t.id == tid) => archived_team_for_correction(tx, u, tid).await?,
        _ => None,
    };
    let mut traced_ids: Vec<String> = historic.iter().chain(corrected.iter()).cloned().collect();
    traced_ids.sort();
    traced_ids.dedup();
    let traced_teams = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,name FROM "Team" WHERE "organizationId"=$1 AND id=ANY($2) ORDER BY name,id"#,
    )
    .bind(&u.org)
    .bind(&traced_ids)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .map(|(id, name)| TeamRef { id, name })
    .collect::<Vec<_>>();
    let mut all_teams: Vec<TeamRef> = Vec::new();
    for t in member_teams
        .iter()
        .chain(published_teams.iter())
        .chain(traced_teams.iter())
        .chain(managed.iter())
        .chain(archived_review.as_ref())
    {
        if !all_teams.iter().any(|x| x.id == t.id) {
            all_teams.push(t.clone());
        }
    }
    let explicit_team = requested_team_id.filter(|tid| all_teams.iter().any(|t| t.id == *tid)).map(|s| s.to_string());
    let open_team =
        latest.as_ref().filter(|(_, s)| s.analysis.state != AttendanceState::Outside).map(|(p, _)| p.team_id.clone());
    let primary_team = member_teams.iter().find(|t| Some(t.id.clone()) == primary_team_id).map(|t| t.id.clone());
    let team_id = explicit_team.or(open_team).or(primary_team).or_else(|| all_teams.first().map(|t| t.id.clone()));
    let Some(team_id) = team_id else {
        return Ok(
            json!({"teams": all_teams, "managed": managed, "teamId": null, "date": date, "people": [], "overview": [], "userId": u.id, "day": null, "open": null, "currentPolicy": null}),
        );
    };
    let current_context = entry_context(tx, &u.org, &team_id, &u.id, now).await?;
    let current_policy = current_context.as_ref().and_then(|(_, _, p)| p.clone());
    if !explicit_date {
        date = latest
            .as_ref()
            .filter(|(p, s)| p.team_id == team_id && s.analysis.state != AttendanceState::Outside)
            .map(|(p, _)| p.work_date.clone())
            .or_else(|| current_context.as_ref().map(|(wd, _, _)| wd.to_string()))
            .unwrap_or(today.clone());
    }
    let can_manage =
        managed.iter().any(|t| t.id == team_id) || archived_review.as_ref().map(|t| t.id == team_id).unwrap_or(false);
    let mut people = Vec::new();
    if can_manage {
        let rows = sqlx::query(r#"SELECT DISTINCT u.id, u."firstName", u."lastName" FROM "User" u WHERE u."organizationId"=$1 AND ((u.status='ACTIVE' AND u."deletedAt" IS NULL AND (u."primaryTeamId"=$2 OR EXISTS(SELECT 1 FROM "TeamMembership" m WHERE m."teamId"=$2 AND m."userId"=u.id AND (m."startDate" IS NULL OR m."startDate"::date<=$3::text::date) AND (m."endDate" IS NULL OR m."endDate"::date>=$3::text::date)))) OR EXISTS(SELECT 1 FROM "AttendancePunch" p WHERE p."userId"=u.id AND p."teamId"=$2 AND p."organizationId"=$1 AND p."workDate"=$3) OR EXISTS(SELECT 1 FROM "AttendanceCorrection" c WHERE c."userId"=u.id AND c."teamId"=$2 AND c."organizationId"=$1 AND c."workDate"=$3)) ORDER BY u."lastName" ASC, u.id ASC LIMIT 501"#).bind(&u.org).bind(&team_id).bind(&date).fetch_all(&mut *tx).await?;
        if rows.len() > 500 {
            return Err(Problem::rule(
                StatusCode::BAD_REQUEST,
                "attendance_limit",
                "L’équipe dépasse 500 personnes. Consultez une équipe plus petite.",
            ));
        }
        for r in rows {
            people.push(json!({"id": r.try_get::<String,_>("id")?, "firstName": r.try_get::<String,_>("firstName")?, "lastName": r.try_get::<String,_>("lastName")?}));
        }
    }
    let mut overview = Vec::new();
    if can_manage && include_overview && !people.is_empty() {
        let ids = people
            .iter()
            .map(|p| p["id"].as_str().ok_or_else(Problem::internal).map(str::to_owned))
            .collect::<Result<Vec<_>>>()?;
        let day_date = parse_iso_date(&date)?;
        let batch = clock_batch::Batch::load(tx, &u.org, &team_id, day_date, day_date, None, &ids).await?;
        for person in &people {
            let pid = person.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
            let day = batch.day(&pid, day_date, now)?;
            let variance = day.variance.clone();
            overview.push(json!({"userId": pid, "name": format!("{} {}", person.get("firstName").and_then(Value::as_str).unwrap_or_default(), person.get("lastName").and_then(Value::as_str).unwrap_or_default()), "status": variance.get("status").cloned().unwrap_or(Value::Null), "expectedMinutes": day.expected.expected_minutes, "actualMinutes": variance.get("actualMinutes").cloned().unwrap_or(Value::Null), "pendingCorrections": day.corrections.iter().filter(|c| c.get("status").and_then(Value::as_str) == Some("PENDING")).count(), "approved": day.approval.as_ref().map(|a| a.get("current").and_then(Value::as_bool).unwrap_or(false)).unwrap_or(false)}));
        }
    }
    let user_id = if can_manage {
        requested_user_id
            .filter(|rid| people.iter().any(|p| p.get("id").and_then(Value::as_str) == Some(*rid)))
            .map(|s| s.to_string())
            .unwrap_or_else(|| u.id.clone())
    } else {
        u.id.clone()
    };
    let day = match get_attendance_day(tx, u, &team_id, &user_id, &date).await {
        Ok(d) => Some(d),
        Err(e) if user_id == u.id && matches!(e.0, StatusCode::FORBIDDEN | StatusCode::NOT_FOUND) => None,
        Err(e) => return Err(e),
    };
    let open = latest.as_ref().filter(|(_, s)| s.analysis.state != AttendanceState::Outside).map(|(p, s)| json!({"teamId": p.team_id, "workDate": p.work_date, "state": match s.analysis.state { AttendanceState::Outside => "OUTSIDE", AttendanceState::Working => "WORKING", AttendanceState::Break => "BREAK" }}));
    Ok(
        json!({"teams": all_teams, "managed": managed, "teamId": team_id, "date": date, "people": people, "overview": overview, "userId": user_id, "day": day, "open": open, "currentPolicy": current_policy}),
    )
}

fn team_ref(r: &sqlx::postgres::PgRow) -> Result<TeamRef> {
    Ok(TeamRef { id: r.try_get("id")?, name: r.try_get("name")? })
}

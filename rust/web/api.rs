use super::*;
use crate::{ledger, period::Period};
use axum::extract::Query;
use chrono::{NaiveDateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
pub(super) async fn me(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Json<Value>> {
    let u = User::require(u)?;
    let roles = acl::roles(&app.config, &u).await?;
    Ok(Json(json!({"id":u.id,"email":u.email,"firstName":u.first,"lastName":u.last,"displayName":u.display,
    "birthDate":u.birth,"birthdayVisible":u.birthday_visible,"role":u.role,"roles":roles,"primaryTeamId":u.team})))
}

#[derive(Serialize)]
pub(super) struct Type {
    pub id: String,
    pub code: String,
    pub label: String,
    pub unit: String,
}
#[derive(Serialize)]
pub(super) struct Dates {
    pub start: String,
    pub end: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Balance {
    #[serde(skip)]
    pub required: bool,
    #[serde(skip)]
    pub color: Option<String>,
    pub leave_type: Type,
    pub period: Dates,
    #[serde(flatten)]
    pub summary: ledger::Summary,
}

pub(super) async fn account_balances(c: &Config, u: &User) -> Result<Vec<Balance>> {
    let date = Utc::now().with_timezone(&u.zone).date_naive();
    let config = Period::parse(&u.settings);
    let (start, _) = config.bounds(config.year(date)).map_err(|_| Problem::internal())?;
    balances_for(c, u, &u.id, start).await
}
pub(super) async fn balances_for(
    c: &Config,
    u: &User,
    subject: &str,
    start: chrono::NaiveDate,
) -> Result<Vec<Balance>> {
    balances_in(&mut *c.pool.acquire().await?, u, subject, start).await
}
pub(super) async fn balances_in(
    tx: &mut sqlx::PgConnection,
    u: &User,
    subject: &str,
    start: chrono::NaiveDate,
) -> Result<Vec<Balance>> {
    balances_of_type(tx, u, subject, start, None).await
}

pub(super) async fn balances_of_type(
    tx: &mut sqlx::PgConnection,
    u: &User,
    subject: &str,
    start: chrono::NaiveDate,
    leave_type: Option<&str>,
) -> Result<Vec<Balance>> {
    let accounts=sqlx::query_as::<_,(String,String,String,String,String,String,bool,Option<String>,Value)>(r#"
        SELECT t.id,t.code,t.label,t.unit::text,a."periodStart",a."periodEnd",t."requiresBalance",t.color,
        COALESCE((SELECT jsonb_agg(entries) FROM (
            SELECT x.type,sum(x.quantity) AS quantity FROM "LeaveBalanceTransaction" x WHERE x."accountId"=a.id GROUP BY x.type
        ) entries),'[]'::jsonb)
        FROM "LeaveBalanceAccount" a
        JOIN "User" u ON u.id=a."userId" AND u."organizationId"=$2
        JOIN "LeaveType" t ON t.id=a."leaveTypeId" AND t."organizationId"=$2
        WHERE u.id=$1 AND t.active AND a."periodStart"=$3 AND ($4::text IS NULL OR t.id=$4) ORDER BY t."sortOrder",t.id"#)
        .bind(subject).bind(&u.org).bind(start.to_string()).bind(leave_type).fetch_all(tx).await?;
    accounts
        .into_iter()
        .map(|(id, code, label, unit, start, end, required, color, entries)| {
            let entries: Vec<ledger::Entry> = serde_json::from_value(entries).map_err(|_| Problem::internal())?;
            Ok(Balance {
                required,
                color: crate::daily::normalize_hex_color(color.as_deref()).ok().flatten(),
                leave_type: Type { id, code, label, unit },
                period: Dates { start, end },
                summary: ledger::summarize(&entries),
            })
        })
        .collect()
}
pub(super) async fn balances(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Json<Value>> {
    Ok(Json(json!({"items":account_balances(&app.config,&User::require(u)?).await?})))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Counters {
    pub pending_approvals: i64,
    pub unread_notifications: i64,
    pub unread_messages: i64,
}
pub(super) async fn shell(c: &Config, u: &User) -> Result<Counters> {
    let p = acl::permissions(c, u).await?;
    shell_counts(c, u, &p).await
}
pub(super) async fn shell_counts(c: &Config, u: &User, p: &std::collections::HashSet<&str>) -> Result<Counters> {
    counts_in(&mut *c.pool.acquire().await?, u, p).await
}
pub(super) async fn counts_in(
    tx: &mut sqlx::PgConnection,
    u: &User,
    p: &std::collections::HashSet<&str>,
) -> Result<Counters> {
    let (pending_approvals,unread_notifications,unread_messages)=sqlx::query_as::<_,(i64,i64,i64)>(r#"
        SELECT (SELECT count(DISTINCT r.id) FROM "ApprovalStep" s
            JOIN "LeaveRequest" r ON r.id=s."leaveRequestId"
            JOIN "User" owner ON owner.id=r."userId" AND owner."organizationId"=$2
            WHERE ($3 OR s."approverUserId"=$1) AND s.status='PENDING'
            AND r.status IN ('PENDING','CANCELLATION_PENDING','SHORTEN_PENDING')
            AND r."organizationId"=$2 AND r."userId"<>$1 AND s."requestVersion"=r.version
            AND s.sequence=(SELECT min(s2.sequence) FROM "ApprovalStep" s2 WHERE s2."leaveRequestId"=r.id
            AND s2.status='PENDING' AND s2."requestVersion"=r.version))
        + (SELECT count(*) FROM "BalanceAdjustmentRequest" a JOIN "User" owner ON owner.id=a."requesterId" AND owner."organizationId"=$2
            WHERE $4 AND a."organizationId"=$2 AND a."approverUserId"=$1 AND a."requesterId"<>$1 AND a.status='PENDING'),
        (SELECT count(*) FROM "Notification" n JOIN "User" u ON n."userId"=u.id WHERE u."organizationId"=$2 AND u.id=$1 AND n."readAt" IS NULL),
        (SELECT count(*) FROM "Message" WHERE $5 AND "organizationId"=$2 AND "recipientId"=$1 AND "readAt" IS NULL)"#)
        .bind(&u.id).bind(&u.org).bind(p.contains("request.approve.any")).bind(p.contains("balance.adjustment.approve.team")).bind(u.messaging).fetch_one(tx).await?;
    Ok(Counters { pending_approvals, unread_notifications, unread_messages })
}
pub(super) async fn counters(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Json<Counters>> {
    Ok(Json(shell(&app.config, &User::require(u)?).await?))
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Filters {
    pub status: Option<String>,
    pub page: Option<String>,
    pub page_size: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Leave {
    pub id: String,
    pub leave_type: Label,
    pub start_date: String,
    pub end_date: String,
    pub start_part: String,
    pub end_part: String,
    pub charged_quantity: f64,
    pub status: String,
    pub version: i32,
    pub submitted_at: Option<String>,
}
#[derive(Serialize)]
pub(super) struct Label {
    pub code: String,
    pub label: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Requests {
    pub items: Vec<Leave>,
    pub page: i64,
    pub page_size: i64,
    pub total: i64,
}
pub(super) async fn own_requests(c: &Config, u: &User, q: Filters) -> Result<Requests> {
    let int = |v: Option<String>, fallback| {
        v.and_then(|s| s.trim().parse::<i64>().ok()).filter(|n| *n != 0).unwrap_or(fallback).max(1)
    };
    let page = int(q.page, 1);
    let page_size = int(q.page_size, 25).min(100);
    let status = q.status.filter(|s| !s.is_empty());
    let scope = r#" FROM "LeaveRequest" r JOIN "LeaveType" t ON t.id=r."leaveTypeId" AND t."organizationId"=$2
        JOIN "User" u ON u.id=r."userId" AND u."organizationId"=$2
        WHERE r."userId"=$1 AND r."organizationId"=$2 AND ($3::text IS NULL OR r.status::text=$3)"#;
    let total = sqlx::query_scalar(&format!("SELECT count(*){scope}"))
        .bind(&u.id)
        .bind(&u.org)
        .bind(&status)
        .fetch_one(&c.pool)
        .await?;
    let rows=sqlx::query_as::<_,(String,String,String,String,String,String,String,f64,String,i32,Option<PgCivil<NaiveDateTime>>)>(&format!(r#"
        SELECT r.id,t.code,t.label,r."startDate",r."endDate",r."startPart"::text,r."endPart"::text,r."chargedQuantity"::float8,r.status::text,r.version,r."submittedAt"
        {scope} ORDER BY r."startDate" DESC,r.id LIMIT $4 OFFSET $5"#))
        .bind(&u.id).bind(&u.org).bind(&status).bind(page_size).bind((page-1).saturating_mul(page_size)).fetch_all(&c.pool).await?;
    let items = rows
        .into_iter()
        .map(
            |(
                id,
                code,
                label,
                start_date,
                end_date,
                start_part,
                end_part,
                charged_quantity,
                status,
                version,
                submitted,
            )| Leave {
                id,
                leave_type: Label { code, label },
                start_date,
                end_date,
                start_part,
                end_part,
                charged_quantity,
                status,
                version,
                submitted_at: submitted.map(|PgCivil(d)| d.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true)),
            },
        )
        .collect();
    Ok(Requests { items, page, page_size, total })
}
pub(super) async fn requests(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Filters>,
) -> Result<Json<Requests>> {
    Ok(Json(own_requests(&app.config, &User::require(u)?, q).await?))
}

use super::*;
use crate::decisions::{EMAIL_TTL_MS, EmailPreference, email_preference, safe_notification_target};
use chrono::Utc;
use sqlx::{PgConnection, Row};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NotifyResult {
    Created,
    Existing,
    Skipped,
}

#[derive(Default)]
pub struct Notice<'a> {
    pub user_id: &'a str,
    pub kind: &'a str,
    pub title: &'a str,
    pub body: Option<&'a str>,
    pub url: Option<&'a str>,
    pub key: Option<&'a str>,
    pub email_request_id: Option<&'a str>,
}

const DECISION_TYPES: [&str; 7] = [
    "request_approved",
    "request_rejected",
    "changes_requested",
    "cancellation_approved",
    "cancellation_rejected",
    "balance_adjustment_approved",
    "balance_adjustment_rejected",
];

const APPROVAL_TYPES: [&str; 5] = [
    "approval_requested",
    "cancellation_requested",
    "request_cancelled",
    "balance_adjustment_requested",
    "balance_adjustment_reassigned",
];

pub(super) async fn audit(
    tx: &mut PgConnection,
    org: &str,
    actor: Option<&str>,
    action: &str,
    subject_type: &str,
    subject_id: &str,
    data: Value,
) -> Result<()> {
    sqlx::query(
        r#"INSERT INTO "AuditEvent" ("id", "organizationId", "actorId", "action", "subjectType", "subjectId", "data", "createdAt") VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, now())"#,
    )
    .bind(Uuid::new_v4().simple().to_string())
    .bind(org)
    .bind(actor)
    .bind(action)
    .bind(subject_type)
    .bind((!subject_id.is_empty()).then_some(subject_id))
    .bind(data)
    .execute(&mut *tx)
    .await?;
    Ok(())
}

pub(super) async fn enqueue_email(
    tx: &mut PgConnection,
    org: &str,
    user_id: &str,
    source_key: &str,
    event_type: &str,
    action_url: &str,
    request: Option<(&str, Option<i32>)>,
) -> Result<()> {
    if safe_notification_target(Some(action_url)) != action_url {
        return Err(Problem::rule(StatusCode::BAD_REQUEST, "email_action_url_invalid", "email_action_url_invalid"));
    }
    let (request_id, version) = request.map_or((None, None), |(id, v)| (Some(id), v));
    let pref = email_preference(event_type);
    let row = sqlx::query(
        r#"SELECT "notifyApprovals", "notifyDecisions", "notifyReminders" FROM "User" WHERE "id" = $1 AND "organizationId" = $2 AND status='ACTIVE' AND "deletedAt" IS NULL AND ($3::text IS NULL OR EXISTS (SELECT FROM "LeaveRequest" WHERE id=$3 AND "organizationId"=$2))"#,
    )
    .bind(user_id)
    .bind(org).bind(request_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else { return Ok(()) };
    let enabled_pref = match pref {
        EmailPreference::NotifyApprovals => row.try_get::<bool, _>("notifyApprovals")?,
        EmailPreference::NotifyDecisions => row.try_get::<bool, _>("notifyDecisions")?,
        EmailPreference::NotifyReminders => row.try_get::<bool, _>("notifyReminders")?,
    };
    if !enabled_pref {
        return Ok(());
    }
    let configured = super::config::smtp_configured();
    let now = Utc::now().naive_utc();
    let expires = now + chrono::Duration::milliseconds(EMAIL_TTL_MS);
    let status: &str = if configured { "PENDING" } else { "SKIPPED" };
    let completed_at = if configured { None } else { Some(now) };
    let last_error: Option<&str> = if configured { None } else { Some("smtp_not_configured") };
    sqlx::query(
        r#"INSERT INTO "EmailOutbox" ("id", "organizationId", "userId", "sourceKey", "eventType", "actionUrl", "requestId", "status", "attempts", "availableAt", "expiresAt", "completedAt", "lastErrorCode", "createdAt", "updatedAt","requestVersion") VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::"EmailOutboxStatus", 0, $9, $10, $11, $12, $9,$9,$13) ON CONFLICT ("organizationId", "userId", "sourceKey") DO NOTHING"#,
    )
    .bind(Uuid::new_v4().simple().to_string())
    .bind(org)
    .bind(user_id)
    .bind(source_key)
    .bind(event_type)
    .bind(action_url)
    .bind(request_id)
    .bind(status)
    .bind(PgCivil(now))
    .bind(PgCivil(expires))
    .bind(completed_at.map(PgCivil))
    .bind(last_error)
    .bind(version)
    .execute(&mut *tx)
    .await?;
    Ok(())
}

pub(super) async fn notify(tx: &mut PgConnection, org: &str, notice: Notice<'_>) -> Result<NotifyResult> {
    let reminder = notice.kind.starts_with("reminder_");
    let row = sqlx::query(
        r#"SELECT "organizationId", "notifyDecisions", "notifyApprovals", "notifyReminders", (status='ACTIVE' AND "deletedAt" IS NULL) AS active FROM "User" WHERE "id" = $1 AND "organizationId" = $2"#,
    )
    .bind(notice.user_id)
    .bind(org)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        return Ok(NotifyResult::Skipped);
    };
    if reminder && !row.try_get::<bool, _>("active")? {
        return Ok(NotifyResult::Skipped);
    }
    if DECISION_TYPES.contains(&notice.kind) && !row.try_get::<bool, _>("notifyDecisions")? {
        return Ok(NotifyResult::Skipped);
    }
    if APPROVAL_TYPES.contains(&notice.kind) && !row.try_get::<bool, _>("notifyApprovals")? {
        return Ok(NotifyResult::Skipped);
    }
    if reminder && !row.try_get::<bool, _>("notifyReminders")? {
        return Ok(NotifyResult::Skipped);
    }
    let res = sqlx::query(
        r#"INSERT INTO "Notification" ("id","userId","type","title","body","actionUrl","sourceKey")
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT ("userId","sourceKey") DO NOTHING"#,
    )
    .bind(Uuid::new_v4().simple().to_string())
    .bind(notice.user_id)
    .bind(notice.kind)
    .bind(notice.title)
    .bind(notice.body)
    .bind(notice.url)
    .bind(notice.key)
    .execute(&mut *tx)
    .await?;
    if res.rows_affected() == 0 {
        return Ok(NotifyResult::Existing);
    }
    if reminder && let Some(key) = notice.key {
        enqueue_email(
            tx,
            org,
            notice.user_id,
            key,
            notice.kind,
            notice.url.unwrap_or("/notifications"),
            notice.email_request_id.map(|id| (id, None)),
        )
        .await?;
    }
    Ok(NotifyResult::Created)
}

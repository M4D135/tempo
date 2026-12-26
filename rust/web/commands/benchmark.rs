//! Comparaisons fonctionnelles sur le jeu local. La transaction est toujours annulée.
use super::*;
use crate::{ledger, period::Period};

pub(super) async fn run(c: &Config) -> Result<Value> {
    if c.environment != "dev" {
        return Err(invalid());
    }
    confirm_target(c, "").await?;
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").execute(&mut *tx).await?;
    let result = inspect(&mut tx).await;
    tx.rollback().await?;
    result
}

pub(super) async fn inspect(tx: &mut PgConnection) -> Result<Value> {
    let mut checks = BTreeMap::<&str, bool>::new();
    let org = sqlx::query_scalar::<_, String>(
        r#"SELECT id FROM "Organization" ORDER BY (slug='novatech') DESC,"createdAt",id LIMIT 1"#,
    )
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(invalid)?;
    let persons=sqlx::query_as::<_,(String,String)>(r#"SELECT id,role::text FROM "User" WHERE "organizationId"=$1 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY id"#)
        .bind(&org).fetch_all(&mut *tx).await?;
    let person = |role: &str| persons.iter().find(|p| p.1 == role).map(|p| p.0.clone()).ok_or_else(invalid);
    let admin = actor(tx, &org, &person("ADMIN")?).await?;
    let employee = actor(tx, &org, &person("EMPLOYEE")?).await?;
    let ap = acl::effective(tx, &admin).await?;
    let ep = acl::effective(tx, &employee).await?;
    checks.insert("admin", !ap.is_empty() && ap.contains("user.manage") && ap.contains("balance.adjust"));
    checks.insert(
        "employee",
        ep.contains("request.create.self") && ep.contains("message.send") && !ep.contains("user.manage"),
    );
    let period = Period::parse(&employee.settings);
    let date = Utc::now().with_timezone(&employee.zone).date_naive();
    let start = period.bounds(period.year(date)).map_err(planstore::domain)?.0;
    let balances = api::balances_in(tx, &employee, &employee.id, start).await?;
    let mut matches = !balances.is_empty();
    for b in &balances {
        let raw=sqlx::query_scalar::<_,Value>(r#"SELECT jsonb_build_object('type',x.type,'quantity',x.quantity)
            FROM "LeaveBalanceTransaction" x JOIN "LeaveBalanceAccount" a ON a.id=x."accountId"
            JOIN "User" u ON u.id=a."userId" AND u."organizationId"=$1 JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$1
            WHERE u.id=$2 AND l.id=$3 AND a."periodStart"=$4"#).bind(&org).bind(&employee.id).bind(&b.leave_type.id)
            .bind(&b.period.start).fetch_all(&mut *tx).await?;
        let entries = raw
            .into_iter()
            .map(serde_json::from_value::<ledger::Entry>)
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|_| invalid())?;
        let direct = ledger::summarize(&entries);
        let s = &b.summary;
        matches &= [
            (s.available, direct.available),
            (s.reserved, direct.reserved),
            (s.consumed, direct.consumed),
            (s.entitled, direct.entitled),
        ]
        .iter()
        .all(|(a, b)| (a - b).abs() <= 0.001);
    }
    checks.insert("balances", matches);
    let (roles,assigned,colors,closed,orphan)=sqlx::query_as::<_,(i64,i64,bool,bool,bool)>(r#"SELECT
        (SELECT count(*) FROM "AclRole" WHERE "organizationId"=$1 AND "isSystem"),
        (SELECT count(DISTINCT u.id) FROM "User" u JOIN "UserAclRole" a ON a."userId"=u.id JOIN "AclRole" r ON r.id=a."roleId" AND r."organizationId"=$1
        WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL),
        NOT EXISTS(SELECT FROM "User" WHERE "organizationId"=$1 AND status='ACTIVE' AND "avatarColor" IS NULL),
        NOT EXISTS(SELECT FROM "ApprovalStep" s JOIN "LeaveRequest" r ON r.id=s."leaveRequestId" AND r."organizationId"=$1
            WHERE s.status='PENDING' AND r.status IN ('APPROVED','REJECTED','CANCELLED')),
        NOT EXISTS(SELECT FROM "LeaveRequest" r WHERE r."organizationId"=$1 AND r.status='PENDING' AND
            NOT EXISTS(SELECT FROM "ApprovalStep" s WHERE s."leaveRequestId"=r.id AND s.status='PENDING' AND s."requestVersion"=r.version))"#)
        .bind(&org).fetch_one(&mut *tx).await?;
    checks.insert("roles", roles >= 4);
    checks.insert("assignments", assigned == persons.len() as i64);
    checks.insert("colors", colors);
    checks.insert("closed", closed);
    checks.insert("pending", orphan);
    checks.insert("badge", badge(tx, &org).await?);
    checks.insert("messages", messages(tx, &employee, &admin).await?);
    Ok(json!({"ok":checks.values().all(|v|*v),"checks":checks,"assignments":assigned,"accounts":balances.len()}))
}

async fn badge(tx: &mut PgConnection, org: &str) -> Result<bool> {
    let rows = sqlx::query_as::<_, (String, String, i32, i32, i32, String)>(
        r#"SELECT r.id,r."userId",r.version,s."requestVersion",s.sequence,s."approverUserId"
        FROM "ApprovalStep" s JOIN "LeaveRequest" r ON r.id=s."leaveRequestId" AND r."organizationId"=$1
        JOIN "User" p ON p.id=s."approverUserId" AND p."organizationId"=$1
        WHERE r.status IN ('PENDING','CANCELLATION_PENDING','SHORTEN_PENDING') AND s.status='PENDING'
        ORDER BY r.id,s.sequence,s.id"#,
    )
    .bind(org)
    .fetch_all(&mut *tx)
    .await?;
    let Some((_, _, _, _, _, id)) = rows.first() else { return Ok(true) };
    let u = actor(tx, org, id).await?;
    let mut first = BTreeMap::new();
    let mut requests = std::collections::BTreeSet::new();
    for (request, owner, version, submitted, seq, user) in &rows {
        if version == submitted && *first.entry(request).or_insert(*seq) == *seq && user == id && owner != id {
            requests.insert(request);
        }
    }
    let counts = api::counts_in(tx, &u, &Default::default()).await?;
    Ok(counts.pending_approvals == requests.len() as i64)
}

async fn unread(tx: &mut PgConnection, to: &User, from: &User) -> Result<i64> {
    Ok(inbox::threads(tx, to).await?.iter().find(|row| row.0 == from.id).map_or(0, |r| r.4))
}
async fn messages(tx: &mut PgConnection, from: &User, to: &User) -> Result<bool> {
    let before = unread(tx, to, from).await?;
    let msg = serde_json::from_value(
        json!({"recipientId":to.id,"subject":"Test benchmark","body":"Message de vérification temporaire."}),
    )
    .map_err(|_| invalid())?;
    let id = inbox::deliver(tx, from, &msg).await?;
    let after = unread(tx, to, from).await?;
    let n=sqlx::query(r#"UPDATE "Message" SET "readAt"=now() WHERE id=$1 AND "organizationId"=$2 AND "senderId"=$3 AND "recipientId"=$4 AND "readAt" IS NULL"#)
        .bind(&id).bind(&to.org).bind(&from.id).bind(&to.id).execute(&mut *tx).await?.rows_affected();
    let notified: bool = sqlx::query_scalar(
        r#"SELECT EXISTS(SELECT FROM "Notification" WHERE "userId"=$1 AND type='new_message' AND "sourceKey"=$2)"#,
    )
    .bind(&to.id)
    .bind(format!("message:{id}"))
    .fetch_one(&mut *tx)
    .await?;
    Ok(n == 1 && after == before + 1 && notified && unread(tx, to, from).await? == before)
}

use super::*;
use crate::{ledger, period::Period};
use chrono::{NaiveDate, Utc};
use serde::Serialize;
use sqlx::{PgConnection, PgPool, Row};
use std::collections::BTreeMap;

pub const CLOSEOUT_LEASE_MS: i64 = 10 * 60 * 1000;

pub(super) fn lease_lost() -> Problem {
    Problem::rule(
        StatusCode::CONFLICT,
        "closeout_lease_lost",
        "Cette exécution de clôture a été remplacée par une reprise plus récente.",
    )
}

fn period_problem(e: crate::DomainError) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, e.code, e.message)
}

fn domain_problem(code: &'static str, message: impl Into<String>) -> Problem {
    Problem::rule(StatusCode::CONFLICT, code, message)
}

fn today_in(timezone: &str) -> Result<NaiveDate> {
    let tz: chrono_tz::Tz = timezone.parse().map_err(|_| Problem::internal())?;
    Ok(Utc::now().with_timezone(&tz).date_naive())
}

async fn renew_lease(tx: &mut PgConnection, run_id: &str, lease_token: &str) -> Result<()> {
    let renewed = sqlx::query(
        r#"UPDATE "CloseoutRun" SET "heartbeatAt"=now() AT TIME ZONE 'UTC' WHERE id=$1 AND status::text='PENDING' AND "leaseToken"=$2"#,
    )
    .bind(run_id)
    .bind(lease_token)
    .execute(&mut *tx)
    .await?;
    if renewed.rows_affected() != 1 {
        return Err(lease_lost());
    }
    Ok(())
}

async fn renew_lease_pool(pool: &PgPool, run_id: &str, lease_token: &str) -> Result<()> {
    store::serializable(pool, &(run_id, lease_token), |tx, (id, token)| Box::pin(renew_lease(tx, id, token))).await
}

#[derive(Clone, Copy)]
struct Run<'a> {
    org: &'a str,
    actor: &'a str,
    id: &'a str,
    token: &'a str,
}
async fn settle_run(
    pool: &PgPool,
    run: &Run<'_>,
    status: &'static str,
    result: Value,
    audit_data: Value,
) -> Result<()> {
    store::serializable(pool, &(run,status,result,audit_data), |tx, (run,status,result,audit_data)|Box::pin(async move {
        let Run{org:organization_id,actor:actor_id,id:run_id,token:lease_token}=**run;
        let status=*status;

        let settled = sqlx::query(
            r#"UPDATE "CloseoutRun" SET status=$3::text::"CloseoutStatus", "completedAt"=now() AT TIME ZONE 'UTC', "heartbeatAt"=now() AT TIME ZONE 'UTC', "leaseToken"=NULL, result=$4::jsonb
               WHERE id=$1 AND status::text='PENDING' AND "leaseToken"=$2 AND "organizationId"=$5"#,
        )
        .bind(run_id)
        .bind(lease_token)
        .bind(status)
        .bind(result).bind(organization_id)
        .execute(&mut *tx)
        .await?;
        if settled.rows_affected() != 1 {
            return Err(lease_lost());
        }
        notify::audit(
            tx,
            organization_id,
            Some(actor_id),
            if status == "COMPLETED" {
                "balance.close_year"
            } else {
                "balance.close_year.failed"
            },
            "CloseoutRun",
            run_id,
            audit_data.clone(),
        )
        .await?;
        Ok(())
    }))
    .await
}

async fn lock_org_settings(tx: &mut PgConnection, organization_id: &str) -> Result<Period> {
    let settings: Value = sqlx::query_scalar(r#"SELECT settings FROM "Organization" WHERE id=$1 FOR UPDATE"#)
        .bind(organization_id)
        .fetch_one(&mut *tx)
        .await?;
    Ok(Period::parse(&settings))
}

async fn active_policy(
    tx: &mut PgConnection,
    org: &str,
    leave_type_id: &str,
    date: &str,
) -> Result<Option<Option<f64>>> {
    let row = sqlx::query(
        r#"SELECT p."carryoverLimit"::float8 FROM "LeavePolicy" p JOIN "LeaveType" l ON l.id=p."leaveTypeId"
           WHERE l."organizationId"=$1 AND p."leaveTypeId"=$2 AND p.active
             AND (p."validFrom" IS NULL OR p."validFrom"<=$3)
             AND (p."validTo" IS NULL OR p."validTo">=$3)
           ORDER BY p."validFrom" DESC NULLS LAST, p.id DESC LIMIT 1"#,
    )
    .bind(org)
    .bind(leave_type_id)
    .bind(date)
    .fetch_optional(&mut *tx)
    .await?;
    row.map(|r| r.try_get::<Option<f64>, _>("carryoverLimit")).transpose().map_err(Into::into)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CloseYearResult {
    pub accounts: i64,
    pub expired: i64,
    pub carried: i64,
    pub skipped: i64,
    pub debts: i64,
    pub caps: BTreeMap<String, Option<f64>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CloseoutPreviewItem {
    pub user_id: String,
    pub user_name: String,
    pub leave_type_code: String,
    pub leave_type_label: String,
    pub available: f64,
    pub carryover: f64,
    pub expired: f64,
    pub debt: f64,
    pub limit: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CloseoutPendingRequest {
    pub id: String,
    pub user_name: String,
    pub leave_type_label: String,
    pub start_date: String,
    pub end_date: String,
    pub status: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CloseoutPreview {
    pub year: i32,
    pub items: Vec<CloseoutPreviewItem>,
    pub pending_requests: Vec<CloseoutPendingRequest>,
    pub totals: CloseYearResult,
}

struct AccountRow {
    id: String,
    user_id: String,
    leave_type_id: String,
    leave_type_code: String,
    leave_type_label: String,
    requires_balance: bool,
    first_name: String,
    last_name: String,
    notify_reminders: bool,
}

async fn load_accounts(tx: &mut PgConnection, organization_id: &str, period_start: &str) -> Result<Vec<AccountRow>> {
    let rows = sqlx::query(
        r#"SELECT a.id, a."userId", a."leaveTypeId", a."periodStart", l.code, l.label, l."requiresBalance",
                  u."firstName", u."lastName", u."notifyReminders"
           FROM "LeaveBalanceAccount" a
           JOIN "User" u ON u.id=a."userId" AND u."organizationId"=$2
           JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$2
           WHERE a."periodStart"=$1 ORDER BY a.id"#,
    )
    .bind(period_start)
    .bind(organization_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut out = Vec::new();
    for r in rows {
        out.push(AccountRow {
            id: r.try_get("id")?,
            user_id: r.try_get("userId")?,
            leave_type_id: r.try_get("leaveTypeId")?,
            leave_type_code: r.try_get("code")?,
            leave_type_label: r.try_get("label")?,
            requires_balance: r.try_get("requiresBalance")?,
            first_name: r.try_get("firstName")?,
            last_name: r.try_get("lastName")?,
            notify_reminders: r.try_get("notifyReminders")?,
        });
    }
    Ok(out)
}

async fn account_available(tx: &mut PgConnection, org: &str, account_id: &str) -> Result<f64> {
    Ok(accounts::read_summary(tx, org, account_id).await?.available)
}

pub(super) async fn preview_closeout(pool: &PgPool, organization_id: &str, year: i32) -> Result<CloseoutPreview> {
    let mut conn = pool.acquire().await?;
    let (settings, _tz): (Value, String) =
        sqlx::query_as(r#"SELECT settings, timezone FROM "Organization" WHERE id=$1"#)
            .bind(organization_id)
            .fetch_optional(&mut *conn)
            .await?
            .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND, "not_found", "Organisation"))?;
    let period = Period::parse(&settings);
    let (period_start, period_end) = period.bounds(year).map_err(period_problem)?;
    let period_start_s = period_start.to_string();
    let period_end_s = period_end.to_string();

    let accounts = load_accounts(&mut conn, organization_id, &period_start_s).await?;

    let pending_rows = sqlx::query(
        r#"SELECT r.id, r."startDate", r."endDate", r.status::text, u."firstName", u."lastName", l.label
           FROM "LeaveRequest" r
           JOIN "User" u ON u.id=r."userId" AND u."organizationId"=$1
           JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
           WHERE r."organizationId"=$1 AND r.status::text IN ('PENDING','CHANGES_REQUESTED','CANCELLATION_PENDING','SHORTEN_PENDING')
             AND r."startDate"<=$2 AND r."endDate">=$3 ORDER BY r."startDate" ASC"#,
    )
    .bind(organization_id)
    .bind(&period_end_s)
    .bind(&period_start_s)
    .fetch_all(&mut *conn)
    .await?;
    let mut pending_requests = Vec::new();
    for r in pending_rows {
        pending_requests.push(CloseoutPendingRequest {
            id: r.try_get("id")?,
            user_name: format!("{} {}", r.try_get::<String, _>("firstName")?, r.try_get::<String, _>("lastName")?),
            leave_type_label: r.try_get("label")?,
            start_date: r.try_get("startDate")?,
            end_date: r.try_get("endDate")?,
            status: r.try_get("status")?,
        });
    }

    let mut items = Vec::new();
    let mut totals =
        CloseYearResult { accounts: 0, expired: 0, carried: 0, skipped: 0, debts: 0, caps: BTreeMap::new() };
    for account in &accounts {
        let available = account_available(&mut conn, organization_id, &account.id).await?;
        if available.abs() < 1e-9 {
            totals.skipped += 1;
            continue;
        }
        let policy = active_policy(&mut conn, organization_id, &account.leave_type_id, &period_end_s).await?;
        if policy.is_none() && account.requires_balance {
            return Err(domain_problem(
                "policy_not_found",
                format!(
                    "Aucune politique valable au {period_end_s} pour {}. Clôture refusée.",
                    account.leave_type_label
                ),
            ));
        }
        let limit = policy.flatten();
        let computed = ledger::closeout(available, limit);
        items.push(CloseoutPreviewItem {
            user_id: account.user_id.clone(),
            user_name: format!("{} {}", account.first_name, account.last_name),
            leave_type_code: account.leave_type_code.clone(),
            leave_type_label: account.leave_type_label.clone(),
            available,
            carryover: computed.carryover,
            expired: computed.expired,
            debt: computed.debt,
            limit,
        });
        totals.accounts += 1;
        if computed.expired > 0.0 {
            totals.expired += 1;
        }
        if computed.carryover > 0.0 {
            totals.carried += 1;
        }
        if computed.debt > 0.0 {
            totals.debts += 1;
        }
    }

    Ok(CloseoutPreview { year, items, pending_requests, totals })
}

struct Claim {
    already_completed: bool,
    run_id: String,
    lease_token: Option<String>,
    stored: Option<Value>,
}

async fn claim_run(pool: &PgPool, organization_id: &str, year: i32, actor_id: &str, period: Period) -> Result<Claim> {
    store::serializable(pool,&(organization_id,actor_id,year,period), |tx,&(organization_id,actor_id,year,period)|Box::pin(async move {
        let lease_token = Uuid::new_v4().simple().to_string();
        let claimed_at = Utc::now().naive_utc();
        let stale_before=claimed_at-chrono::Duration::milliseconds(CLOSEOUT_LEASE_MS);
        authorize(tx,organization_id,actor_id).await?;
        let fresh = lock_org_settings(&mut *tx, organization_id).await?;
        if fresh.start_month != period.start_month || fresh.start_day != period.start_day {
            return Err(domain_problem(
                "period_changed",
                "La période vient de changer. Recalculez l’aperçu avant de clôturer.",
            ));
        }
        let existing = sqlx::query(
            r#"SELECT id, status::text, "startedAt", "heartbeatAt", "actorId", result FROM "CloseoutRun"
               WHERE "organizationId"=$1 AND year=$2 FOR UPDATE"#,
        )
        .bind(organization_id)
        .bind(year)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(existing) = existing else {
            let run_id = Uuid::new_v4().simple().to_string();
            sqlx::query(
                r#"INSERT INTO "CloseoutRun" (id, "organizationId", year, status, "startedAt", "heartbeatAt", "leaseToken", "actorId")
                   VALUES ($1,$2,$3,'PENDING'::"CloseoutStatus",$4,$4,$5,$6)"#,
            )
            .bind(&run_id)
            .bind(organization_id)
            .bind(year)
            .bind(PgCivil(claimed_at))
            .bind(&lease_token)
            .bind(actor_id)
            .execute(&mut *tx)
            .await?;
            notify::audit(
                &mut *tx,
                organization_id,
                Some(actor_id),
                "balance.close_year.start",
                "CloseoutRun",
                &run_id,
                json!({"year": year, "retry": false}),
            )
            .await?;
            return Ok(Claim { already_completed: false, run_id, lease_token: Some(lease_token), stored: None });
        };
        let status: String = existing.try_get("status")?;
        if status == "COMPLETED" {
            return Ok(Claim {
                already_completed: true,
                run_id: existing.try_get("id")?,
                lease_token: None,
                stored: existing.try_get::<Option<Value>, _>("result")?,
            });
        }
        let run_id: String = existing.try_get("id")?;
        if status == "PENDING" {
            let heartbeat: Option<chrono::NaiveDateTime> = existing.optional_civil("heartbeatAt")?;
            let started: chrono::NaiveDateTime = existing.civil("startedAt")?;
            let last = heartbeat.unwrap_or(started);
            if last >= stale_before {
                return Err(domain_problem(
                    "closeout_in_progress",
                    format!("La clôture {year} est déjà en cours."),
                ));
            }
            let claimed = sqlx::query(
                r#"UPDATE "CloseoutRun" SET "startedAt"=$3, "heartbeatAt"=$3, "leaseToken"=$4, "completedAt"=NULL, result=NULL, "actorId"=$5
                   WHERE id=$1 AND status::text='PENDING'
                     AND ("heartbeatAt" IS NOT NULL AND "heartbeatAt"<=$2 OR "heartbeatAt" IS NULL AND "startedAt"<=$2)"#,
            )
            .bind(&run_id)
            .bind(PgCivil(stale_before))
            .bind(PgCivil(claimed_at))
            .bind(&lease_token)
            .bind(actor_id)
            .execute(&mut *tx)
            .await?;
            if claimed.rows_affected() != 1 {
                return Err(domain_problem(
                    "closeout_in_progress",
                    format!("La clôture {year} est déjà en cours."),
                ));
            }
            let previous_actor: Option<String> = existing.try_get("actorId")?;
            notify::audit(
                &mut *tx,
                organization_id,
                Some(actor_id),
                "balance.close_year.recover",
                "CloseoutRun",
                &run_id,
                json!({
                    "year": year,
                    "previousActorId": previous_actor,
                    "previousStartedAt": started.to_string(),
                    "previousHeartbeatAt": heartbeat.map(|h| h.to_string()),
                }),
            )
            .await?;
            return Ok(Claim { already_completed: false, run_id, lease_token: Some(lease_token), stored: None });
        }
        if status == "FAILED" {
            let claimed = sqlx::query(
                r#"UPDATE "CloseoutRun" SET status='PENDING'::"CloseoutStatus", "startedAt"=$2, "heartbeatAt"=$2, "leaseToken"=$3, "completedAt"=NULL, result=NULL, "actorId"=$4
                   WHERE id=$1 AND status::text='FAILED'"#,
            )
            .bind(&run_id)
            .bind(PgCivil(claimed_at))
            .bind(&lease_token)
            .bind(actor_id)
            .execute(&mut *tx)
            .await?;
            if claimed.rows_affected() != 1 {
                return Err(domain_problem(
                    "closeout_in_progress",
                    format!("La clôture {year} est déjà en cours."),
                ));
            }
            notify::audit(
                &mut *tx,
                organization_id,
                Some(actor_id),
                "balance.close_year.start",
                "CloseoutRun",
                &run_id,
                json!({"year": year, "retry": true}),
            )
            .await?;
            return Ok(Claim { already_completed: false, run_id, lease_token: Some(lease_token), stored: None });
        }
        Err(lease_lost())
    })).await
}

fn stored_result(stored: Option<Value>) -> CloseYearResult {
    let Some(v) = stored else {
        return CloseYearResult { accounts: 0, expired: 0, carried: 0, skipped: 0, debts: 0, caps: BTreeMap::new() };
    };
    let num = |k: &str| v.get(k).and_then(Value::as_f64).map(|n| n as i64).unwrap_or(0);
    let mut caps = BTreeMap::new();
    if let Some(obj) = v.get("caps").and_then(Value::as_object) {
        for (k, val) in obj {
            caps.insert(k.clone(), val.as_f64());
        }
    }
    CloseYearResult {
        accounts: num("accounts"),
        expired: num("expired"),
        carried: num("carried"),
        skipped: num("skipped"),
        debts: num("debts"),
        caps,
    }
}

struct Closing<'a> {
    run: Run<'a>,
    year: i32,
    expires: &'a str,
    next: &'a str,
}
async fn close_one_account(
    pool: &PgPool,
    closing: &Closing<'_>,
    account: &AccountRow,
    limit: Option<f64>,
) -> Result<Option<ledger::Closeout>> {
    store::serializable(pool,&(closing,account,limit), |tx,&(closing,account,limit)|Box::pin(async move{
        let Run{org,actor,id,token}=closing.run;
        let year=closing.year;
        renew_lease(tx,id,token).await?;
        let key=format!("closeout:{year}:{}:",account.id);
        let mut book=accounts::Ledger::new(org.to_owned());
        let state=book.load_account_state(tx,&account.id).await?;
        if state.user_id!=account.user_id||state.leave_type_id!=account.leave_type_id||state.year!=year{return Err(lease_lost());}
        if state.closed{return Ok(None);}
        let prior:bool=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "LeaveBalanceTransaction" WHERE "accountId"=$1 AND starts_with("sourceKey",$2))"#)
          .bind(&account.id).bind(&key).fetch_one(&mut *tx).await?;
        let available=account_available(tx,org,&account.id).await?;
        let mut result=None;
        if !prior && available.abs()>=1e-9{
          let c=ledger::closeout(available,limit);
          let next_id=if c.carryover>0.||c.debt>0.{
            book.ensure_account(tx,&account.user_id,&account.leave_type_id,year+1).await?
          }else{String::new()};
          let debt=format!("Découvert reporté de {year}");
          let carry=format!("Report {year} → {}",year+1);
          let lost=format!("Clôture {year} : {} j non reportés",c.expired.to_string().replace('.',","));
          use ledger::Kind::*;
          for (target,suffix,kind,quantity,date,reason) in [
            (&account.id,"expiration",Expiration,-c.expired,closing.expires,&lost),
            (&account.id,"carry-out",CarryoverOut,-c.carryover,closing.next,&carry),
            (&next_id,"carry-in",Carryover,c.carryover,closing.next,&carry),
            (&account.id,"debt-out",Adjustment,c.debt,closing.next,&debt),
            (&next_id,"debt-in",Adjustment,-c.debt,closing.next,&debt),
          ]{
            if quantity==0.{continue}
            book.post_transaction(tx,accounts::Post{
              account_id:target,request_id:None,adjustment_request_id:None,source_key:Some(&format!("{key}{suffix}")),kind,quantity,effective_date:date,reason:Some(reason),created_by_id:Some(actor)
            },accounts::PostOptions{role:Some(accounts::PostRole::Closeout),allow_frozen:false}).await?;
          }
          result=Some(c);
        }
        sqlx::query(r#"UPDATE "LeaveBalanceAccount" SET locked=true,"lockedAt"=now() AT TIME ZONE 'UTC' WHERE id=$1"#).bind(&account.id).execute(&mut *tx).await?;
        book.settle_closed_accounts(tx).await?;
        Ok(result)
    })).await
}
async fn authorize(tx: &mut PgConnection, org: &str, id: &str) -> Result<()> {
    let p = acl::active_permissions(tx, org, id, true).await?.ok_or_else(|| Problem::denied("Compte indisponible."))?;
    if p.contains("balance.adjust") && p.contains("balance.allocate") {
        Ok(())
    } else {
        Err(Problem::denied("Les droits de répartition et de correction des soldes sont requis."))
    }
}

pub(super) async fn close_year(
    pool: &PgPool,
    organization_id: &str,
    year: i32,
    actor_id: &str,
) -> Result<CloseYearResult> {
    let mut conn = pool.acquire().await?;
    authorize(&mut conn, organization_id, actor_id).await?;
    let (settings, timezone): (Value, String) =
        sqlx::query_as(r#"SELECT settings, timezone FROM "Organization" WHERE id=$1"#)
            .bind(organization_id)
            .fetch_optional(&mut *conn)
            .await?
            .ok_or_else(Problem::internal)?;
    let period = Period::parse(&settings);
    let (period_start, period_end) = period.bounds(year).map_err(period_problem)?;
    let next_period_start = period.bounds(year + 1).map_err(period_problem)?.0;
    let expiration_iso = period_end.to_string();
    let next_period_start_s = next_period_start.to_string();
    if today_in(&timezone)? < next_period_start {
        return Err(domain_problem(
            "closeout_year_not_finished",
            format!(
                "L’exercice {year} n’est pas terminé : sa clôture ne peut s’exécuter qu’à partir du {next_period_start_s}."
            ),
        ));
    }
    drop(conn);

    let claim = claim_run(pool, organization_id, year, actor_id, period).await?;
    if claim.already_completed {
        return Ok(stored_result(claim.stored));
    }
    let run_id = claim.run_id;
    let lease_token = claim.lease_token.ok_or_else(Problem::internal)?;
    let run = Run { org: organization_id, id: &run_id, actor: actor_id, token: &lease_token };

    let mut conn = pool.acquire().await?;
    let accounts = load_accounts(&mut conn, organization_id, &period_start.to_string()).await?;
    drop(conn);
    renew_lease_pool(pool, &run_id, &lease_token).await?;

    let mut result =
        CloseYearResult { accounts: 0, expired: 0, carried: 0, skipped: 0, debts: 0, caps: BTreeMap::new() };

    for account in &accounts {
        let leave_type_id = &account.leave_type_id;
        if result.caps.contains_key(leave_type_id) {
            continue;
        }
        renew_lease_pool(pool, &run_id, &lease_token).await?;
        let label = &account.leave_type_label;
        let policy_limit =
            active_policy(&mut *pool.acquire().await?, organization_id, leave_type_id, &expiration_iso).await?;
        if policy_limit.is_none() && account.requires_balance {
            let error = domain_problem(
                "policy_not_found",
                format!("Aucune politique valable au {expiration_iso} pour {label}. Clôture refusée."),
            );
            let mut failed_result = serde_json::to_value(&result).map_err(|_| Problem::internal())?;
            failed_result["error"] = json!(error.2);
            settle_run(pool, &run, "FAILED", failed_result, json!({"year": year, "errorCode": "policy_not_found"}))
                .await?;
            return Err(error);
        }
        result.caps.insert(leave_type_id.clone(), policy_limit.flatten());
    }

    let closing = Closing { run, year, expires: &expiration_iso, next: &next_period_start_s };
    for account in &accounts {
        match close_one_account(pool, &closing, account, result.caps.get(&account.leave_type_id).copied().flatten())
            .await
        {
            Ok(None) => result.skipped += 1,
            Ok(Some(computed)) => {
                result.accounts += 1;
                if computed.expired > 0.0 {
                    result.expired += 1;
                }
                if computed.carryover > 0.0 {
                    result.carried += 1;
                }
                if computed.debt > 0.0 {
                    result.debts += 1;
                }
            }
            Err(e) => {
                let code = e.3;
                let mut failed_result = serde_json::to_value(&result).map_err(|_| Problem::internal())?;
                failed_result["error"] = json!(e.2);
                let _ = settle_run(pool, &run, "FAILED", failed_result, json!({"year": year, "errorCode": code})).await;
                return Err(e);
            }
        }
    }

    let completed = serde_json::to_value(&result).map_err(|_| Problem::internal())?;
    settle_run(pool, &run, "COMPLETED", completed.clone(), completed).await?;

    for account in &accounts {
        if !account.notify_reminders {
            continue;
        }
        let mut conn = pool.acquire().await?;
        let _ = notify::notify(
            &mut conn,
            organization_id,
            notify::Notice {
                user_id: &account.user_id,
                kind: "closeout_completed",
                title: &format!("Clôture des congés {year}"),
                body: Some(&format!(
                    "Vos soldes de l'année {year} ont été clôturés. Consultez votre compte pour le détail du report."
                )),
                url: Some("/mes-conges"),
                key: Some(&format!("closeout:{organization_id}:{year}:{}", account.user_id)),
                email_request_id: None,
            },
        )
        .await;
        drop(conn);
    }
    Ok(result)
}

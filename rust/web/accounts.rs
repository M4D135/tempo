//! Un grand livre par transaction sérialisable, un seul point d’écriture.
//! Les deltas des exercices clos sont soldés avant COMMIT, y compris les reports en cascade.
use super::*;
use crate::ledger::{self, Kind};
use crate::period::Period;
use chrono::Utc;
use sqlx::{PgConnection, Row};
use std::collections::BTreeMap;

#[derive(Clone, Debug)]
pub(super) struct AccountTxState {
    pub id: String,
    pub user_id: String,
    pub leave_type_id: String,
    pub year: i32,
    pub period_end: String,
    pub frozen: bool,
    pub closed: bool,
    delta: f64,
    timezone: chrono_tz::Tz,
}

pub(super) struct Ledger {
    organization_id: String,
    accounts: BTreeMap<String, AccountTxState>,
}

fn period_error(e: crate::DomainError) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, e.code, e.message)
}
fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "not_found", "Compte de solde introuvable.")
}
impl Ledger {
    pub(super) fn new(organization_id: String) -> Self {
        Self { organization_id, accounts: BTreeMap::new() }
    }

    async fn is_closed_for_account(&self, tx: &mut PgConnection, year: i32) -> Result<bool> {
        Ok(sqlx::query_scalar(
            r#"SELECT EXISTS(SELECT FROM "CloseoutRun" WHERE "organizationId"=$1 AND year=$2 AND status='COMPLETED')"#,
        )
        .bind(&self.organization_id)
        .bind(year)
        .fetch_one(tx)
        .await?)
    }

    pub(super) async fn load_account_state(
        &mut self,
        tx: &mut PgConnection,
        account_id: &str,
    ) -> Result<AccountTxState> {
        if let Some(s) = self.accounts.get(account_id) {
            return Ok(s.clone());
        }
        let row = sqlx::query(
            r#"SELECT a.id,a."userId",a."leaveTypeId",a."periodStart",a."periodEnd",a.locked,a.frozen,o.timezone
          FROM "LeaveBalanceAccount" a JOIN "User" u ON u.id=a."userId"
          JOIN "Organization" o ON o.id=u."organizationId"
          JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=o.id
          WHERE a.id=$1 AND o.id=$2 FOR UPDATE OF a"#,
        )
        .bind(account_id)
        .bind(&self.organization_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(missing)?;
        let year = row
            .try_get::<String, _>("periodStart")?
            .get(0..4)
            .and_then(|s| s.parse().ok())
            .ok_or_else(Problem::internal)?;
        let closed = row.try_get::<bool, _>("locked")? || self.is_closed_for_account(tx, year).await?;
        let state = AccountTxState {
            id: account_id.into(),
            user_id: row.try_get("userId")?,
            leave_type_id: row.try_get("leaveTypeId")?,
            year,
            period_end: row.try_get("periodEnd")?,
            frozen: row.try_get("frozen")?,
            closed,
            delta: 0.,
            timezone: row.try_get::<String, _>("timezone")?.parse().map_err(|_| Problem::internal())?,
        };
        self.accounts.insert(account_id.to_string(), state.clone());
        Ok(state)
    }

    async fn user_leave_period(&self, tx: &mut PgConnection, user_id: &str, leave_type_id: &str) -> Result<Period> {
        let settings: Value = sqlx::query_scalar(
            r#"SELECT o.settings FROM "Organization" o
         JOIN "User" u ON u."organizationId"=o.id AND u.id=$2
         JOIN "LeaveType" l ON l."organizationId"=o.id AND l.id=$3 WHERE o.id=$1 FOR SHARE OF o"#,
        )
        .bind(&self.organization_id)
        .bind(user_id)
        .bind(leave_type_id)
        .fetch_optional(tx)
        .await?
        .ok_or_else(missing)?;
        Ok(Period::parse(&settings))
    }

    async fn lookup(
        &mut self,
        tx: &mut PgConnection,
        user_id: &str,
        leave_type_id: &str,
        year: i32,
    ) -> Result<Option<AccountTxState>> {
        let period = self.user_leave_period(tx, user_id, leave_type_id).await?;
        let (start, end) = period.bounds(year).map_err(period_error)?;
        let id: Option<String> = sqlx::query_scalar(
            r#"SELECT a.id FROM "LeaveBalanceAccount" a
            JOIN "User" u ON u.id=a."userId" AND u."organizationId"=$4
            JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$4
            WHERE a."userId"=$1 AND a."leaveTypeId"=$2 AND a."periodStart"=$3"#,
        )
        .bind(user_id)
        .bind(leave_type_id)
        .bind(start.to_string())
        .bind(&self.organization_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(id) = id else { return Ok(None) };
        let account = self.load_account_state(tx, &id).await?;
        if end.to_string() != account.period_end {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "period_mismatch",
                "Les bornes de ce compte diffèrent de la période configurée. Faites vérifier ce compte avant toute écriture.",
            ));
        }
        Ok(Some(account))
    }

    pub(super) async fn ensure_account(
        &mut self,
        tx: &mut PgConnection,
        user_id: &str,
        leave_type_id: &str,
        year: i32,
    ) -> Result<String> {
        if let Some(a) = self.lookup(tx, user_id, leave_type_id, year).await? {
            return Ok(a.id);
        }
        let settings: Value = sqlx::query_scalar(r#"SELECT settings FROM "Organization" WHERE id=$1 FOR UPDATE"#)
            .bind(&self.organization_id)
            .fetch_one(&mut *tx)
            .await?;
        let (start, end) = Period::parse(&settings).bounds(year).map_err(period_error)?;
        let pending: Option<String> = sqlx::query_scalar(
            r#"SELECT id FROM "CloseoutRun" WHERE "organizationId"=$1 AND year=$2 AND status='PENDING'"#,
        )
        .bind(&self.organization_id)
        .bind(year)
        .fetch_optional(&mut *tx)
        .await?;
        if pending.is_some() {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "period_closing",
                format!("L’exercice {year} est en cours de clôture. Réessayez une fois l’opération terminée."),
            ));
        }
        let closed = self.is_closed_for_account(tx, year).await?;
        let id = Uuid::new_v4().simple().to_string();
        let created=sqlx::query(r#"INSERT INTO "LeaveBalanceAccount"(id,"userId","leaveTypeId","periodStart","periodEnd",locked,"lockedAt")
            SELECT $1,u.id,l.id,$4,$5,$6,$7 FROM "User" u JOIN "LeaveType" l ON l."organizationId"=u."organizationId"
            WHERE u.id=$2 AND l.id=$3 AND u."organizationId"=$8 ON CONFLICT ("userId","leaveTypeId","periodStart") DO NOTHING"#)
            .bind(&id).bind(user_id).bind(leave_type_id).bind(start.to_string()).bind(end.to_string()).bind(closed)
            .bind(closed.then(|| PgCivil(Utc::now().naive_utc()))).bind(&self.organization_id).execute(&mut *tx).await?;
        if created.rows_affected() != 1 {
            return Err(Problem::rule(StatusCode::CONFLICT, "concurrent_update", "Ce compte vient de changer."));
        }
        self.load_account_state(tx, &id).await?;
        Ok(id)
    }

    pub(super) async fn find_open_account(
        &mut self,
        tx: &mut PgConnection,
        user_id: &str,
        leave_type_id: &str,
        from_year: i32,
        create: bool,
    ) -> Result<Option<String>> {
        for year in from_year..=from_year + 5 {
            if let Some(a) = self.lookup(tx, user_id, leave_type_id, year).await? {
                if !a.closed {
                    return Ok(Some(a.id));
                }
                continue;
            }
            if self.is_closed_for_account(tx, year).await? {
                continue;
            }
            if !create {
                return Ok(None);
            }
            return Ok(Some(self.ensure_account(tx, user_id, leave_type_id, year).await?));
        }
        if create {
            return Err(Problem::internal());
        }
        Ok(None)
    }

    pub(super) async fn ensure_open_account(
        &mut self,
        tx: &mut PgConnection,
        user_id: &str,
        leave_type_id: &str,
        year: i32,
    ) -> Result<String> {
        self.find_open_account(tx, user_id, leave_type_id, year, true).await?.ok_or_else(Problem::internal)
    }

    pub(super) async fn route_debit(
        &mut self,
        tx: &mut PgConnection,
        user_id: &str,
        leave_type_id: &str,
        year: i32,
        quantity: f64,
    ) -> Result<Vec<(String, f64, bool)>> {
        if quantity <= 0.0 {
            return Ok(Vec::new());
        }
        let mut remaining = quantity;
        let mut parts = Vec::new();
        if let Some(state) = self.lookup(tx, user_id, leave_type_id, year).await? {
            if !state.closed {
                return Ok(vec![(state.id, quantity, false)]);
            }
            let closed_part = remaining.min((state.delta * 2.).round().max(0.) / 2.);
            if closed_part > 1e-9 {
                parts.push((state.id, closed_part, true));
                remaining -= closed_part
            }
        }
        if remaining > 1e-9 {
            let open_id = self.ensure_open_account(tx, user_id, leave_type_id, year).await?;
            parts.push((open_id, remaining, false));
        }
        Ok(parts)
    }

    async fn net_on_account(
        &mut self,
        tx: &mut PgConnection,
        account_id: &str,
        request_id: &str,
        debit: &str,
        reversal: &str,
    ) -> Result<f64> {
        Ok(sqlx::query_scalar(r#"SELECT COALESCE(sum(t.quantity),0)::float8 FROM "LeaveBalanceTransaction" t
        JOIN "LeaveRequest" r ON r.id=t."requestId" AND r."organizationId"=$5 WHERE t."accountId"=$1 AND r.id=$2 AND t.type::text IN ($3,$4)"#)
        .bind(account_id).bind(request_id).bind(debit).bind(reversal).bind(&self.organization_id).fetch_one(tx).await?)
    }

    pub(super) async fn post_transaction(
        &mut self,
        tx: &mut PgConnection,
        input: Post<'_>,
        options: PostOptions,
    ) -> Result<String> {
        crate::ledger::Entry { kind: input.kind, quantity: input.quantity }.validate().map_err(period_error)?;
        let state = self.load_account_state(tx, input.account_id).await?;
        if state.frozen
            && !(matches!(input.kind, crate::ledger::Kind::ReservationRelease | crate::ledger::Kind::Restitution)
                || options.role.is_some()
                || options.allow_frozen)
        {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "balance_frozen",
                "Ce compte de solde est gelé : seules les annulations d’écritures existantes sont possibles.",
            ));
        }
        if state.closed && options.role.is_none() {
            if input.quantity > 0.0 {
                let mut allowed = false;
                if input.kind == crate::ledger::Kind::ReservationRelease {
                    if let Some(req) = input.request_id {
                        let net = self
                            .net_on_account(tx, input.account_id, req, "RESERVATION", "RESERVATION_RELEASE")
                            .await?
                            + input.quantity;
                        allowed = net <= 1e-9;
                    }
                } else if input.kind == crate::ledger::Kind::Restitution
                    && let Some(req) = input.request_id
                {
                    let net = self.net_on_account(tx, input.account_id, req, "CONSUMPTION", "RESTITUTION").await?
                        + input.quantity;
                    allowed = net <= 1e-9;
                }
                if !allowed {
                    return Err(Problem::rule(
                        StatusCode::CONFLICT,
                        "period_closed",
                        format!("L’exercice {} est clos. Saisissez cette opération sur l’exercice ouvert.", state.year),
                    ));
                }
            } else if input.quantity < 0.0 && state.delta + input.quantity < -1e-9 {
                return Err(Problem::internal());
            }
        }
        let id = Uuid::new_v4().simple().to_string();
        let kind = json!(input.kind);
        let created=sqlx::query(r#"INSERT INTO "LeaveBalanceTransaction"(id,"accountId","requestId","adjustmentRequestId","sourceKey",type,quantity,"effectiveDate",reason,"createdById")
        SELECT $1,a.id,$3,$4,$5,$6::text::"BalanceTransactionType",$7::float8::numeric,$8,$9,$10
        FROM "LeaveBalanceAccount" a JOIN "User" u ON u.id=a."userId"
        JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=u."organizationId"
        WHERE a.id=$2 AND u."organizationId"=$11
         AND ($3::text IS NULL OR EXISTS (SELECT FROM "LeaveRequest" r WHERE r.id=$3 AND r."organizationId"=$11 AND r."leaveTypeId"=l.id AND r."userId"=u.id))
         AND ($4::text IS NULL OR EXISTS (SELECT FROM "BalanceAdjustmentRequest" b WHERE b.id=$4 AND b."organizationId"=$11 AND b."leaveTypeId"=l.id AND b."requesterId"=u.id))
         AND ($10::text IS NULL OR EXISTS (SELECT FROM "User" p WHERE p.id=$10 AND p."organizationId"=$11))"#)
         .bind(&id).bind(input.account_id).bind(input.request_id).bind(input.adjustment_request_id).bind(input.source_key)
         .bind(kind.as_str().ok_or_else(Problem::internal)?).bind(input.quantity).bind(input.effective_date)
         .bind(input.reason).bind(input.created_by_id).bind(&self.organization_id).execute(&mut *tx).await?;
        if created.rows_affected() != 1 {
            return Err(missing());
        }
        if state.closed {
            self.accounts.get_mut(input.account_id).ok_or_else(Problem::internal)?.delta += input.quantity;
        }
        Ok(id)
    }

    pub(super) async fn summarize_account(
        &mut self,
        tx: &mut PgConnection,
        account_id: &str,
    ) -> Result<crate::ledger::Summary> {
        self.load_account_state(tx, account_id).await?;
        read_summary(tx, &self.organization_id, account_id).await
    }

    pub(super) async fn net_by_account(
        &mut self,
        tx: &mut PgConnection,
        request_id: &str,
        debit: &str,
        reversal: &str,
    ) -> Result<Vec<(String, f64, String)>> {
        Ok(sqlx::query_as(
            r#"SELECT a.id,sum(t.quantity)::float8,(array_agg(t."effectiveDate" ORDER BY t."createdAt",t.id))[1]
        FROM "LeaveBalanceTransaction" t JOIN "LeaveRequest" r ON r.id=t."requestId"
        JOIN "LeaveBalanceAccount" a ON a.id=t."accountId" AND a."userId"=r."userId" AND a."leaveTypeId"=r."leaveTypeId"
        JOIN "User" u ON u.id=a."userId" AND u."organizationId"=r."organizationId"
        JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=r."organizationId"
        WHERE r.id=$1 AND r."organizationId"=$4 AND t.type::text IN ($2,$3)
        GROUP BY a.id ORDER BY min(t."createdAt"),a.id"#,
        )
        .bind(request_id)
        .bind(debit)
        .bind(reversal)
        .bind(&self.organization_id)
        .fetch_all(tx)
        .await?)
    }

    pub(super) async fn reverse_outstanding(
        &mut self,
        tx: &mut PgConnection,
        request_id: &str,
        debit: &str,
        reversal: &str,
        actor_id: Option<&str>,
        reason: Option<&str>,
    ) -> Result<()> {
        for (account_id, net, effective_date) in self.net_by_account(tx, request_id, debit, reversal).await? {
            if net < 0.0 {
                let reversal_kind: crate::ledger::Kind =
                    serde_json::from_value(Value::String(reversal.to_string())).map_err(|_| Problem::internal())?;
                self.post_transaction(
                    tx,
                    Post {
                        account_id: &account_id,
                        request_id: Some(request_id),
                        adjustment_request_id: None,
                        source_key: None,
                        kind: reversal_kind,
                        quantity: -net,
                        effective_date: &effective_date,
                        reason,
                        created_by_id: actor_id,
                    },
                    PostOptions::default(),
                )
                .await?;
            }
        }
        Ok(())
    }

    async fn settlement_cap(&self, tx: &mut PgConnection, account: &AccountTxState) -> Result<Option<f64>> {
        let cap: Option<Value> = sqlx::query_scalar(
            r#"SELECT result->'caps'->$3::text FROM "CloseoutRun" WHERE "organizationId"=$1 AND year=$2"#,
        )
        .bind(&self.organization_id)
        .bind(account.year)
        .bind(&account.leave_type_id)
        .fetch_optional(&mut *tx)
        .await?
        .flatten();
        if let Some(v) = cap {
            return Ok(v.as_f64().or_else(|| v.as_str()?.parse().ok()).filter(|n| n.is_finite()).map(|n| n.max(0.)));
        }
        let limit: Option<f64> = sqlx::query_scalar(
            r#"SELECT p."carryoverLimit"::float8 FROM "LeavePolicy" p JOIN "LeaveType" l ON l.id=p."leaveTypeId"
            WHERE l."organizationId"=$1 AND l.id=$2 AND p.active AND (p."validFrom" IS NULL OR p."validFrom"<=$3)
            AND (p."validTo" IS NULL OR p."validTo">=$3) ORDER BY p."validFrom" DESC NULLS LAST,p.id DESC LIMIT 1"#,
        )
        .bind(&self.organization_id)
        .bind(&account.leave_type_id)
        .bind(&account.period_end)
        .fetch_optional(tx)
        .await?
        .flatten();
        Ok(limit.map(|n| n.max(0.)))
    }

    async fn settle_positive_delta(&mut self, tx: &mut PgConnection, account: &AccountTxState) -> Result<()> {
        let next_id = self.ensure_account(tx, &account.user_id, &account.leave_type_id, account.year + 1).await?;
        let (remaining, carried): (f64, f64) = sqlx::query_as(
            r#"SELECT COALESCE(sum(t.quantity) FILTER (WHERE a.id=$1 AND
        (t."sourceKey"=$3 OR (t.type='ADJUSTMENT' AND t.quantity<0 AND starts_with(t."sourceKey",$4)))),0)::float8,
        COALESCE(sum(t.quantity) FILTER (WHERE a.id=$2 AND t.type='CARRYOVER'),0)::float8
        FROM "LeaveBalanceTransaction" t JOIN "LeaveBalanceAccount" a ON a.id=t."accountId"
        JOIN "User" u ON u.id=a."userId" WHERE u."organizationId"=$5 AND a.id IN ($1,$2)"#,
        )
        .bind(&account.id)
        .bind(&next_id)
        .bind(format!("closeout:{}:{}:debt-out", account.year, account.id))
        .bind(format!("settlement:{}:debt-repay:", account.id))
        .bind(&self.organization_id)
        .fetch_one(&mut *tx)
        .await?;
        let cap = self.settlement_cap(tx, account).await?;
        let plan = ledger::settle(account.delta, remaining.max(0.), cap, carried);
        let today = Utc::now().with_timezone(&account.timezone).date_naive().to_string();
        let year = account.year;
        let debt = format!("Remboursement du découvert reporté de {year}");
        let report = format!("Report {year} → {} (règlement)", year + 1);
        let loss = format!("Clôture {year} : {} j non reportés (règlement)", plan.expire);
        for (account_id, tag, kind, quantity, reason) in [
            (&account.id, "debt-repay", Kind::Adjustment, -plan.repay, &debt),
            (&next_id, "debt-return", Kind::Adjustment, plan.repay, &debt),
            (&account.id, "carry-out", Kind::CarryoverOut, -plan.carry, &report),
            (&next_id, "carry-in", Kind::Carryover, plan.carry, &report),
            (&account.id, "expire", Kind::Expiration, -plan.expire, &loss),
        ] {
            if quantity == 0. {
                continue;
            }
            let key = format!("settlement:{}:{tag}:{}", account.id, Uuid::new_v4());
            self.post_transaction(
                tx,
                Post {
                    account_id,
                    kind,
                    quantity,
                    source_key: Some(&key),
                    effective_date: &today,
                    reason: Some(reason),
                    created_by_id: None,
                    request_id: None,
                    adjustment_request_id: None,
                },
                PostOptions { role: Some(PostRole::Settlement), allow_frozen: false },
            )
            .await?;
        }
        Ok(())
    }

    pub(super) async fn settle_closed_accounts(&mut self, tx: &mut PgConnection) -> Result<()> {
        for _ in 0..20 {
            let Some(account) =
                self.accounts.values().filter(|a| a.closed && a.delta.abs() > 1e-9).min_by_key(|a| a.year).cloned()
            else {
                return Ok(());
            };
            if account.delta < -1e-9 {
                return Err(Problem::internal());
            }
            self.settle_positive_delta(tx, &account).await?;
        }
        Err(Problem::internal())
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) enum PostRole {
    Closeout,
    Settlement,
}

#[derive(Default, Clone, Copy, Debug)]
pub(super) struct PostOptions {
    pub role: Option<PostRole>,
    pub allow_frozen: bool,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Post<'a> {
    pub account_id: &'a str,
    pub request_id: Option<&'a str>,
    pub adjustment_request_id: Option<&'a str>,
    pub source_key: Option<&'a str>,
    pub kind: crate::ledger::Kind,
    pub quantity: f64,
    pub effective_date: &'a str,
    pub reason: Option<&'a str>,
    pub created_by_id: Option<&'a str>,
}

pub(super) async fn read_summary(tx: &mut PgConnection, org: &str, account_id: &str) -> Result<ledger::Summary> {
    let entries: Vec<ledger::Entry> = sqlx::query_as::<_, (String, f64)>(
            r#"SELECT t.type::text,sum(t.quantity)::float8
          FROM "LeaveBalanceTransaction" t JOIN "LeaveBalanceAccount" a ON a.id=t."accountId"
          JOIN "User" u ON u.id=a."userId" JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$2 WHERE a.id=$1 AND u."organizationId"=$2 GROUP BY t.type"#,
        )
        .bind(account_id)
        .bind(org)
        .fetch_all(tx)
        .await?
        .into_iter()
        .map(|(name, quantity)| {
            let kind = serde_json::from_value(Value::String(name)).map_err(|_| Problem::internal())?;
            Ok(ledger::Entry { kind, quantity })
        })
        .collect::<Result<_>>()?;
    Ok(ledger::summarize(&entries))
}

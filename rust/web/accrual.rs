use super::*;
use crate::{DomainError, accrual::Catchup as CatchupInput};
use chrono::{Datelike, NaiveDate};
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};

const MAX_ROWS: usize = 500;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AccrualTarget {
    pub organization_id: String,
    pub user_id: String,
    pub leave_type_id: String,
    pub effective_date: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub(super) enum AccrualStatus {
    Ready,
    AlreadyPosted,
    Protected,
    Inactive,
    NoPolicy,
    InvalidRate,
}

impl AccrualStatus {
    pub(super) fn label(&self) -> &'static str {
        match self {
            Self::Ready => "À créditer",
            Self::AlreadyPosted => "Déjà crédité",
            Self::Protected => "Compte protégé",
            Self::Inactive => "Inactif",
            Self::NoPolicy => "Sans taux",
            Self::InvalidRate => "Taux incorrect",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AccrualPreviewRow {
    pub organization_id: String,
    pub user_id: String,
    pub leave_type_id: String,
    pub effective_date: String,
    pub month: String,
    pub period_start: String,
    pub period_end: String,
    pub quantity: f64,
    pub status: AccrualStatus,
    pub fingerprint: String,
    pub source_key: String,
    pub user_name: String,
    pub leave_type_label: String,
    pub policy_id: Option<String>,
    pub policy_valid_from: Option<String>,
    pub policy_valid_to: Option<String>,
}

fn domain_error(e: DomainError) -> Problem {
    Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message)
}

fn not_found(detail: &'static str) -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "not_found", detail)
}

fn conflict(code: &'static str, detail: impl Into<String>) -> Problem {
    Problem::rule(StatusCode::CONFLICT, code, detail)
}

fn parse_date(s: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| Problem::internal())
}

pub(super) fn valid_rate(q: f64) -> bool {
    q.is_finite() && (0.0..=31.0).contains(&q) && (q * 2.0).fract() == 0.0
}

fn fingerprint_hex(payload: &impl Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(payload).map_err(|_| Problem::internal())?)))
}

fn environment_value(environment: &str) -> &'static str {
    match environment {
        "dev" => "dev",
        "staging" => "staging",
        "prod" => "prod",
        _ => "inconnu",
    }
}

pub(super) async fn inspect_monthly_accrual(
    tx: &mut PgConnection,
    target: &AccrualTarget,
) -> Result<AccrualPreviewRow> {
    let crate::accrual::Month { month, start: month_start, end_exclusive: month_end } =
        crate::accrual::monthly(&target.effective_date).map_err(domain_error)?;
    let settings: Value = sqlx::query_scalar(r#"SELECT settings FROM "Organization" WHERE id=$1"#)
        .bind(&target.organization_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| not_found("Compte d'acquisition"))?;
    let user = sqlx::query(
        r#"SELECT "firstName","lastName",status::text,"deletedAt" FROM "User" WHERE id=$1 AND "organizationId"=$2"#,
    )
    .bind(&target.user_id)
    .bind(&target.organization_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(user) = user else {
        return Err(not_found("Compte d'acquisition"));
    };
    let type_row = sqlx::query(r#"SELECT l.label,l.active FROM "LeaveType" l WHERE l.id=$1 AND l."organizationId"=$2"#)
        .bind(&target.leave_type_id)
        .bind(&target.organization_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(type_row) = type_row else {
        return Err(not_found("Compte d'acquisition"));
    };
    let policy = sqlx::query(
        r#"SELECT p.id,p."accrualRate"::float8,p."validFrom",p."validTo" FROM "LeavePolicy" p
           JOIN "LeaveType" l ON l.id=p."leaveTypeId"
           WHERE l.id=$1 AND l."organizationId"=$2 AND p.active
             AND (p."validFrom" IS NULL OR p."validFrom"<=$3)
             AND (p."validTo" IS NULL OR p."validTo">=$3)
           ORDER BY p."validFrom" DESC NULLS LAST, p.id DESC LIMIT 1"#,
    )
    .bind(&target.leave_type_id)
    .bind(&target.organization_id)
    .bind(&target.effective_date)
    .fetch_optional(&mut *tx)
    .await?;
    let period = crate::period::Period::parse(&settings);
    let (period_start, period_end) =
        period.bounds(period.year(parse_date(&target.effective_date)?)).map_err(domain_error)?;
    let period_start = period_start.to_string();
    let period_end = period_end.to_string();
    let account = sqlx::query(
        r#"SELECT id,"periodEnd",locked,frozen FROM "LeaveBalanceAccount"
           WHERE "userId"=$1 AND "leaveTypeId"=$2 AND "periodStart"=$3"#,
    )
    .bind(&target.user_id)
    .bind(&target.leave_type_id)
    .bind(&period_start)
    .fetch_optional(&mut *tx)
    .await?;
    let year: i32 = period_start.get(0..4).and_then(|s| s.parse().ok()).ok_or_else(Problem::internal)?;
    let closeout_status: Option<String> =
        sqlx::query_scalar(r#"SELECT status::text FROM "CloseoutRun" WHERE "organizationId"=$1 AND year=$2"#)
            .bind(&target.organization_id)
            .bind(year)
            .fetch_optional(&mut *tx)
            .await?;
    let source_key =
        format!("monthly-accrual:{}:{}:{}:{}", target.organization_id, target.user_id, target.leave_type_id, month);
    let existing: Option<String> = sqlx::query_scalar(
        r#"SELECT t.id FROM "LeaveBalanceTransaction" t
           JOIN "LeaveBalanceAccount" a ON a.id=t."accountId"
           JOIN "User" u ON u.id=a."userId"
           JOIN "LeaveType" l ON l.id=a."leaveTypeId"
           WHERE t.type::text='ACCRUAL' AND a."userId"=$1 AND a."leaveTypeId"=$2
             AND u."organizationId"=$3 AND l."organizationId"=$3
             AND (t."sourceKey"=$4 OR (t."effectiveDate">=$5 AND t."effectiveDate"<$6))
           LIMIT 1"#,
    )
    .bind(&target.user_id)
    .bind(&target.leave_type_id)
    .bind(&target.organization_id)
    .bind(&source_key)
    .bind(&month_start)
    .bind(&month_end)
    .fetch_optional(&mut *tx)
    .await?;
    let active = user.try_get::<String, _>("status")? == "ACTIVE"
        && user.try_get::<Option<chrono::NaiveDateTime>, _>("deletedAt")?.is_none()
        && type_row.try_get::<bool, _>("active")?;
    let (locked, frozen, end) = match &account {
        Some(a) => {
            (a.try_get::<bool, _>("locked")?, a.try_get::<bool, _>("frozen")?, a.try_get::<String, _>("periodEnd")?)
        }
        None => (false, false, period_end.clone()),
    };
    let protected = locked || frozen || end != period_end || closeout_status.as_deref() == Some("COMPLETED");
    let quantity =
        policy.as_ref().map(|p| p.try_get::<Option<f64>, _>("accrualRate")).transpose()?.flatten().unwrap_or_default();
    let status = if existing.is_some() {
        AccrualStatus::AlreadyPosted
    } else if !active {
        AccrualStatus::Inactive
    } else if protected {
        AccrualStatus::Protected
    } else if !valid_rate(quantity) {
        AccrualStatus::InvalidRate
    } else if policy.is_none() || quantity == 0.0 {
        AccrualStatus::NoPolicy
    } else {
        AccrualStatus::Ready
    };
    let policy_id = policy.as_ref().map(|p| p.try_get::<String, _>("id")).transpose()?;
    let policy_valid_from = policy.as_ref().map(|p| p.try_get::<Option<String>, _>("validFrom")).transpose()?.flatten();
    let policy_valid_to = policy.as_ref().map(|p| p.try_get::<Option<String>, _>("validTo")).transpose()?.flatten();
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Policy<'a> {
        id: &'a str,
        accrual_rate: Value,
        valid_from: &'a Option<String>,
        valid_to: &'a Option<String>,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Bounds<'a> {
        period_start: &'a str,
        period_end: &'a str,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Snapshot<'a> {
        target: &'a AccrualTarget,
        period: Bounds<'a>,
        active: bool,
        protected_account: bool,
        policy: Option<Policy<'a>>,
        locked: bool,
        frozen: bool,
    }
    // Ordre et nombres identiques au JSON utilisé pour les aperçus existants.
    let rate = if quantity.fract() == 0.0 { json!(quantity as i64) } else { json!(quantity) };
    let fp_payload = Snapshot {
        target,
        period: Bounds { period_start: &period_start, period_end: &period_end },
        active,
        protected_account: protected,
        policy: policy_id.as_ref().map(|id| Policy {
            id,
            accrual_rate: rate,
            valid_from: &policy_valid_from,
            valid_to: &policy_valid_to,
        }),
        locked,
        frozen,
    };
    let fingerprint = fingerprint_hex(&fp_payload)?;
    Ok(AccrualPreviewRow {
        organization_id: target.organization_id.clone(),
        user_id: target.user_id.clone(),
        leave_type_id: target.leave_type_id.clone(),
        effective_date: target.effective_date.clone(),
        month,
        period_start,
        period_end,
        quantity,
        status,
        fingerprint,
        source_key,
        user_name: format!("{} {}", user.try_get::<String, _>("firstName")?, user.try_get::<String, _>("lastName")?),
        leave_type_label: type_row.try_get("label")?,
        policy_id,
        policy_valid_from,
        policy_valid_to,
    })
}

pub(super) async fn credit_monthly_accrual(
    tx: &mut PgConnection,
    target: &AccrualTarget,
    expected_fingerprint: Option<&str>,
    actor_id: Option<&str>,
) -> Result<AccrualStatus> {
    let state = inspect_monthly_accrual(tx, target).await?;
    if state.status == AccrualStatus::AlreadyPosted {
        return Ok(state.status);
    }
    if let Some(expected) = expected_fingerprint
        && state.fingerprint != expected
    {
        return Err(conflict(
            "accrual_preview_changed",
            "Les règles ou l'état du compte ont changé. Recalculez l'aperçu avant de continuer.",
        ));
    }
    if state.status == AccrualStatus::InvalidRate {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_accrual_rate",
            "Le taux mensuel doit être compris entre 0 et 31 jours, par pas de 0,5.",
        ));
    }
    if state.status != AccrualStatus::Ready {
        return Ok(state.status);
    }
    let year: i32 = state.period_start.get(0..4).and_then(|s| s.parse().ok()).ok_or_else(Problem::internal)?;
    let mut ledger = accounts::Ledger::new(target.organization_id.clone());
    let account_id = ledger.ensure_account(tx, &target.user_id, &target.leave_type_id, year).await?;
    let entry_id = ledger
        .post_transaction(
            tx,
            accounts::Post {
                account_id: &account_id,
                request_id: None,
                adjustment_request_id: None,
                source_key: Some(&state.source_key),
                kind: crate::ledger::Kind::Accrual,
                quantity: state.quantity,
                effective_date: &target.effective_date,
                reason: Some(&format!("Acquisition mensuelle {}", state.month)),
                created_by_id: None,
            },
            accounts::PostOptions::default(),
        )
        .await?;
    super::notify::audit(
        tx,
        &target.organization_id,
        actor_id,
        "balance.accrual",
        "user",
        &target.user_id,
        json!({
            "leaveTypeId": target.leave_type_id,
            "quantity": state.quantity,
            "effectiveDate": target.effective_date,
            "ledgerTransactionId": entry_id,
        }),
    )
    .await?;
    ledger.settle_closed_accounts(tx).await?;
    Ok(AccrualStatus::Ready)
}

pub(super) struct AccrualTotals {
    pub posted: usize,
    pub skipped: usize,
    pub failed: usize,
}

async fn credit_once(
    pool: &sqlx::PgPool,
    target: &AccrualTarget,
    proof: Option<(&User, &str)>,
) -> Result<AccrualStatus> {
    // Repartir dans une nouvelle transaction après une collision de clé unique.
    for attempt in 0..2 {
        let result = store::serializable(pool, &(target, proof), |tx, (t, p)| {
            Box::pin(async move {
                if let Some((actor, expected)) = p {
                    assert_operator(tx, actor).await?;
                    credit_monthly_accrual(tx, t, Some(expected), Some(&actor.id)).await
                } else {
                    credit_monthly_accrual(tx, t, None, None).await
                }
            })
        })
        .await;
        if matches!(&result, Err(Problem(_, _, _, Some("unique_conflict")))) && attempt == 0 {
            continue;
        }
        return result;
    }
    Err(Problem::internal())
}

pub(super) async fn run_monthly_accrual(
    pool: &sqlx::PgPool,
    effective_date: &str,
    organization_id: Option<&str>,
) -> Result<AccrualTotals> {
    crate::accrual::monthly(effective_date).map_err(domain_error)?;
    let mut org_rows = sqlx::query("SELECT id FROM \"Organization\" WHERE ($1::text IS NULL OR id=$1) ORDER BY id")
        .bind(organization_id)
        .fetch_all(pool)
        .await?;
    let mut totals = AccrualTotals { posted: 0, skipped: 0, failed: 0 };
    for org in org_rows.drain(..) {
        let org_id: String = org.try_get("id")?;
        let user_ids: Vec<String> = sqlx::query_scalar(
            r#"SELECT id FROM "User" WHERE "organizationId"=$1 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY id"#,
        )
        .bind(&org_id)
        .fetch_all(pool)
        .await?;
        let type_ids: Vec<String> = sqlx::query_scalar(
            r#"SELECT l.id FROM "LeaveType" l
               WHERE l."organizationId"=$1 AND l.active AND
                 (SELECT p."accrualRate" FROM "LeavePolicy" p WHERE p."leaveTypeId"=l.id AND p.active AND p."accrualRate" IS NOT NULL
                  AND (p."validFrom" IS NULL OR p."validFrom"<=$2)
                  AND (p."validTo" IS NULL OR p."validTo">=$2)
                  ORDER BY p."validFrom" DESC NULLS LAST,p.id DESC LIMIT 1)>0 ORDER BY l.id"#,
        ).bind(&org_id).bind(effective_date).fetch_all(pool).await?;
        for user_id in &user_ids {
            for leave_type_id in &type_ids {
                let target = AccrualTarget {
                    organization_id: org_id.clone(),
                    user_id: user_id.clone(),
                    leave_type_id: leave_type_id.clone(),
                    effective_date: effective_date.to_string(),
                };
                match credit_once(pool, &target, None).await {
                    Ok(AccrualStatus::Ready) => totals.posted += 1,
                    Ok(_) => totals.skipped += 1,
                    Err(_) => totals.failed += 1,
                }
            }
        }
    }
    Ok(totals)
}

pub(super) async fn run_current_monthly_accrual(pool: &sqlx::PgPool) -> Result<AccrualTotals> {
    let rows = sqlx::query(r#"SELECT id,timezone FROM "Organization" ORDER BY id"#).fetch_all(pool).await?;
    let mut total = AccrualTotals { posted: 0, skipped: 0, failed: 0 };
    for row in rows {
        let org_id: String = row.try_get("id")?;
        let tz: chrono_tz::Tz = row.try_get::<String, _>("timezone")?.parse().map_err(|_| Problem::internal())?;
        let today = chrono::Utc::now().with_timezone(&tz).date_naive().to_string();
        let r = run_monthly_accrual(pool, &today, Some(&org_id)).await?;
        total.posted += r.posted;
        total.skipped += r.skipped;
        total.failed += r.failed;
    }
    Ok(total)
}

async fn assert_operator(tx: &mut PgConnection, actor: &User) -> Result<()> {
    let perms = super::acl::effective(tx, actor).await?;
    if !perms.contains("accrual.manage") {
        return Err(Problem::denied("Le rattrapage demande le droit de gérer les acquisitions."));
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CatchupPreview {
    pub hash: String,
    pub environment: String,
    pub rows: Vec<AccrualPreviewRow>,
    pub ready: usize,
    pub days: f64,
    pub already_posted: usize,
    pub excluded: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CatchupResult {
    pub posted: usize,
    pub already_posted: usize,
    pub excluded: usize,
    pub failed: usize,
    pub failed_rows: Vec<FailedRow>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FailedRow {
    pub user_id: String,
    pub leave_type_id: String,
    pub month: String,
    pub code: String,
    pub user_name: String,
    pub leave_type_label: String,
}

pub(super) async fn preview_accrual_catchup(
    pool: &sqlx::PgPool,
    actor: &User,
    input: &CatchupInput,
    environment: &str,
) -> Result<CatchupPreview> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;
    assert_operator(&mut tx, actor).await?;
    let timezone: String = sqlx::query_scalar(r#"SELECT timezone FROM "Organization" WHERE id=$1"#)
        .bind(&actor.org)
        .fetch_one(&mut *tx)
        .await?;
    let tz: chrono_tz::Tz = timezone.parse().map_err(|_| Problem::internal())?;
    let current = chrono::Utc::now().with_timezone(&tz).date_naive();
    let current_month = format!("{:04}-{:02}", current.year(), current.month());
    let months = crate::accrual::months(input.clone(), &current_month)
        .map_err(|e| Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_accrual_range", e.message))?;
    let user_ids: Vec<String> = sqlx::query_scalar(
        r#"SELECT id FROM "User" WHERE "organizationId"=$1 AND ($2::text IS NULL OR id=$2)
           AND ($2::text IS NOT NULL OR (status='ACTIVE' AND "deletedAt" IS NULL)) ORDER BY id LIMIT $3"#,
    )
    .bind(&actor.org)
    .bind(&input.user_id)
    .bind((MAX_ROWS + 1) as i64)
    .fetch_all(&mut *tx)
    .await?;
    let type_ids: Vec<String> = sqlx::query_scalar(
        r#"SELECT id FROM "LeaveType" WHERE "organizationId"=$1 AND ($2::text IS NULL OR id=$2)
           AND ($2::text IS NOT NULL OR (active AND EXISTS (SELECT FROM "LeavePolicy" p WHERE p."leaveTypeId"="LeaveType".id AND p.active AND p."accrualRate" IS NOT NULL)))
           ORDER BY id LIMIT $3"#,
    )
    .bind(&actor.org)
    .bind(&input.leave_type_id)
    .bind((MAX_ROWS + 1) as i64)
    .fetch_all(&mut *tx)
    .await?;
    if input.user_id.is_some() && user_ids.is_empty() || input.leave_type_id.is_some() && type_ids.is_empty() {
        return Err(not_found("Sélection d'acquisition"));
    }
    if user_ids.len() * type_ids.len() * months.len() > MAX_ROWS {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "accrual_range_too_large",
            "L'aperçu est limité à 500 lignes. Réduisez les mois ou sélectionnez une personne et un type.",
        ));
    }
    let mut rows = Vec::new();
    for month in &months {
        for user_id in &user_ids {
            for leave_type_id in &type_ids {
                rows.push(
                    inspect_monthly_accrual(
                        &mut tx,
                        &AccrualTarget {
                            organization_id: actor.org.clone(),
                            user_id: user_id.clone(),
                            leave_type_id: leave_type_id.clone(),
                            effective_date: format!("{month}-01"),
                        },
                    )
                    .await?,
                );
            }
        }
    }
    tx.commit().await?;
    let env = environment_value(environment);
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Plan<'a> {
        organization_id: &'a str,
        actor_id: &'a str,
        environment: &'a str,
        input: &'a CatchupInput,
        rows: Vec<&'a str>,
    }
    let hash = fingerprint_hex(&Plan {
        organization_id: &actor.org,
        actor_id: &actor.id,
        environment: env,
        input,
        rows: rows.iter().map(|r| r.fingerprint.as_str()).collect(),
    })?;
    let ready_rows: Vec<&AccrualPreviewRow> = rows.iter().filter(|r| r.status == AccrualStatus::Ready).collect();
    Ok(CatchupPreview {
        hash,
        environment: env.to_string(),
        ready: ready_rows.len(),
        days: ready_rows.iter().map(|r| r.quantity).sum(),
        already_posted: rows.iter().filter(|r| r.status == AccrualStatus::AlreadyPosted).count(),
        excluded: rows
            .iter()
            .filter(|r| !matches!(r.status, AccrualStatus::Ready | AccrualStatus::AlreadyPosted))
            .count(),
        rows,
    })
}

pub(super) async fn apply_accrual_catchup(
    pool: &sqlx::PgPool,
    actor: &User,
    input: &CatchupInput,
    hash: &str,
    approval_environment: &str,
    confirmed: bool,
    environment: &str,
) -> Result<CatchupResult> {
    if !confirmed {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "confirmation_required",
            "Confirmez les droits à rattraper après avoir vérifié l'aperçu.",
        ));
    }
    let env = environment_value(environment);
    if env == "inconnu" || approval_environment != env {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "wrong_environment",
            "L'environnement a changé ou n'est pas identifié. Recalculez l'aperçu.",
        ));
    }
    let preview = preview_accrual_catchup(pool, actor, input, environment).await?;
    if hash.len() != 64
        || !hash.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        || preview.hash != hash
    {
        return Err(conflict("accrual_preview_changed", "La sélection ou les règles ont changé. Recalculez l'aperçu."));
    }
    let mut result = CatchupResult { posted: 0, already_posted: 0, excluded: 0, failed: 0, failed_rows: Vec::new() };
    for row in &preview.rows {
        if row.status == AccrualStatus::AlreadyPosted {
            result.already_posted += 1;
            continue;
        }
        if row.status != AccrualStatus::Ready {
            result.excluded += 1;
            continue;
        }
        let target = AccrualTarget {
            organization_id: actor.org.clone(),
            user_id: row.user_id.clone(),
            leave_type_id: row.leave_type_id.clone(),
            effective_date: row.effective_date.clone(),
        };
        match credit_once(pool, &target, Some((actor, &row.fingerprint))).await {
            Ok(AccrualStatus::Ready) => result.posted += 1,
            Ok(AccrualStatus::AlreadyPosted) => result.already_posted += 1,
            Ok(_) => result.excluded += 1,
            Err(error) => {
                result.failed += 1;
                result.failed_rows.push(FailedRow {
                    user_id: row.user_id.clone(),
                    leave_type_id: row.leave_type_id.clone(),
                    month: row.month.clone(),
                    code: error.3.unwrap_or("account_failed").to_string(),
                    user_name: row.user_name.clone(),
                    leave_type_label: row.leave_type_label.clone(),
                });
            }
        }
    }
    let mut conn = pool.acquire().await?;
    super::notify::audit(
        &mut conn,
        &actor.org,
        Some(&actor.id),
        "balance.accrual_catchup",
        "organization",
        &actor.org,
        json!({
            "fromMonth": input.from_month,
            "toMonth": input.to_month,
            "posted": result.posted,
            "alreadyPosted": result.already_posted,
            "excluded": result.excluded,
            "failed": result.failed,
        }),
    )
    .await?;
    Ok(result)
}

pub async fn monthly_job(c: &Config) -> std::result::Result<(usize, usize, usize), &'static str> {
    let totals = run_current_monthly_accrual(&c.pool).await.map_err(|_| "Échec du traitement des acquisitions.")?;
    Ok((totals.posted, totals.skipped, totals.failed))
}

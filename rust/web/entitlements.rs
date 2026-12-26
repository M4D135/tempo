use super::*;
use crate::{period::Period, rules};
use chrono::Utc;
use serde::Serialize;
use sqlx::Row;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CaseDetail {
    pub id: String,
    pub organization_id: String,
    pub user_id: String,
    pub leave_type_id: String,
    pub kind: String,
    pub status: String,
    pub version: i32,
    pub client_request_id: String,
    pub source_period_start: String,
    pub quantity: f64,
    pub basis: String,
    pub return_date: Option<String>,
    pub information_date: Option<String>,
    pub deadline_date: Option<String>,
    pub rights_already_carried: Option<bool>,
    pub rules_snapshot: Option<Value>,
    pub credit_source_key: Option<String>,
    pub credited_period_start: Option<String>,
    pub created_by_id: String,
    pub decided_by_id: Option<String>,
    pub decided_at: Option<chrono::NaiveDateTime>,
    pub decision_comment: Option<String>,
    pub cancelled_by_id: Option<String>,
    pub cancelled_at: Option<chrono::NaiveDateTime>,
    pub created_at: chrono::NaiveDateTime,
    pub updated_at: chrono::NaiveDateTime,
    pub person: Person,
    pub leave_type: LeaveTypeInfo,
    pub created_by: Person,
    pub decided_by: Option<Person>,
    pub cancelled_by: Option<Person>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Person {
    pub id: String,
    pub first_name: String,
    pub last_name: String,
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<chrono::NaiveDateTime>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LeaveTypeInfo {
    pub id: String,
    pub code: String,
    pub label: String,
    pub unit: String,
    pub active: bool,
    pub requires_balance: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Summary {
    pub id: String,
    pub person: String,
    pub leave_type: String,
    pub kind: String,
    pub source_period_start: String,
    pub quantity: f64,
    pub status: String,
    pub created_at: chrono::NaiveDateTime,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Preview {
    pub case_id: String,
    pub kind: String,
    pub status: String,
    pub source_period_start: String,
    pub source_year: i32,
    pub source_closed: bool,
    pub target_period_start: String,
    pub target_period_end: String,
    pub current_available: f64,
    pub projected_available: f64,
    pub expired_on_source: f64,
    pub already_credited_for_source: f64,
    pub preconditions: Preconditions,
    pub requires_carry_declaration: bool,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Preconditions {
    pub ok: bool,
    pub code: Option<&'static str>,
    pub message: Option<String>,
}

fn domain(e: crate::DomainError) -> Problem {
    if e.code == "self_decision" {
        return Problem::rule(StatusCode::FORBIDDEN, e.code, e.message);
    }
    if e.code == "rules_not_defined" {
        return Problem::rule(StatusCode::CONFLICT, e.code, e.message);
    }
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, e.code, e.message)
}
fn conflict(code: &'static str, msg: &'static str) -> Problem {
    Problem::rule(StatusCode::CONFLICT, code, msg.to_string())
}
fn not_found(msg: &'static str) -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "not_found", msg.to_string())
}
fn forbidden(msg: &'static str) -> Problem {
    Problem::rule(StatusCode::FORBIDDEN, "forbidden", msg.to_string())
}
fn parse_date(s: &str) -> Result<chrono::NaiveDate> {
    s.parse().map_err(|_| Problem::internal())
}
fn year_of(s: &str) -> Result<i32> {
    s.get(0..4).and_then(|v| v.parse().ok()).ok_or_else(Problem::internal)
}
fn kind_str(k: crate::rights::Kind) -> &'static str {
    match k {
        crate::rights::Kind::SickCarryover => "SICK_CARRYOVER",
        crate::rights::Kind::Splitting => "SPLITTING",
    }
}
fn kind_from(s: &str) -> Result<crate::rights::Kind> {
    match s {
        "SICK_CARRYOVER" => Ok(crate::rights::Kind::SickCarryover),
        "SPLITTING" => Ok(crate::rights::Kind::Splitting),
        _ => Err(Problem::internal()),
    }
}
fn subject(k: crate::rights::Kind) -> &'static str {
    match k {
        crate::rights::Kind::SickCarryover => "sickCarryover",
        crate::rights::Kind::Splitting => "splitting",
    }
}
fn display_name(p: &Person) -> String {
    p.display_name.clone().unwrap_or_else(|| {
        [p.first_name.trim(), p.last_name.trim()].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")
    })
}
fn today_in(tz: &str, now: chrono::DateTime<Utc>) -> Result<String> {
    let zone: chrono_tz::Tz = tz.parse().map_err(|_| Problem::internal())?;
    Ok(now.with_timezone(&zone).date_naive().to_string())
}

async fn active_user(tx: &mut sqlx::PgConnection, id: &str, org: &str) -> Result<bool> {
    Ok(sqlx::query_scalar::<_, bool>(
        r#"SELECT EXISTS(SELECT FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL)"#,
    )
    .bind(id)
    .bind(org)
    .fetch_one(&mut *tx)
    .await?)
}
async fn has_perm(tx: &mut sqlx::PgConnection, u: &User, key: &str) -> Result<bool> {
    Ok(acl::effective(tx, u).await?.contains(key))
}
async fn lock_settings(tx: &mut sqlx::PgConnection, org: &str) -> Result<Value> {
    sqlx::query_scalar(r#"SELECT settings FROM "Organization" WHERE id=$1 FOR NO KEY UPDATE"#)
        .bind(org)
        .fetch_one(&mut *tx)
        .await
        .map_err(Into::into)
}
async fn org_settings(tx: &mut sqlx::PgConnection, org: &str) -> Result<Value> {
    sqlx::query_scalar(r#"SELECT settings FROM "Organization" WHERE id=$1"#)
        .bind(org)
        .fetch_one(&mut *tx)
        .await
        .map_err(Into::into)
}
async fn org_tz(tx: &mut sqlx::PgConnection, org: &str) -> Result<String> {
    sqlx::query_scalar(r#"SELECT timezone FROM "Organization" WHERE id=$1"#)
        .bind(org)
        .fetch_one(&mut *tx)
        .await
        .map_err(Into::into)
}
async fn assert_manage(tx: &mut sqlx::PgConnection, u: &User) -> Result<()> {
    if !active_user(tx, &u.id, &u.org).await? || !has_perm(tx, u, "leaveentitlement.manage").await? {
        return Err(forbidden("Ouvrir les dossiers de droits demande le droit correspondant."));
    }
    Ok(())
}
async fn assert_decide(tx: &mut sqlx::PgConnection, u: &User) -> Result<()> {
    if !active_user(tx, &u.id, &u.org).await? || !has_perm(tx, u, "leaveentitlement.decide").await? {
        return Err(forbidden("Décider des dossiers de droits demande le droit correspondant."));
    }
    Ok(())
}
async fn require_read(tx: &mut sqlx::PgConnection, u: &User) -> Result<()> {
    if !has_perm(tx, u, "leaveentitlement.manage").await? && !has_perm(tx, u, "leaveentitlement.decide").await? {
        return Err(forbidden("Les dossiers de droits demandent l’un des deux droits correspondants."));
    }
    Ok(())
}

fn person_row(row: &sqlx::postgres::PgRow, prefix: &str) -> Result<Person> {
    Ok(Person {
        id: row.try_get(format!("{prefix}_id").as_str())?,
        first_name: row.try_get(format!("{prefix}_first").as_str())?,
        last_name: row.try_get(format!("{prefix}_last").as_str())?,
        display_name: row.try_get(format!("{prefix}_display").as_str())?,
        status: None,
        deleted_at: None,
    })
}

const DETAIL_SQL: &str = r#"SELECT c.id,c."organizationId",c."userId",c."leaveTypeId",c.kind::text,c.status::text,c.version,c."clientRequestId",c."sourcePeriodStart",c.quantity::float8,c.basis,c."returnDate",c."informationDate",c."deadlineDate",c."rightsAlreadyCarried",c."rulesSnapshot",c."creditSourceKey",c."creditedPeriodStart",c."createdById",c."decidedById",c."decidedAt",c."decisionComment",c."cancelledById",c."cancelledAt",c."createdAt",c."updatedAt",
p.id AS p_id,p."firstName" AS p_first,p."lastName" AS p_last,p."displayName" AS p_display,p.status::text AS p_status,p."deletedAt" AS p_deleted,
l.id AS lt_id,l.code,l.label,l.unit::text,l.active,l."requiresBalance",
cr.id AS cr_id,cr."firstName" AS cr_first,cr."lastName" AS cr_last,cr."displayName" AS cr_display,
d.id AS d_id,d."firstName" AS d_first,d."lastName" AS d_last,d."displayName" AS d_display,
x.id AS x_id,x."firstName" AS x_first,x."lastName" AS x_last,x."displayName" AS x_display
FROM "LeaveEntitlementCase" c
JOIN "User" p ON p.id=c."userId" AND p."organizationId"=c."organizationId"
JOIN "LeaveType" l ON l.id=c."leaveTypeId" AND l."organizationId"=c."organizationId"
JOIN "User" cr ON cr.id=c."createdById" AND cr."organizationId"=c."organizationId"
LEFT JOIN "User" d ON d.id=c."decidedById" AND d."organizationId"=c."organizationId"
LEFT JOIN "User" x ON x.id=c."cancelledById" AND x."organizationId"=c."organizationId"
WHERE c.id=$1 AND c."organizationId"=$2"#;

async fn load_case(tx: &mut sqlx::PgConnection, org: &str, id: &str) -> Result<CaseDetail> {
    let row = sqlx::query(DETAIL_SQL)
        .bind(id)
        .bind(org)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| not_found("Dossier de droits"))?;
    let mut person = person_row(&row, "p")?;
    person.status = row.try_get("p_status")?;
    person.deleted_at = row.optional_civil("p_deleted")?;
    let decided_by =
        if row.try_get::<Option<String>, _>("d_id")?.is_some() { Some(person_row(&row, "d")?) } else { None };
    let cancelled_by =
        if row.try_get::<Option<String>, _>("x_id")?.is_some() { Some(person_row(&row, "x")?) } else { None };
    Ok(CaseDetail {
        id: row.try_get("id")?,
        organization_id: row.try_get("organizationId")?,
        user_id: row.try_get("userId")?,
        leave_type_id: row.try_get("leaveTypeId")?,
        kind: row.try_get("kind")?,
        status: row.try_get("status")?,
        version: row.try_get("version")?,
        client_request_id: row.try_get("clientRequestId")?,
        source_period_start: row.try_get("sourcePeriodStart")?,
        quantity: row.try_get("quantity")?,
        basis: row.try_get("basis")?,
        return_date: row.try_get("returnDate")?,
        information_date: row.try_get("informationDate")?,
        deadline_date: row.try_get("deadlineDate")?,
        rights_already_carried: row.try_get("rightsAlreadyCarried")?,
        rules_snapshot: row.try_get("rulesSnapshot")?,
        credit_source_key: row.try_get("creditSourceKey")?,
        credited_period_start: row.try_get("creditedPeriodStart")?,
        created_by_id: row.try_get("createdById")?,
        decided_by_id: row.try_get("decidedById")?,
        decided_at: row.optional_civil("decidedAt")?,
        decision_comment: row.try_get("decisionComment")?,
        cancelled_by_id: row.try_get("cancelledById")?,
        cancelled_at: row.optional_civil("cancelledAt")?,
        created_at: row.civil("createdAt")?,
        updated_at: row.civil("updatedAt")?,
        leave_type: LeaveTypeInfo {
            id: row.try_get("lt_id")?,
            code: row.try_get("code")?,
            label: row.try_get("label")?,
            unit: row.try_get("unit")?,
            active: row.try_get("active")?,
            requires_balance: row.try_get("requiresBalance")?,
        },
        person,
        created_by: person_row(&row, "cr")?,
        decided_by,
        cancelled_by,
    })
}

async fn expired_on_source(tx: &mut sqlx::PgConnection, account_id: Option<&str>, year: i32) -> Result<f64> {
    let Some(id) = account_id else { return Ok(0.0) };
    let rows: Vec<f64> = sqlx::query_scalar(r#"SELECT quantity::float8 FROM "LeaveBalanceTransaction" WHERE "accountId"=$1 AND type='EXPIRATION' AND "sourceKey"=$2"#)
        .bind(id).bind(format!("closeout:{year}:{id}:expiration")).fetch_all(&mut *tx).await?;
    Ok(rows.iter().map(|v| v.abs()).sum())
}
async fn already_credited(tx: &mut sqlx::PgConnection, c: &CaseDetail) -> Result<f64> {
    if c.kind == "SPLITTING" {
        return Ok(sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "LeaveEntitlementCase" WHERE "organizationId"=$1 AND "userId"=$2 AND "leaveTypeId"=$3 AND "sourcePeriodStart"=$4 AND kind='SPLITTING' AND status='CREDITED' AND id<>$5"#)
            .bind(&c.organization_id).bind(&c.user_id).bind(&c.leave_type_id).bind(&c.source_period_start).bind(&c.id).fetch_one(&mut *tx).await? as f64);
    }
    let rows: Vec<f64> = sqlx::query_scalar(r#"SELECT quantity::float8 FROM "LeaveEntitlementCase" WHERE "organizationId"=$1 AND "userId"=$2 AND "leaveTypeId"=$3 AND "sourcePeriodStart"=$4 AND kind='SICK_CARRYOVER' AND status='CREDITED' AND id<>$5"#)
        .bind(&c.organization_id).bind(&c.user_id).bind(&c.leave_type_id).bind(&c.source_period_start).bind(&c.id).fetch_all(&mut *tx).await?;
    Ok(rows.into_iter().sum())
}
async fn account_id(
    tx: &mut sqlx::PgConnection,
    org: &str,
    user: &str,
    lt: &str,
    period: &str,
) -> Result<Option<String>> {
    sqlx::query_scalar(r#"SELECT a.id FROM "LeaveBalanceAccount" a JOIN "User" p ON p.id=a."userId" AND p."organizationId"=$4 JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$4 WHERE p.id=$1 AND l.id=$2 AND a."periodStart"=$3"#)
        .bind(user).bind(lt).bind(period).bind(org).fetch_optional(&mut *tx).await.map_err(Into::into)
}
async fn closeout_status(tx: &mut sqlx::PgConnection, org: &str, year: i32) -> Result<Option<String>> {
    sqlx::query_scalar(r#"SELECT status::text FROM "CloseoutRun" WHERE "organizationId"=$1 AND year=$2"#)
        .bind(org)
        .bind(year)
        .fetch_optional(&mut *tx)
        .await
        .map_err(Into::into)
}
fn check_preconditions(c: crate::rights::Credit) -> Result<()> {
    crate::rights::check_credit(c).map_err(|e| Problem::rule(StatusCode::CONFLICT, e.code, e.message))
}
fn preconditions_value(c: crate::rights::Credit) -> Preconditions {
    match crate::rights::check_credit(c) {
        Ok(()) => Preconditions { ok: true, code: None, message: None },
        Err(e) => Preconditions { ok: false, code: Some(e.code), message: Some(e.message) },
    }
}
fn assert_source_start(s: &str, cfg: Period) -> Result<()> {
    let year = cfg.year(parse_date(s)?);
    let (expected, _) = cfg.bounds(year).map_err(domain)?;
    if expected.to_string() != s {
        return Err(domain(crate::DomainError::new(
            "invalid_source_period",
            "L’exercice d’origine doit correspondre au début réel d’un exercice de l’organisation.",
        )));
    }
    Ok(())
}
fn same_draft(c: &CaseDetail, d: &crate::rights::Entitlement<'_>) -> bool {
    c.kind == kind_str(d.kind)
        && c.user_id == d.user_id
        && c.leave_type_id == d.leave_type_id
        && c.source_period_start == d.source_period_start
        && c.quantity == d.quantity
        && c.basis == d.basis
        && c.return_date.as_deref() == d.return_date
        && c.information_date.as_deref() == d.information_date
        && c.deadline_date.as_deref() == d.deadline_date
}
fn credit_reason(kind: crate::rights::Kind, id: &str) -> String {
    match kind {
        crate::rights::Kind::SickCarryover => format!("Report maladie décidé · {id}"),
        crate::rights::Kind::Splitting => format!("Fractionnement décidé · {id}"),
    }
}

pub(super) async fn create_case(tx: &mut sqlx::PgConnection, u: &User, input: &Value) -> Result<CaseDetail> {
    let draft = crate::rights::entitlement(input).map_err(domain)?;
    assert_manage(tx, u).await?;
    let settings = lock_settings(tx, &u.org).await?;
    let rules = rules::parse_leave_rules(&settings);
    if !rules::subject_is_defined(&rules, subject(draft.kind))
        || (draft.kind == crate::rights::Kind::Splitting && rules.day_unit == rules::LeaveRuleDayUnit::Unknown)
    {
        return Err(domain(crate::DomainError::new(
            "rules_not_defined",
            "Définissez d’abord le régime correspondant dans Règles de congés applicables.",
        )));
    }
    let cfg = Period::parse(&settings);
    assert_source_start(draft.source_period_start, cfg)?;
    if let Some(existing) = sqlx::query_scalar::<_, String>(
        r#"SELECT id FROM "LeaveEntitlementCase" WHERE "organizationId"=$1 AND "clientRequestId"=$2"#,
    )
    .bind(&u.org)
    .bind(&draft.client_request_id)
    .fetch_optional(&mut *tx)
    .await?
    {
        let existing = load_case(tx, &u.org, &existing).await?;
        if same_draft(&existing, &draft) {
            return Ok(existing);
        }
        return Err(conflict("idempotency_mismatch", "Cette soumission a déjà été utilisée avec un autre contenu."));
    }
    if !active_user(tx, draft.user_id, &u.org).await? {
        return Err(domain(crate::DomainError::new(
            "invalid_user",
            "Choisissez une personne active de votre organisation.",
        )));
    }
    if !sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT FROM "LeaveType" WHERE id=$1 AND "organizationId"=$2 AND active AND "requiresBalance")"#).bind(draft.leave_type_id).bind(&u.org).fetch_one(&mut *tx).await? {
        return Err(domain(crate::DomainError::new("invalid_leave_type", "Choisissez un type de congé actif et suivi en solde.")));
    }
    let id = Uuid::new_v4().simple().to_string();
    let written=sqlx::query(r#"INSERT INTO "LeaveEntitlementCase"(id,"organizationId","userId","leaveTypeId",kind,status,version,"clientRequestId","sourcePeriodStart",quantity,basis,"returnDate","informationDate","deadlineDate","createdById","createdAt","updatedAt") VALUES($1,$2,$3,$4,$5::text::"LeaveEntitlementKind",'OPEN',1,$6,$7,$8::float8::numeric,$9,$10,$11,$12,$13,now(),now()) ON CONFLICT ("organizationId","clientRequestId") DO NOTHING"#)
        .bind(&id).bind(&u.org).bind(draft.user_id).bind(draft.leave_type_id).bind(kind_str(draft.kind)).bind(&draft.client_request_id)
        .bind(draft.source_period_start).bind(draft.quantity).bind(draft.basis).bind(draft.return_date).bind(draft.information_date).bind(draft.deadline_date).bind(&u.id)
        .execute(&mut *tx).await?;
    if written.rows_affected() != 1 {
        return Err(Problem::rule(StatusCode::CONFLICT, "concurrent_update", "Une autre création est en cours."));
    }
    notify::audit(tx, &u.org, Some(&u.id), "leave_entitlement.create", "leave_entitlement_case", &id, json!({"kind":kind_str(draft.kind),"userId":draft.user_id,"leaveTypeId":draft.leave_type_id,"sourcePeriodStart":draft.source_period_start,"quantity":draft.quantity,"basisLength":draft.basis.encode_utf16().count()})).await?;
    load_case(tx, &u.org, &id).await
}

pub(super) async fn cancel_case(
    tx: &mut sqlx::PgConnection,
    u: &User,
    case_id: &str,
    expected_version: i32,
    now: chrono::DateTime<Utc>,
) -> Result<CaseDetail> {
    if expected_version < 1 {
        return Err(domain(crate::DomainError::new("invalid_version", "Version de dossier invalide.")));
    }
    assert_manage(tx, u).await?;
    let c = load_case(tx, &u.org, case_id).await?;
    if c.status != "OPEN" {
        return Err(conflict("not_open", "Seul un dossier ouvert peut être annulé."));
    }
    let n = sqlx::query(r#"UPDATE "LeaveEntitlementCase" SET status='CANCELLED'::"LeaveEntitlementStatus",version=version+1,"cancelledById"=$3,"cancelledAt"=$4,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND status='OPEN' AND version=$5"#)
        .bind(&c.id).bind(&u.org).bind(&u.id).bind(PgCivil(now.naive_utc())).bind(expected_version).execute(&mut *tx).await?.rows_affected();
    if n != 1 {
        return Err(conflict("stale_version", "Le dossier a changé depuis son affichage. Rechargez la page."));
    }
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "leave_entitlement.cancel",
        "leave_entitlement_case",
        &c.id,
        json!({"previousStatus":c.status}),
    )
    .await?;
    load_case(tx, &u.org, &c.id).await
}

pub(super) async fn preview_decision(
    tx: &mut sqlx::PgConnection,
    u: &User,
    c: &CaseDetail,
    now: chrono::DateTime<Utc>,
) -> Result<Preview> {
    let settings = org_settings(tx, &u.org).await?;
    let tz = org_tz(tx, &u.org).await?;
    let cfg = Period::parse(&settings);
    let today = today_in(&tz, now)?;
    let current_year = cfg.year(parse_date(&today)?);
    let (target_start, target_end) = cfg.bounds(current_year).map_err(domain)?;
    let source_year = year_of(&c.source_period_start)?;
    let source_account = account_id(tx, &u.org, &c.user_id, &c.leave_type_id, &c.source_period_start).await?;
    let source_closed = closeout_status(tx, &u.org, source_year).await?.as_deref() == Some("COMPLETED");
    let expired = expired_on_source(tx, source_account.as_deref(), source_year).await?;
    let already = already_credited(tx, c).await?;
    let current_account = account_id(tx, &u.org, &c.user_id, &c.leave_type_id, &target_start.to_string()).await?;
    let current_available = match current_account {
        Some(ref id) => accounts::read_summary(tx, &u.org, id).await?.available,
        None => 0.0,
    };
    let current_closeout = closeout_status(tx, &u.org, current_year).await?;
    let requires = c.kind == "SICK_CARRYOVER" && source_closed;
    let kind = kind_from(&c.kind)?;
    let pre = preconditions_value(crate::rights::Credit {
        kind,
        source_closed,
        rights_already_carried: if requires { Some(false) } else { c.rights_already_carried },
        expired_on_source: expired,
        already_credited_for_source: already,
        quantity: c.quantity,
    });
    let rules = rules::parse_leave_rules(&settings);
    let rules_defined = rules::subject_is_defined(&rules, subject(kind))
        && (kind != crate::rights::Kind::Splitting || rules.day_unit != rules::LeaveRuleDayUnit::Unknown);
    let source_valid = cfg
        .bounds(cfg.year(parse_date(&c.source_period_start)?))
        .map(|(s, _)| s.to_string() == c.source_period_start)
        .unwrap_or(false);
    let account_flags = match current_account {
        Some(id) => {
            let r = sqlx::query(r#"SELECT locked,frozen FROM "LeaveBalanceAccount" WHERE id=$1"#)
                .bind(id)
                .fetch_one(&mut *tx)
                .await?;
            Some((r.try_get::<bool, _>("locked")?, r.try_get::<bool, _>("frozen")?))
        }
        None => None,
    };
    let reason = if c.status != "OPEN" {
        Some("Ce dossier n’est plus en attente de décision.".to_string())
    } else if !rules_defined {
        Some("Le régime correspondant n’est plus défini dans Règles de congés applicables.".to_string())
    } else if !source_valid {
        Some("L’exercice d’origine ne correspond plus à un exercice de l’organisation.".to_string())
    } else if c.person.status.as_deref() != Some("ACTIVE") || c.person.deleted_at.is_some() {
        Some("La personne concernée n’est plus active.".to_string())
    } else if !c.leave_type.active || !c.leave_type.requires_balance {
        Some("Ce type de congé ne suit plus de solde.".to_string())
    } else if current_closeout.as_deref() == Some("PENDING") {
        Some("La clôture de l’exercice courant est en cours.".to_string())
    } else if current_closeout.as_deref() == Some("COMPLETED") {
        Some("L’exercice courant est clos.".to_string())
    } else if account_flags.is_some_and(|(_, f)| f) {
        Some("Le compte de l’exercice courant est gelé.".to_string())
    } else if account_flags.is_some_and(|(l, _)| l) {
        Some("Le compte de l’exercice courant est clôturé.".to_string())
    } else if !pre.ok {
        pre.message.clone()
    } else {
        None
    };
    Ok(Preview {
        case_id: c.id.clone(),
        kind: c.kind.clone(),
        status: c.status.clone(),
        source_period_start: c.source_period_start.clone(),
        source_year,
        source_closed,
        target_period_start: target_start.to_string(),
        target_period_end: target_end.to_string(),
        current_available,
        projected_available: if reason.is_none() { current_available + c.quantity } else { current_available },
        expired_on_source: expired,
        already_credited_for_source: already,
        preconditions: pre,
        requires_carry_declaration: requires,
        reason,
    })
}

pub(super) async fn decide_case(
    tx: &mut sqlx::PgConnection,
    u: &User,
    case_id: &str,
    expected_version: i32,
    input: &Value,
    now: chrono::DateTime<Utc>,
) -> Result<CaseDetail> {
    let decision = crate::rights::decision(input).map_err(domain)?;
    if !decision.confirm {
        return Err(domain(crate::DomainError::new("confirmation_required", "Confirmez la décision.")));
    }
    if expected_version < 1 {
        return Err(domain(crate::DomainError::new("invalid_version", "Version de dossier invalide.")));
    }
    let settings = lock_settings(tx, &u.org).await?;
    assert_decide(tx, u).await?;
    let rules = rules::parse_leave_rules(&settings);
    let c = load_case(tx, &u.org, case_id).await?;
    if c.status != "OPEN" {
        return Err(conflict("already_decided", "Ce dossier a déjà été décidé ou annulé."));
    }
    if c.user_id == u.id {
        return Err(domain(crate::DomainError::new(
            "self_decision",
            "Vous ne pouvez pas décider d’un dossier qui vous concerne.",
        )));
    }
    if c.version != expected_version {
        return Err(conflict("stale_version", "Le dossier a changé depuis son affichage. Rechargez la page."));
    }
    let kind = kind_from(&c.kind)?;
    if !rules::subject_is_defined(&rules, subject(kind))
        || (kind == crate::rights::Kind::Splitting && rules.day_unit == rules::LeaveRuleDayUnit::Unknown)
    {
        return Err(domain(crate::DomainError::new(
            "rules_not_defined",
            "Définissez d’abord le régime correspondant dans Règles de congés applicables.",
        )));
    }
    let cfg = Period::parse(&settings);
    assert_source_start(&c.source_period_start, cfg)?;
    if !active_user(tx, &c.user_id, &u.org).await? {
        return Err(conflict("person_inactive", "La personne concernée n’est plus active."));
    }
    if !sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT FROM "LeaveType" WHERE id=$1 AND "organizationId"=$2 AND active AND "requiresBalance")"#).bind(&c.leave_type_id).bind(&u.org).fetch_one(&mut *tx).await? {
        return Err(conflict("invalid_leave_type", "Ce type de congé ne suit plus de solde."));
    }
    let source_year = year_of(&c.source_period_start)?;
    let source_account = account_id(tx, &u.org, &c.user_id, &c.leave_type_id, &c.source_period_start).await?;
    let source_closed = closeout_status(tx, &u.org, source_year).await?.as_deref() == Some("COMPLETED");
    let expired = expired_on_source(tx, source_account.as_deref(), source_year).await?;
    let already = already_credited(tx, &c).await?;
    let tz = org_tz(tx, &u.org).await?;
    let today = today_in(&tz, now)?;
    let current_year = cfg.year(parse_date(&today)?);
    let (target_start, _) = cfg.bounds(current_year).map_err(domain)?;
    let snapshot = json!({"subject":if kind==crate::rights::Kind::SickCarryover{&rules.sick_carryover}else{&rules.splitting},"dayUnit":rules.day_unit});
    if decision.decision == "CREDIT" {
        check_preconditions(crate::rights::Credit {
            kind,
            source_closed,
            rights_already_carried: decision.rights_already_carried,
            expired_on_source: expired,
            already_credited_for_source: already,
            quantity: c.quantity,
        })?;
        if closeout_status(tx, &u.org, current_year).await?.as_deref() == Some("PENDING") {
            return Err(conflict("period_closing", "La clôture de l’exercice courant est en cours."));
        }
        if closeout_status(tx, &u.org, current_year).await?.as_deref() == Some("COMPLETED") {
            return Err(conflict("period_closed", "L’exercice courant est clos."));
        }
        let mut ledger = accounts::Ledger::new(u.org.clone());
        let account_id = ledger.ensure_account(tx, &c.user_id, &c.leave_type_id, current_year).await?;
        let flags = sqlx::query(r#"SELECT locked,frozen FROM "LeaveBalanceAccount" WHERE id=$1"#)
            .bind(&account_id)
            .fetch_one(&mut *tx)
            .await?;
        if flags.try_get::<bool, _>("locked")? {
            return Err(conflict("period_closed", "Le compte de l’exercice courant est clôturé."));
        }
        if flags.try_get::<bool, _>("frozen")? {
            return Err(conflict("balance_frozen", "Le compte de l’exercice courant est gelé."));
        }
        let source_key = format!("leave-entitlement:{}:credit", c.id);
        let n = sqlx::query(r#"UPDATE "LeaveEntitlementCase" SET status='CREDITED'::"LeaveEntitlementStatus",version=version+1,"decidedById"=$3,"decidedAt"=$4,"decisionComment"=$5,"rightsAlreadyCarried"=$6,"rulesSnapshot"=$7::jsonb,"creditSourceKey"=$8,"creditedPeriodStart"=$9,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND status='OPEN' AND version=$10"#)
            .bind(&c.id).bind(&u.org).bind(&u.id).bind(PgCivil(now.naive_utc())).bind(if decision.comment.is_empty() { None } else { Some(decision.comment) }).bind(if kind == crate::rights::Kind::SickCarryover { decision.rights_already_carried } else { None }).bind(snapshot).bind(&source_key).bind(target_start.to_string()).bind(expected_version).execute(&mut *tx).await?.rows_affected();
        if n != 1 {
            return Err(conflict("stale_version", "La décision a changé depuis son affichage. Rechargez la page."));
        }
        let tx_id = ledger
            .post_transaction(
                tx,
                accounts::Post {
                    account_id: &account_id,
                    request_id: None,
                    adjustment_request_id: None,
                    source_key: Some(&source_key),
                    kind: crate::ledger::Kind::Adjustment,
                    quantity: c.quantity,
                    effective_date: &today,
                    reason: Some(&credit_reason(kind, &c.id)),
                    created_by_id: Some(&u.id),
                },
                accounts::PostOptions::default(),
            )
            .await?;
        notify::audit(tx, &u.org, Some(&u.id), "leave_entitlement.decide_credit", "leave_entitlement_case", &c.id, json!({"decision":"CREDIT","kind":c.kind,"quantity":c.quantity,"creditedPeriodStart":target_start.to_string(),"ledgerTransactionId":tx_id})).await?;
        ledger.settle_closed_accounts(tx).await?;
        return load_case(tx, &u.org, &c.id).await;
    }
    let n = sqlx::query(r#"UPDATE "LeaveEntitlementCase" SET status='NO_CREDIT'::"LeaveEntitlementStatus",version=version+1,"decidedById"=$3,"decidedAt"=$4,"decisionComment"=$5,"rightsAlreadyCarried"=$6,"rulesSnapshot"=$7::jsonb,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND status='OPEN' AND version=$8"#)
        .bind(&c.id).bind(&u.org).bind(&u.id).bind(PgCivil(now.naive_utc())).bind(if decision.comment.is_empty() { None } else { Some(decision.comment) }).bind(if kind == crate::rights::Kind::SickCarryover { decision.rights_already_carried } else { None }).bind(snapshot).bind(expected_version).execute(&mut *tx).await?.rows_affected();
    if n != 1 {
        return Err(conflict("stale_version", "La décision a changé depuis son affichage. Rechargez la page."));
    }
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "leave_entitlement.decide_no_credit",
        "leave_entitlement_case",
        &c.id,
        json!({"decision":"NO_CREDIT","kind":c.kind}),
    )
    .await?;
    load_case(tx, &u.org, &c.id).await
}

pub(super) async fn list_cases(tx: &mut sqlx::PgConnection, u: &User) -> Result<Vec<Summary>> {
    require_read(tx, u).await?;
    let rows = sqlx::query(r#"SELECT c.id,c.quantity::float8,c.kind::text,c."sourcePeriodStart",c.status::text,c."createdAt",p."firstName",p."lastName",p."displayName",l.label FROM "LeaveEntitlementCase" c JOIN "User" p ON p.id=c."userId" AND p."organizationId"=c."organizationId" JOIN "LeaveType" l ON l.id=c."leaveTypeId" AND l."organizationId"=c."organizationId" WHERE c."organizationId"=$1 ORDER BY c."createdAt" DESC"#).bind(&u.org).fetch_all(&mut *tx).await?;
    let mut out = Vec::new();
    for r in rows {
        out.push(Summary {
            id: r.try_get("id")?,
            person: display_name(&Person {
                id: String::new(),
                first_name: r.try_get("firstName")?,
                last_name: r.try_get("lastName")?,
                display_name: r.try_get("displayName")?,
                status: None,
                deleted_at: None,
            }),
            leave_type: r.try_get("label")?,
            kind: r.try_get("kind")?,
            source_period_start: r.try_get("sourcePeriodStart")?,
            quantity: r.try_get("quantity")?,
            status: r.try_get("status")?,
            created_at: r.civil("createdAt")?,
        });
    }
    Ok(out)
}
pub(super) async fn get_case(tx: &mut sqlx::PgConnection, u: &User, case_id: &str) -> Result<CaseDetail> {
    require_read(tx, u).await?;
    load_case(tx, &u.org, case_id).await
}

pub(super) async fn organization_leave_rules(tx: &mut sqlx::PgConnection, org: &str) -> Result<rules::LeaveRules> {
    Ok(rules::parse_leave_rules(&org_settings(tx, org).await?))
}
pub(super) async fn update_leave_rules(
    tx: &mut sqlx::PgConnection,
    u: &User,
    input: &Value,
    now: chrono::DateTime<Utc>,
) -> Result<bool> {
    let parsed = rules::validate_leave_rules_input(input).map_err(domain)?;
    let confirm = input["confirm"].as_bool() == Some(true);
    let before_settings = lock_settings(tx, &u.org).await?;
    if !active_user(tx, &u.id, &u.org).await? || !has_perm(tx, u, "leaverules.manage").await? {
        return Err(forbidden("Définir les règles de congés demande le droit correspondant."));
    }
    let before = rules::parse_leave_rules(&before_settings);
    let change = rules::leave_rules_changed(&before, &parsed);
    if !change.any {
        return Ok(false);
    }
    if !confirm {
        return Err(domain(crate::DomainError::new(
            "confirmation_required",
            "Confirmez le changement des règles de congés applicables.",
        )));
    }
    let now_str = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let after = rules::apply_leave_rules_input(before.clone(), &parsed, change, &u.id, &now_str);
    let mut settings = if before_settings.is_object() { before_settings } else { json!({}) };
    settings["leaveRules"] = serde_json::to_value(&after).map_err(|_| Problem::internal())?;
    sqlx::query(r#"UPDATE "Organization" SET settings=$2::jsonb,"updatedAt"=now() WHERE id=$1"#)
        .bind(&u.org)
        .bind(settings)
        .execute(&mut *tx)
        .await?;
    notify::audit(tx, &u.org, Some(&u.id), "leaverules.update", "organization", &u.org, json!({"before": serde_json::to_value(&before).map_err(|_| Problem::internal())?, "after": serde_json::to_value(&after).map_err(|_| Problem::internal())?})).await?;
    Ok(true)
}

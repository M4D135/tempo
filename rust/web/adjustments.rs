use super::calculation::org_period;
use super::*;
use crate::DomainError;
use axum::{Form, extract::Path, response::Redirect};
use maud::html;
use sqlx::{PgConnection, Row};

fn domain(e: DomainError) -> Problem {
    let status = if e.code == "already_decided" { StatusCode::CONFLICT } else { StatusCode::UNPROCESSABLE_ENTITY };
    Problem::rule(status, e.code, e.message)
}

fn civil(s: &str) -> bool {
    s.len() == 10 && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok_and(|d| d.to_string() == s)
}

fn format_fr(q: f64) -> String {
    let s = if q % 1.0 == 0.0 { format!("{}", q as i64) } else { format!("{q}") };
    s.replace('.', ",")
}

async fn fresh_permission(tx: &mut PgConnection, u: &User, permission: &str) -> Result<()> {
    match acl::active_permissions(&mut *tx, &u.org, &u.id, true).await? {
        Some(perms) if perms.contains(permission) => Ok(()),
        _ => Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", format!("Permission « {permission} » requise."))),
    }
}

async fn has_permission(tx: &mut PgConnection, org: &str, user_id: &str, permission: &str) -> Result<bool> {
    Ok(acl::active_permissions(&mut *tx, org, user_id, false).await?.is_some_and(|p| p.contains(permission)))
}

async fn assert_period_writable(
    tx: &mut PgConnection,
    org: &str,
    requester_id: &str,
    leave_type_id: &str,
    effective_date: &str,
) -> Result<()> {
    let (cfg, _) = org_period(&mut *tx, org).await?;
    let year =
        cfg.year(chrono::NaiveDate::parse_from_str(effective_date, "%Y-%m-%d").map_err(|_| Problem::internal())?);
    let status: Option<String> =
        sqlx::query_scalar(r#"SELECT status::text FROM "CloseoutRun" WHERE "organizationId"=$1 AND year=$2"#)
            .bind(org)
            .bind(year)
            .fetch_optional(&mut *tx)
            .await?;
    if status.as_deref() == Some("PENDING") {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "period_closing",
            format!("L’année {year} est en cours de clôture. Réessayez une fois l’opération terminée."),
        ));
    }
    if status.as_deref() == Some("COMPLETED") {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "period_closed",
            format!("L’année {year} est clôturée. Seule une correction administrative exceptionnelle est possible."),
        ));
    }
    let (start, _) = cfg.bounds(year).map_err(domain)?;
    let row = sqlx::query(
        r#"SELECT locked,frozen FROM "LeaveBalanceAccount" a JOIN "User" u ON u.id=a."userId" AND u."organizationId"=$4
        JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$4
        WHERE a."userId"=$1 AND a."leaveTypeId"=$2 AND a."periodStart"=$3"#,
    )
    .bind(requester_id)
    .bind(leave_type_id)
    .bind(start.to_string())
    .bind(org)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(row) = row {
        if row.try_get::<bool, _>("locked")? {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "period_closed",
                format!(
                    "Le solde {year} est clôturé. Seule une correction administrative exceptionnelle est possible."
                ),
            ));
        }
        if row.try_get::<bool, _>("frozen")? {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "balance_frozen",
                "Ce compte de solde est gelé et ne peut plus être ajusté.",
            ));
        }
    }
    Ok(())
}

async fn active_delegate(
    tx: &mut PgConnection,
    org: &str,
    delegator_id: &str,
    requester_id: &str,
) -> Result<Option<String>> {
    let id: Option<String> = sqlx::query_scalar(
        r#"SELECT d."delegateId" FROM "Delegation" d
        JOIN "User" a ON a.id=d."delegatorId" AND a."organizationId"=$1
        JOIN "User" b ON b.id=d."delegateId" AND b."organizationId"=$1 AND b.status='ACTIVE' AND b.id<>$3
        WHERE d."delegatorId"=$2 AND d.active AND now() BETWEEN d."startsAt" AND d."endsAt"
        ORDER BY d."endsAt" ASC, d.id ASC LIMIT 1"#,
    )
    .bind(org)
    .bind(delegator_id)
    .bind(requester_id)
    .fetch_optional(&mut *tx)
    .await?;
    Ok(id)
}

async fn resolve_approver(tx: &mut PgConnection, org: &str, requester_id: &str) -> Result<(String, Option<String>)> {
    let candidates=sqlx::query_scalar::<_,String>(r#"SELECT m.id FROM "User" u
       LEFT JOIN "Team" t ON t.id=u."primaryTeamId" AND t."organizationId"=$2 AND t.active
       JOIN "User" m ON m.id IN (u."managerId",t."managerId") AND m.status='ACTIVE' AND m."organizationId"=$2 AND m."deletedAt" IS NULL
       WHERE u."organizationId"=$2 AND u.id=$1 AND m.id<>u.id AND u.status='ACTIVE' AND u."deletedAt" IS NULL
       ORDER BY CASE WHEN u."managerId"=m.id THEN 0 ELSE 1 END"#).bind(requester_id).bind(org).fetch_all(&mut *tx).await?;
    for candidate in candidates {
        if let Some(delegate) = active_delegate(&mut *tx, org, &candidate, requester_id).await?
            && delegate != candidate
            && has_permission(&mut *tx, org, &delegate, "balance.adjustment.approve.team").await?
        {
            return Ok((delegate, Some(candidate)));
        }
        if has_permission(&mut *tx, org, &candidate, "balance.adjustment.approve.team").await? {
            return Ok((candidate, None));
        }
    }
    Err(Problem::rule(
        StatusCode::UNPROCESSABLE_ENTITY,
        "no_eligible_manager",
        "Aucun manager habilité n’est configuré pour votre compte. Demandez à l’administration de corriger votre rattachement.",
    ))
}

async fn replay(tx: &mut PgConnection, u: &User, d: &crate::rights::Draft) -> Result<Option<String>> {
    let existing=sqlx::query(r#"SELECT b.id,b."leaveTypeId",b."effectiveDate",b.quantity::float8,b.reason FROM "BalanceAdjustmentRequest" b
    JOIN "LeaveType" l ON l.id=b."leaveTypeId" AND l."organizationId"=$1 WHERE b."organizationId"=$1 AND b."requesterId"=$2 AND b."clientRequestId"=$3 FOR UPDATE OF b"#)
    .bind(&u.org).bind(&u.id).bind(&d.client_request_id).fetch_optional(tx).await?;
    let Some(r) = existing else { return Ok(None) };
    let a = &d.adjustment;
    if r.try_get::<&str, _>("leaveTypeId")? == a.leave_type_id
        && r.try_get::<&str, _>("effectiveDate")? == a.effective_date
        && r.try_get::<f64, _>("quantity")? == a.quantity
        && r.try_get::<&str, _>("reason")? == a.reason
    {
        return Ok(Some(r.try_get("id")?));
    }
    Err(Problem::rule(
        StatusCode::CONFLICT,
        "idempotency_conflict",
        "Cette soumission a déjà été utilisée avec un autre contenu.",
    ))
}

pub(super) async fn create(tx: &mut PgConnection, u: &User, input: &Value) -> Result<String> {
    fresh_permission(&mut *tx, u, "balance.adjustment.request.self").await?;
    let draft = crate::rights::adjustment(input).map_err(domain)?;
    if !civil(&draft.adjustment.effective_date) {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_effective_date",
            "La date d'effet est invalide.",
        ));
    }
    if let Some(id) = replay(tx, u, &draft).await? {
        return Ok(id);
    }
    let effective_date = draft.adjustment.effective_date.clone();
    let (cfg, timezone) = org_period(&mut *tx, &u.org).await?;
    let today = chrono::Utc::now()
        .with_timezone(&timezone.parse::<chrono_tz::Tz>().map_err(|_| Problem::internal())?)
        .date_naive();
    if cfg.year(chrono::NaiveDate::parse_from_str(&effective_date, "%Y-%m-%d").map_err(|_| Problem::internal())?)
        != cfg.year(today)
    {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "current_year_only",
            format!(
                "Une demande manager ne peut corriger que l’exercice {} (année de début). Les exercices historiques passent par l’administration.",
                cfg.year(today)
            ),
        ));
    }
    store::require_personal(&mut *tx, u, "balance_adjustments").await?;
    let leave_type: Option<(String, String)> = sqlx::query_as(
        r#"SELECT id,label FROM "LeaveType" WHERE id=$1 AND "organizationId"=$2 AND active AND "requiresBalance""#,
    )
    .bind(&draft.adjustment.leave_type_id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((leave_type_id, leave_type_label)) = leave_type else {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_leave_type",
            "Ce type d’absence ne possède pas de solde ajustable.",
        ));
    };
    assert_period_writable(&mut *tx, &u.org, &u.id, &leave_type_id, &effective_date).await?;
    let (approver_id, delegated_from) = resolve_approver(&mut *tx, &u.org, &u.id).await?;
    let id = Uuid::new_v4().simple().to_string();
    let created = sqlx::query(
        r#"INSERT INTO "BalanceAdjustmentRequest"(id,"organizationId","requesterId","leaveTypeId","effectiveDate",quantity,reason,status,"approverUserId","delegatedFromUserId",version,"clientRequestId","updatedAt")
        VALUES ($1,$2,$3,$4,$5,$6::float8::numeric,$7,'PENDING'::text::"BalanceAdjustmentRequestStatus",$8,$9,1,$10,now() AT TIME ZONE 'UTC') ON CONFLICT ("requesterId","clientRequestId") DO NOTHING"#,
    )
    .bind(&id)
    .bind(&u.org)
    .bind(&u.id)
    .bind(&leave_type_id)
    .bind(&effective_date)
    .bind(draft.adjustment.quantity)
    .bind(&draft.adjustment.reason)
    .bind(&approver_id)
    .bind(&delegated_from)
    .bind(&draft.client_request_id)
    .execute(&mut *tx)
    .await?;
    if created.rows_affected() != 1 {
        return Err(Problem::rule(StatusCode::CONFLICT, "concurrent_update", "Soumission simultanée."));
    }
    notify::audit(
        &mut *tx,
        &u.org,
        Some(&u.id),
        "balance_adjustment.create",
        "balance_adjustment_request",
        &id,
        json!({"requesterId": u.id, "approverUserId": approver_id, "delegatedFromUserId": delegated_from, "leaveTypeId": leave_type_id, "effectiveDate": effective_date, "quantity": draft.adjustment.quantity}),
    )
    .await?;
    let body = format!(
        "{}{} j sur {}.",
        if draft.adjustment.quantity > 0.0 { "+" } else { "" },
        format_fr(draft.adjustment.quantity),
        leave_type_label
    );
    notify::notify(
        &mut *tx,
        &u.org,
        notify::Notice {
            user_id: &approver_id,
            kind: "balance_adjustment_requested",
            title: "Correction de solde à valider",
            body: Some(&body),
            url: Some(&format!("/validations/ajustements/{id}")),
            key: Some(&format!("balance-adjustment:{id}:submitted:v1")),
            ..Default::default()
        },
    )
    .await?;
    Ok(id)
}

pub(super) async fn decide(
    tx: &mut PgConnection,
    u: &User,
    id: &str,
    version: i32,
    approve: bool,
    comment: Option<&str>,
) -> Result<String> {
    fresh_permission(&mut *tx, u, "balance.adjustment.approve.team").await?;
    if version < 1 {
        return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_version", "Version de demande invalide."));
    }
    let row = sqlx::query(
        r#"SELECT b."requesterId",b."leaveTypeId",b."effectiveDate",b.quantity::float8,b.status::text,b.version,b."approverUserId",b."delegatedFromUserId",l.label
        FROM "BalanceAdjustmentRequest" b JOIN "User" p ON p.id=b."requesterId" AND p."organizationId"=b."organizationId" JOIN "LeaveType" l ON l.id=b."leaveTypeId" AND l."organizationId"=b."organizationId"
        WHERE b.id=$1 AND b."organizationId"=$2 FOR UPDATE OF b"#,
    )
    .bind(id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND, "not_found", "Demande d'ajustement introuvable."))?;
    let requester_id: String = row.try_get("requesterId")?;
    let leave_type_id: String = row.try_get("leaveTypeId")?;
    let effective_date: String = row.try_get("effectiveDate")?;
    let quantity: f64 = row.try_get("quantity")?;
    let status: String = row.try_get("status")?;
    let current_version: i32 = row.try_get("version")?;
    let approver_id: String = row.try_get("approverUserId")?;
    let delegated_from: Option<String> = row.try_get("delegatedFromUserId")?;
    let label: String = row.try_get("label")?;
    if requester_id == u.id {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Vous ne pouvez pas valider votre propre correction de solde.",
        ));
    }
    if approver_id != u.id {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Cette demande est assignée à un autre manager.",
        ));
    }
    if current_version != version {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "stale_version",
            "La demande a changé depuis son affichage. Rechargez la page.",
        ));
    }
    let decision_value = json!({"status": status, "decision": if approve { "approve" } else { "reject" }, "comment": comment.unwrap_or_default()});
    let decision_comment = crate::rights::adjustment_decision(&decision_value).map_err(domain)?;
    let next_version = version + 1;
    let now = chrono::Utc::now().naive_utc();
    if !approve {
        let updated = sqlx::query(
            r#"UPDATE "BalanceAdjustmentRequest" SET status='REJECTED'::text::"BalanceAdjustmentRequestStatus",version=version+1,"decidedById"=$2,"decidedAt"=$3,"decisionComment"=$4,"updatedAt"=now()
            WHERE id=$1 AND "organizationId"=$5 AND status::text='PENDING' AND version=$6"#,
        )
        .bind(id)
        .bind(&u.id)
        .bind(PgCivil(now))
        .bind(decision_comment)
        .bind(&u.org)
        .bind(version)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "concurrent_decision",
                "Cette demande vient déjà d’être traitée.",
            ));
        }
        notify::audit(&mut *tx, &u.org, Some(&u.id), "balance_adjustment.reject", "balance_adjustment_request", id, json!({"requesterId": requester_id, "approverUserId": approver_id, "leaveTypeId": leave_type_id, "effectiveDate": effective_date, "quantity": quantity})).await?;
        let body = format!("{}{} j sur {}.", if quantity > 0.0 { "+" } else { "" }, format_fr(quantity), label);
        notify::notify(
            &mut *tx,
            &u.org,
            notify::Notice {
                user_id: &requester_id,
                kind: "balance_adjustment_rejected",
                title: "Correction de solde refusée",
                body: Some(&body),
                url: Some("/mes-conges/ajustements"),
                key: Some(&format!("balance-adjustment:{id}:rejected:v{next_version}")),
                ..Default::default()
            },
        )
        .await?;
        return Ok(id.to_string());
    }
    let requester_active: Option<bool> = sqlx::query_scalar(
        r#"SELECT status='ACTIVE' AND "deletedAt" IS NULL FROM "User" WHERE id=$1 AND "organizationId"=$2"#,
    )
    .bind(&requester_id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?;
    if requester_active != Some(true) {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "requester_inactive",
            "Le compte du collaborateur n’est plus actif. Refusez la demande ou contactez l’administration.",
        ));
    }
    let leave_ok: Option<bool> = sqlx::query_scalar(
        r#"SELECT active AND "requiresBalance" FROM "LeaveType" WHERE id=$1 AND "organizationId"=$2"#,
    )
    .bind(&leave_type_id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?;
    if leave_ok != Some(true) {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "leave_type_inactive",
            "Ce type de solde n’est plus ajustable. Refusez la demande ou contactez l’administration.",
        ));
    }
    assert_period_writable(&mut *tx, &u.org, &requester_id, &leave_type_id, &effective_date).await?;
    let (cfg, _) = org_period(&mut *tx, &u.org).await?;
    let year =
        cfg.year(chrono::NaiveDate::parse_from_str(&effective_date, "%Y-%m-%d").map_err(|_| Problem::internal())?);
    let mut ledger = accounts::Ledger::new(u.org.clone());
    let account_id = ledger.ensure_account(&mut *tx, &requester_id, &leave_type_id, year).await?;
    let state = ledger.load_account_state(&mut *tx, &account_id).await?;
    if state.closed || state.frozen {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            if state.closed { "period_closed" } else { "balance_frozen" },
            if state.closed {
                "Ce solde a été clôturé entre-temps."
            } else {
                "Ce compte de solde a été gelé entre-temps."
            },
        ));
    }
    let before = ledger.summarize_account(&mut *tx, &account_id).await?.available;
    let updated = sqlx::query(
        r#"UPDATE "BalanceAdjustmentRequest" SET status='APPROVED'::text::"BalanceAdjustmentRequestStatus",version=version+1,"decidedById"=$2,"decidedAt"=$3,"decisionComment"=$4,"updatedAt"=now()
        WHERE id=$1 AND "organizationId"=$5 AND status::text='PENDING' AND version=$6"#,
    )
    .bind(id)
    .bind(&u.id)
    .bind(PgCivil(now))
    .bind(decision_comment)
    .bind(&u.org)
    .bind(version)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "concurrent_decision",
            "Cette demande vient déjà d’être traitée.",
        ));
    }
    let reason = format!("Demande d’ajustement approuvée · {id}");
    let ledger_id = ledger
        .post_transaction(
            &mut *tx,
            accounts::Post {
                account_id: &account_id,
                request_id: None,
                adjustment_request_id: Some(id),
                source_key: None,
                kind: crate::ledger::Kind::Adjustment,
                quantity,
                effective_date: &effective_date,
                reason: Some(&reason),
                created_by_id: Some(&u.id),
            },
            accounts::PostOptions::default(),
        )
        .await?;
    notify::audit(&mut *tx, &u.org, Some(&u.id), "balance_adjustment.approve", "balance_adjustment_request", id, json!({"requesterId": requester_id, "approverUserId": approver_id, "delegatedFromUserId": delegated_from, "leaveTypeId": leave_type_id, "effectiveDate": effective_date, "quantity": quantity, "balanceBefore": before, "balanceAfter": before + quantity, "ledgerTransactionId": ledger_id})).await?;
    let body = format!("{}{} j sur {}.", if quantity > 0.0 { "+" } else { "" }, format_fr(quantity), label);
    notify::notify(
        &mut *tx,
        &u.org,
        notify::Notice {
            user_id: &requester_id,
            kind: "balance_adjustment_approved",
            title: "Correction de solde approuvée",
            body: Some(&body),
            url: Some("/mes-conges/ajustements"),
            key: Some(&format!("balance-adjustment:{id}:approved:v{next_version}")),
            ..Default::default()
        },
    )
    .await?;
    ledger.settle_closed_accounts(&mut *tx).await?;
    Ok(id.to_string())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct New {
    leave_type_id: String,
    effective_date: String,
    quantity: String,
    direction: Option<String>,
    reason: String,
    client_request_id: String,
}

pub(super) async fn submit(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(d): Form<New>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    let q = d
        .quantity
        .trim()
        .replace(',', ".")
        .parse::<f64>()
        .ok()
        .filter(|q| q.is_finite())
        .ok_or_else(|| Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_quantity", "Quantité invalide."))?;
    // Les formulaires antérieurs envoient directement une quantité signée.
    let q = match d.direction.as_deref() {
        None => q,
        Some("add") if q > 0.0 => q,
        Some("remove") if q > 0.0 => -q,
        _ => return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_quantity", "Quantité invalide.")),
    };
    let input = json!({"leaveTypeId":d.leave_type_id,"quantity":q,"reason":d.reason,"effectiveDate":d.effective_date,"clientRequestId":d.client_request_id});
    store::serializable(&app.config.pool, &(u, input), |tx, (u, input)| Box::pin(create(tx, u, input))).await?;
    Ok(Redirect::to("/mes-conges/ajustements"))
}
#[derive(serde::Deserialize)]
pub(super) struct Decision {
    version: i32,
    decision: String,
    comment: Option<String>,
}
pub(super) async fn decision(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    Form(d): Form<Decision>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    let approve = match d.decision.as_str() {
        "approve" => true,
        "reject" => false,
        _ => return Err(Problem::rule(StatusCode::BAD_REQUEST, "validation", "Décision invalide.")),
    };
    store::serializable(&app.config.pool, &(u, id, d, approve), |tx, (u, id, d, a)| {
        Box::pin(decide(tx, u, id, d.version, *a, d.comment.as_deref()))
    })
    .await?;
    Ok(Redirect::to("/validations"))
}
pub(super) async fn mine(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    fresh_permission(&mut tx, &u, "balance.adjustment.request.self").await?;
    let enabled = store::personal_features(&mut tx, &u, false).await?.enabled.get("balance_adjustments") == Some(&true);
    let list = sqlx::query(
        r#"SELECT l.label,l.color AS "typeColor",b.quantity::float8,b."effectiveDate",b.reason,b.status::text,b."decisionComment",
        m.id,m."avatarColor" AS color,m."avatarEmoji" AS value,
        CASE WHEN m."avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,
        m."avatarZoom",m."avatarOffsetX",m."avatarOffsetY",
        coalesce(m."displayName",m."firstName"||' '||m."lastName") AS name,
        coalesce(d."displayName",d."firstName") AS decider
        FROM "BalanceAdjustmentRequest" b
        JOIN "LeaveType" l ON l.id=b."leaveTypeId" AND l."organizationId"=$1
        JOIN "User" m ON m.id=b."approverUserId" AND m."organizationId"=$1
        LEFT JOIN "User" d ON d.id=b."decidedById" AND d."organizationId"=$1
        WHERE b."organizationId"=$1 AND b."requesterId"=$2 ORDER BY b."createdAt" DESC,b.id"#,
    )
    .bind(&u.org)
    .bind(&u.id)
    .fetch_all(&mut *tx)
    .await?;
    let types = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,label FROM "LeaveType" WHERE "organizationId"=$1 AND active AND "requiresBalance" ORDER BY label"#,
    )
    .bind(&u.org)
    .fetch_all(&mut *tx)
    .await?;
    let today = chrono::Utc::now().with_timezone(&u.zone).date_naive();
    let balances = if enabled && !types.is_empty() {
        let (period, _) = org_period(&mut tx, &u.org).await?;
        let (start, _) = period.bounds(period.year(today)).map_err(domain)?;
        api::balances_in(&mut tx, &u, &u.id, start).await?
    } else {
        Vec::new()
    };
    tx.commit().await?;
    Ok(pages::layout(
        "Corrections de solde",
        html! {
         a.back href="/mes-conges"{(icons::icon("ArrowLeft"))"Mes congés"}
            h1{"Corriger un solde"}
            p{"Signalez un écart à votre manager. Le grand livre ne change qu’après validation."}
         @if enabled && !types.is_empty(){section.adjust-request{
           div.request-header{(icons::icon("Scale"))div{h2{"Nouvelle demande"}p{"Indiquez le delta exact, pas le solde final souhaité."}}}
           form id="adjust-request" method="post" action="/mes-conges/ajustements"{
            input type="hidden" name="clientRequestId" value=(Uuid::new_v4().to_string());
            div.adjust-balance{label{"Solde concerné" select required name="leaveTypeId"{@for (id,label) in types{
                @let available=balances.iter().find(|b|b.leave_type.id==id).map_or(0.0,|b|b.summary.available);
                option value=(id) data-available=(available){(label)}
            }}}
            label{"Date d’effet" input required type="date" name="effectiveDate" value=(today.to_string());}}
            div.adjust-quantity{fieldset{legend{"Sens"}
                div{
                    label{input type="radio" name="direction" value="add" checked;(icons::icon("ArrowUp"))"Ajouter"}
                    label{input type="radio" name="direction" value="remove";(icons::icon("ArrowDown"))"Retirer"}
                }
            }
            label{"Quantité en jours" input required type="number" step="0.5" min="0.5" name="quantity" placeholder="Ex. 1,5";}}
            output hidden{
                span{"Aperçu sur le solde courant"}
                strong{span.current{} span.arrow{"→"} span.projected{}}
            }
            div.adjust-reason{
                label for="adjust-reason"{"Pourquoi ce solde doit-il être corrigé ?"}
                textarea id="adjust-reason" required name="reason" minlength="3" maxlength="500" rows="3" aria-describedby="reason-help" placeholder="Ex. une journée acquise n’apparaît pas, une déduction a été comptée deux fois…" {}
                p.meta id="reason-help"{"Cette justification reste visible uniquement par vous et par le manager chargé de la décision."}
            }
            button{(icons::icon("Send"))"Envoyer au manager"}
           }
         }}
         section.adjust-history aria-labelledby="adjustment-history-title"{
            h2 id="adjustment-history-title"{"Mes demandes"}
            p{"Le statut et la réponse du manager restent consultables ici."}
            @if list.is_empty(){
                div.empty-mail{(icons::icon("EmptyTray"))h3{"Aucune correction demandée"}p{"Votre première demande apparaîtra ici."}}
            }
            @for row in list{
                @let quantity=row.try_get::<f64,_>("quantity")?;
                @let status=row.try_get::<&str,_>("status")?;
                @let name=row.try_get::<&str,_>("name")?;
                @let effective=row.try_get::<&str,_>("effectiveDate")?.parse().map_err(|_|Problem::internal())?;
                @let color=crate::daily::normalize_hex_color(row.try_get("typeColor")?).ok().flatten();
                article{
                    div.adjust-summary{
                        span.adjust-arrow data-color=[color.as_deref()]{(icons::icon(if quantity>0.0{"ArrowUp"}else{"ArrowDown"}))}
                        div{
                            h3{(row.try_get::<&str,_>("label")?) span.credit[quantity>0.0]{@if quantity>0.0{"+"}(format_fr(quantity))" j"}}
                            p{"Effet au "(home::short_date(effective))}
                        }
                        span.leave-status data-status=(status){(pages::status(status))}
                    }
                    div.adjust-note{span{"Votre justification"}p{(row.try_get::<&str,_>("reason")?)}}
                    @if let Some(comment)=row.try_get::<Option<&str>,_>("decisionComment")?{
                        div.adjust-note.reply{span{"Réponse du manager"}p{(comment)}}
                    }
                    div.adjust-by{
                        (profile::menu_portrait(&row)?)
                        @if status=="PENDING"{"En attente de "(name)}
                        @else{"Décision de "(row.try_get::<Option<&str>,_>("decider")?.unwrap_or(name))}
                    }
                }
            }
         }
        },
        true,
    ))
}
pub(super) async fn review(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;
    let perms = acl::effective(&mut tx, &u).await?;
    let r=sqlx::query(r#"SELECT p.id,p."avatarColor" AS color,p."avatarEmoji" AS value,
        CASE WHEN p."avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,
        p."avatarZoom",p."avatarOffsetX",p."avatarOffsetY",b."requesterId",b."approverUserId", b."leaveTypeId", b."createdAt",
        coalesce(p."displayName",p."firstName"||' '||p."lastName") AS name,
        coalesce(m."displayName",m."firstName"||' '||m."lastName") AS approver,l.label,b."effectiveDate",b.quantity::float8,b.reason,b.status::text,b.version,b."decisionComment"
        FROM "BalanceAdjustmentRequest" b JOIN "User" p ON p.id=b."requesterId" AND p."organizationId"=$1
        JOIN "User" m ON m.id=b."approverUserId" AND m."organizationId"=$1
        JOIN "LeaveType" l ON l.id=b."leaveTypeId" AND l."organizationId"=$1 WHERE b."organizationId"=$1 AND b.id=$2"#).bind(&u.org).bind(&id).fetch_optional(&mut *tx).await?
        .ok_or_else(||Problem::rule(StatusCode::NOT_FOUND,"not_found","Demande d’ajustement introuvable."))?;
    let owner = r.try_get::<&str, _>("requesterId")? == u.id;
    let assigned = r.try_get::<&str, _>("approverUserId")? == u.id && perms.contains("balance.adjustment.approve.team");
    if !(assigned || owner && perms.contains("balance.adjustment.request.self")) {
        return Err(Problem::denied("Accès refusé."));
    }
    let status: &str = r.try_get("status")?;
    let pending = status == "PENDING";
    let effective = r.try_get::<&str, _>("effectiveDate")?.parse().map_err(|_| Problem::internal())?;
    let (period, _) = org_period(&mut tx, &u.org).await?;
    let (start, _) = period.bounds(period.year(effective)).map_err(domain)?;
    let current = api::balances_of_type(&mut tx, &u, r.try_get("requesterId")?, start, Some(r.try_get("leaveTypeId")?))
        .await?
        .first()
        .map_or(0.0, |b| b.summary.available);
    let quantity: f64 = r.try_get("quantity")?;
    let projected = if pending { current + quantity } else { current };
    let submitted = r.civil::<chrono::NaiveDateTime>("createdAt")?.and_utc().with_timezone(&u.zone);
    tx.commit().await?;
    Ok(pages::layout(
        "Valider une correction de solde",
        html! {
          a.back href="/validations"{(icons::icon("ArrowLeft"))" Validations"}
          section.adjustment-review{
            div.adjustment-person{
                div{
                    (profile::menu_portrait(&r)?)
                    div{
                        span{"Correction de solde"}
                        h1{(r.try_get::<&str,_>("name")?)}
                        p{(r.try_get::<&str,_>("label")?)" · effet au "(home::short_date(effective))}
                    }
                }
                span.pending[pending]{(pages::status(status))}
            }
            div.adjustment-totals{
                @for (label,value) in [("Solde actuel",current),("Correction demandée",quantity),(if pending{"Après approbation"}else{"Solde constaté"},projected)]{
                    div{
                        p{(label)}
                        strong.negative[value<0.0].increase[label=="Correction demandée" && value>0.0]{
                            @if label=="Correction demandée"{
                                (icons::icon("ArrowDown"))
                                @if value>0.0{"+"}
                            }
                            (format_fr(value))" j"
                        }
                    }
                }
            }
            @if projected<0.0 && pending{div.reset-warning role="alert"{"Cette correction placerait le solde sous zéro. Vérifiez la justification avant de décider."}}
            div.justification{p{"Justification du collaborateur"} (r.try_get::<&str,_>("reason")?)}
            dl.reset-target{
                div{dt{"Manager assigné"} dd{(r.try_get::<&str,_>("approver")?)}}
                div{dt{"Soumise le"} dd{(home::short_date(submitted.date_naive()))", "(submitted.format("%H:%M"))}}
            }
            @if let Some(comment)=r.try_get::<Option<&str>,_>("decisionComment")?{p{(comment)}}
          }
          @if assigned && !owner && pending{
            section.adjustment-choice.leave-decision{
              h2{(icons::icon("Scale"))"Votre décision"}
              form method="post" action={"/validations/ajustements/"(id)}{
                input type="hidden" name="version" value=(r.try_get::<i32,_>("version")?);
                label for="balance-adjustment-decision"{"Commentaire" span{" (obligatoire en cas de refus)"}}
                textarea id="balance-adjustment-decision" name="comment" rows="3" maxlength="2000" placeholder="Un mot pour accompagner votre décision…"{}
                div.decision-options{
                    button name="decision" value="approve"{(icons::icon("Check"))"Approuver la correction"}
                    button.reject name="decision" value="reject"{(icons::icon("X"))"Refuser"}
                }
              }
            }
          }
        },
        true,
    ))
}
pub(super) async fn reassign_for_offboarded(
    tx: &mut PgConnection,
    org: &str,
    offboarded_approver_id: &str,
    actor_id: &str,
) -> Result<(usize, usize)> {
    let rows = sqlx::query(
        r#"SELECT b.id,b."requesterId",l.label,r."managerId" AS manager_id, t.active AS team_active, tm.id AS team_manager_id
        FROM "BalanceAdjustmentRequest" b
        JOIN "User" r ON r.id=b."requesterId" AND r."organizationId"=b."organizationId"
        JOIN "LeaveType" l ON l.id=b."leaveTypeId" AND l."organizationId"=b."organizationId"
        LEFT JOIN "User" m ON m.id=r."managerId" AND m."organizationId"=b."organizationId"
        LEFT JOIN "Team" t ON t.id=r."primaryTeamId" AND t."organizationId"=b."organizationId"
        LEFT JOIN "User" tm ON tm.id=t."managerId" AND tm."organizationId"=b."organizationId"
        WHERE b."organizationId"=$1 AND b."approverUserId"=$2 AND b.status::text='PENDING'
        ORDER BY b."createdAt" ASC, b.id ASC FOR UPDATE OF b"#,
    )
    .bind(org)
    .bind(offboarded_approver_id)
    .fetch_all(&mut *tx)
    .await?;
    let offboarded_manager: Option<String> =
        sqlx::query_scalar(r#"SELECT "managerId" FROM "User" WHERE id=$1 AND "organizationId"=$2"#)
            .bind(offboarded_approver_id)
            .bind(org)
            .fetch_optional(&mut *tx)
            .await?
            .flatten();
    let delegations: Vec<String> = sqlx::query_scalar(
        r#"SELECT d."delegateId" FROM "Delegation" d JOIN "User" a ON a.id=d."delegatorId" AND a."organizationId"=$1
        JOIN "User" b ON b.id=d."delegateId" AND b."organizationId"=$1 AND b.status='ACTIVE'
        WHERE d."delegatorId"=$2 AND d.active AND now() BETWEEN d."startsAt" AND d."endsAt" ORDER BY d."endsAt" ASC, d.id ASC"#,
    )
    .bind(org)
    .bind(offboarded_approver_id)
    .fetch_all(&mut *tx)
    .await?;
    let fallback: Vec<String> = acl::holders(&mut *tx, org, "balance.adjustment.approve.team").await?;
    let admins: Vec<String> = acl::holders(&mut *tx, org, "user.manage").await?;
    let mut reassigned = 0usize;
    let mut orphaned = 0usize;
    for row in rows {
        let request_id: String = row.try_get("id")?;
        let requester_id: String = row.try_get("requesterId")?;
        let label: String = row.try_get("label")?;
        let mut candidates: Vec<(String, bool)> = delegations.iter().map(|id| (id.clone(), true)).collect();
        if let Some(id) = row.try_get::<Option<String>, _>("manager_id")? {
            candidates.push((id, false));
        }
        if let Some(id) = &offboarded_manager {
            candidates.push((id.clone(), false));
        }
        if row.try_get::<Option<bool>, _>("team_active")?.unwrap_or(false)
            && let Some(id) = row.try_get::<Option<String>, _>("team_manager_id")?
        {
            candidates.push((id, false));
        }
        candidates.extend(fallback.iter().map(|id| (id.clone(), false)));
        let mut seen: Vec<String> = Vec::new();
        let mut replacement: Option<(String, bool)> = None;
        for candidate in candidates {
            if seen.contains(&candidate.0) {
                continue;
            }
            seen.push(candidate.0.clone());
            if candidate.0 == requester_id || candidate.0 == offboarded_approver_id {
                continue;
            }
            if has_permission(&mut *tx, org, &candidate.0, "balance.adjustment.approve.team").await? {
                replacement = Some(candidate);
                break;
            }
        }
        if let Some((new_id, delegated)) = replacement {
            let updated = sqlx::query(
                r#"UPDATE "BalanceAdjustmentRequest" SET "approverUserId"=$2,"delegatedFromUserId"=$3,"updatedAt"=now()
                WHERE id=$1 AND "organizationId"=$4 AND status::text='PENDING' AND "approverUserId"=$5"#,
            )
            .bind(&request_id)
            .bind(&new_id)
            .bind(offboarded_approver_id)
            .bind(org)
            .bind(offboarded_approver_id)
            .execute(&mut *tx)
            .await?;
            if updated.rows_affected() != 1 {
                continue;
            }
            reassigned += 1;
            notify::audit(&mut *tx, org, Some(actor_id), "balance_adjustment.reassign", "balance_adjustment_request", &request_id, json!({"oldApproverId": offboarded_approver_id, "newApproverId": new_id, "viaActiveDelegation": delegated, "reason": "approver_offboarded"})).await?;
            let body = format!("Une correction {label} attend votre décision.");
            notify::notify(
                &mut *tx,
                org,
                notify::Notice {
                    user_id: &new_id,
                    kind: "balance_adjustment_reassigned",
                    title: "Correction de solde réaffectée",
                    body: Some(&body),
                    url: Some(&format!("/validations/ajustements/{request_id}")),
                    key: Some(&format!("balance-adjustment:{request_id}:reassigned:{offboarded_approver_id}:{new_id}")),
                    ..Default::default()
                },
            )
            .await?;
            continue;
        }
        orphaned += 1;
        notify::audit(&mut *tx, org, Some(actor_id), "balance_adjustment.orphaned", "balance_adjustment_request", &request_id, json!({"oldApproverId": offboarded_approver_id, "requesterId": requester_id, "reason": "no_eligible_manager_after_offboarding"})).await?;
        for admin in admins.iter().filter(|s| s.as_str() != offboarded_approver_id) {
            notify::notify(
                &mut *tx,
                org,
                notify::Notice {
                    user_id: admin,
                    kind: "balance_adjustment_orphaned",
                    title: "Correction de solde sans manager",
                    body: Some("Une demande attend une réaffectation après la désactivation de son manager."),
                    url: Some("/admin/utilisateurs"),
                    key: Some(&format!("balance-adjustment:{request_id}:orphaned:{offboarded_approver_id}")),
                    ..Default::default()
                },
            )
            .await?;
        }
    }
    Ok((reassigned, orphaned))
}

use super::*;
use crate::{
    duration,
    recording::{consecutive_limit_message, format_days_fr},
};
use sqlx::{PgConnection, Row};

pub(super) async fn submit(
    tx: &mut PgConnection,
    u: &User,
    id: &str,
    expected: Option<i32>,
) -> Result<actions::Outcome> {
    if !acl::effective(tx, u).await?.contains("request.edit.self") {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", "Vous ne pouvez pas soumettre de demande."));
    }
    store::require_personal(tx, u, "leave_requests").await?;
    let row = sqlx::query(
        r#"SELECT r."userId",r."leaveTypeId",r."startDate",r."endDate",r."startPart"::text,r."endPart"::text,r.status::text,r.version,l.active,l."requiresBalance",l.label FROM "LeaveRequest" r JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=r."organizationId" WHERE r.id=$1 AND r."organizationId"=$2 FOR UPDATE OF r"#,
    )
    .bind(id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND, "not_found", "Demande introuvable."))?;
    if row.try_get::<String, _>("userId")? != u.id {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", "Accès refusé."));
    }
    if !row.try_get::<bool, _>("active")? {
        return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Type d’absence introuvable."));
    }
    let status: crate::state::Status =
        serde_json::from_value(Value::String(row.try_get("status")?)).map_err(|_| Problem::internal())?;
    let target = actions::transition(status, crate::state::Action::Submit)?;
    let version = row.try_get::<i32, _>("version")?;
    if expected.is_some_and(|v| v != version) {
        return Err(Problem::rule(StatusCode::CONFLICT, "request_changed", "La demande a changé. Actualisez la page."));
    }
    let start_s: String = row.try_get("startDate")?;
    let end_s: String = row.try_get("endDate")?;
    let start_date = chrono::NaiveDate::parse_from_str(&start_s, "%Y-%m-%d").map_err(|_| Problem::internal())?;
    let end_date = chrono::NaiveDate::parse_from_str(&end_s, "%Y-%m-%d").map_err(|_| Problem::internal())?;
    let start_part: duration::Part =
        serde_json::from_value(Value::String(row.try_get("startPart")?)).map_err(|_| Problem::internal())?;
    let end_part: duration::Part =
        serde_json::from_value(Value::String(row.try_get("endPart")?)).map_err(|_| Problem::internal())?;
    let leave_type_id: String = row.try_get("leaveTypeId")?;
    let requires_balance: bool = row.try_get("requiresBalance")?;
    let label: String = row.try_get("label")?;
    let input = calculation::Input {
        org: &u.org,
        user_id: &u.id,
        leave_type_id: &leave_type_id,
        period: duration::Period { start_date, end_date, start_part, end_part },
        exclude: Some(id),
    };
    let duration = calculation::compute(tx, &input).await?;
    if duration.charged_days <= 0.0 {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "empty_duration",
            "Cette période ne contient aucun jour travaillé : rien à déduire, rien à pré-valider.",
        ));
    }
    let policy = calculation::policy(tx, &u.org, &leave_type_id, start_date).await?;
    if let Some(p) = &policy
        && p.minimum_notice_days > 0
    {
        let today = chrono::Utc::now().with_timezone(&u.zone).date_naive();
        let notice = (start_date - today).num_days();
        if notice < i64::from(p.minimum_notice_days) {
            return Err(Problem::rule(
                StatusCode::UNPROCESSABLE_ENTITY,
                "notice_too_short",
                format!(
                    "Ce type d'absence demande {} jours de prévenance (il en reste {}).",
                    p.minimum_notice_days,
                    notice.max(0)
                ),
            ));
        }
    }
    let block_days = if policy
        .as_ref()
        .is_some_and(|p| p.maximum_consecutive_days.is_some() || p.extra_approval_threshold_days.is_some())
    {
        calculation::contiguous_charged_days(tx, &input, &duration).await?
    } else {
        duration.charged_days
    };
    if let Some(limit) = policy.as_ref().and_then(|p| p.maximum_consecutive_days)
        && block_days > limit
    {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "too_long",
            consecutive_limit_message(limit, duration.charged_days, block_days),
        ));
    }
    calculation::assert_no_overlap(tx, &input).await?;
    let coverage = capacity::simulate(tx, &u.org, &u.id, input.period, Some(id)).await?;
    if coverage.blocked {
        let blockers: Vec<String> = coverage
            .alerts
            .iter()
            .filter(|a| a.level == crate::coverage::AlertLevel::Block)
            .map(|a| a.message.clone())
            .collect();
        return Err(Problem::rule(StatusCode::CONFLICT, "coverage_blocked", blockers.join(" ")));
    }
    let mut ledger = accounts::Ledger::new(u.org.clone());
    let reserve_on_submit = policy.as_ref().is_none_or(|p| p.reserve_on_submit);
    let debit_parts = if requires_balance {
        calculation::plan_submission_debits(tx, &mut ledger, &input, &duration, policy.as_ref(), None).await?
    } else {
        Vec::new()
    };
    if reserve_on_submit {
        for part in &debit_parts {
            ledger
                .post_transaction(
                    tx,
                    accounts::Post {
                        account_id: &part.account_id,
                        request_id: Some(id),
                        adjustment_request_id: None,
                        source_key: None,
                        kind: crate::ledger::Kind::Reservation,
                        quantity: -part.quantity,
                        effective_date: &part.effective_date,
                        reason: None,
                        created_by_id: Some(&u.id),
                    },
                    accounts::PostOptions::default(),
                )
                .await?;
        }
    }
    let direct_reason = approval::direct_reason(tx, &u.org, &u.id).await?;
    let forced_to_circuit = direct_reason == Some("responsibility")
        && policy.as_ref().is_some_and(|p| p.extra_approval_threshold_days.is_some_and(|t| block_days > t))
        && !acl::active_permissions(tx, &u.org, &u.id, true).await?.is_some_and(|p| p.contains("request.approve.any"));
    if let Some(reason) = direct_reason
        && !forced_to_circuit
    {
        let auto_target = actions::transition(target, crate::state::Action::Approve)?;
        let new_version = version + 1;
        let updated_version: i32 = sqlx::query_scalar(r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus","decidedAt"=now() AT TIME ZONE 'UTC',"submittedAt"=now() AT TIME ZONE 'UTC',"policyId"=$2,"chargedQuantity"=$3::float8::numeric,version=$4,"updatedAt"=now() AT TIME ZONE 'UTC' WHERE id=$5 AND "organizationId"=$6 AND version=$7 RETURNING version"#)
            .bind(json!(auto_target).as_str().ok_or_else(Problem::internal)?)
            .bind(policy.as_ref().map(|p|p.id.as_str()))
            .bind(duration.charged_days)
            .bind(new_version)
            .bind(id)
            .bind(&u.org)
            .bind(version)
            .fetch_one(&mut *tx)
            .await?;
        let outstanding = ledger.net_by_account(tx, id, "RESERVATION", "RESERVATION_RELEASE").await?;
        let mut had_reservation = false;
        for (account_id, net, effective_date) in &outstanding {
            if *net < 0.0 {
                had_reservation = true;
                ledger
                    .post_transaction(
                        tx,
                        accounts::Post {
                            account_id,
                            request_id: Some(id),
                            adjustment_request_id: None,
                            source_key: None,
                            kind: crate::ledger::Kind::ReservationRelease,
                            quantity: -net,
                            effective_date,
                            reason: None,
                            created_by_id: Some(&u.id),
                        },
                        accounts::PostOptions::default(),
                    )
                    .await?;
            }
        }
        if had_reservation || requires_balance {
            let (cfg, _) = calculation::org_period(tx, &u.org).await?;
            let by_year = calculation::split_by_year(&duration, cfg);
            for (year, (quantity, first_date)) in by_year {
                for (account_id, q, _closed) in ledger.route_debit(tx, &u.id, &leave_type_id, year, quantity).await? {
                    ledger
                        .post_transaction(
                            tx,
                            accounts::Post {
                                account_id: &account_id,
                                request_id: Some(id),
                                adjustment_request_id: None,
                                source_key: None,
                                kind: crate::ledger::Kind::Consumption,
                                quantity: -q,
                                effective_date: &first_date.to_string(),
                                reason: None,
                                created_by_id: Some(&u.id),
                            },
                            accounts::PostOptions::default(),
                        )
                        .await?;
                }
            }
        }

        drafts::event(tx, u, id, "approved", &json!({"autoApprove": true, "reason": reason, "comment": if reason == "responsibility" { "Congé du responsable enregistré directement." } else { "Mode confiance : congé enregistré directement, manager alerté." }})).await?;
        let extra_bypassed =
            policy.as_ref().is_some_and(|p| p.extra_approval_threshold_days.is_some_and(|t| block_days > t));
        let key = format!("autoalert:{id}:v{updated_version}");
        let informed = approval::inform(tx, &u.org, id, "recorded", &key).await?;
        notify::audit(tx, &u.org, Some(&u.id), "leave_request.auto_approve", "leave_request", id, json!({"reason": reason, "extraApprovalBypassed": extra_bypassed, "informed": informed.user_ids.len(), "administratorsInformed": informed.administrators_informed})).await?;
        ledger.settle_closed_accounts(tx).await?;
        return Ok(actions::Outcome { id: id.to_string(), status: auto_target, version: updated_version });
    }
    let chain = approval::chain(
        tx,
        &u.org,
        &u.id,
        &start_s,
        &end_s,
        block_days,
        policy.as_ref().and_then(|p| p.extra_approval_threshold_days),
    )
    .await?;
    sqlx::query(r#"UPDATE "ApprovalStep" a SET status='OBSOLETE' FROM "LeaveRequest" r WHERE r.id=$1 AND r."organizationId"=$2 AND a."leaveRequestId"=r.id AND a.status='PENDING'"#)
        .bind(id).bind(&u.org).execute(&mut *tx).await?;
    let new_version = version + 1;
    for step in &chain {
        sqlx::query(r#"INSERT INTO "ApprovalStep" (id,"leaveRequestId",sequence,"approverUserId","delegatedFromUserId",status,"requestVersion") VALUES ($1,$2,$3,$4,$5,'PENDING'::"ApprovalStepStatus",$6)"#)
            .bind(Uuid::new_v4().simple().to_string())
            .bind(id)
            .bind(i32::try_from(step.sequence).map_err(|_|Problem::internal())?)
            .bind(&step.approver_user_id)
            .bind(&step.delegated_from_user_id)
            .bind(new_version)
            .execute(&mut *tx).await?;
    }
    let updated_version: i32 = sqlx::query_scalar(r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus","chargedQuantity"=$2::float8::numeric,"policyId"=$3,"submittedAt"=now() AT TIME ZONE 'UTC',version=$4,"updatedAt"=now() AT TIME ZONE 'UTC' WHERE id=$5 AND "organizationId"=$6 AND version=$7 RETURNING version"#)
        .bind(json!(target).as_str().ok_or_else(Problem::internal)?)
        .bind(duration.charged_days)
        .bind(policy.as_ref().map(|p|p.id.as_str()))
        .bind(new_version)
        .bind(id)
        .bind(&u.org)
        .bind(version)
        .fetch_one(&mut *tx).await?;
    drafts::event(tx, u, id, "submitted", &json!({"chargedDays": duration.charged_days})).await?;
    let first = chain.first().ok_or_else(Problem::internal)?;
    let requester_name = u.display.as_ref().map_or_else(|| format!("{} {}", u.first, u.last), |d| d.clone());
    let body = format!(
        "{requester_name} — {label}, {} {}.",
        format_days_fr(duration.charged_days),
        actions::range(&start_s, &end_s)?
    );
    let source_key = format!("approval:{id}:v{updated_version}:s1");
    notify::notify(
        tx,
        &u.org,
        notify::Notice {
            user_id: &first.approver_user_id,
            kind: "approval_requested",
            title: "Nouvelle demande à pré-valider",
            body: Some(&body),
            url: Some(&format!("/validations/{id}")),
            key: Some(&source_key),
            ..Default::default()
        },
    )
    .await?;
    notify::enqueue_email(
        tx,
        &u.org,
        &first.approver_user_id,
        &source_key,
        "approval_requested",
        &format!("/validations/{id}"),
        Some((id, Some(updated_version))),
    )
    .await?;
    notify::audit(tx, &u.org, Some(&u.id), "leave_request.submit", "leave_request", id, json!({"chargedDays": duration.charged_days, "approvers": chain.iter().map(|c| c.approver_user_id.clone()).collect::<Vec<_>>()})).await?;
    ledger.settle_closed_accounts(tx).await?;
    Ok(actions::Outcome { id: id.to_string(), status: target, version: updated_version })
}

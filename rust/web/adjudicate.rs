use super::*;
use chrono::{NaiveDate, Utc};
use sqlx::{PgConnection, Row};

pub(super) async fn decide(
    tx: &mut PgConnection,
    u: &User,
    id: &str,
    version: i32,
    action: crate::state::Action,
    comment: Option<&str>,
) -> Result<actions::Outcome> {
    if matches!(action, crate::state::Action::Reject | crate::state::Action::RequestChanges)
        && comment.is_none_or(|c| c.trim().is_empty())
    {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "comment_required",
            "Une justification est obligatoire pour cette décision.",
        ));
    }
    let row = sqlx::query(
        r#"SELECT r."userId",r."leaveTypeId",r."policyId",r."startDate",r."endDate",r."startPart"::text,r."endPart"::text,r."chargedQuantity"::float8,r.version,r.status::text,lt.label AS "leaveTypeLabel",lt."requiresBalance",usr."firstName",usr."lastName"
        FROM "LeaveRequest" r
        JOIN "LeaveType" lt ON lt.id=r."leaveTypeId" AND lt."organizationId"=r."organizationId"
        JOIN "User" usr ON usr.id=r."userId" AND usr."organizationId"=r."organizationId"
        WHERE r.id=$1 AND r."organizationId"=$2 FOR UPDATE OF r"#,
    )
    .bind(id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND, "not_found", "Demande introuvable."))?;
    let owner_id: String = row.try_get("userId")?;
    let leave_type_id: String = row.try_get("leaveTypeId")?;
    let policy_id: Option<String> = row.try_get("policyId")?;
    let start_date: String = row.try_get("startDate")?;
    let end_date: String = row.try_get("endDate")?;
    let start_part: crate::duration::Part =
        serde_json::from_value(Value::String(row.try_get::<String, _>("startPart")?))
            .map_err(|_| Problem::internal())?;
    let end_part: crate::duration::Part =
        serde_json::from_value(Value::String(row.try_get::<String, _>("endPart")?)).map_err(|_| Problem::internal())?;
    let current_version: i32 = row.try_get("version")?;
    let status: crate::state::Status =
        serde_json::from_value(Value::String(row.try_get::<String, _>("status")?)).map_err(|_| Problem::internal())?;
    let label: String = row.try_get("leaveTypeLabel")?;
    let requires_balance: bool = row.try_get("requiresBalance")?;
    let first_name: String = row.try_get("firstName")?;
    let last_name: String = row.try_get("lastName")?;
    if status != crate::state::Status::Pending {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "not_pending",
            "Cette demande n’est plus en attente de pré-validation.",
        ));
    }
    if current_version != version {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "stale_version",
            "La demande a été modifiée depuis votre lecture — rechargez avant de décider.",
        ));
    }
    if owner_id == u.id {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Vous ne pouvez pas pré-valider votre propre demande.",
        ));
    }
    let steps = sqlx::query(
        r#"SELECT s.id,s.sequence,s."approverUserId",s."delegatedFromUserId",s.status::text,s."requestVersion" FROM "ApprovalStep" s
        JOIN "LeaveRequest" r ON r.id=s."leaveRequestId" AND r."organizationId"=$2
        WHERE s."leaveRequestId"=$1 AND s.status='PENDING' AND s."requestVersion"=$3 ORDER BY s.sequence ASC"#,
    )
    .bind(id)
    .bind(&u.org)
    .bind(current_version)
    .fetch_all(&mut *tx)
    .await?;
    let Some(current_step) = steps.first() else {
        return Err(Problem::rule(StatusCode::CONFLICT, "no_step", "Aucune étape de pré-validation en attente."));
    };
    let step_id: String = current_step.try_get("id")?;
    let step_sequence: i32 = current_step.try_get("sequence")?;
    let approver_id: String = current_step.try_get("approverUserId")?;
    let delegated_from: Option<String> = current_step.try_get("delegatedFromUserId")?;
    let is_assigned = approver_id == u.id || delegated_from.as_deref() == Some(u.id.as_str());
    let perms = acl::effective(tx, u).await?;
    let can_team = perms.contains("request.approve.team");
    let can_any = perms.contains("request.approve.any");
    let is_admin_override = !is_assigned && can_any;
    if !(can_any || is_assigned && can_team) {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Cette pré-validation ne vous est pas assignée.",
        ));
    }
    let trimmed: Option<String> = comment.map(|c| c.trim().to_string()).filter(|c| !c.is_empty());
    let now = Utc::now().naive_utc();
    if matches!(action, crate::state::Action::Approve) {
        let period = crate::duration::Period {
            start_date: NaiveDate::parse_from_str(&start_date, "%Y-%m-%d").map_err(|_| Problem::internal())?,
            end_date: NaiveDate::parse_from_str(&end_date, "%Y-%m-%d").map_err(|_| Problem::internal())?,
            start_part,
            end_part,
        };
        let coverage = capacity::simulate(tx, &u.org, &owner_id, period, Some(id)).await?;
        let action_name = if coverage.blocked {
            "coverage.blocked"
        } else if coverage.alerts.iter().any(|a| matches!(a.level, crate::coverage::AlertLevel::Warn)) {
            "coverage.warning"
        } else {
            "coverage.check"
        };
        notify::audit(
            tx,
            &u.org,
            Some(&u.id),
            action_name,
            "leave_request",
            id,
            json!({"stepSequence": step_sequence, "alerts": coverage.alerts.iter().map(|a| json!({"level": a.level, "code": a.code})).collect::<Vec<_>>()}),
        )
        .await?;
        if coverage.blocked {
            let message = coverage
                .alerts
                .iter()
                .find(|a| matches!(a.level, crate::coverage::AlertLevel::Block))
                .map(|a| a.message.clone())
                .unwrap_or_else(|| "La couverture ne permet plus de pré-valider cette demande.".to_string());
            return Err(Problem::rule(StatusCode::CONFLICT, "coverage_blocked_at_approval", message));
        }
        if coverage.alerts.iter().any(|a| matches!(a.level, crate::coverage::AlertLevel::Warn)) {
            let body: String = coverage
                .alerts
                .iter()
                .filter(|a| matches!(a.level, crate::coverage::AlertLevel::Warn))
                .map(|a| a.message.as_str())
                .collect::<Vec<_>>()
                .join(" ");
            notify::notify(
                tx,
                &u.org,
                notify::Notice {
                    user_id: &u.id,
                    kind: "coverage_warning",
                    title: "Couverture à surveiller",
                    body: Some(&body),
                    url: Some(&format!("/validations/{id}")),
                    key: Some(&format!("coverage:{id}:{step_sequence}:v{current_version}")),
                    ..Default::default()
                },
            )
            .await?;
        }
        let step_status: &str = "APPROVED";
        sqlx::query(
            r#"UPDATE "ApprovalStep" SET status=$1::text::"ApprovalStepStatus",comment=$2,"actedById"=$3,"actedAt"=$4 WHERE id=$5 AND "leaveRequestId"=$6"#,
        )
        .bind(step_status)
        .bind(&trimmed)
        .bind(&u.id)
        .bind(PgCivil(now))
        .bind(&step_id)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        let remaining = steps.iter().skip(1).collect::<Vec<_>>();
        if !remaining.is_empty() {
            let new_version = current_version + 1;
            let updated_version: i32 = sqlx::query_scalar(
                r#"UPDATE "LeaveRequest" SET version=$1,"updatedAt"=now() AT TIME ZONE 'UTC' WHERE id=$2 AND "organizationId"=$3 AND version=$4 RETURNING version"#,
            )
            .bind(new_version)
            .bind(id)
            .bind(&u.org)
            .bind(current_version)
            .fetch_one(&mut *tx)
            .await?;
            let remaining_ids: Vec<String> = remaining
                .iter()
                .map(|r| r.try_get::<String, _>("id"))
                .collect::<std::result::Result<_, sqlx::Error>>()?;
            for remaining_id in &remaining_ids {
                sqlx::query(r#"UPDATE "ApprovalStep" SET "requestVersion"=$1 WHERE id=$2 AND "leaveRequestId"=$3"#)
                    .bind(new_version)
                    .bind(remaining_id)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
            }
            let next = remaining[0];
            let next_approver: String = next.try_get("approverUserId")?;
            let next_sequence: i32 = next.try_get("sequence")?;
            let body = format!("{first_name} {last_name} — {label}, {}.", actions::range(&start_date, &end_date)?);
            let key = format!("approval:{id}:v{new_version}:s{next_sequence}");
            notify::notify(
                tx,
                &u.org,
                notify::Notice {
                    user_id: &next_approver,
                    kind: "approval_requested",
                    title: "Demande à pré-valider (2ᵉ niveau)",
                    body: Some(&body),
                    url: Some(&format!("/validations/{id}")),
                    key: Some(&key),
                    ..Default::default()
                },
            )
            .await?;
            notify::enqueue_email(
                tx,
                &u.org,
                &next_approver,
                &key,
                "approval_requested",
                &format!("/validations/{id}"),
                Some((id, Some(new_version))),
            )
            .await?;
            drafts::event(tx, u, id, "step_approved", &json!({"sequence": step_sequence})).await?;
            notify::audit(
                tx,
                &u.org,
                Some(&u.id),
                "leave_request.step_approve",
                "leave_request",
                id,
                json!({"sequence": step_sequence, "adminOverride": is_admin_override}),
            )
            .await?;

            return Ok(actions::Outcome { id: id.to_string(), status, version: updated_version });
        }
        let input = calculation::Input {
            org: &u.org,
            user_id: &owner_id,
            leave_type_id: &leave_type_id,
            period,
            exclude: Some(id),
        };
        let duration = calculation::compute(tx, &input).await?;
        let target = actions::transition(status, action)?;
        let new_version = current_version + 1;
        let updated_version: i32 = sqlx::query_scalar(
            r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus","decidedAt"=$2,"chargedQuantity"=$3::float8::numeric,version=$4,"updatedAt"=now() AT TIME ZONE 'UTC' WHERE id=$5 AND "organizationId"=$6 AND version=$7 RETURNING version"#,
        )
        .bind(json!(target).as_str().ok_or_else(Problem::internal)?)
        .bind(PgCivil(now))
        .bind(duration.charged_days)
        .bind(new_version)
        .bind(id)
        .bind(&u.org)
        .bind(current_version)
        .fetch_one(&mut *tx)
        .await?;
        let mut ledger = accounts::Ledger::new(u.org.clone());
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
                            quantity: -*net,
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
            let policy = if let Some(pid) = policy_id {
                let (balance_required,allow_negative,negative_limit)=sqlx::query_as::<_,(bool,bool,f64)>(
                  r#"SELECT p."balanceRequired",p."allowNegative",p."negativeLimit"::float8 FROM "LeavePolicy" p
                  JOIN "LeaveType" l ON l.id=p."leaveTypeId" AND l."organizationId"=$1 WHERE p.id=$2 AND p."leaveTypeId"=$3"#)
                  .bind(&u.org).bind(pid).bind(&leave_type_id).fetch_one(&mut *tx).await?;
                crate::ledger::Policy { balance_required, allow_negative, negative_limit }
            } else {
                let p = calculation::policy(tx, &u.org, &leave_type_id, period.start_date).await?;
                crate::ledger::Policy {
                    balance_required: p.as_ref().is_none_or(|p| p.balance_required),
                    allow_negative: p.as_ref().is_some_and(|p| p.allow_negative),
                    negative_limit: p.map_or(0.0, |p| p.negative_limit),
                }
            };
            let (cfg, _) = calculation::org_period(tx, &u.org).await?;
            let parts = calculation::debit_parts(tx, &mut ledger, &input, &duration, cfg).await?;
            let mut open: std::collections::BTreeMap<String, (calculation::DebitPart, f64)> =
                std::collections::BTreeMap::new();
            for part in &parts {
                if part.closed {
                    continue;
                }
                let e = open.entry(part.account_id.clone()).or_insert_with(|| (part.clone(), 0.0));
                e.1 += part.quantity;
            }
            for (part, qty) in open.values() {
                let summary = ledger.summarize_account(tx, &part.account_id).await?;
                let account_year: i32 =
                    part.period_start.get(0..4).and_then(|s| s.parse().ok()).ok_or_else(Problem::internal)?;
                let check = crate::ledger::check(summary.available, *qty, policy);
                if !check.ok {
                    return Err(Problem::rule(
                        StatusCode::CONFLICT,
                        "insufficient_balance",
                        format!(
                            "Le solde {account_year} ne suffit plus : la demande coûte {} jour(s) au calcul du jour et le solde projeté tomberait à {}. Le calendrier ou le solde a changé depuis la soumission — demandez une modification.",
                            qty.to_string().replace('.', ","),
                            check.projected.to_string().replace('.', ",")
                        ),
                    ));
                }
            }
            for part in &parts {
                ledger
                    .post_transaction(
                        tx,
                        accounts::Post {
                            account_id: &part.account_id,
                            request_id: Some(id),
                            adjustment_request_id: None,
                            source_key: None,
                            kind: crate::ledger::Kind::Consumption,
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
        drafts::event(tx, u, id, "approved", &json!({"comment": comment})).await?;
        let body = format!(
            "{label} {} — le planning Tempo est à jour. La décision définitive reste dans l’outil officiel RH.",
            actions::range(&start_date, &end_date)?
        );
        let key = format!("approved:{id}:v{current_version}");
        notify::notify(
            tx,
            &u.org,
            notify::Notice {
                user_id: &owner_id,
                kind: "request_approved",
                title: "Votre demande est pré-validée",
                body: Some(&body),
                url: Some(&format!("/demandes/{id}")),
                key: Some(&key),
                ..Default::default()
            },
        )
        .await?;
        notify::enqueue_email(
            tx,
            &u.org,
            &owner_id,
            &key,
            "request_approved",
            &format!("/demandes/{id}"),
            Some((id, Some(updated_version))),
        )
        .await?;
        notify::audit(
            tx,
            &u.org,
            Some(&u.id),
            "leave_request.approve",
            "leave_request",
            id,
            json!({"adminOverride": is_admin_override}),
        )
        .await?;
        ledger.settle_closed_accounts(tx).await?;
        return Ok(actions::Outcome { id: id.to_string(), status: target, version: updated_version });
    }
    let target = actions::transition(status, action)?;
    let is_reject = matches!(action, crate::state::Action::Reject);
    let step_status: &str = if is_reject { "REJECTED" } else { "OBSOLETE" };
    sqlx::query(
        r#"UPDATE "ApprovalStep" SET status=$1::text::"ApprovalStepStatus",comment=$2,"actedById"=$3,"actedAt"=$4 WHERE id=$5 AND "leaveRequestId"=$6"#,
    )
    .bind(step_status)
    .bind(&trimmed)
    .bind(&u.id)
    .bind(PgCivil(now))
    .bind(&step_id)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(r#"UPDATE "ApprovalStep" SET status='OBSOLETE' WHERE "leaveRequestId"=$1 AND status='PENDING'"#)
        .bind(id)
        .execute(&mut *tx)
        .await?;
    let new_version = current_version + 1;
    let decided_at = if is_reject { Some(now) } else { None };
    let updated_version: i32 = sqlx::query_scalar(
        r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus","decidedAt"=$2,version=$3,"updatedAt"=now() AT TIME ZONE 'UTC' WHERE id=$4 AND "organizationId"=$5 AND version=$6 RETURNING version"#,
    )
    .bind(json!(target).as_str().ok_or_else(Problem::internal)?)
    .bind(decided_at.map(PgCivil))
    .bind(new_version)
    .bind(id)
    .bind(&u.org)
    .bind(current_version)
    .fetch_one(&mut *tx)
    .await?;
    if is_reject {
        drafts::changes::invalidate(tx, u, id).await?;
    }
    let mut ledger = accounts::Ledger::new(u.org.clone());
    ledger.reverse_outstanding(tx, id, "RESERVATION", "RESERVATION_RELEASE", Some(&u.id), None).await?;
    let event_type = if is_reject { "rejected" } else { "changes_requested" };
    drafts::event(tx, u, id, event_type, &json!({"comment": comment})).await?;
    let kind = if is_reject { "request_rejected" } else { "changes_requested" };
    let title =
        if is_reject { "Votre demande n’a pas été pré-validée" } else { "Des modifications sont demandées" };
    let name = if is_reject { "reject" } else { "request_changes" };
    let key = format!("{name}:{id}:v{current_version}");
    notify::notify(
        tx,
        &u.org,
        notify::Notice {
            user_id: &owner_id,
            kind,
            title,
            body: trimmed.as_deref(),
            url: Some(&format!("/demandes/{id}")),
            key: Some(&key),
            ..Default::default()
        },
    )
    .await?;
    notify::enqueue_email(
        tx,
        &u.org,
        &owner_id,
        &key,
        kind,
        &format!("/demandes/{id}"),
        Some((id, Some(updated_version))),
    )
    .await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        &format!("leave_request.{name}"),
        "leave_request",
        id,
        json!({"comment": comment, "adminOverride": is_admin_override}),
    )
    .await?;
    ledger.settle_closed_accounts(tx).await?;
    Ok(actions::Outcome { id: id.to_string(), status: target, version: updated_version })
}

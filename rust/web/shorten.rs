use super::revoke::{has_started, usable};
use super::*;
use crate::duration;
use chrono::NaiveDate;
use sqlx::{PgConnection, Row};

fn parse_date(s: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| Problem::internal())
}

fn is_strictly_earlier_end(
    current_end_date: &str,
    current_end_part: duration::Part,
    next_end_date: &str,
    next_end_part: duration::Part,
) -> Result<bool> {
    parse_date(current_end_date)?;
    parse_date(next_end_date)?;
    if next_end_date != current_end_date {
        return Ok(next_end_date < current_end_date);
    }
    let rank = |part: duration::Part| if part == duration::Part::Morning { 0 } else { 1 };
    Ok(rank(next_end_part) < rank(current_end_part))
}

async fn apply_shortened_ledger(
    tx: &mut PgConnection,
    ledger: &mut accounts::Ledger,
    request_id: &str,
    subject: (&str, &str, &str),
    duration: &duration::Duration,
    actor_id: &str,
    reason: &str,
) -> Result<()> {
    let (org, user_id, leave_type_id) = subject;
    let nets = ledger.net_by_account(tx, request_id, "CONSUMPTION", "RESTITUTION").await?;
    let had_consumption = nets.iter().any(|(_, net, _)| *net < 0.0);
    ledger.reverse_outstanding(tx, request_id, "CONSUMPTION", "RESTITUTION", Some(actor_id), Some(reason)).await?;
    ledger.reverse_outstanding(tx, request_id, "RESERVATION", "RESERVATION_RELEASE", Some(actor_id), None).await?;
    if !had_consumption {
        return Ok(());
    }
    let (cfg, _) = calculation::org_period(&mut *tx, org).await?;
    let by_year = calculation::split_by_year(duration, cfg);
    for (year, (quantity, first_date)) in by_year {
        let parts = ledger.route_debit(&mut *tx, user_id, leave_type_id, year, quantity).await?;
        for (account_id, q, _) in parts {
            ledger
                .post_transaction(
                    tx,
                    accounts::Post {
                        account_id: &account_id,
                        request_id: Some(request_id),
                        adjustment_request_id: None,
                        source_key: None,
                        kind: crate::ledger::Kind::Consumption,
                        quantity: -q,
                        effective_date: &first_date.to_string(),
                        reason: Some("Consommation recalculée après raccourcissement"),
                        created_by_id: Some(actor_id),
                    },
                    accounts::PostOptions::default(),
                )
                .await?;
        }
    }
    Ok(())
}

pub(super) async fn request(
    tx: &mut PgConnection,
    u: &User,
    id: &str,
    expected: i32,
    new_end: &str,
    new_part: duration::Part,
) -> Result<actions::Outcome> {
    if !crate::decisions::is_valid_iso_date(new_end) {
        return Err(Problem::rule(StatusCode::BAD_REQUEST, "validation", "Date invalide."));
    }
    if !acl::effective(tx, u).await?.contains("request.edit.self") {
        return Err(Problem::denied("Vous ne pouvez pas modifier de demande."));
    }
    let row = sqlx::query(
        r#"SELECT r."userId",r."organizationId",r.version,r.status::text,r."startDate",r."endDate","startPart"::text,"endPart"::text,r."chargedQuantity"::float8,r."leaveTypeId",owner."managerId",r."backupUserId"
        FROM "LeaveRequest" r
        JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=r."organizationId"
        JOIN "User" owner ON owner.id=r."userId" AND owner."organizationId"=r."organizationId"
        WHERE r.id=$1 AND r."organizationId"=$2 FOR UPDATE OF r"#,
    )
    .bind(id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND, "not_found", "Demande introuvable."))?;
    let owner_id: String = row.try_get("userId")?;
    if owner_id != u.id {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", "Accès refusé."));
    }
    let status: crate::state::Status =
        serde_json::from_value(Value::String(row.try_get("status")?)).map_err(|_| Problem::internal())?;
    if status != crate::state::Status::Approved {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_status",
            "Seules les demandes pré-validées peuvent être raccourcies.",
        ));
    }
    let start_date: String = row.try_get("startDate")?;
    if has_started(&start_date, chrono_tz::Europe::Paris) {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "past_request",
            "Impossible de modifier un congé déjà commencé.",
        ));
    }
    let start_part: duration::Part = serde_json::from_value(Value::String(row.try_get::<String, _>("startPart")?))
        .map_err(|_| Problem::internal())?;
    let current_end_date: String = row.try_get("endDate")?;
    let current_end_part: duration::Part =
        serde_json::from_value(Value::String(row.try_get::<String, _>("endPart")?)).map_err(|_| Problem::internal())?;
    let old_charged: f64 = row.try_get("chargedQuantity")?;
    let leave_type_id: String = row.try_get("leaveTypeId")?;
    let period = duration::Period {
        start_date: parse_date(&start_date)?,
        end_date: parse_date(new_end)?,
        start_part,
        end_part: new_part,
    };
    period.validate().map_err(|e| Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message))?;
    if new_end < start_date.as_str() {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "invalid_range",
            "La nouvelle date de fin est antérieure au début.",
        ));
    }
    if !is_strictly_earlier_end(&current_end_date, current_end_part, new_end, new_part)? {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "not_a_shortening",
            "La nouvelle fin doit être strictement antérieure à la fin actuelle.",
        ));
    }
    let input =
        calculation::Input { org: &u.org, user_id: &u.id, leave_type_id: &leave_type_id, period, exclude: Some(id) };
    let dur = calculation::compute(&mut *tx, &input).await?;
    let new_charged = dur.charged_days;
    let policy = calculation::policy(&mut *tx, &u.org, &leave_type_id, parse_date(&start_date)?).await?;
    if let Some(max) = policy.and_then(|p| p.maximum_consecutive_days)
        && new_charged > max
    {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "policy_violation",
            format!("Le raccourcissement dépasse le maximum de {max} jours consécutifs."),
        ));
    }
    let target = actions::transition(status, crate::state::Action::RequestShortening)?;
    let version: i32 = row.try_get("version")?;
    if version != expected {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "stale_version",
            "Cette demande a été modifiée. Rechargez la page.",
        ));
    }
    let new_version = version + 1;
    sqlx::query(
        r#"UPDATE "ApprovalStep" a SET status='OBSOLETE'::text::"ApprovalStepStatus" FROM "LeaveRequest" r
        WHERE r.id=$1 AND r."organizationId"=$2 AND a."leaveRequestId"=r.id AND a.status='PENDING'"#,
    )
    .bind(id)
    .bind(&u.org)
    .execute(&mut *tx)
    .await?;
    let mut ledger = accounts::Ledger::new(u.org.clone());
    if let Some(reason) = approval::direct_reason(&mut *tx, &u.org, &owner_id).await? {
        let applied = actions::transition(target, crate::state::Action::ApproveShortening)?;
        let applied_version: i32 = sqlx::query_scalar(
            r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus",version=$2,"endDate"=$3,"endPart"=$4::text::"DayPart","chargedQuantity"=$5::float8::numeric,"updatedAt"=now() AT TIME ZONE 'UTC'
            WHERE id=$6 AND "organizationId"=$7 AND "userId"=$8 AND version=$9 RETURNING version"#,
        )
        .bind(json!(applied).as_str().ok_or_else(Problem::internal)?)
        .bind(new_version)
        .bind(new_end)
        .bind(new_part.as_str())
        .bind(new_charged)
        .bind(id)
        .bind(&u.org)
        .bind(&owner_id)
        .bind(version)
        .fetch_one(&mut *tx)
        .await?;
        apply_shortened_ledger(
            &mut *tx,
            &mut ledger,
            id,
            (&u.org, &owner_id, &leave_type_id),
            &dur,
            &u.id,
            "Raccourcissement direct, sans pré-validation",
        )
        .await?;
        drafts::changes::invalidate(&mut *tx, u, id).await?;
        drafts::event(
            &mut *tx,
            u,
            id,
            "shorten_approved",
            &json!({"direct": true, "reason": reason, "comment": "Raccourcissement enregistré directement, sans pré-validation.", "oldEndDate": current_end_date, "oldEndPart": current_end_part.as_str(), "oldChargedQuantity": old_charged, "newEndDate": new_end, "newEndPart": new_part.as_str(), "newChargedQuantity": new_charged}),
        )
        .await?;
        let backup_id: Option<String> = row.try_get("backupUserId")?;
        if let Some(backup) = backup_id
            && usable(&mut *tx, &u.org, Some(&backup), &u.id).await?.is_some()
        {
            notify::notify(
                &mut *tx,
                &u.org,
                notify::Notice {
                    user_id: &backup,
                    kind: "shortening_approved",
                    title: "Absence raccourcie",
                    body: Some(&format!("{} {} — {}.", u.first, u.last, actions::range(&start_date, new_end)?)),
                    url: Some(&format!("/demandes/{id}")),
                    key: Some(&format!("shortendecision:{id}:v{applied_version}:{backup}")),
                    ..Default::default()
                },
            )
            .await?;
        }
        let informed =
            approval::inform(&mut *tx, &u.org, id, "shortened", &format!("directshorten:{id}:v{applied_version}"))
                .await?;
        notify::audit(
            &mut *tx,
            &u.org,
            Some(&u.id),
            "leave_request.shorten_direct",
            "leave_request",
            id,
            json!({"reason":reason,"informed":informed.user_ids.len(),"administratorsInformed":informed.administrators_informed, "oldEndDate": current_end_date, "newEndDate": new_end, "oldChargedQuantity": old_charged, "newChargedQuantity": new_charged}),
        )
        .await?;
        ledger.settle_closed_accounts(&mut *tx).await?;
        return Ok(actions::Outcome { id: id.to_owned(), status: applied, version: applied_version });
    }
    let approver_id = revoke::assign(
        tx,
        u,
        id,
        new_version,
        row.try_get("managerId")?,
        "Aucun approbateur disponible pour le raccourcissement.",
    )
    .await?;
    let updated_version: i32 = sqlx::query_scalar(
        r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus",version=$2,"updatedAt"=now() AT TIME ZONE 'UTC'
        WHERE id=$3 AND "organizationId"=$4 AND "userId"=$5 AND version=$6 RETURNING version"#,
    )
    .bind(json!(target).as_str().ok_or_else(Problem::internal)?)
    .bind(new_version)
    .bind(id)
    .bind(&u.org)
    .bind(&owner_id)
    .bind(version)
    .fetch_one(&mut *tx)
    .await?;
    drafts::event(
        &mut *tx,
        u,
        id,
        "shorten_requested",
        &json!({"oldEndDate": current_end_date, "oldEndPart": current_end_part.as_str(), "oldChargedQuantity": old_charged, "newEndDate": new_end, "newEndPart": new_part.as_str(), "newChargedQuantity": new_charged, "approverId": approver_id}),
    )
    .await?;
    notify::notify(
        &mut *tx,
        &u.org,
        notify::Notice {
            user_id: &approver_id,
            kind: "shortening_requested",
            title: "Raccourcissement à pré-valider",
            body: Some(&format!(
                "{} {} souhaite raccourcir son absence {}.",
                u.first,
                u.last,
                actions::range(&start_date, &current_end_date)?
            )),
            url: Some(&format!("/validations/{id}")),
            key: Some(&format!("shorten:{id}:v{updated_version}")),
            ..Default::default()
        },
    )
    .await?;
    notify::audit(&mut *tx, &u.org, Some(&u.id), "leave_request.request_shortening", "leave_request", id, json!({}))
        .await?;
    ledger.settle_closed_accounts(&mut *tx).await?;
    Ok(actions::Outcome { id: id.to_owned(), status: target, version: updated_version })
}

pub(super) async fn decide(
    tx: &mut PgConnection,
    u: &User,
    id: &str,
    version: i32,
    approve: bool,
    comment: Option<&str>,
) -> Result<actions::Outcome> {
    if !approve && comment.is_none_or(|c| c.trim().is_empty()) {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "comment_required",
            "Expliquez pourquoi le raccourcissement est refusé.",
        ));
    }
    let row = sqlx::query(
        r#"SELECT r."userId",r."organizationId",r.version,r.status::text,r."startDate",r."endDate","startPart"::text,"endPart"::text,r."chargedQuantity"::float8,r."leaveTypeId",r."backupUserId",owner."managerId",owner."firstName",owner."lastName"
        FROM "LeaveRequest" r
        JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=r."organizationId"
        JOIN "User" owner ON owner.id=r."userId" AND owner."organizationId"=r."organizationId"
        WHERE r.id=$1 AND r."organizationId"=$2 FOR UPDATE OF r"#,
    )
    .bind(id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND, "not_found", "Demande introuvable."))?;
    let owner_id: String = row.try_get("userId")?;
    let status: crate::state::Status =
        serde_json::from_value(Value::String(row.try_get("status")?)).map_err(|_| Problem::internal())?;
    if status != crate::state::Status::ShortenPending {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_status",
            "Cette demande n’est pas en attente de raccourcissement.",
        ));
    }
    let current: i32 = row.try_get("version")?;
    if current != version {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "version_mismatch",
            "La demande a été modifiée par ailleurs. Rechargez.",
        ));
    }
    if owner_id == u.id {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Vous ne pouvez pas décider de votre propre raccourcissement.",
        ));
    }
    let start_date: String = row.try_get("startDate")?;
    let leave_type_id: String = row.try_get("leaveTypeId")?;
    let backup_id: Option<String> = row.try_get("backupUserId")?;
    let owner_manager: Option<String> = row.try_get("managerId")?;
    let step = sqlx::query(
        r#"SELECT a.id,a."approverUserId",a.sequence FROM "ApprovalStep" a
        JOIN "LeaveRequest" r ON r.id=a."leaveRequestId"
        WHERE r.id=$1 AND r."organizationId"=$2 AND a.status::text='PENDING' AND a."requestVersion"=$3 ORDER BY a.sequence ASC LIMIT 1"#,
    )
    .bind(id)
    .bind(&u.org)
    .bind(current)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| {
        Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "no_pending_step", "Aucune étape de pré-validation active pour ce raccourcissement.")
    })?;
    let step_id: String = step.try_get("id")?;
    let assigned: bool = step.try_get::<String, _>("approverUserId")? == u.id;
    let perms = acl::effective(tx, u).await?;
    let can_team = perms.contains("request.approve.team");
    let can_any = perms.contains("request.approve.any");
    if !(can_any || assigned && can_team) {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Cette pré-validation est assignée à une autre personne.",
        ));
    }
    let action = if approve { crate::state::Action::ApproveShortening } else { crate::state::Action::RejectShortening };
    let target = actions::transition(status, action)?;
    sqlx::query(
        r#"UPDATE "ApprovalStep" a SET status=$1::text::"ApprovalStepStatus",comment=$2,"actedById"=$3,"actedAt"=now() AT TIME ZONE 'UTC'
        FROM "LeaveRequest" r WHERE r.id=$4 AND r."organizationId"=$5 AND a.id=$6 AND a."leaveRequestId"=r.id
        AND a.status='PENDING' AND a."requestVersion"=$7"#,
    )
    .bind(if approve { "APPROVED" } else { "REJECTED" })
    .bind(comment.map(str::trim).filter(|c| !c.is_empty()))
    .bind(&u.id)
    .bind(id)
    .bind(&u.org)
    .bind(&step_id)
    .bind(current)
    .execute(&mut *tx)
    .await?;
    let mut ledger = accounts::Ledger::new(u.org.clone());
    let new_version: i32;
    let final_end: String;
    if approve {
        let ev_data: Value = sqlx::query_scalar(
            r#"SELECT e.data FROM "LeaveRequestEvent" e JOIN "LeaveRequest" r ON r.id=e."requestId" WHERE r.id=$1 AND r."organizationId"=$2 AND e.type='shorten_requested' ORDER BY e."createdAt" DESC,e.id DESC LIMIT 1"#,
        )
        .bind(id).bind(&u.org)
        .fetch_optional(&mut *tx).await?.filter(|v:&Value|v["newChargedQuantity"].is_number()).ok_or_else(||Problem::rule(StatusCode::UNPROCESSABLE_ENTITY,"missing_shorten_data","Données de raccourcissement introuvables."))?;
        let new_end = ev_data.get("newEndDate").and_then(Value::as_str).ok_or_else(|| {
            Problem::rule(
                StatusCode::UNPROCESSABLE_ENTITY,
                "missing_shorten_data",
                "Données de raccourcissement introuvables.",
            )
        })?;
        let new_part_str = ev_data.get("newEndPart").and_then(Value::as_str).ok_or_else(|| {
            Problem::rule(
                StatusCode::UNPROCESSABLE_ENTITY,
                "missing_shorten_data",
                "Données de raccourcissement introuvables.",
            )
        })?;
        let new_part: duration::Part =
            serde_json::from_value(Value::String(new_part_str.to_owned())).map_err(|_| Problem::internal())?;
        let start_part: duration::Part = serde_json::from_value(Value::String(row.try_get::<String, _>("startPart")?))
            .map_err(|_| Problem::internal())?;
        let input = calculation::Input {
            org: &u.org,
            user_id: &owner_id,
            leave_type_id: &leave_type_id,
            period: duration::Period {
                start_date: parse_date(&start_date)?,
                end_date: parse_date(new_end)?,
                start_part,
                end_part: new_part,
            },
            exclude: Some(id),
        };
        if !is_strictly_earlier_end(
            row.try_get("endDate")?,
            serde_json::from_value(Value::String(row.try_get("endPart")?)).map_err(|_| Problem::internal())?,
            new_end,
            new_part,
        )? {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "not_a_shortening",
                "La nouvelle fin doit être strictement antérieure à la fin actuelle.",
            ));
        }
        let dur = calculation::compute(&mut *tx, &input).await?;
        new_version = sqlx::query_scalar(
            r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus",version=version+1,"endDate"=$2,"endPart"=$3::text::"DayPart","chargedQuantity"=$4::float8::numeric,"updatedAt"=now() AT TIME ZONE 'UTC'
            WHERE id=$5 AND "organizationId"=$6 AND version=$7 RETURNING version"#,
        )
        .bind(json!(target).as_str().ok_or_else(Problem::internal)?)
        .bind(new_end)
        .bind(new_part.as_str())
        .bind(dur.charged_days)
        .bind(id)
        .bind(&u.org)
        .bind(current)
        .fetch_one(&mut *tx)
        .await?;
        final_end = new_end.to_owned();
        apply_shortened_ledger(
            &mut *tx,
            &mut ledger,
            id,
            (&u.org, &owner_id, &leave_type_id),
            &dur,
            &u.id,
            "Raccourcissement pré-validé",
        )
        .await?;
    } else {
        new_version = sqlx::query_scalar(
            r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus",version=version+1,"updatedAt"=now() AT TIME ZONE 'UTC'
            WHERE id=$2 AND "organizationId"=$3 AND version=$4 RETURNING version"#,
        )
        .bind(json!(target).as_str().ok_or_else(Problem::internal)?)
        .bind(id)
        .bind(&u.org)
        .bind(current)
        .fetch_one(&mut *tx)
        .await?;
        final_end = row.try_get("endDate")?;
    }
    if approve {
        drafts::changes::invalidate(tx, u, id).await?;
    }
    drafts::event(
        &mut *tx,
        u,
        id,
        if approve { "shorten_approved" } else { "shorten_rejected" },
        &json!({"comment": comment}),
    )
    .await?;
    let kind = if approve { "shortening_approved" } else { "shortening_rejected" };
    let body = if approve {
        format!("Votre absence a été raccourcie — nouvelle fin {}.", actions::range(&start_date, &final_end)?)
    } else {
        match comment.map(str::trim).filter(|c| !c.is_empty()) {
            Some(c) => format!("Votre demande de raccourcissement a été refusée. Motif : {c}"),
            None => "Votre demande de raccourcissement a été refusée.".to_owned(),
        }
    };
    notify::notify(
        &mut *tx,
        &u.org,
        notify::Notice {
            user_id: &owner_id,
            kind,
            title: if approve { "Raccourcissement pré-validé" } else { "Raccourcissement non pré-validé" },
            body: Some(&body),
            url: Some(&format!("/demandes/{id}")),
            key: Some(&format!("shortendecision:{id}:v{new_version}")),
            ..Default::default()
        },
    )
    .await?;
    let owner_first: &str = row.try_get("firstName")?;
    let owner_last: &str = row.try_get("lastName")?;
    for recipient in [backup_id.clone(), owner_manager.clone()].into_iter().flatten() {
        if usable(&mut *tx, &u.org, Some(&recipient), &owner_id).await?.is_some() {
            notify::notify(
                &mut *tx,
                &u.org,
                notify::Notice {
                    user_id: &recipient,
                    kind,
                    title: if approve { "Absence raccourcie" } else { "Raccourcissement refusé" },
                    body: Some(&format!(
                        "{} {} — {}.",
                        owner_first,
                        owner_last,
                        actions::range(&start_date, &final_end)?
                    )),
                    url: Some(&format!("/demandes/{id}")),
                    key: Some(&format!("shortendecision:{id}:v{new_version}:{recipient}")),
                    ..Default::default()
                },
            )
            .await?;
        }
    }
    notify::audit(
        &mut *tx,
        &u.org,
        Some(&u.id),
        if approve { "leave_request.shortening_approve" } else { "leave_request.shortening_reject" },
        "leave_request",
        id,
        json!({}),
    )
    .await?;
    ledger.settle_closed_accounts(&mut *tx).await?;
    Ok(actions::Outcome { id: id.to_owned(), status: target, version: new_version })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Change {
    version: i32,
    action: String,
    new_end_date: Option<String>,
    new_end_part: Option<duration::Part>,
    comment: Option<String>,
}
pub(super) async fn form(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    axum::extract::Path(id): axum::extract::Path<String>,
    headers: HeaderMap,
    axum::Form(change): axum::Form<Change>,
) -> Result<Response> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, &id, change), |tx, (u, id, c)| {
        Box::pin(async move {
            let invalid = || Problem::rule(StatusCode::BAD_REQUEST, "validation", "Raccourcissement invalide.");
            if c.comment.as_deref().is_some_and(|s| s.encode_utf16().count() > 2000) {
                return Err(invalid());
            }
            match c.action.as_str() {
                "request" => {
                    request(
                        tx,
                        u,
                        id,
                        c.version,
                        c.new_end_date.as_deref().ok_or_else(invalid)?,
                        c.new_end_part.ok_or_else(invalid)?,
                    )
                    .await
                }
                "approve" | "reject" => decide(tx, u, id, c.version, c.action == "approve", c.comment.as_deref()).await,
                _ => Err(invalid()),
            }
        })
    })
    .await?;
    if headers.get(header::ACCEPT).is_some_and(|s| s == "application/json") {
        return Ok(axum::Json(json!({"ok":true})).into_response());
    }
    Ok(axum::response::Redirect::to(&format!("/demandes/{id}")).into_response())
}

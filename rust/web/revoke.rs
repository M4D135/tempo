use super::*;
use sqlx::{PgConnection, Row};

pub(super) fn has_started(start: &str, zone: chrono_tz::Tz) -> bool {
    let Ok(d) = start.parse::<chrono::NaiveDate>() else { return true };
    d <= chrono::Utc::now().with_timezone(&zone).date_naive()
}

pub(super) async fn usable(
    tx: &mut PgConnection,
    org: &str,
    id: Option<&str>,
    requester: &str,
) -> Result<Option<String>> {
    let Some(id) = id else { return Ok(None) };
    if id == requester {
        return Ok(None);
    }
    let row: Option<String> = sqlx::query_scalar(
        r#"SELECT id FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status::text='ACTIVE' AND "deletedAt" IS NULL"#,
    )
    .bind(id)
    .bind(org)
    .fetch_optional(&mut *tx)
    .await?;
    Ok(row)
}

pub(super) async fn request(tx: &mut PgConnection, u: &User, id: &str) -> Result<actions::Outcome> {
    if !acl::effective(tx, u).await?.contains("request.edit.self") {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", "Vous ne pouvez pas demander l'annulation."));
    }
    let row = sqlx::query(
        r#"SELECT r."userId",r."organizationId",r.version,r.status::text,r."startDate",r."endDate",r."leaveTypeId",l.label,owner."managerId"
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
    let target = actions::transition(status, crate::state::Action::RequestCancellation)?;
    let start: String = row.try_get("startDate")?;
    let end: String = row.try_get("endDate")?;
    if has_started(&start, u.zone) {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "leave_started",
            "Cette absence a commencé : elle ne peut plus être annulée ni raccourcie. Pour la corriger, adressez-vous à votre responsable ou à l’administration.",
        ));
    }
    let version: i32 = row.try_get("version")?;
    let new_version = version + 1;
    if let Some(reason) = approval::direct_reason(tx, &u.org, &owner_id).await? {
        let cancelled = actions::transition(target, crate::state::Action::ApproveCancellation)?;
        sqlx::query(
            r#"UPDATE "ApprovalStep" a SET status=$1::text::"ApprovalStepStatus" FROM "LeaveRequest" r
            WHERE r.id=$2 AND r."organizationId"=$3 AND a."leaveRequestId"=r.id AND a.status='PENDING'"#,
        )
        .bind("OBSOLETE")
        .bind(id)
        .bind(&u.org)
        .execute(&mut *tx)
        .await?;
        let version: i32 = sqlx::query_scalar(
            r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus",version=version+1,"updatedAt"=now() AT TIME ZONE 'UTC'
            WHERE id=$2 AND "organizationId"=$3 AND "userId"=$4 AND version=$5 RETURNING version"#,
        )
        .bind(json!(cancelled).as_str().ok_or_else(Problem::internal)?)
        .bind(id)
        .bind(&u.org)
        .bind(&owner_id)
        .bind(version)
        .fetch_one(&mut *tx)
        .await?;
        drafts::changes::invalidate(tx, u, id).await?;
        let mut ledger = accounts::Ledger::new(u.org.clone());
        ledger
            .reverse_outstanding(
                tx,
                id,
                "CONSUMPTION",
                "RESTITUTION",
                Some(&u.id),
                Some("Annulation directe, sans pré-validation"),
            )
            .await?;
        ledger.reverse_outstanding(tx, id, "RESERVATION", "RESERVATION_RELEASE", Some(&u.id), None).await?;
        drafts::event(
            tx,
            u,
            id,
            "cancelled",
            &json!({"direct": true, "reason": reason, "comment": "Annulation enregistrée directement, sans pré-validation."}),
        )
        .await?;
        let informed = approval::inform(tx, &u.org, id, "cancelled", &format!("directcancel:{id}:v{version}")).await?;
        notify::audit(
            tx,
            &u.org,
            Some(&u.id),
            "leave_request.cancel_direct",
            "leave_request",
            id,
            json!({"reason": reason, "informed": informed.user_ids.len(), "administratorsInformed": informed.administrators_informed}),
        )
        .await?;
        ledger.settle_closed_accounts(tx).await?;
        return Ok(actions::Outcome { id: id.to_owned(), status: cancelled, version });
    }
    let approver_id =
        assign(tx, u, id, new_version, row.try_get("managerId")?, "Aucun approbateur disponible pour l’annulation.")
            .await?;
    let version: i32 = sqlx::query_scalar(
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
    drafts::event(tx, u, id, "cancellation_requested", &json!({})).await?;
    let body = format!("{} {} souhaite annuler son absence {}.", u.first, u.last, actions::range(&start, &end)?);
    notify::notify(
        tx,
        &u.org,
        notify::Notice {
            user_id: &approver_id,
            kind: "cancellation_requested",
            title: "Demande d’annulation à traiter",
            body: Some(&body),
            url: Some(&format!("/validations/{id}")),
            key: Some(&format!("cancellation:{id}:v{new_version}")),
            ..Default::default()
        },
    )
    .await?;
    notify::enqueue_email(
        tx,
        &u.org,
        &approver_id,
        &format!("cancellation:{id}:v{new_version}"),
        "cancellation_requested",
        &format!("/validations/{id}"),
        Some((id, Some(new_version))),
    )
    .await?;
    notify::audit(tx, &u.org, Some(&u.id), "leave_request.request_cancellation", "leave_request", id, json!({}))
        .await?;
    let mut ledger = accounts::Ledger::new(u.org.clone());
    ledger.settle_closed_accounts(tx).await?;
    Ok(actions::Outcome { id: id.to_owned(), status: target, version })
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
            "Expliquez pourquoi l’annulation est refusée.",
        ));
    }
    let row = sqlx::query(
        r#"SELECT r."userId",r."organizationId",r.version,r.status::text,r."startDate",r."endDate",r."leaveTypeId"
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
    if status != crate::state::Status::CancellationPending {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "not_pending",
            "Cette demande n’attend pas de décision d’annulation.",
        ));
    }
    let current: i32 = row.try_get("version")?;
    if current != version {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "stale_version",
            "La demande a changé — rechargez avant de décider.",
        ));
    }
    if owner_id == u.id {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Vous ne pouvez pas décider de votre propre annulation.",
        ));
    }
    let start: String = row.try_get("startDate")?;
    let end: String = row.try_get("endDate")?;
    if approve && has_started(&start, u.zone) {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "leave_started",
            "Cette absence a commencé : l’annulation ne peut plus être acceptée. Refusez-la en l’expliquant ; une correction éventuelle passe par l’administration.",
        ));
    }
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
        Problem::rule(StatusCode::CONFLICT, "no_step", "Aucune étape d’annulation en attente.")
    })?;
    let step_id: String = step.try_get("id")?;
    let assigned: bool = step.try_get::<String, _>("approverUserId")? == u.id;
    let perms = acl::effective(tx, u).await?;
    let can_team = perms.contains("request.approve.team");
    let can_any = perms.contains("request.approve.any");
    if !(can_any || assigned && can_team) {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", "Cette décision ne vous est pas assignée."));
    }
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
    let target = actions::transition(
        status,
        if approve { crate::state::Action::ApproveCancellation } else { crate::state::Action::RejectCancellation },
    )?;
    let new_version: i32 = sqlx::query_scalar(
        r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus",version=version+1,"updatedAt"=now() AT TIME ZONE 'UTC'
        WHERE id=$2 AND "organizationId"=$3 AND version=$4 RETURNING version"#,
    )
    .bind(json!(target).as_str().ok_or_else(Problem::internal)?)
    .bind(id)
    .bind(&u.org)
    .bind(current)
    .fetch_one(&mut *tx)
    .await?;
    if approve {
        drafts::changes::invalidate(tx, u, id).await?;
    }
    let mut ledger = accounts::Ledger::new(u.org.clone());
    if approve {
        ledger.reverse_outstanding(tx, id, "CONSUMPTION", "RESTITUTION", Some(&u.id), None).await?;
        ledger.reverse_outstanding(tx, id, "RESERVATION", "RESERVATION_RELEASE", Some(&u.id), None).await?;
    }
    drafts::event(
        tx,
        u,
        id,
        if approve { "cancellation_approved" } else { "cancellation_rejected" },
        &json!({"comment": comment}),
    )
    .await?;
    let kind = if approve { "cancellation_approved" } else { "cancellation_rejected" };
    let body = if approve {
        Some(format!("Votre absence {} est annulée et votre solde restitué.", actions::range(&start, &end)?))
    } else {
        comment.map(str::trim).filter(|c| !c.is_empty()).map(str::to_owned)
    };
    notify::notify(
        tx,
        &u.org,
        notify::Notice {
            user_id: &owner_id,
            kind,
            title: if approve { "Annulation acceptée" } else { "Annulation refusée" },
            body: body.as_deref(),
            url: Some(&format!("/demandes/{id}")),
            key: Some(&format!("canceldecision:{id}:v{current}")),
            ..Default::default()
        },
    )
    .await?;
    notify::enqueue_email(
        tx,
        &u.org,
        &owner_id,
        &format!("canceldecision:{id}:v{current}"),
        kind,
        &format!("/demandes/{id}"),
        Some((id, Some(current))),
    )
    .await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        if approve { "leave_request.cancellation_approve" } else { "leave_request.cancellation_reject" },
        "leave_request",
        id,
        json!({}),
    )
    .await?;
    ledger.settle_closed_accounts(tx).await?;
    Ok(actions::Outcome { id: id.to_owned(), status: target, version: new_version })
}

pub(super) async fn assign(
    tx: &mut PgConnection,
    u: &User,
    id: &str,
    new_version: i32,
    manager: Option<String>,
    missing: &'static str,
) -> Result<String> {
    let steps = sqlx::query(
        r#"SELECT a.sequence,a."approverUserId",a.status::text FROM "ApprovalStep" a
        JOIN "LeaveRequest" r ON r.id=a."leaveRequestId" WHERE r.id=$1 AND r."organizationId"=$2 ORDER BY sequence ASC"#,
    )
    .bind(id)
    .bind(&u.org)
    .fetch_all(&mut *tx)
    .await?;
    let mut max_seq: i32 = 0;
    let mut last_approved: Option<String> = None;
    for s in &steps {
        let seq: i32 = s.try_get("sequence")?;
        if seq > max_seq {
            max_seq = seq;
        }
        if s.try_get::<String, _>("status")? == "APPROVED" {
            last_approved = Some(s.try_get("approverUserId")?);
        }
    }

    let mut approver_id = usable(tx, &u.org, last_approved.as_deref(), &u.id).await?;
    if approver_id.is_none() {
        approver_id = usable(tx, &u.org, manager.as_deref(), &u.id).await?;
    }
    if approver_id.is_none() {
        let admin: Option<String> = sqlx::query_scalar(
            r#"SELECT u.id FROM "User" u WHERE u."organizationId"=$1 AND u.status::text='ACTIVE' AND u."deletedAt" IS NULL AND u.id<>$2
            AND (u."isSuperAdmin" OR EXISTS (SELECT FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" AND r."organizationId"=$1
            WHERE a."userId"=u.id AND r.permissions @> '["request.approve.any"]'::jsonb)) ORDER BY u."createdAt",u.id LIMIT 1"#,
        )
        .bind(&u.org)
        .bind(&u.id)
        .fetch_optional(&mut *tx)
        .await?;
        approver_id = admin;
    }
    let Some(mut approver_id) = approver_id else {
        return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "no_approver", missing));
    };
    let mut delegated_from: Option<String> = None;
    let now = chrono::Utc::now().naive_utc();
    let delegation = sqlx::query(
        r#"SELECT d."delegateId" FROM "Delegation" d
        JOIN "User" a ON a.id=d."delegatorId" AND a."organizationId"=$1
        JOIN "User" b ON b.id=d."delegateId" AND b."organizationId"=$1
        WHERE d.active AND d."delegatorId"=$2 AND d."startsAt"<=$3 AND d."endsAt">=$3 ORDER BY d."startsAt",d.id LIMIT 1"#,
    )
    .bind(&u.org)
    .bind(&approver_id)
    .bind(PgCivil(now))
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(delegation) = delegation {
        let delegate: String = delegation.try_get("delegateId")?;
        if delegate != u.id && usable(tx, &u.org, Some(&delegate), &u.id).await?.is_some() {
            delegated_from = Some(approver_id.clone());
            approver_id = delegate;
        }
    }
    sqlx::query(
        r#"INSERT INTO "ApprovalStep"(id,"leaveRequestId",sequence,"approverUserId","delegatedFromUserId","requestVersion")
        VALUES ($1,$2,$3,$4,$5,$6)"#,
    )
    .bind(Uuid::new_v4().simple().to_string())
    .bind(id)
    .bind(max_seq + 1)
    .bind(&approver_id)
    .bind(&delegated_from)
    .bind(new_version)
    .execute(&mut *tx)
    .await?;
    Ok(approver_id)
}

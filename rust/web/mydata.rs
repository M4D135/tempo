//! Export personnel v1. Colonnes autorisées uniquement, sans identifiant d’authentification.
use super::*;
use crate::{exports::*, privacy};
use chrono::Utc;
use sqlx::PgConnection;

async fn export_personal_data(
    tx: &mut PgConnection,
    u: &User,
) -> Result<(PersonalExportDocument, chrono::DateTime<Utc>)> {
    macro_rules! records {
        ($q:literal) => {{
            let rows = sqlx::query_scalar::<_, Value>($q).bind(&u.id).bind(&u.org).fetch_all(&mut *tx).await?;
            rows.into_iter()
                .map(|r| serde_json::from_value(r).map_err(|_| Problem::internal()))
                .collect::<Result<Vec<_>>>()?
        }};
    }
    let person=records!(r#"SELECT jsonb_build_object(
        'id',u."id", 'email',u."email", 'firstName',u."firstName",
        'lastName',u."lastName", 'displayName',u."displayName", 'role',u."role",
        'status',u."status", 'locale',u."locale", 'timezone',u."timezone",
        'birthDate',u."birthDate", 'birthdayVisible',u."birthdayVisible", 'temporaryContract',u."temporaryContract",
        'createdAt',(extract(epoch from u."createdAt")*1000)::bigint, 'organization',o.name, 'manager',(SELECT jsonb_build_object(
        'firstName',p."firstName", 'lastName',p."lastName", 'displayName',p."displayName") FROM "User" p WHERE p."organizationId"=$2 AND p.id=u."managerId"),
        'primaryTeam',pt.name, 'site',s.name, 'workSchedule',ws.name)
        FROM "User" u JOIN "Organization" o ON o.id=u."organizationId"
        LEFT JOIN "Team" pt ON pt.id=u."primaryTeamId" AND pt."organizationId"=$2
        LEFT JOIN "Site" s ON s.id=u."siteId" AND s."organizationId"=$2
        LEFT JOIN "WorkSchedule" ws ON ws.id=u."workScheduleId" AND ws."organizationId"=$2
        WHERE u.id=$1 AND u."organizationId"=$2 AND u.status='ACTIVE' AND u."deletedAt" IS NULL"#).pop()
        .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND,"not_found","Compte introuvable."))?;
    let mut leave_requests: Vec<ExportLeaveRequest> = records!(
        r#"SELECT jsonb_build_object(
        'id',r."id", 'startDate',r."startDate", 'endDate',r."endDate",
        'startPart',r."startPart", 'endPart',r."endPart", 'chargedQuantity',r."chargedQuantity",
        'status',r."status", 'publicComment',r."publicComment", 'privateReason',r."privateReason",
        'handoverNote',r."handoverNote", 'submittedAt',(extract(epoch from r."submittedAt")*1000)::bigint, 'decidedAt',(extract(epoch from r."decidedAt")*1000)::bigint,
        'createdAt',(extract(epoch from r."createdAt")*1000)::bigint, 'updatedAt',(extract(epoch from r."updatedAt")*1000)::bigint, 'leaveType',jsonb_build_object(
        'code',lt."code", 'label',lt."label", 'unit',lt."unit"),
        'backup',(SELECT jsonb_build_object(
        'firstName',p."firstName", 'lastName',p."lastName", 'displayName',p."displayName") FROM "User" p WHERE p."organizationId"=$2 AND p.id=r."backupUserId"), 'approvalSteps',ARRAY(SELECT jsonb_build_object(
        'sequence',s."sequence", 'status',s."status", 'comment',s."comment",
        'actedAt',(extract(epoch from s."actedAt")*1000)::bigint, 'delegated',s."delegatedFromUserId" IS NOT NULL, 'approver',(SELECT jsonb_build_object(
        'firstName',p."firstName", 'lastName',p."lastName", 'displayName',p."displayName") FROM "User" p WHERE p."organizationId"=$2 AND p.id=s."approverUserId")) FROM "ApprovalStep" s WHERE s."leaveRequestId"=r.id ORDER BY s.sequence,s.id), 'events','[]'::jsonb)
        FROM "LeaveRequest" r  JOIN "LeaveType" lt ON lt.id=r."leaveTypeId" AND lt."organizationId"=$2
         WHERE r."organizationId"=$2 AND r."userId"=$1  ORDER BY r."startDate",r.id"#
    );
    // Comme dans le registre d’origine, trier tous les événements de la
    // personne ensemble avant de les regrouper par demande. Des opérations
    // d’une même transaction peuvent avoir le même horodatage.
    let mut grouped: std::collections::HashMap<String, Vec<ExportRequestEvent>> = Default::default();
    let ids: Vec<&str> = leave_requests.iter().map(|r| r.id.as_str()).collect();
    for (request, kind, at) in sqlx::query_as::<_, (String, String, i64)>(
        r#"SELECT "requestId",type,(extract(epoch from "createdAt")*1000)::bigint FROM "LeaveRequestEvent"
        WHERE "requestId"=ANY($1) ORDER BY "createdAt""#,
    )
    .bind(ids)
    .fetch_all(&mut *tx)
    .await?
    {
        grouped.entry(request).or_default().push(ExportRequestEvent { r#type: kind, created_at: at });
    }
    for r in &mut leave_requests {
        r.events = grouped.remove(&r.id).unwrap_or_default();
        let types = r.events.iter().map(|e| e.r#type.clone()).collect::<Vec<_>>();
        r.transferred_on_offboarding = privacy::is_transferred_on_offboard(&types);
    }
    let balance_accounts = records!(
        r#"SELECT jsonb_build_object(
        'periodStart',r."periodStart", 'periodEnd',r."periodEnd", 'locked',r."locked",
        'frozen',r."frozen", 'leaveType',jsonb_build_object(
        'code',lt."code", 'label',lt."label", 'unit',lt."unit"), 'transactions',ARRAY(SELECT jsonb_build_object(
        'id',e."id", 'type',e."type", 'quantity',e."quantity",
        'effectiveDate',e."effectiveDate", 'reason',e."reason", 'createdAt',(extract(epoch from e."createdAt")*1000)::bigint,
        'requestId',(SELECT q.id FROM "LeaveRequest" q WHERE q.id=e."requestId" AND q."organizationId"=$2)) FROM "LeaveBalanceTransaction" e WHERE e."accountId"=r.id ORDER BY e."createdAt",e.id))
        FROM "LeaveBalanceAccount" r  JOIN "LeaveType" lt ON lt.id=r."leaveTypeId" AND lt."organizationId"=$2  JOIN "User" a ON a.id=r."userId" AND a."organizationId"=$2
        WHERE r."userId"=$1 ORDER BY r."periodStart",r.id"#
    );
    let balance_adjustment_requests = records!(
        r#"SELECT jsonb_build_object(
        'id',r."id", 'effectiveDate',r."effectiveDate", 'quantity',r."quantity",
        'reason',r."reason", 'status',r."status", 'decisionComment',r."decisionComment",
        'decidedAt',(extract(epoch from r."decidedAt")*1000)::bigint, 'createdAt',(extract(epoch from r."createdAt")*1000)::bigint, 'leaveType',jsonb_build_object(
        'code',lt."code", 'label',lt."label", 'unit',lt."unit"),
        'decidedBy',(SELECT jsonb_build_object(
        'firstName',p."firstName", 'lastName',p."lastName", 'displayName',p."displayName") FROM "User" p WHERE p."organizationId"=$2 AND p.id=r."decidedById"))
        FROM "BalanceAdjustmentRequest" r  JOIN "LeaveType" lt ON lt.id=r."leaveTypeId" AND lt."organizationId"=$2
         WHERE r."organizationId"=$2 AND r."requesterId"=$1  ORDER BY r."createdAt",r.id"#
    );
    let attendance_punches = records!(
        r#"SELECT jsonb_build_object(
        'kind',r."kind", 'occurredAt',(extract(epoch from r."occurredAt")*1000)::bigint, 'recordedAt',(extract(epoch from r."recordedAt")*1000)::bigint,
        'workDate',r."workDate", 'timeZone',r."timeZone", 'source',r."source",
        'team',t.name)
        FROM "AttendancePunch" r  LEFT JOIN "Team" t ON t.id=r."teamId" AND t."organizationId"=$2
         WHERE r."organizationId"=$2 AND r."userId"=$1  ORDER BY r."occurredAt",r.id"#
    );
    let attendance_corrections = records!(
        r#"SELECT jsonb_build_object(
        'id',r."id", 'workDate',r."workDate", 'timeZone',r."timeZone",
        'proposedPunches',r."proposedPunches", 'reason',r."reason", 'status',r."status",
        'reviewComment',r."reviewComment", 'reviewedAt',(extract(epoch from r."reviewedAt")*1000)::bigint, 'createdAt',(extract(epoch from r."createdAt")*1000)::bigint,
        'team',t.name, 'requestedBySelf',r."requestedById"=$1, 'requestedBy',(SELECT jsonb_build_object(
        'firstName',p."firstName", 'lastName',p."lastName", 'displayName',p."displayName") FROM "User" p WHERE p."organizationId"=$2 AND p.id=r."requestedById"),
        'reviewedBy',(SELECT jsonb_build_object(
        'firstName',p."firstName", 'lastName',p."lastName", 'displayName',p."displayName") FROM "User" p WHERE p."organizationId"=$2 AND p.id=r."reviewedById"))
        FROM "AttendanceCorrection" r  LEFT JOIN "Team" t ON t.id=r."teamId" AND t."organizationId"=$2
         WHERE r."organizationId"=$2 AND r."userId"=$1  ORDER BY r."workDate",r."createdAt",r.id"#
    );
    let attendance_day_approvals = records!(
        r#"SELECT jsonb_build_object(
        'workDate',r."workDate", 'approvedMilliseconds',r."approvedMilliseconds", 'approvedAt',(extract(epoch from r."approvedAt")*1000)::bigint,
        'team',t.name)
        FROM "AttendanceDayApproval" r  LEFT JOIN "Team" t ON t.id=r."teamId" AND t."organizationId"=$2
         WHERE r."organizationId"=$2 AND r."userId"=$1  ORDER BY r."workDate",r.id"#
    );
    let departure_orders = records!(
        r#"SELECT jsonb_build_object(
        'position',r."position", 'informedOn',r."informedOn", 'team',t.name,
        'periodStart',o."periodStart", 'periodEnd',o."periodEnd", 'status',o.status)
        FROM "DepartureOrderEntry" r JOIN "DepartureOrder" o ON o.id=r."orderId" AND o."organizationId"=$2
        JOIN "LeaveRequest" l ON l.id=r."leaveRequestId" AND l."organizationId"=$2
        LEFT JOIN "Team" t ON t.id=o."teamId" AND t."organizationId"=$2
        WHERE l."userId"=$1 ORDER BY o."periodStart",r.position"#
    );
    let leave_entitlement_cases = records!(
        r#"SELECT jsonb_build_object(
        'kind',r."kind", 'sourcePeriodStart',r."sourcePeriodStart", 'quantity',r."quantity",
        'basis',r."basis", 'status',r."status", 'returnDate',r."returnDate",
        'informationDate',r."informationDate", 'deadlineDate',r."deadlineDate", 'decidedAt',(extract(epoch from r."decidedAt")*1000)::bigint,
        'decisionComment',r."decisionComment", 'leaveType',jsonb_build_object(
        'code',lt."code", 'label',lt."label", 'unit',lt."unit"))
        FROM "LeaveEntitlementCase" r  JOIN "LeaveType" lt ON lt.id=r."leaveTypeId" AND lt."organizationId"=$2
         WHERE r."organizationId"=$2 AND r."userId"=$1  ORDER BY r."sourcePeriodStart",r."createdAt",r.id"#
    );

    let now = Utc::now();
    let doc = build_personal_export(&PersonalExportInput {
        generated_at: now.timestamp_millis(),
        person,
        leave_requests,
        balance_accounts,
        balance_adjustment_requests,
        attendance_punches,
        attendance_corrections,
        attendance_day_approvals,
        departure_orders,
        leave_entitlement_cases,
    })
    .map_err(|_| Problem::internal())?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "export.personal",
        "export",
        &u.id,
        json!({"format":PERSONAL_EXPORT_FORMAT,"counts":doc.counts}),
    )
    .await?;
    Ok((doc, now))
}

pub(super) async fn download(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    if let Err(delay) =
        app.limits.take(limit::key("personal-export", &u.id, ""), 5, std::time::Duration::from_secs(900))
    {
        let mut r = Problem::rule(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "Vous avez déjà demandé plusieurs exports de vos données. Réessayez dans quelques minutes.",
        )
        .into_response();
        r.headers_mut().insert(header::RETRY_AFTER, delay.into());
        return Ok(r);
    }
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").execute(&mut *tx).await?;
    let (doc, now) = export_personal_data(&mut tx, &u).await?;
    let mut body = serde_json::to_string_pretty(&doc).map_err(|_| Problem::internal())?;
    body.push('\n');
    tx.commit().await?;
    let name = personal_export_filename(&now.with_timezone(&u.zone).date_naive().to_string());
    Ok((
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8".to_string()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\"")),
            (header::CACHE_CONTROL, "no-store".to_string()),
        ],
        body,
    )
        .into_response())
}

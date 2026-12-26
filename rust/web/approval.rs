use super::*;
use crate::{
    recording::{self, DirectLeaveAudience, DirectLeaveAudienceInput},
    workflow::{self, ActiveDelegation, ApproverCandidate, PlannedStep},
};
use sqlx::{PgConnection, Row};
use std::collections::BTreeMap;

pub(super) async fn team_managers(
    tx: &mut PgConnection,
    org: &str,
    user_id: &str,
    start: &str,
    end: &str,
) -> Result<Vec<String>> {
    let ids=sqlx::query_scalar::<_,String>(r#"SELECT p.id FROM "Team" t
      JOIN "User" u ON u."organizationId"=t."organizationId" AND u.id=$2
      JOIN "User" p ON p.id=t."managerId" AND p."organizationId"=t."organizationId" AND p.status='ACTIVE' AND p."deletedAt" IS NULL
      WHERE t."organizationId"=$1 AND t.active AND (t.id=u."primaryTeamId" OR EXISTS(
      SELECT FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=u.id
      AND (m."startDate" IS NULL OR m."startDate"::date <=$4::text::date)
      AND (m."endDate" IS NULL OR m."endDate"::date >=$3::text::date))) ORDER BY t.name,t.id"#)
      .bind(org).bind(user_id).bind(start).bind(end).fetch_all(tx).await?;
    Ok(ids.into_iter().collect::<indexmap::IndexSet<_>>().into_iter().collect())
}

pub(super) async fn chain(
    tx: &mut PgConnection,
    org: &str,
    requester: &str,
    start: &str,
    end: &str,
    days: f64,
    threshold: Option<f64>,
) -> Result<Vec<PlannedStep>> {
    let team_manager_ids = team_managers(tx, org, requester, start, end).await?;
    // Même sélection de profils que pour la soumission historique. Les droits effectifs sont revérifiés à la décision.
    let admin_ids=sqlx::query_scalar::<_,String>(r#"SELECT u.id FROM "User" u WHERE u."organizationId"=$1 AND u.status='ACTIVE'
      AND u."deletedAt" IS NULL AND (u."isSuperAdmin" OR EXISTS (SELECT FROM "UserAclRole" a JOIN "AclRole" r
      ON r.id=a."roleId" AND r."organizationId"=$1 WHERE a."userId"=u.id AND r.permissions @> '["request.approve.any"]'::jsonb))
      ORDER BY u."createdAt",u.id"#).bind(org).fetch_all(&mut *tx).await?;
    let mut ids = team_manager_ids.clone();
    ids.extend_from_slice(&admin_ids);
    let mut manager = Some(requester.to_owned());
    for _ in 0..3 {
        let Some(id) = manager else { break };
        manager = sqlx::query_scalar::<_, String>(
            r#"SELECT m.id FROM "User" u JOIN "User" m ON u."managerId"=m.id
        AND m."organizationId"=u."organizationId" WHERE u.id=$1 AND u."organizationId"=$2 AND m."deletedAt" IS NULL"#,
        )
        .bind(&id)
        .bind(org)
        .fetch_optional(&mut *tx)
        .await?;
        ids.push(id);
    }
    let mut delegations = Vec::new();
    let delegators=sqlx::query_as::<_,(String,String)>(r#"SELECT d."delegatorId",d."delegateId" FROM "Delegation" d
        JOIN "User" a ON a.id=d."delegatorId" AND a."organizationId"=$1
        JOIN "User" b ON b.id=d."delegateId" AND b."organizationId"=$1 AND b."deletedAt" IS NULL
        WHERE a.id=ANY($2) AND d.active AND (now() AT TIME ZONE 'UTC') BETWEEN d."startsAt" AND d."endsAt" ORDER BY d."startsAt",d.id"#)
        .bind(org).bind(&ids).fetch_all(&mut *tx).await?;
    for (delegator_id, delegate_id) in delegators {
        ids.push(delegate_id.clone());
        delegations.push(ActiveDelegation { delegator_id, delegate_id });
    }
    let mut users = BTreeMap::new();
    for row in sqlx::query(
        r#"SELECT u.id,m.id AS manager,u.role::text,u.status::text FROM "User" u
       LEFT JOIN "User" m ON m.id=u."managerId" AND m."organizationId"=$1 AND m."deletedAt" IS NULL
       WHERE u."organizationId"=$1 AND u.id=ANY($2) AND u."deletedAt" IS NULL"#,
    )
    .bind(org)
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await?
    {
        let id: String = row.try_get("id")?;
        users.insert(
            id.clone(),
            ApproverCandidate {
                id,
                manager_id: row.try_get("manager")?,
                role: serde_json::from_value(Value::String(row.try_get("role")?)).map_err(|_| Problem::internal())?,
                status: serde_json::from_value(Value::String(row.try_get("status")?))
                    .map_err(|_| Problem::internal())?,
            },
        );
    }
    workflow::build_approval_chain(workflow::BuildChainInput {
        requester_id: requester.into(),
        users,
        admin_ids,
        team_manager_ids,
        delegations,
        charged_days: days,
        extra_approval_threshold_days: threshold,
    })
    .map_err(|e| Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, e.code, e.message))
}

pub(super) async fn direct_reason(tx: &mut PgConnection, org: &str, owner: &str) -> Result<Option<&'static str>> {
    let auto=sqlx::query_scalar::<_,bool>(r#"SELECT "autoApprove" FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL"#)
        .bind(owner).bind(org).fetch_optional(&mut *tx).await?.ok_or_else(||Problem::denied("Compte inactif."))?;
    let permissions =
        acl::active_permissions(tx, org, owner, false).await?.map(|p| p.into_iter().map(str::to_owned).collect());
    Ok(crate::state::direct_leave_reason(auto, permissions))
}

pub(super) async fn inform(
    tx: &mut PgConnection,
    org: &str,
    id: &str,
    change: &str,
    key: &str,
) -> Result<DirectLeaveAudience> {
    let row = sqlx::query(
        r#"SELECT u.id,coalesce(u."displayName",u."firstName"||' '||u."lastName") AS name,
      m.id AS manager,r."startDate",r."endDate",l.label FROM "LeaveRequest" r
      JOIN "User" u ON u.id=r."userId" AND u."organizationId"=$1
      JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
      LEFT JOIN "User" m ON m.id=u."managerId" AND m."organizationId"=$1 AND m.status='ACTIVE' AND m."deletedAt" IS NULL
      WHERE r."organizationId"=$1 AND r.id=$2"#,
    )
    .bind(org)
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    let name: &str = row.try_get("name")?;
    let label: &str = row.try_get("label")?;
    let (start, end) = (row.try_get::<&str, _>("startDate")?, row.try_get::<&str, _>("endDate")?);
    let range = actions::range(start, end)?;
    let owner: String = row.try_get("id")?;
    let manager: Option<String> = row.try_get("manager")?;
    let admins =
        if manager.as_ref().is_none_or(|m| m == &owner) { acl::holders(tx, org, "user.manage").await? } else { vec![] };
    let recipients = DirectLeaveAudienceInput {
        requester_id: owner,
        active_manager_id: manager,
        team_manager_ids: team_managers(tx, org, row.try_get("id")?, start, end).await?,
        administrator_ids: admins,
    };
    let audience = recording::direct_leave_audience(&recipients);
    let (kind, title, message) = match change {
        "recorded" => (
            "auto_approved_alert",
            "Absence enregistrée directement",
            format!("{name} — {label}, {range}. Enregistrée directement, sans pré-validation : aucune action requise."),
        ),
        "cancelled" => (
            "direct_cancellation_alert",
            "Absence annulée directement",
            format!("{name} a annulé son absence ({label}, {range}) sans pré-validation : aucune action requise."),
        ),
        "shortened" => (
            "direct_shortening_alert",
            "Absence raccourcie directement",
            format!("{name} a raccourci son absence ({label}) : elle couvre désormais {range}. Aucune action requise."),
        ),
        _ => return Err(Problem::internal()),
    };
    for user_id in &audience.user_ids {
        let mut body = message.clone();
        if audience.administrators_informed
            && recipients.administrator_ids.contains(user_id)
            && !recipients.team_manager_ids.contains(user_id)
        {
            body.push_str(" Vous en êtes informé(e) car cette personne n’a pas de responsable hiérarchique (N+1).");
        }
        notify::notify(
            tx,
            org,
            notify::Notice {
                user_id,
                kind,
                title,
                body: Some(&body),
                url: Some(&format!("/demandes/{id}")),
                key: Some(key),
                ..Default::default()
            },
        )
        .await?;
    }
    Ok(audience)
}

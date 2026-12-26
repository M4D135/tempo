//! Les références au salarié sont conservées dans l'historique comptable.
//! Le même verrou protège la confirmation nominative et l'anonymisation.
use super::*;

async fn remove(tx: &mut PgConnection, u: &User, f: &Fields, mode: Authority) -> Result<Option<String>> {
    let founder = require(tx, u, true).await?;
    let target = Account::lock(tx, u, f.text("userId", 191, true)?, founder).await?;
    let (org, id) = (&u.org, &target.id);
    if id == &u.id || target.founder {
        return Err(denied());
    }
    if target.active {
        return Err(conflict("Désactivez ce compte avant de le supprimer."));
    }
    if acl::has_responsibilities(tx, org, id).await? {
        return Err(conflict(
            "Réattribuez d’abord les équipes, les collaborateurs et les responsabilités de continuité.",
        ));
    }
    if f.text("confirmation", 320, true)? != target.name {
        return Err(invalid("Recopiez le nom exact de la personne."));
    }
    offboarding::process(tx, u, &target, mode, "Suppression définitive du compte", true).await?;
    if mode == Authority::Host {
        target.change(tx, mode, identity::Update::Delete).await?
    }
    target.disconnect(tx).await?;
    for statement in [
        r#"DELETE FROM "Notification" WHERE "userId"=$1"#,
        r#"DELETE FROM "CalendarSubscription" WHERE "userId"=$1"#,
        r#"DELETE FROM "UserPermissionOverride" WHERE "userId"=$1"#,
    ] {
        sqlx::query(statement).bind(id).execute(&mut *tx).await?;
    }
    for statement in [
        r#"UPDATE "LeaveRequest" SET "backupUserId"=NULL WHERE "organizationId"=$1 AND "backupUserId"=$2"#,
        r#"UPDATE "UserPermissionOverride" p SET "createdById"=NULL FROM "User" u WHERE p."createdById"=$2 AND p."userId"=u.id AND u."organizationId"=$1"#,
        r#"DELETE FROM "TeamMembership" m USING "Team" t WHERE m."userId"=$2 AND t.id=m."teamId" AND t."organizationId"=$1"#,
        r#"DELETE FROM "TeamRuleEditor" m USING "Team" t WHERE m."userId"=$2 AND t.id=m."teamId" AND t."organizationId"=$1"#,
        r#"DELETE FROM "UserSkill" m USING "Skill" t WHERE m."userId"=$2 AND t.id=m."skillId" AND t."organizationId"=$1"#,
        r#"DELETE FROM "UserAclRole" m USING "AclRole" t WHERE m."userId"=$2 AND t.id=m."roleId" AND t."organizationId"=$1"#,
        r#"DELETE FROM "Delegation" d USING "User" a,"User" b WHERE a.id=d."delegateId" AND b.id=d."delegatorId" AND a."organizationId"=$1 AND b."organizationId"=$1 AND $2 IN (a.id,b.id)"#,
        r#"DELETE FROM "TeamResponsibilityRequest" WHERE "organizationId"=$1 AND $2 IN ("fromManagerId","toManagerId")"#,
        r#"DELETE FROM "Message" WHERE "organizationId"=$1 AND $2 IN ("senderId","recipientId")"#,
        r#"UPDATE "LeaveRequest" SET "privateReason"=NULL,"publicComment"=NULL WHERE "organizationId"=$1 AND "userId"=$2"#,
        r#"UPDATE "ApprovalStep" a SET comment=NULL FROM "LeaveRequest" r WHERE r.id=a."leaveRequestId" AND r."organizationId"=$1 AND r."userId"=$2"#,
        r#"UPDATE "LeaveRequestEvent" e SET data=e.data-'comment'-'reason'-'note'-'message' FROM "LeaveRequest" r WHERE r.id=e."requestId" AND r."organizationId"=$1 AND r."userId"=$2 AND e.data ?| array['comment','reason','note','message']"#,
        r#"UPDATE "LeaveHandover" h SET "handoverNote"=NULL FROM "LeaveRequest" r WHERE h."organizationId"=$1 AND r.id=h."requestId" AND r."organizationId"=$1 AND $2 IN (r."userId",h."backupUserId")"#,
        r#"UPDATE "AttendanceCorrection" SET reason='', "reviewComment"=NULL WHERE "organizationId"=$1 AND $2 IN ("userId","requestedById")"#,
        r#"UPDATE "ShiftSwapRequest" SET message=NULL WHERE "organizationId"=$1 AND $2 IN ("requesterId","recipientId")"#,
        r#"UPDATE "BalanceAdjustmentRequest" SET reason='', "decisionComment"=NULL WHERE "organizationId"=$1 AND "requesterId"=$2"#,
    ] {
        sqlx::query(statement).bind(org).bind(id).execute(&mut *tx).await?;
    }
    sqlx::query(r#"DELETE FROM "AccountRequest" WHERE "organizationId"=$1 AND lower(email)=lower($2)"#)
        .bind(org)
        .bind(&target.email)
        .execute(&mut *tx)
        .await?;
    if !target.email.is_empty() {
        // Mode littéral de PostgreSQL, y compris les points et les signes +.
        let escaped = serde_json::to_string(&target.email).map_err(|_| Problem::internal())?;
        let pattern = format!("(?q){}", &escaped[1..escaped.len() - 1]);
        sqlx::query(
            r#"UPDATE "AuditEvent" SET data=regexp_replace(data::text,$2,'[adresse effacée]','gi')::jsonb
            WHERE ("organizationId"=$1 OR "organizationId" IS NULL) AND data::text ~* $2"#,
        )
        .bind(org)
        .bind(pattern)
        .execute(&mut *tx)
        .await?;
    }
    let affected=sqlx::query(r#"UPDATE "User" SET email=$3,"firstName"='Utilisateur',"lastName"='supprimé',"displayName"='Utilisateur supprimé',
        role='EMPLOYEE',status='DISABLED',"passwordHash"=NULL,"mustChangePassword"=false,"identitySubjectId"=NULL,"identitySource"='local',locale='fr-FR',timezone='Europe/Paris',
        "birthDate"=NULL,"birthdayVisible"=false,"avatarEmoji"=NULL,"avatarColor"=NULL,"avatarImage"=NULL,"avatarZoom"=1,"avatarOffsetX"=0,"avatarOffsetY"=0,
        "notifyDecisions"=false,"notifyApprovals"=false,"notifyReminders"=false,"calendarView"='planning',"autoApprove"=false,"temporaryContract"=false,
        "calendarTeamId"=NULL,"managerId"=NULL,"primaryTeamId"=NULL,"siteId"=NULL,"workScheduleId"=NULL,
        "deactivatedAt"=now(),"offboardingProcessedAt"=now(),"deletedAt"=now(),"updatedAt"=now()
        WHERE "organizationId"=$1 AND id=$2 AND status='DISABLED' AND "deletedAt" IS NULL"#)
        .bind(org).bind(id).bind(format!("deleted-{id}@tempo.invalid")).execute(&mut *tx).await?;
    if affected.rows_affected() != 1 {
        return Err(conflict("Ce compte a déjà été supprimé."));
    }
    notify::audit(
        tx,
        org,
        Some(&u.id),
        "user.delete",
        "user",
        id,
        json!({"identityErased":true,"accessRevoked":true,"businessHistoryPreserved":true,"freeTextErased":true}),
    )
    .await?;
    Ok(target.avatar)
}
pub(super) async fn handle(app: &App, u: User, f: Fields) -> Result<Response> {
    let avatar = store::serializable(&app.config.pool, &(u, f, app.config.authority), |tx, (u, f, mode)| {
        Box::pin(remove(tx, u, f, *mode))
    })
    .await?;
    if let Some(file) = avatar
        && let Ok(true) =
            sqlx::query_scalar::<_, bool>(r#"SELECT NOT EXISTS(SELECT FROM "User" WHERE "avatarImage"=$1)"#)
                .bind(&file)
                .fetch_one(&app.config.pool)
                .await
    {
        let root = app.config.uploads.clone();
        let _ = tokio::task::spawn_blocking(move || image_store::Folder::Users.remove(&root, &file)).await;
    }
    Ok(Redirect::to(PATH).into_response())
}

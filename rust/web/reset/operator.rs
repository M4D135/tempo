//! Contrôles de l'opérateur SQL. Cette interface n'est pas exposée par HTTP.
use super::*;
use chrono::Datelike;
use sqlx::Connection;

pub(super) async fn guard(tx: &mut PgConnection, closed: bool) -> Result<()> {
    let (allowed,isolated)=sqlx::query_as::<_,(bool,bool)>(r#"SELECT current_user=session_user AND r.rolsuper AND r.oid<>d.datdba,
        d.datconnlimit=0 AND NOT EXISTS(SELECT FROM pg_stat_activity a WHERE a.datid=d.oid AND a.pid<>pg_backend_pid() AND a.backend_type='client backend')
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()"#).fetch_one(tx).await?;
    if !allowed {
        return Err(Problem::denied("Un opérateur distinct du propriétaire de la base est requis."));
    }
    if closed && !isolated {
        return Err(fail("reset_barrier", "La base doit être isolée pour la maintenance."));
    }
    Ok(())
}
fn inconsistent() -> Problem {
    fail("reset_state", "L’état de maintenance ne correspond pas à la demande.")
}
fn nonce_error() -> Problem {
    Problem::rule(StatusCode::FORBIDDEN, "reset_nonce", "Code à usage unique invalide.")
}
fn decode<T: serde::de::DeserializeOwned>(v: Value) -> Result<T> {
    serde_json::from_value(v).map_err(|_| inconsistent())
}
fn instant(ts: NaiveDateTime) -> String {
    ts.and_utc().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
async fn request(tx: &mut PgConnection, id: &str, lock: bool) -> Result<(ResetOperation, PgRow)> {
    let sql = r#"SELECT id,"actorId","organizationId",status,target,"planDigest","schemaDigest",release,"expiresAt","completedAt","identityEffect","backupReceipt"->>'restoreReceiptSha256' AS receipt,"nonceHash","authProof","createdAt" FROM public."EnvironmentResetRequest" WHERE id=$1"#;
    let r = sqlx::query(&format!("{sql}{}", if lock { " FOR UPDATE" } else { "" }))
        .bind(id)
        .fetch_optional(tx)
        .await?
        .ok_or_else(nonce_error)?;
    let expires: NaiveDateTime = r.try_get("expiresAt")?;
    let mut status = decode(json!(r.try_get::<String, _>("status")?))?;
    if status == ResetPhase::Prepared && expires <= Utc::now().naive_utc() {
        status = ResetPhase::Expired
    }
    let op = ResetOperation {
        request_id: id.into(),
        status,
        actor_id: r.try_get("actorId")?,
        organization_id: r.try_get("organizationId")?,
        target: decode(r.try_get("target")?)?,
        plan_digest: r.try_get("planDigest")?,
        schema_digest: r.try_get("schemaDigest")?,
        release: r.try_get("release")?,
        expires_at: instant(expires),
        completed_at: r.try_get::<Option<NaiveDateTime>, _>("completedAt")?.map(instant),
        identity_effect: decode(json!(r.try_get::<String, _>("identityEffect")?))?,
        restore_receipt_sha256: r.try_get("receipt")?,
    };
    Ok((op, r))
}
pub(super) async fn read(tx: &mut PgConnection, id: &str) -> Result<ResetOperation> {
    guard(tx, false).await?;
    Ok(request(tx, id, false).await?.0)
}
fn owner(op: &ResetOperation) -> Actor {
    Actor { id: op.actor_id.clone(), org: op.organization_id.clone() }
}
async fn checked(
    c: &Config,
    tx: &mut PgConnection,
    input: &ResetExecutionInput,
    remote: bool,
) -> Result<(ResetOperation, inventory::Snapshot)> {
    if input.nonce.len() != 43 || !input.nonce.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
        return Err(nonce_error());
    }
    let (op, r) = request(tx, &input.request_id, !remote).await?;
    if !digest_equals(r.try_get("nonceHash")?, &reset_digest(&input.nonce)) {
        return Err(nonce_error());
    }
    if op.status != ResetPhase::Prepared || r.try_get::<NaiveDateTime, _>("createdAt")? > Utc::now().naive_utc() {
        return Err(inconsistent());
    }
    if input.confirmation != reset_second_confirmation(&op.target) {
        return Err(fail("reset_confirmation", "La deuxième confirmation ne correspond pas à la cible."));
    }
    let a = owner(&op);
    let snap = inventory::snapshot(c, tx, &a).await?;
    if snap.view.readiness != ResetReadiness::Ready
        || op.release != c.reset.release
        || op.identity_effect != effect(c)
        || op.target != snap.physical
        || op.schema_digest != snap.schema
        || !digest_equals(&op.plan_digest, &snap.view.plan_digest)
    {
        return Err(fail("reset_stale_plan", "Le contenu, la cible ou la version a changé depuis la préparation."));
    }
    let proof = decode(r.try_get("authProof")?)?;
    verify(c, tx, &a, &snap.row, &proof, remote).await?;
    Ok((op, snap))
}
pub(super) async fn validate(
    c: &Config,
    conn: &mut PgConnection,
    input: &ResetExecutionInput,
) -> Result<ResetOperation> {
    guard(conn, false).await?;
    Ok(checked(c, conn, input, true).await?.0)
}
async fn restore_founder(tx: &mut PgConnection, op: &ResetOperation, r: &PgRow) -> Result<()> {
    let org = &op.organization_id;
    let id = &op.actor_id;
    let subject = r.try_get::<Option<&str>, _>("identitySubjectId")?;
    match op.identity_effect {
        ResetIdentityEffect::Host => {
            let selected = subject.ok_or_else(inconsistent)?;
            sqlx::query(r#"DELETE FROM public."IdentitySubject" WHERE id<>$1"#)
                .bind(selected)
                .execute(&mut *tx)
                .await?;
            let n=sqlx::query(r#"UPDATE public."IdentitySubject" SET version=version+1,"updatedAt"=now() WHERE id=$1 AND status='ACTIVE'"#).bind(selected).execute(&mut *tx).await?;
            if n.rows_affected() != 1 {
                return Err(inconsistent());
            }
        }
        ResetIdentityEffect::Local => {
            sqlx::query(r#"DELETE FROM public."IdentitySubject""#).execute(&mut *tx).await?;
        }
        ResetIdentityEffect::Client => {}
    }
    sqlx::query(r#"INSERT INTO public."Organization"(id,slug,name,timezone,locale,"dailyMessagesEnabled","updatedAt") VALUES($1,$2,$3,$4,$5,$6,now())"#)
        .bind(org).bind(r.try_get::<&str,_>("slug")?).bind(r.try_get::<&str,_>("name")?).bind(r.try_get::<&str,_>("zone")?).bind(r.try_get::<&str,_>("language")?)
        .bind(DEFAULT_DAILY_MESSAGES_ENABLED).execute(&mut *tx).await?;
    let (site, schedule) = onboarding::initialize_tenant_configuration(
        tx,
        org,
        Utc::now().with_timezone(&chrono_tz::Europe::Paris).year(),
    )
    .await?;
    let source = r.try_get::<&str, _>("identitySource")?;
    let hash = if op.identity_effect == ResetIdentityEffect::Local || source == "dev-local" {
        r.try_get::<Option<&str>, _>("passwordHash")?
    } else {
        None
    };
    sqlx::query(r#"INSERT INTO public."User"(id,"organizationId",email,"firstName","lastName","displayName","passwordHash","identitySource","identitySubjectId","mustChangePassword",
      locale,timezone,"createdAt","siteId","workScheduleId",role,"isSuperAdmin",status,"updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'ADMIN',true,'ACTIVE',now())"#)
      .bind(id).bind(org).bind(r.try_get::<&str,_>("email")?).bind(r.try_get::<&str,_>("firstName")?).bind(r.try_get::<&str,_>("lastName")?)
      .bind(r.try_get::<Option<&str>,_>("displayName")?).bind(hash).bind(source).bind(subject).bind(r.try_get::<bool,_>("mustChangePassword")?)
      .bind(r.try_get::<&str,_>("locale")?).bind(r.try_get::<&str,_>("timezone")?).bind(r.try_get::<NaiveDateTime,_>("createdAt")?).bind(site).bind(schedule).execute(&mut *tx).await?;
    onboarding::initialize_roles(tx, org, Some(id)).await
}
fn domain(e: crate::DomainError) -> Problem {
    Problem::rule(StatusCode::CONFLICT, e.code, e.message)
}
pub(super) async fn execute(
    c: &Config,
    conn: &mut PgConnection,
    input: &ResetExecutionInput,
    backup: &VerifiedResetBackup,
) -> Result<()> {
    guard(conn, true).await?;
    let (before, _) = checked(c, conn, input, true).await?;
    assert_reset_backup(backup, &before, Utc::now().timestamp_millis()).map_err(domain)?;
    let verified = Utc::now().timestamp_millis();
    let mut tx = conn.begin().await?;
    for cmd in [
        "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
        "SET LOCAL lock_timeout='3s'",
        "SET LOCAL statement_timeout='60s'",
        "SET LOCAL search_path=pg_catalog,public",
    ] {
        sqlx::query(cmd).execute(&mut *tx).await?;
    }
    let qualified = |s: &str| format!(r#"public."{s}""#);
    let locks = tables::BUSINESS
        .iter()
        .copied()
        .chain(["EnvironmentResetRequest", "_prisma_migrations"])
        .map(qualified)
        .collect::<Vec<_>>()
        .join(",");
    sqlx::query(&format!("LOCK TABLE {locks} IN ACCESS EXCLUSIVE MODE")).execute(&mut *tx).await?;
    assert_reset_proof_fresh(verified, Utc::now().timestamp_millis()).map_err(domain)?;
    guard(&mut tx, true).await?;
    let (op, snap) = checked(c, &mut tx, input, false).await?;
    assert_reset_backup(backup, &op, Utc::now().timestamp_millis()).map_err(domain)?;
    assert_reset_proof_fresh(verified, Utc::now().timestamp_millis()).map_err(domain)?;
    sqlx::query("SELECT public.tempo_consume_reset($1,$2,$3)")
        .bind(&input.request_id)
        .bind(reset_digest(&input.nonce))
        .bind(json!(backup))
        .execute(&mut *tx)
        .await?;
    let tables = tables::BUSINESS
        .iter()
        .copied()
        .filter(|t| *t != "IdentitySubject")
        .map(qualified)
        .collect::<Vec<_>>()
        .join(",");
    sqlx::query(&format!("TRUNCATE TABLE {tables} RESTART IDENTITY")).execute(&mut *tx).await?;
    restore_founder(&mut tx, &op, &snap.row).await?;
    notify::audit(&mut tx,&op.organization_id,Some(&op.actor_id),"environment.reset_committed","organization",&op.organization_id,
        json!({"requestId":op.request_id,"restoreReceiptSha256":backup.restore_receipt_sha256,"identityEffect":op.identity_effect,"release":op.release})).await?;
    tx.commit().await?;
    Ok(())
}
pub(super) async fn complete(c: &Config, conn: &mut PgConnection, id: &str, receipt: &str) -> Result<()> {
    let mut tx = conn.begin().await?;
    guard(&mut tx, true).await?;
    let (op, _) = request(&mut tx, id, true).await?;
    if !matches!(op.status, ResetPhase::DatabaseResetUploadsPending | ResetPhase::Completed)
        || !op.restore_receipt_sha256.as_ref().is_some_and(|s| digest_equals(receipt, s))
        || inventory::physical(c, &mut tx).await? != op.target
    {
        return Err(inconsistent());
    }
    let user = actor(&mut tx, &owner(&op), true).await?;
    let counts = inventory::inventory(&mut tx).await?.counts;
    let expected = [
        ("Organization", 1),
        ("User", 1),
        ("HolidayCalendar", 1),
        ("Site", 1),
        ("WorkSchedule", 1),
        ("WorkScheduleDay", 7),
        ("LeaveType", 8),
        ("LeavePolicy", 8),
        ("AclRole", 4),
        ("UserAclRole", 2),
        ("IdentitySubject", i64::from(op.identity_effect == ResetIdentityEffect::Host)),
    ];
    if user.try_get::<Option<&str>, _>("siteId")?.is_none()
        || user.try_get::<Option<&str>, _>("workScheduleId")?.is_none()
        || counts["Holiday"] < 20
        || expected.iter().any(|&(key, value)| counts[key] != value)
        || counts.iter().any(|(&table, &count)| {
            count != 0
                && !matches!(table, "Holiday" | "DailyMessage" | "AuditEvent")
                && !expected.iter().any(|(s, _)| *s == table)
        })
    {
        return Err(fail("reset_baseline", "Les données initiales ne correspondent pas au modèle de référence."));
    }
    if op.status != ResetPhase::Completed {
        sqlx::query(r#"UPDATE public."EnvironmentResetRequest" SET status='completed',"completedAt"=now() WHERE id=$1 AND status='database_reset_uploads_pending'"#)
            .bind(id).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

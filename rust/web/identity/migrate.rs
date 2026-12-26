//! Préparation des comptes de l'hôte. Une transaction par utilisateur.
//! Les mêmes contrôles s'appliquent lors de la première connexion et en lot.
use super::*;

pub(in crate::web) struct Link {
    pub version: i32,
    created: bool,
}
pub(in crate::web) async fn attach(
    tx: &mut PgConnection,
    id: &str,
    org: &str,
    email: &str,
    proof: &str,
    batch: bool,
) -> Result<Option<Link>> {
    let added=sqlx::query(r#"INSERT INTO "IdentitySubject"(id,email,"passwordHash","passwordChangedAt","updatedAt") VALUES($1,$2,$3,now(),now()) ON CONFLICT(email) DO NOTHING"#)
        .bind(Uuid::new_v4().simple().to_string()).bind(email).bind(proof).execute(&mut *tx).await?.rows_affected();
    let Some((subject,version))=sqlx::query_as::<_,(String,i32)>(r#"SELECT id,version FROM "IdentitySubject" s WHERE email=$1 AND "passwordHash"=$2 AND status='ACTIVE' AND NOT EXISTS (SELECT FROM "User" WHERE "identitySubjectId"=s.id) FOR UPDATE"#)
        .bind(email).bind(proof).fetch_optional(&mut *tx).await? else{return Ok(None)};
    let updated=sqlx::query(r#"UPDATE "User" SET "identitySubjectId"=$1,"identitySource"='shared',"updatedAt"=now() WHERE id=$2 AND "organizationId"=$3 AND "identitySource"='local' AND "identitySubjectId" IS NULL AND status='ACTIVE' AND "deletedAt" IS NULL AND "passwordHash"=$4"#)
        .bind(subject).bind(id).bind(org).bind(proof).execute(&mut *tx).await?;
    if updated.rows_affected() != 1 {
        return Err(Problem::internal());
    }
    let action = if batch {
        "identity.subject_prepared"
    } else if added == 1 {
        "identity.subject_migrated"
    } else {
        "identity.subject_linked"
    };
    notify::audit(tx, org, (!batch).then_some(id), action, "user", id, json!({})).await?;
    Ok(Some(Link { version, created: added == 1 }))
}
enum Disposition {
    Create,
    Link,
    Skip,
    Conflict,
}
async fn one(tx: &mut PgConnection, id: &str, org: &str, dry: bool) -> Result<Disposition> {
    let Some((email,hash))=sqlx::query_as::<_,(String,String)>(r#"SELECT email,"passwordHash" FROM "User"
        WHERE id=$1 AND "organizationId"=$2 AND "identitySource"='local' AND "identitySubjectId" IS NULL AND status='ACTIVE'
        AND "deletedAt" IS NULL AND coalesce("passwordHash",'')<>'' FOR UPDATE"#)
        .bind(id).bind(org).fetch_optional(&mut *tx).await? else{return Ok(Disposition::Skip)};
    let email = normalize_login(&email);
    if dry {
        let ok=sqlx::query_scalar::<_,bool>(r#"SELECT status='ACTIVE' AND "passwordHash" IS NOT DISTINCT FROM $2 AND NOT EXISTS(SELECT FROM "User" WHERE "identitySubjectId"=s.id) FROM "IdentitySubject" s WHERE email=$1"#)
            .bind(email).bind(hash).fetch_optional(tx).await?;
        return Ok(match ok {
            None => Disposition::Create,
            Some(true) => Disposition::Link,
            Some(false) => Disposition::Conflict,
        });
    }
    Ok(match attach(tx, id, org, &email, &hash, true).await? {
        Some(link) if link.created => Disposition::Create,
        Some(_) => Disposition::Link,
        None => Disposition::Conflict,
    })
}
#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostReport {
    pub scanned: usize,
    pub migrated: usize,
    pub already_linked: usize,
    pub skipped: usize,
    pub conflicts: usize,
    pub failed: usize,
}
pub async fn migrate_identity_host(c: &Config, dry: bool) -> std::result::Result<HostReport, &'static str> {
    if c.authority != Authority::Host {
        return Err("Cette commande est réservée à l’hôte de l’autorité partagée.");
    }
    let mut report = HostReport::default();
    let mut cursor = None::<String>;
    loop {
        let rows = sqlx::query_as::<_, (String, String)>(
            r#"SELECT id,"organizationId" FROM "User"
          WHERE "identitySource"='local' AND "identitySubjectId" IS NULL AND status='ACTIVE' AND "deletedAt" IS NULL
          AND ($1::text IS NULL OR id>$1) ORDER BY id LIMIT 100"#,
        )
        .bind(&cursor)
        .fetch_all(&c.pool)
        .await
        .map_err(|_| "Lecture des comptes impossible.")?;
        if rows.is_empty() {
            return Ok(report);
        }
        for (id, org) in rows {
            report.scanned += 1;
            let result =
                store::serializable(&c.pool, &(&id, org, dry), |tx, (id, org, dry)| Box::pin(one(tx, id, org, *dry)))
                    .await;
            match result {
                Ok(Disposition::Create) => report.migrated += 1,
                Ok(Disposition::Link) => report.already_linked += 1,
                Ok(Disposition::Skip) => report.skipped += 1,
                Ok(Disposition::Conflict) => report.conflicts += 1,
                Err(_) => report.failed += 1,
            }
            cursor = Some(id);
        }
    }
}

//! Installation Linux avec ou sans assistant. Ne jamais emprunter les droits
//! de l'administrateur humain pour créer le compte de développement.
use super::*;
use chrono::Datelike;
pub(super) async fn first(c: &Config, args: &[String]) -> Result<Value> {
    use onboarding::FirstRunState::*;
    let result = match args {
        [flag] if flag == "--status" => {
            let mut tx = c.pool.begin().await?;
            match onboarding::get_first_run_state(&mut tx).await? {
                Absent => "absent",
                Pending => "pending",
                Closed => "closed",
            }
        }
        [flag, slug] if flag == "--organization" => {
            arm_installation(c, &env("TEMPO_FIRST_RUN_CODE_HASH"), &slug.trim().to_ascii_lowercase())
                .await
                .map_err(|_| invalid())?
                .as_str()
        }
        _ => return Err(invalid()),
    };
    println!("first-run: {result}");
    Ok(Value::Null)
}
struct Tenant {
    slug: String,
    first: String,
    last: String,
    email: String,
}
impl Tenant {
    fn parse(args: &[String], environment: &str) -> Result<Self> {
        let o = Options::parse(
            args,
            &["--environment", "--organization", "--admin-email", "--admin-first-name", "--admin-last-name"],
            &[],
        )?;
        let slug = o.require("--organization")?.trim().to_ascii_lowercase();
        let email = o.require("--admin-email")?.trim().to_ascii_lowercase();
        let name = |key| -> Result<String> {
            let value = o.require(key)?.trim();
            if !(1..=60).contains(&value.chars().count())
                || !value.chars().all(|c| matches!(c,'a'..='z'|'A'..='Z'|'À'..='Ö'|'Ø'..='ö'|'ø'..='ÿ'|'\''|' '|'-'))
                || !value.chars().any(char::is_alphabetic)
            {
                return Err(invalid());
            }
            Ok(value.into())
        };
        if o.require("--environment")? != environment
            || !crate::setup::is_setup_organization_slug(&slug)
            || !crate::setup::valid_email(&email)
            || email.contains('\'')
            || email == format!("tempo-bootstrap-actor@{slug}.invalid")
        {
            return Err(invalid());
        }
        Ok(Self { slug, email, first: name("--admin-first-name")?, last: name("--admin-last-name")? })
    }
    async fn initialize(
        &self,
        tx: &mut PgConnection,
        environment: &str,
        cred: &provision::Credential,
    ) -> Result<(String, bool, bool)> {
        let orgs = sqlx::query_scalar::<_, String>(
            r#"SELECT id FROM "Organization" WHERE slug=$1 OR name=$1 ORDER BY id FOR UPDATE"#,
        )
        .bind(&self.slug)
        .fetch_all(&mut *tx)
        .await?;
        let created = orgs.is_empty();
        let org = match orgs.as_slice() {
            [id] => id.clone(),
            [] => {
                let id = Uuid::new_v4().simple().to_string();
                sqlx::query(r#"INSERT INTO "Organization"(id,slug,name,locale,timezone,"schoolHolidaysZone",settings,"dailyMessagesEnabled","updatedAt")
                  VALUES($1,$2,$2,'fr-FR','Europe/Paris','B',$3,$4,now())"#).bind(&id).bind(&self.slug)
                  .bind(json!({"productName":"Tempo","signature":"Les congés, sans le tableur."})).bind(crate::tenant::DEFAULT_DAILY_MESSAGES_ENABLED)
                  .execute(&mut *tx).await?;
                onboarding::initialize_tenant_configuration(
                    tx,
                    &id,
                    Utc::now().with_timezone(&chrono_tz::Europe::Paris).year(),
                )
                .await?;
                id
            }
            _ => return Err(invalid()),
        };
        let existing=sqlx::query_scalar::<_,String>(r#"SELECT id FROM "User" WHERE "organizationId"=$1 AND role='ADMIN' AND status='ACTIVE'
          AND "deletedAt" IS NULL AND "passwordHash" IS NOT NULL AND "identitySource" NOT IN ('dev-local','bootstrap-actor') ORDER BY id LIMIT 1 FOR UPDATE"#)
          .bind(&org).fetch_optional(&mut *tx).await?;
        let new_admin = existing.is_none();
        let id = if let Some(id) = existing {
            id
        } else {
            let (site, schedule) = sqlx::query_as::<_, (Option<String>, Option<String>)>(
                r#"SELECT
              (SELECT id FROM "Site" WHERE "organizationId"=$1 ORDER BY id LIMIT 1),
              (SELECT id FROM "WorkSchedule" WHERE "organizationId"=$1 ORDER BY id LIMIT 1)"#,
            )
            .bind(&org)
            .fetch_one(&mut *tx)
            .await?;
            onboarding::ensure_roles(tx, &org, None, true).await?;
            let admin = provision::NewAccount {
                email: &self.email,
                first: &self.first,
                last: &self.last,
                site: site.as_deref(),
                schedule: schedule.as_deref(),
                roles: vec!["ADMIN".into()],
                ..Default::default()
            };
            admin.create(tx, &org, Authority::Local, cred).await?
        };
        notify::audit(
            tx,
            &org,
            Some(&id),
            "bootstrap.tenant_initialized",
            "organization",
            &org,
            json!({"environment":environment,"createdOrganization":created,"createdAdmin":new_admin}),
        )
        .await?;
        Ok((org, created, new_admin))
    }
    // Commettre séparément la suppression des privilèges laissés par l'ancien
    // installateur. Elle doit survivre même si la suite de l'installation échoue.
    async fn recover(tx: &mut PgConnection, org: &str) -> Result<()> {
        let stale = sqlx::query_scalar::<_, String>(
            r#"UPDATE "User" SET "isSuperAdmin"=false,status='DISABLED',"deletedAt"=now(),"updatedAt"=now()
           WHERE "organizationId"=$1 AND "identitySource"='bootstrap-actor' AND "isSuperAdmin" RETURNING id"#,
        )
        .bind(org)
        .fetch_all(&mut *tx)
        .await?;
        for id in stale {
            notify::audit(
                tx,
                org,
                None,
                "bootstrap.dev_actor_privilege_revoked",
                "user",
                &id,
                json!({"reason":"stale_actor_recovered","count":1}),
            )
            .await?;
        }
        Ok(())
    }
    async fn local(&self, tx: &mut PgConnection, c: &Config, org: &str, proof: Option<&str>) -> Result<bool> {
        if c.environment != "dev"
            || c.identity.is_host()
            || c.admin_login.len() < 2
            || !crate::people::is_login_handle(&c.admin_login)
            || !matches!(c.admin_org.as_str(),s if s==org||s==self.slug)
        {
            return Err(invalid());
        }
        if sqlx::query_scalar::<_, bool>(
            r#"SELECT EXISTS(SELECT FROM "User" WHERE "organizationId"=$1
           AND ("identitySource"='bootstrap-actor' OR email=$2) AND "isSuperAdmin")"#,
        )
        .bind(org)
        .bind(&self.email)
        .fetch_one(&mut *tx)
        .await?
        {
            return Err(invalid());
        }
        let old=sqlx::query_scalar::<_,bool>(r#"SELECT coalesce("organizationId"=$2 AND "identitySource"='dev-local'
            AND "identitySubjectId" IS NULL AND "isSuperAdmin" AND status='ACTIVE' AND role='ADMIN' AND "deletedAt" IS NULL
            AND "passwordHash" LIKE '$2%',false) FROM "User" WHERE email=$1 FOR UPDATE"#)
            .bind(&c.admin_login).bind(org).fetch_optional(&mut *tx).await?;
        if let Some(valid) = old {
            return if valid { Ok(false) } else { Err(invalid()) };
        }
        let proof = proof.ok_or_else(invalid)?;
        let email = format!("tempo-bootstrap-actor@{}.invalid", self.slug);
        let id = Uuid::new_v4().simple().to_string();
        let actor_id=sqlx::query_scalar::<_,String>(r#"INSERT INTO "User" AS u(id,"organizationId",email,"firstName","lastName","displayName",role,status,"isSuperAdmin","identitySource","updatedAt")
             VALUES($1,$2,$3,'Amorçage','Tempo','Acteur d’amorçage (usage technique)','ADMIN','ACTIVE',true,'bootstrap-actor',now())
             ON CONFLICT(email) DO UPDATE SET "isSuperAdmin"=true,status='ACTIVE',"deletedAt"=null,"updatedAt"=now()
             WHERE u."organizationId"=$2 AND u."identitySource"='bootstrap-actor' AND u."passwordHash" IS NULL AND u."identitySubjectId" IS NULL
             RETURNING id"#).bind(&id).bind(org).bind(&email).fetch_optional(&mut *tx).await?.ok_or_else(invalid)?;
        if id == actor_id {
            notify::audit(
                tx,
                org,
                Some(&id),
                "bootstrap.dev_actor_created",
                "user",
                &id,
                json!({"reason":"dev_local_admin_provisioning"}),
            )
            .await?;
        }
        let admin = actor(tx, org, &actor_id).await?;
        if !identity::admin::rotate(tx, c, &admin, proof).await? {
            return Err(invalid());
        }
        let n = sqlx::query(
            r#"UPDATE "User" SET "isSuperAdmin"=false,status='DISABLED',"deletedAt"=now(),"updatedAt"=now()
            WHERE "organizationId"=$1 AND "identitySource"='bootstrap-actor' AND id=$2 AND "deletedAt" IS NULL"#,
        )
        .bind(org)
        .bind(&actor_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if n != 1 {
            return Err(invalid());
        }
        notify::audit(
            tx,
            org,
            Some(&actor_id),
            "bootstrap.dev_actor_privilege_revoked",
            "user",
            &actor_id,
            json!({"reason":"dev_local_admin_provisioned"}),
        )
        .await?;
        Ok(true)
    }
}
pub(super) async fn run(c: &Config, args: &[String]) -> Result<Value> {
    let tenant = Tenant::parse(args, c.environment)?;
    let temporary = env("TEMPO_BOOTSTRAP_ADMIN_PASSWORD");
    if temporary.encode_utf16().count() < 12 || env("TEMPO_ENV") != c.environment {
        return Err(invalid());
    }
    let cred = provision::Credential { proof: identity::hash(temporary.clone()).await?, temporary };
    let (org, created, admin) = store::serializable(&c.pool, &(&tenant, c, &cred), |tx, (t, c, cred)| {
        Box::pin(t.initialize(tx, c.environment, cred))
    })
    .await?;
    let mut local = false;
    if c.environment == "dev" && !c.identity.is_host() {
        store::serializable(&c.pool, &org, |tx, org| Box::pin(Tenant::recover(tx, org))).await?;
        let proof = match c.identity.dev_proof_input() {
            Some(pw) => Some(identity::hash(pw).await?),
            None => None,
        };
        local = store::serializable(&c.pool, &(&tenant, c, &org, proof), |tx, (t, c, org, proof)| {
            Box::pin(t.local(tx, c, org, proof.as_deref()))
        })
        .await?;
    }
    Ok(json!({"createdOrganization":created,"createdAdmin":admin,"createdLocal":local}))
}

#[cfg(test)]
mod tests;
pub(super) async fn check(c: &Config) -> Result<Value> {
    if c.environment != "dev"
        || !c.secure
        || c.authority != Authority::Client
        || !c.identity.read_only_client()
        || c.admin_org.is_empty()
    {
        return Err(invalid());
    }
    let configured=sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "User" u JOIN "Organization" o ON o.id=u."organizationId"
        WHERE $1 IN(o.slug,o.id) AND u.email=$2 AND u."identitySource"='dev-local' AND u."identitySubjectId" IS NULL AND u."isSuperAdmin"
        AND u.status='ACTIVE' AND u.role='ADMIN' AND u."deletedAt" IS NULL AND u."passwordHash" LIKE '$2%')"#)
        .bind(&c.admin_org).bind(&c.admin_login).fetch_one(&c.pool).await?;
    if !configured || !c.client()?.probe_absence().await? {
        return Err(invalid());
    }
    Ok(json!({"ok":true}))
}

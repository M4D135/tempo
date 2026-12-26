use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Datelike;
use std::{fs::OpenOptions, io::Write, os::unix::fs::OpenOptionsExt, path::Path};

struct Founder {
    name: String,
    first: String,
    last: String,
    email: String,
}
impl Founder {
    fn load() -> Result<Self> {
        let value = |k, default: &str| {
            let v = env(k);
            if v.is_empty() { default.to_owned() } else { v }
        };
        let email = value("TEMPO_ADMIN_EMAIL", "admin@estrasse.fr").to_lowercase();
        if value("TEMPO_PLATFORM_ADMIN_EMAIL", &email).to_lowercase() != email {
            return Err(invalid());
        }
        Ok(Self {
            name: value("TEMPO_ORG_NAME", "Estrasse"),
            first: value("TEMPO_ADMIN_FIRSTNAME", "Admin"),
            last: value("TEMPO_ADMIN_LASTNAME", "Tempo"),
            email,
        })
    }
    async fn initialize(&self, tx: &mut PgConnection, credentials: &provision::Credential) -> Result<()> {
        sqlx::query("SET LOCAL lock_timeout='1s'").execute(&mut *tx).await?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('tempo:initial-production'))").execute(&mut *tx).await?;
        checks::empty(tx).await?;
        let org = Uuid::new_v4().simple().to_string();
        let lower = self.name.to_lowercase();
        let slug = regex::Regex::new("[^a-z0-9]+").map_err(|_| invalid())?.replace_all(&lower, "-");
        sqlx::query(
            r#"INSERT INTO "Organization"(id,slug,name,"dailyMessagesEnabled","updatedAt") VALUES($1,$2,$3,$4,now())"#,
        )
        .bind(&org)
        .bind(slug.as_ref())
        .bind(&self.name)
        .bind(crate::tenant::DEFAULT_DAILY_MESSAGES_ENABLED)
        .execute(&mut *tx)
        .await?;
        onboarding::initialize_tenant_configuration(
            tx,
            &org,
            Utc::now().with_timezone(&chrono_tz::Europe::Paris).year(),
        )
        .await?;
        let user = provision::NewAccount {
            email: &self.email,
            first: &self.first,
            last: &self.last,
            roles: vec!["ADMIN".into()],
            ..Default::default()
        };
        let id = user.create(tx, &org, Authority::Local, credentials).await?;
        sqlx::query(r#"UPDATE "User" SET "isSuperAdmin"=true WHERE id=$1 AND "organizationId"=$2"#)
            .bind(&id)
            .bind(&org)
            .execute(&mut *tx)
            .await?;
        onboarding::initialize_roles(tx, &org, Some(&id)).await?;
        notify::audit(
            tx,
            &org,
            Some(&id),
            "organization.initialized",
            "organization",
            &org,
            json!({"source":"explicit-production-bootstrap"}),
        )
        .await?;
        Ok(())
    }
}
pub(super) async fn run(c: &Config, args: &[String]) -> Result<Value> {
    if c.environment != "prod" || args != ["--initialize-empty-production"] {
        return Err(invalid());
    }
    let path = env("TEMPO_BOOTSTRAP_CREDENTIALS_FILE");
    let path = Path::new(&path);
    if !path.is_absolute() {
        return Err(invalid());
    }
    let founder = Founder::load()?;
    let temporary = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 12]>());
    let credentials = provision::Credential { proof: identity::hash(temporary.clone()).await?, temporary };
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE").execute(&mut *tx).await?;
    founder.initialize(&mut tx, &credentials).await?;
    let mut f = OpenOptions::new().create_new(true).write(true).mode(0o600).open(path).map_err(|_| invalid())?;
    if writeln!(f, "{}", json!({"email":founder.email,"password":credentials.temporary}))
        .and_then(|_| f.sync_all())
        .is_err()
    {
        let _ = std::fs::remove_file(path);
        return Err(invalid());
    }
    // Une coupure après COMMIT rend son résultat incertain. Conserver alors
    // le fichier privé nécessaire à la première connexion.
    tx.commit().await.map_err(|_| Problem::rule(StatusCode::CONFLICT, "bootstrap_uncertain", "État à vérifier."))?;
    Ok(json!({"initialized":true}))
}
#[cfg(test)]
#[tokio::test]
#[ignore = "Base vide de test locale"]
async fn single_founder_and_no_second_bootstrap() {
    let c = Config::load().expect("test");
    let target = c.reset.target.as_ref().expect("test");
    assert!(target.host == "127.0.0.1" && target.database_name.ends_with("_test") && c.environment == "dev");
    let mut tx = c.pool.begin().await.unwrap();
    let founder = Founder {
        name: "Exemple".into(),
        first: "Jean".into(),
        last: "Dupont".into(),
        email: "bootstrap@example.invalid".into(),
    };
    let password = Uuid::new_v4().to_string();
    let proof = bcrypt::hash(&password, 4).unwrap();
    let cred = provision::Credential { temporary: password, proof };
    assert!(founder.initialize(&mut tx, &cred).await.is_ok());
    assert!(founder.initialize(&mut tx, &cred).await.is_err());
    let n =
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "User" WHERE "isSuperAdmin" AND "mustChangePassword""#)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(n, 1);
    tx.rollback().await.unwrap();
}

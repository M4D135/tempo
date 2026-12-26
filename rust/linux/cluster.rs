//! Préparation du cluster privé du pack Linux. Seul le processus éphémère
//! d'initialisation reçoit les identifiants PostgreSQL d'amorçage.
use super::*;
use sqlx::{Connection, PgConnection, postgres::PgConnectOptions};
const DB: &str = "Initialisation PostgreSQL incomplète. Vérifiez le cluster et les rôles.";
const STAGES: [&str; 3] = ["prod", "dev", "staging"];
#[derive(Copy, Clone, PartialEq, Eq)]
enum Profile {
    Standard,
    Disposable,
    Harness,
}
impl Profile {
    fn parse(args: &[String], suffix: &str) -> Result<Self> {
        match (args, suffix) {
            ([], "") => Ok(Self::Standard),
            ([], "_test") => Ok(Self::Disposable),
            ([v], "" | "_test") if v == "--test-only" => Ok(Self::Harness),
            _ => Err(INVALID),
        }
    }
    fn database(self, stage: &str) -> String {
        let suffix = if self == Self::Standard { "" } else { "_test" };
        format!("tempo_{stage}{suffix}")
    }
    fn role(self, part: &str) -> String {
        if self == Self::Harness {
            if STAGES.contains(&part) { "tempo_app_test".to_owned() } else { format!("tempo_{part}_test") }
        } else {
            format!("tempo_{part}")
        }
    }
    fn secrets(self, get: impl Fn(&str) -> String) -> Result<Vec<(String, String)>> {
        let mut names = vec!["operator", "bootstrap"];
        if self == Self::Harness {
            names.push("app")
        } else {
            names.extend(STAGES)
        }
        let mut roles = Vec::new();
        for part in names {
            let value = get(&format!("TEMPO_{}_PASSWORD", part.to_ascii_uppercase()));
            if value.is_empty()
                || value.chars().any(|c| c.is_control() || matches!(c, '\'' | '\\'))
                || roles.iter().any(|(_, v)| v == &value)
            {
                return Err(INVALID);
            }
            roles.push((self.role(part), value));
        }
        Ok(roles)
    }
    async fn prepare(
        self,
        db: &mut PgConnection,
        roles: &[(String, String)],
        locale: &str,
    ) -> std::result::Result<(), sqlx::Error> {
        let mut tx = db.begin().await?;
        sqlx::query("SET LOCAL password_encryption='scram-sha-256'").execute(&mut *tx).await?;
        let bootstrap = self.role("bootstrap");
        let operator = self.role("operator");
        for (role, value) in roles {
            // Les valeurs transitent exclusivement en paramètres liés. Le
            // message d'erreur SQL éventuel n'est jamais propagé au terminal.
            sqlx::query("SELECT set_config('tempo.init_role',$1,true),set_config('tempo.init_value',$2,true)")
                .bind(role)
                .bind(value)
                .execute(&mut *tx)
                .await?;
            sqlx::raw_sql(r#"DO $block$
                DECLARE r text := current_setting('tempo.init_role');
                BEGIN
                    IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname=r) THEN
                        EXECUTE format('CREATE ROLE %I',r);
                    END IF;
                    IF EXISTS(SELECT FROM pg_auth_members m JOIN pg_roles u ON m.member=u.oid WHERE u.rolname=r) THEN
                        RAISE EXCEPTION 'Droits de rôle incompatibles';
                    END IF;
                    EXECUTE format('ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS NOCREATEDB PASSWORD %L',r,current_setting('tempo.init_value'));
                END $block$;"#).execute(&mut *tx).await?;
        }
        sqlx::query(&format!("ALTER ROLE {bootstrap} CREATEDB")).execute(&mut *tx).await?;
        tx.commit().await?;
        for stage in STAGES {
            let name = self.database(stage);
            let owner = sqlx::query_scalar::<_, String>(
                "SELECT pg_get_userbyid(datdba)::text FROM pg_database WHERE datname=$1",
            )
            .bind(&name)
            .fetch_optional(&mut *db)
            .await?;
            match owner {
                None => {
                    let sql = format!(
                        "CREATE DATABASE {name} OWNER {operator} ENCODING 'UTF8' LC_COLLATE '{locale}' LC_CTYPE '{locale}' TEMPLATE template0"
                    );
                    sqlx::query(&sql).execute(&mut *db).await?;
                }
                Some(v) if v == operator => (),
                _ => return Err(sqlx::Error::Protocol("propriétaire".into())),
            }
            let role = self.role(stage);
            let mut acl = format!(
                "REVOKE ALL ON DATABASE {name} FROM PUBLIC; REVOKE ALL ON DATABASE {name} FROM {bootstrap}; GRANT CONNECT ON DATABASE {name} TO {operator};"
            );
            for other in STAGES {
                acl += &format!("REVOKE ALL ON DATABASE {name} FROM {};", self.role(other));
            }
            acl += &format!("GRANT CONNECT, TEMPORARY ON DATABASE {name} TO {role};");
            sqlx::raw_sql(&acl).execute(&mut *db).await?;
        }
        sqlx::raw_sql("REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;REVOKE CREATE ON SCHEMA public FROM PUBLIC;")
            .execute(&mut *db)
            .await?;
        Ok(())
    }
}
pub async fn init_cluster(args: &[String]) -> Result<()> {
    let get = |key: &str| std::env::var(key).unwrap_or_default();
    let mode = Profile::parse(args, &get("TEMPO_DATABASE_SUFFIX"))?;
    let roles = mode.secrets(get)?;
    let secret = get("POSTGRES_PASSWORD");
    if secret.is_empty() || roles.iter().any(|(_, s)| s == &secret) {
        return Err(INVALID);
    }
    let host = if mode == Profile::Standard { "postgres" } else { "127.0.0.1" };
    let options = PgConnectOptions::new_without_pgpass()
        .host(host)
        .port(5432)
        .username("postgres")
        .database("postgres")
        .password(&secret);
    let mut db = PgConnection::connect_with(&options).await.map_err(|_| DB)?;
    sqlx::query("SELECT pg_advisory_lock(hashtext('tempo:linux-cluster'))").execute(&mut db).await.map_err(|_| DB)?;
    mode.prepare(&mut db, &roles, "C.UTF-8").await.map_err(|_| DB)?;
    db.close().await.map_err(|_| DB)
}
pub async fn migrate_cluster(args: &[String]) -> Result<()> {
    let get = |key: &str| std::env::var(key).unwrap_or_default();
    let (stage, opts) = args.split_first().ok_or(INVALID)?;
    if !STAGES.contains(&stage.as_str()) {
        return Err(INVALID);
    }
    let mode = Profile::parse(opts, &get("TEMPO_DATABASE_SUFFIX"))?;
    let pw = get("TEMPO_OPERATOR_PASSWORD");
    if pw.is_empty() {
        return Err(INVALID);
    }
    let host = if mode == Profile::Standard { "postgres" } else { "127.0.0.1" };
    let options = PgConnectOptions::new_without_pgpass()
        .host(host)
        .port(5432)
        .username(&mode.role("operator"))
        .database(&mode.database(stage))
        .password(&pw);
    let mut db = PgConnection::connect_with(&options).await.map_err(|_| DB)?;
    let count =
        crate::services::migrate_linux(&mut db, &mode.database(stage), &mode.role("operator"), &mode.role(stage))
            .await?;
    db.close().await.map_err(|_| DB)?;
    println!("{count} migration(s) appliquée(s).");
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_roles_and_scope() {
        assert_eq!(Profile::parse(&[], "").unwrap().database("dev"), "tempo_dev");
        assert_eq!(Profile::parse(&[], "_test").unwrap().database("prod"), "tempo_prod_test");
        assert!(Profile::parse(&[], "_other").is_err());
        let p = Profile::parse(&["--test-only".into()], "").unwrap();
        assert_eq!(p.role("dev"), "tempo_app_test");
        assert_eq!(p.role("operator"), "tempo_operator_test");
        assert!(p.secrets(|_| String::new()).is_err());
        assert!(p.secrets(|_| "same".into()).is_err());
    }
    #[tokio::test]
    #[ignore = "Cluster PostgreSQL jetable dédié"]
    async fn database_boundaries() {
        let url = std::env::var("DATABASE_URL").unwrap();
        let db = crate::tenant::reset_url_target(&url, "dev").unwrap_or_else(|_| panic!("cible"));
        assert!(db.host == "127.0.0.1" && db.database_name == "tempo_rust_test");
        let mut admin = PgConnection::connect(&url).await.unwrap_or_else(|_| panic!("connexion de test"));
        let isolated=sqlx::query_scalar::<_,bool>(r#"SELECT current_database()='tempo_rust_test' AND current_user='tempo' AND host(inet_server_addr())='127.0.0.1'
          AND NOT EXISTS(SELECT FROM pg_database WHERE datname NOT IN ('tempo_rust_test','template0','template1','postgres'))
          AND NOT EXISTS(SELECT FROM pg_roles WHERE rolname LIKE 'tempo_%' AND rolname<>'tempo')"#)
          .fetch_one(&mut admin).await.unwrap();
        assert!(isolated);
        let mode = Profile::Disposable;
        let roles = mode.secrets(|_| Uuid::new_v4().simple().to_string()).unwrap();
        for _ in 0..2 {
            assert!(mode.prepare(&mut admin, &roles, "C").await.is_ok(), "Préparation");
        }
        let base = url.parse::<PgConnectOptions>().unwrap_or_else(|_| panic!("url"));
        let secret = |part: &str| roles.iter().find(|(k, _)| *k == mode.role(part)).unwrap().1.as_str();
        for stage in STAGES {
            let name = mode.database(stage);
            let runtime = mode.role(stage);
            let operator = mode.role("operator");
            for part in ["dev", "staging", "prod", "bootstrap", "operator"] {
                let allowed = sqlx::query_scalar::<_, bool>("SELECT has_database_privilege($1,$2,'CONNECT')")
                    .bind(mode.role(part))
                    .bind(&name)
                    .fetch_one(&mut admin)
                    .await
                    .unwrap();
                assert_eq!(allowed, part == "operator" || part == stage);
            }
            if stage != "dev" {
                continue;
            }
            let opts = base.clone().database(&name);
            for count in [73, 0] {
                let mut op = PgConnection::connect_with(&opts.clone().username(&operator).password(secret("operator")))
                    .await
                    .unwrap_or_else(|_| panic!("opérateur"));
                let n = crate::services::migrate_linux(&mut op, &name, &operator, &runtime).await.unwrap();
                assert_eq!(n, count);
                op.close().await.unwrap();
            }
            let mut app = PgConnection::connect_with(&opts.username(&runtime).password(secret(stage)))
                .await
                .unwrap_or_else(|_| panic!("runtime"));
            let ok=sqlx::query_scalar::<_,bool>(r#"SELECT NOT has_schema_privilege('public','CREATE') AND has_table_privilege('"User"','INSERT') AND NOT has_table_privilege('_prisma_migrations','UPDATE')"#).fetch_one(&mut app).await.unwrap();
            assert!(ok);
            assert!(crate::services::migrate_linux(&mut app, &name, &operator, &runtime).await.is_err());
        }
    }
}

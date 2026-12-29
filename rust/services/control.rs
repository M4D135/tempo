//! Contrôle de la cible logique puis du rôle réel sur la connexion de migration.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use sqlx::{Connection, PgConnection};
use std::{fs, os::unix::fs::OpenOptionsExt, path::Path};
use uuid::Uuid;

const ROLE: &str = "Rôle PostgreSQL ou privilèges incompatibles.";
const DB: &str = "Connexion PostgreSQL indisponible.";
const TARGET: &str = "Cible ou paramètres PostgreSQL refusés.";
const GRANTS: &str = include_str!("../../deploy/linux/sql/runtime-grants.sql");
pub(crate) async fn migrate_linux(
    conn: &mut PgConnection,
    database: &str,
    operator: &str,
    runtime: &str,
) -> Result<usize> {
    if ![database, operator, runtime]
        .into_iter()
        .all(|v| v.starts_with("tempo_") && v.bytes().all(|c| c.is_ascii_lowercase() || c == b'_'))
    {
        return Err(TARGET);
    }
    let t = Target { database: database.into(), base: runtime.into(), operator: operator.into(), migration: true };
    t.privileges(conn).await?;
    t.apply(conn).await
}
struct Target {
    database: String,
    base: String,
    operator: String,
    migration: bool,
}
impl Target {
    fn new(raw: &str, stage: &str, migration: bool) -> Result<Self> {
        let stage = environment(stage)?;
        let base = format!("tempo_{stage}");
        let operator = format!("tempo_operator_{stage}");
        let url = Url::parse(raw).map_err(|_| TARGET)?;
        let mut keys = std::collections::BTreeSet::new();
        if !matches!(url.scheme(), "postgresql" | "postgres")
            || url.host().is_none()
            || url.fragment().is_some()
            || url.path() != format!("/{base}")
            || url.username() != if migration { &operator } else { &base }
            || url.query_pairs().any(|(k, v)| {
                !keys.insert(k.clone().into_owned())
                    || match k.as_ref() {
                        "sslmode" | "sslrootcert" | "sslcert" | "sslaccept" | "connect_timeout"
                        | "connection_limit" | "pool_timeout" | "socket_timeout" => false,
                        "host" => {
                            url.host_str() != Some("localhost")
                                || !Path::new(v.as_ref()).is_absolute()
                                || v.chars().any(char::is_control)
                        }
                        _ => true,
                    }
            })
        {
            return Err(TARGET);
        }
        Ok(Self { database: base.clone(), base, operator, migration })
    }
    async fn privileges(&self, conn: &mut PgConnection) -> Result<()> {
        let user = if self.migration { &self.operator } else { &self.base };
        let allowed: bool = sqlx::query_scalar(
            r#"SELECT current_database()=$1 AND current_user=$2
          AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
          AND has_database_privilege(current_database(),'CREATE')=$3
          AND has_schema_privilege('public','CREATE')=$3 AND pg_has_role(current_user,d.datdba,'MEMBER')=$3
          FROM pg_roles CROSS JOIN pg_database d WHERE rolname=current_user AND d.datname=current_database()"#,
        )
        .bind(&self.database)
        .bind(user)
        .bind(self.migration)
        .fetch_one(&mut *conn)
        .await
        .map_err(|_| ROLE)?;
        if !allowed {
            return Err(ROLE);
        }
        if self.migration {
            let safe:bool=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM pg_roles WHERE rolname=$1 AND rolcanlogin AND NOT
                (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR pg_has_role(oid,current_user,'MEMBER')))"#)
                .bind(&self.base).fetch_one(conn).await.map_err(|_|ROLE)?;
            if !safe {
                return Err(ROLE);
            }
        }
        Ok(())
    }
    async fn apply(&self, conn: &mut PgConnection) -> Result<usize> {
        let count = crate::migrations::apply_locked(conn).await?;
        let mut tx = conn.begin().await.map_err(|_| ROLE)?;
        sqlx::raw_sql(&self.grants()).execute(&mut *tx).await.map_err(|_| ROLE)?;
        tx.commit().await.map_err(|_| ROLE)?;
        Ok(count)
    }
    fn grants(&self) -> String {
        let mut sql = GRANTS
            .lines()
            .filter(|s| !s.trim_start().starts_with("--") && !s.starts_with("\\set "))
            .collect::<Vec<_>>()
            .join("\n");
        sql.push_str("\nREVOKE ALL ON TABLE public._prisma_migrations FROM :\"runtime_role\";");
        sql.replace(":\"operator_role\"", &self.operator).replace(":\"runtime_role\"", &self.base)
    }
}
fn app(get: impl Fn(&str) -> String) -> Result<()> {
    let base = get("APP_BASE_URL");
    let e = "Origine HTTPS incorrecte.";
    let url = Url::parse(&base).map_err(|_| e)?;
    if url.scheme() != "https"
        || url.origin().ascii_serialization() != base
        || url.host_str().is_none_or(|h| h.ends_with(".invalid"))
    {
        return Err(e);
    }
    let mut keys = std::collections::BTreeSet::new();
    for var in ["SSO_SECRET_KEY", "MAIL_ACTION_SECRET", "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY"] {
        let k = get(var);
        if k.is_empty() && var == "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY" {
            continue;
        }
        if !STANDARD.decode(&k).is_ok_and(|bytes| bytes.len() == 32 && STANDARD.encode(bytes) == k) || !keys.insert(k) {
            return Err("Les clés de service doivent être distinctes et encoder 32 octets en base64.");
        }
    }
    Ok(())
}
fn uploads(root: &Path) -> Result<()> {
    let e = "Volume des téléversements inaccessible.";
    if !root.is_absolute() || root.is_symlink() || !root.is_dir() {
        return Err(e);
    }
    let probe = root.join(format!(".tempo-{}", Uuid::new_v4().simple()));
    fs::OpenOptions::new().create_new(true).write(true).mode(0o600).open(&probe).map_err(|_| e)?;
    fs::remove_file(probe).map_err(|_| e)
}
fn temporary(error: &sqlx::Error) -> bool {
    match error {
        sqlx::Error::Io(e) => matches!(
            e.kind(),
            std::io::ErrorKind::ConnectionRefused
                | std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::TimedOut
                | std::io::ErrorKind::UnexpectedEof
        ),
        // PostgreSQL répond déjà, mais n'accepte pas encore les connexions.
        sqlx::Error::Database(e) => e.code().as_deref() == Some("57P03"),
        _ => false,
    }
}
async fn connect(raw: &str, startup: bool) -> Result<PgConnection> {
    let tries = if startup { 8 } else { 1 };
    for n in 1..=tries {
        match tokio::time::timeout(Duration::from_secs(10), PgConnection::connect(raw)).await {
            Ok(Ok(connection)) => return Ok(connection),
            Ok(Err(e)) if !temporary(&e) => return Err(DB),
            _ if n == tries => return Err(DB),
            _ => tokio::time::sleep(Duration::from_secs(3)).await,
        }
    }
    Err(DB)
}
pub(super) async fn check(mode: &str) -> Result<()> {
    verify(mode, false).await
}
// Seuls les deux services permanents peuvent attendre la mise en route de PostgreSQL.
// Une commande ponctuelle, une migration ou une erreur de droits ne se rejoue jamais.
pub(super) async fn startup(mode: &str) -> Result<()> {
    if !matches!(mode, "web" | "taches") {
        return Err("Mode inconnu.");
    }
    verify(mode, true).await
}
async fn verify(mode: &str, startup: bool) -> Result<()> {
    let stage = env("TEMPO_ENV");
    let migration = mode == "migration";
    let raw = env(if migration { "TEMPO_OPERATOR_URL" } else { "DATABASE_URL" });
    let t = Target::new(&raw, &stage, migration)?;
    match mode {
        "web" | "taches" => {
            app(env)?;
            if mode == "web" {
                uploads(Path::new(&env("UPLOADS_DIR")))?
            } else if stage != "prod" {
                return Err("Tâches réservées à la production.");
            }
        }
        "initialisation" => {
            if !crate::setup::is_setup_code_hash(&env("TEMPO_FIRST_RUN_CODE_HASH")) {
                return Err("Empreinte de première installation invalide.");
            }
        }
        "migration" => (),
        _ => return Err("Mode inconnu."),
    }
    let mut conn = connect(&raw, startup).await?;
    t.privileges(&mut conn).await?;
    if migration {
        t.apply(&mut conn).await?;
    } else {
        let ready =
            sqlx::query_scalar::<_, bool>(r#"SELECT "completedAt" IS NOT NULL FROM public."FirstRunSetup" LIMIT 1"#)
                .fetch_optional(&mut conn)
                .await
                .map_err(|_| "Schéma ou droits applicatifs incorrects.")?
                .unwrap_or(false);
        if mode == "taches" && !ready {
            return Err("Première installation inachevée.");
        }
    }
    conn.close().await.map_err(|_| DB)?;
    println!("Tempo | {mode} | {} | OK", t.base);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_transient_connections_may_be_retried() {
        use std::io::ErrorKind;
        for kind in [ErrorKind::ConnectionRefused, ErrorKind::TimedOut, ErrorKind::UnexpectedEof] {
            assert!(temporary(&sqlx::Error::Io(kind.into())));
        }
        assert!(!temporary(&sqlx::Error::Io(ErrorKind::PermissionDenied.into())));
        assert!(!temporary(&sqlx::Error::Protocol(String::new())));
    }
    #[tokio::test]
    async fn one_shot_commands_are_never_startup_probes() {
        for mode in ["migration", "initialisation", "task"] {
            assert_eq!(startup(mode).await, Err("Mode inconnu."));
        }
    }
    #[test]
    fn database_and_role_are_not_interchangeable() {
        for stage in ["dev", "staging", "prod"] {
            let a = format!("postgresql://tempo_{stage}@db/tempo_{stage}");
            let op = format!("postgresql://tempo_operator_{stage}@db/tempo_{stage}");
            assert!(Target::new(&a, stage, false).is_ok());
            assert!(Target::new(&a, stage, true).is_err());
            assert!(Target::new(&op, stage, false).is_err());
            let g = Target::new(&op, stage, true).ok().unwrap().grants();
            assert!(g.contains("REVOKE ALL ON TABLE public._prisma_migrations"));
            assert!(!g.contains("\\set") && !g.contains(":\""));
            for bad in
                ["?dbname=x", "?host=/tmp", "?username=z", "#ignore", "?port=1234", "?sslmode=prefer&sslmode=require"]
            {
                assert!(Target::new(&(a.clone() + bad), stage, false).is_err())
            }
        }
        assert!(Target::new("postgres://tempo_dev@localhost/tempo_dev?host=%2Frun%2Fpostgresql", "dev", false).is_ok());
    }
    #[test]
    fn app_requires_canonical_distinct_material_and_a_public_origin() {
        let input = |origin: &str, a: u8, b: u8| {
            app(|k| match k {
                "APP_BASE_URL" => origin.into(),
                "SSO_SECRET_KEY" => STANDARD.encode([a; 32]),
                "MAIL_ACTION_SECRET" => STANDARD.encode([b; 32]),
                _ => String::new(),
            })
        };
        assert!(input("https://tempo.example.test", 0, 1).is_ok());
        assert!(input("https://tempo.example.test", 1, 1).is_err());
        for url in [
            "https://tempo.invalid",
            "http://tempo.example.test",
            "https://tempo.example.test/x",
            "https://a@tempo.example.test",
        ] {
            assert!(input(url, 0, 1).is_err())
        }
    }

    #[tokio::test]
    #[ignore = "Base locale jetable avec propriétaire de test"]
    async fn rollback_runtime_grants_and_confirm_role_boundary() {
        let raw = env("DATABASE_URL");
        let u = Url::parse(&raw).expect("base de test");
        assert_eq!(u.host_str(), Some("127.0.0.1"));
        assert!(u.path().ends_with("_test") && u.query().is_none());
        let mut conn = PgConnection::connect(&raw).await.unwrap_or_else(|_| panic!("connexion locale"));
        let mut tx = conn.begin().await.unwrap();
        let db = sqlx::query_scalar::<_, String>("SELECT current_database()").fetch_one(&mut *tx).await.unwrap();
        assert_eq!(db, u.path().trim_start_matches('/'));
        assert!(db.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'));
        let operator = format!("operator_{}", Uuid::new_v4().simple());
        let user = format!("runtime_{}", Uuid::new_v4().simple());
        let t = Target { database: db.clone(), base: user.clone(), operator: operator.clone(), migration: true };
        assert!(t.privileges(&mut tx).await.is_err());
        let setup = format!("CREATE ROLE {operator} NOLOGIN; CREATE ROLE {user} NOLOGIN;");
        sqlx::raw_sql(&setup).execute(&mut *tx).await.unwrap();
        sqlx::raw_sql(&t.grants()).execute(&mut *tx).await.unwrap();
        let sql = format!("SET LOCAL ROLE {user}");
        sqlx::query(&sql).execute(&mut *tx).await.unwrap();
        let checks: (bool, bool, bool, bool) = sqlx::query_as(
            r#"SELECT has_table_privilege('public._prisma_migrations','SELECT'),
            has_table_privilege('public."FirstRunSetup"','UPDATE'),has_schema_privilege('public','CREATE'),
            has_table_privilege('public."User"','SELECT')"#,
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert_eq!(checks, (false, true, false, true));
        tx.rollback().await.unwrap();
        let n: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_roles WHERE rolname IN ($1,$2)")
            .bind(operator)
            .bind(user)
            .fetch_one(&mut conn)
            .await
            .unwrap();
        assert_eq!(n, 0);
    }
}

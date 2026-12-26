//! Bases jetables isolées par projet, invocation et serveur PostgreSQL.
//! La réservation de fichier et le commentaire PostgreSQL sont tous deux
//! nécessaires pour retirer la base. Le nom seul ne donne aucun droit.
use super::{dev_identity::private, *};
use sqlx::{Connection, postgres::PgConnectOptions};
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::PathBuf,
};
const PROJECTS: [&str; 5] = ["desktop", "mobile", "firefox", "webkit", "webkit-mobile"];
#[derive(serde::Serialize, PartialEq, Eq)]
struct Server {
    host: String,
    port: String,
    user: String,
}
struct Db {
    server: Server,
    options: PgConnectOptions,
    name: String,
}
impl Db {
    fn parse(raw: &str) -> Result<Self> {
        let mut url = Url::parse(raw).map_err(|_| invalid())?;
        let host = url.host_str().ok_or_else(invalid)?.trim_matches(['[', ']']).to_owned();
        if !matches!(url.scheme(), "postgres" | "postgresql")
            || !matches!(host.as_str(), "127.0.0.1" | "::1" | "localhost")
            || url.fragment().is_some()
            || url.query_pairs().any(|(k, v)| {
                !(k == "schema" && v == "public"
                    || k == "sslmode" && matches!(v.as_ref(), "disable" | "prefer" | "require"))
            })
        {
            return Err(invalid());
        }
        let name = percent_encoding::percent_decode_str(url.path().strip_prefix('/').ok_or_else(invalid)?)
            .decode_utf8()
            .map_err(|_| invalid())?
            .into_owned();
        if !safe(&name) {
            return Err(invalid());
        }
        let user =
            percent_encoding::percent_decode_str(url.username()).decode_utf8().map_err(|_| invalid())?.into_owned();
        if user.is_empty() || user.chars().any(char::is_control) {
            return Err(invalid());
        }
        let port = url.port().unwrap_or(5432);
        if port == 0 {
            return Err(invalid());
        }
        url.set_query(None);
        let options = url
            .as_str()
            .parse::<PgConnectOptions>()
            .map_err(|_| invalid())?
            .database("postgres")
            .port(port)
            .host(if host == "localhost" { "127.0.0.1" } else { &host });
        Ok(Self { server: Server { host, port: port.to_string(), user }, options, name })
    }
    async fn connect(&self) -> Result<PgConnection> {
        let mut tx = PgConnection::connect_with(&self.options).await?;
        let verified:bool=sqlx::query_scalar("SELECT host(inet_server_addr()) IN ('127.0.0.1','::1') AND inet_server_port()::text=$1 AND current_user::text=$2 AND current_database()='postgres'")
            .bind(&self.server.port).bind(&self.server.user).fetch_one(&mut tx).await?;
        if !verified {
            return Err(invalid());
        }
        Ok(tx)
    }
}
fn safe(s: &str) -> bool {
    s.len() > 5
        && s.len() <= 63
        && s.ends_with("_test")
        && s.bytes().all(|n| n.is_ascii_alphanumeric() || matches!(n, b'_' | b'-'))
}
struct Run {
    invocation: String,
    run: String,
    root: PathBuf,
}
impl Run {
    fn new(invocation: &str, run: &str, root: PathBuf) -> Result<Self> {
        let invocation = invocation.trim().to_ascii_lowercase();
        let run = run.trim().to_ascii_lowercase();
        if invocation.len() != 32
            || !invocation.bytes().all(|b| b.is_ascii_hexdigit())
            || !(6..=24).contains(&run.len())
            || !run.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            return Err(invalid());
        }
        Ok(Self { invocation, run, root })
    }
    fn check(&self) -> Result<()> {
        fs::DirBuilder::new().recursive(true).mode(0o700).create(&self.root).map_err(|_| invalid())?;
        let meta = fs::symlink_metadata(&self.root).map_err(|_| invalid())?;
        if !meta.is_dir() || meta.uid() != rustix::process::getuid().as_raw() || meta.mode() & 0o022 != 0 {
            return Err(invalid());
        }
        Ok(())
    }
    fn target(&self, base: &Db, project: &str) -> Result<Lease> {
        if !PROJECTS.contains(&project) {
            return Err(invalid());
        }
        let stem = base.name.strip_suffix("_test").ok_or_else(invalid)?;
        let name = format!("{stem}_{}_{project}_test", self.run);
        if !safe(&name) {
            return Err(invalid());
        }
        let file = |ext: &str| {
            self.root
                .join(format!("{}.{project}.{ext}", self.invocation))
                .to_str()
                .map(str::to_owned)
                .ok_or_else(invalid)
        };
        let proof = json!({"version":2,"invocationId":self.invocation,"projectName":project,"server":base.server});
        let mut receipt = proof.clone();
        receipt["runId"] = json!(self.run);
        receipt["databaseName"] = json!(name);
        Ok(Lease {
            name,
            claim: file("claim")?,
            manifest: file("json")?,
            proof,
            receipt,
            mark: format!("tempo-e2e:{}:{}:{project}", self.invocation, self.run),
        })
    }
}
struct Lease {
    name: String,
    claim: String,
    manifest: String,
    proof: Value,
    receipt: Value,
    mark: String,
}
fn matches_file(path: &str, expected: &Value) -> bool {
    private::read(path).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()).as_ref() == Some(expected)
}
impl Lease {
    async fn lock(&self, db: &mut PgConnection) -> Result<()> {
        sqlx::query("SELECT pg_advisory_lock(hashtextextended($1,0))").bind(&self.name).execute(db).await?;
        Ok(())
    }
    async fn create(&self, base: &Db) -> Result<()> {
        let mut db = base.connect().await?;
        self.lock(&mut db).await?;
        let out = private::Output::new(&self.manifest, false)?;
        private::Output::new(&self.claim, false)?.write(&self.proof.to_string())?;
        if sqlx::query(&format!(r#"CREATE DATABASE "{}""#, self.name)).execute(&mut db).await.is_err() {
            let _ = fs::remove_file(&self.claim);
            return Err(invalid());
        }
        let result = async {
            sqlx::query(&format!(r#"COMMENT ON DATABASE "{}" IS '{}'"#, self.name, self.mark)).execute(&mut db).await?;
            out.write(&self.receipt.to_string())
        }
        .await;
        if result.is_err() && sqlx::query(&format!(r#"DROP DATABASE "{}""#, self.name)).execute(&mut db).await.is_ok() {
            let _ = fs::remove_file(&self.claim);
        }
        result
    }
    async fn remove(&self, base: &Db) -> Result<bool> {
        let valid = || matches_file(&self.claim, &self.proof) && matches_file(&self.manifest, &self.receipt);
        if !valid() {
            return Ok(false);
        }
        let mut db = base.connect().await?;
        self.lock(&mut db).await?;
        let owns:bool=sqlx::query_scalar("SELECT EXISTS(SELECT FROM pg_database WHERE datname=$1 AND pg_catalog.shobj_description(oid,'pg_database')=$2 AND datdba=(SELECT oid FROM pg_roles WHERE rolname=current_user))")
          .bind(&self.name).bind(&self.mark).fetch_one(&mut db).await?;
        if !valid() || !owns {
            return Ok(false);
        }
        sqlx::query(&format!(r#"DROP DATABASE "{}""#, self.name)).execute(&mut db).await?;
        fs::remove_file(&self.manifest).map_err(|_| invalid())?;
        fs::remove_file(&self.claim).map_err(|_| invalid())?;
        Ok(true)
    }
}

pub(super) async fn execute(create: bool) -> Result<Value> {
    if !create && env("E2E_CROSS_BROWSER") != "1" {
        return Ok(json!({"removed":0}));
    }
    if !matches!(env("TEMPO_ENV").as_str(), "dev" | "") {
        return Err(invalid());
    }
    let root = std::env::var_os("E2E_RUN_MANIFEST_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("tempo-e2e-runs"));
    let run = Run::new(&env("E2E_INVOCATION_ID"), &env("E2E_RUN_ID"), root)?;
    let base = Db::parse(&env(if create { "E2E_BASE_DATABASE_URL" } else { "E2E_DATABASE_URL" }))?;
    if create {
        let db = Db::parse(&env("DATABASE_URL"))?;
        let lease = run.target(&base, &env("E2E_PROJECT_NAME"))?;
        if db.server != base.server || db.name != lease.name {
            return Err(invalid());
        }
        run.check()?;
        lease.create(&base).await?;
        Ok(json!({"created":lease.name}))
    } else {
        let leases = PROJECTS.iter().map(|name| run.target(&base, name)).collect::<Result<Vec<_>>>()?;
        run.check()?;
        let mut removed = 0;
        for lease in leases {
            if lease.remove(&base).await? {
                removed += 1
            }
        }
        Ok(json!({"removed":removed}))
    }
}

pub(super) struct Temporary {
    base: Db,
    lease: Lease,
    root: PathBuf,
    url: Url,
}
impl Temporary {
    pub async fn new() -> Result<Self> {
        let raw = env("DATABASE_URL");
        let base = Db::parse(&raw)?;
        let mut url = Url::parse(&raw).map_err(|_| invalid())?;
        let invocation = Uuid::new_v4().simple().to_string();
        let root = std::env::temp_dir().join(format!("tempo-capture-{invocation}"));
        let run = Run::new(&invocation, &invocation[..12], root.clone())?;
        let lease = run.target(&base, "desktop")?;
        url.set_path(&lease.name);
        run.check()?;
        if let Err(e) = lease.create(&base).await {
            let _ = fs::remove_dir(&root);
            return Err(e);
        }
        Ok(Self { base, lease, root, url })
    }
    pub fn config(&self) -> Result<Config> {
        Config::from_values(|name| match name {
            "TEMPO_ENV" => "dev".into(),
            "APP_BASE_URL" => "https://tempo.invalid".into(),
            "DATABASE_URL" => self.url.to_string(),
            _ => String::new(),
        })
        .map_err(|_| invalid())
    }
    pub async fn finish(self) -> Result<()> {
        if !self.lease.remove(&self.base).await? {
            return Err(invalid());
        }
        fs::remove_dir(&self.root).map_err(|_| invalid())?;
        Ok(())
    }
}

fn local_server(database: &str, origin: &str) -> Result<std::net::SocketAddr> {
    let _ = Db::parse(database)?;
    let url = Url::parse(origin).map_err(|_| invalid())?;
    if url.scheme() != "http"
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || url.password().is_some()
        || !url.username().is_empty()
    {
        return Err(invalid());
    }
    let ip = match url.host_str() {
        Some("localhost" | "127.0.0.1") => std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
        Some("[::1]") => std::net::IpAddr::V6(std::net::Ipv6Addr::LOCALHOST),
        _ => return Err(invalid()),
    };
    Ok(std::net::SocketAddr::new(ip, url.port_or_known_default().filter(|n| *n != 0).ok_or_else(invalid)?))
}

/// Démarrage volontaire de l'artefact compilé, avec son propre répertoire
/// de fichiers et sans hériter des paramètres mail, contrôle ou identité.
pub async fn standalone(stop: impl Future<Output = ()>) -> std::result::Result<(), &'static str> {
    let db = env("DATABASE_URL");
    let origin = env("E2E_BASE_URL");
    let addr = local_server(&db, &origin).map_err(|_| "Base *_test et origine HTTP de boucle locale requises.")?;
    let exe = std::env::current_exe().map_err(|_| "Exécutable introuvable.")?;
    let root = std::env::temp_dir().join(format!("tempo-e2e-{}", Uuid::new_v4().simple()));
    fs::DirBuilder::new().mode(0o700).create(&root).map_err(|_| "Dossier de test inaccessible.")?;
    let run=async{
        let mut child=tokio::process::Command::new(exe).env_clear().arg("serve")
            .env("TEMPO_ENV","dev").env("DATABASE_URL",db).env("APP_BASE_URL",origin)
            .env("HOSTNAME_TEMPO",match addr.ip(){std::net::IpAddr::V6(ip)=>format!("[{ip}]"),ip=>ip.to_string()})
            .env("PORT",addr.port().to_string()).env("SESSION_COOKIE_NAME","tempo_e2e_session")
            .env("UPLOADS_DIR",&root).kill_on_drop(true).spawn().map_err(|_|"Artefact indisponible.")?;
        tokio::select!{
            status=child.wait()=>if status.is_ok_and(|s|s.success()){Ok(())}else{Err("Arrêt inattendu du serveur de test.")},
            _=stop=>{
                if let Some(pid)=child.id().and_then(|id|rustix::process::Pid::from_raw(id as i32)){
                    let _=rustix::process::kill_process(pid,rustix::process::Signal::TERM);
                }
                if tokio::time::timeout(std::time::Duration::from_secs(10),child.wait()).await.is_err(){
                    child.kill().await.map_err(|_|"Arrêt du test impossible.")?;
                }
                Ok(())
            }
        }
    }.await;
    fs::remove_dir_all(&root).map_err(|_| "Dossier de test restant.")?;
    run
}
#[test]
fn server_guard_accepts_only_two_local_targets() {
    let db = "postgresql://tempo@localhost/tempo_local_test";
    for origin in ["http://[::1]:3780/", "http://127.0.0.1", "http://localhost:3123"] {
        assert!(local_server(db, origin).is_ok());
        assert!(local_server("postgresql://tempo@localhost/tempo_dev", origin).is_err());
    }
    for origin in [
        "https://localhost",
        "http://localhost/x",
        "http://localhost?x",
        "http://localhost:0",
        "http://0.0.0.0:3000",
        "http://example.test",
        "http://user@localhost",
    ] {
        assert!(local_server(db, origin).is_err());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restrict_inputs_and_names() {
        let db = Db::parse("postgres://tempo@localhost/tempo_rust_test").ok().unwrap();
        let invocation = "a".repeat(32);
        let run = Run::new(&invocation, "abc123", PathBuf::new()).ok().unwrap();
        for project in PROJECTS {
            assert_eq!(run.target(&db, project).ok().unwrap().name, format!("tempo_rust_abc123_{project}_test"));
        }
        assert!(run.target(&db, "../mobile").is_err());
        assert!(Run::new(&invocation, "short", PathBuf::new()).is_err());
        assert!(Run::new("x", "abc123", PathBuf::new()).is_err());
        for v in [
            "tempo_prod",
            "_test",
            "name_test?host=example.invalid",
            "abc%22_test",
            "a_test?port=4444",
            "abc_test#frag",
        ] {
            assert!(Db::parse(&format!("postgres://tempo@localhost/{v}")).is_err());
        }
        assert!(Db::parse("postgres://tempo@example.invalid/tempo_test").is_err());
        let long = Db::parse(&format!("postgres://tempo@localhost/{}_test", "a".repeat(50))).ok().unwrap();
        assert!(run.target(&long, "desktop").is_err());
    }
    #[tokio::test]
    #[ignore = "Base PostgreSQL jetable locale"]
    async fn only_this_invocation_can_remove_the_project_database() {
        let db = Db::parse(&env("DATABASE_URL")).ok().unwrap();
        assert!(db.server.host == "127.0.0.1" && db.name == "tempo_rust_test" && db.server.port != "5432");
        let invocation = Uuid::new_v4().simple().to_string();
        let root = std::env::temp_dir().join(format!("tempo-rust-e2e-{invocation}"));
        let run = Run::new(&invocation, &invocation[..8], root.clone()).ok().unwrap();
        run.check().ok().unwrap();
        let lease = run.target(&db, "mobile").ok().unwrap();
        lease.create(&db).await.ok().unwrap();
        let other = Run::new(&Uuid::new_v4().simple().to_string(), &invocation[..8], root.clone()).ok().unwrap();
        let duplicate = other.target(&db, "mobile").ok().unwrap();
        assert!(duplicate.create(&db).await.is_err());
        assert!(matches!(duplicate.remove(&db).await, Ok(false)));
        assert!(lease.create(&db).await.is_err());
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect_with(db.options.clone().database(&lease.name))
            .await
            .unwrap();
        assert!(crate::migrations::rebuild_test_database(&pool, "another_test").await.is_err());
        let other = PgConnection::connect_with(&db.options.clone().database(&lease.name)).await.unwrap();
        assert!(crate::migrations::rebuild_test_database(&pool, &lease.name).await.is_err());
        other.close().await.unwrap();
        assert_eq!(
            crate::migrations::rebuild_test_database(&pool, &lease.name).await.ok(),
            Some(crate::migrations::SCRIPTS.len())
        );
        assert_eq!(crate::migrations::apply(&pool).await.ok(), Some(0));
        pool.close().await;
        let mut bad = lease.receipt.clone();
        bad["server"]["port"] = json!("1");
        fs::write(&lease.manifest, bad.to_string()).unwrap();
        assert!(matches!(lease.remove(&db).await, Ok(false)));
        fs::write(&lease.manifest, lease.receipt.to_string()).unwrap();
        assert!(matches!(lease.remove(&db).await, Ok(true)));
        assert!(matches!(lease.remove(&db).await, Ok(false)));
        fs::remove_dir(root).unwrap();
    }
}

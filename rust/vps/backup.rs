//! Sauvegardes des trois environnements. La somme couvre le chemin absolu.
//! Le dump PROD est publié en dernier pour ne jamais annoncer un lot incomplet.
use super::*;
use crate::artifacts::{file_digest, regular, verify_uploads};
use flate2::{Compression, write::GzEncoder};
use std::os::unix::fs::DirBuilderExt;
use std::time::{Duration, SystemTime};
pub(super) const ERROR: &str = "Copie ou restauration de contrôle impossible.";
pub(super) const STAGES: [&str; 3] = ["dev", "staging", "prod"];
pub(super) const PG: &str = "/usr/lib/postgresql/16/bin";
pub(super) struct Temp(pub(super) PathBuf);
impl Temp {
    pub(super) fn new(base: &Path) -> Result<Self> {
        let target = base.join(format!(".tempo-{}", Uuid::new_v4().simple()));
        fs::DirBuilder::new().mode(0o700).create(&target).map_err(|_| FILE)?;
        Ok(Self(target))
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn create(path: &Path) -> Result<File> {
    OpenOptions::new().write(true).create_new(true).mode(0o600).open(path).map_err(|_| FILE)
}
pub(super) fn archive(source: &Path, env: &str, out: &Path) -> Result<()> {
    dir(source)?;
    let mut tar = tar::Builder::new(GzEncoder::new(create(out)?, Compression::default()));
    tar.follow_symlinks(false);
    tar.append_dir_all(format!("uploads-{env}"), source).map_err(|_| ERROR)?;
    tar.into_inner().and_then(|gz| gz.finish()).and_then(|f| f.sync_all()).map_err(|_| ERROR)
}
pub(super) fn side(path: &Path) -> Result<PathBuf> {
    Ok(PathBuf::from(format!("{}.sha256", path.to_str().ok_or(FILE)?)))
}
pub(super) fn publish(src: &Path, path: &Path, env: Option<&str>) -> Result<()> {
    let sha = file_digest(src).map_err(|_| FILE)?;
    let proof = side(path)?;
    if proof.exists() || proof.is_symlink() || path.is_symlink() {
        return Err(FILE);
    }
    fs::hard_link(src, path).map_err(|_| FILE)?;
    let line = format!("{sha}  {}\n", path.display());
    let result = atomic(&proof, line.as_bytes(), true);
    if result.is_err() {
        let _ = fs::remove_file(path);
        return result;
    }
    let test =
        if let Some(e) = env { verify_uploads(path, e, None).is_ok() } else { crate::artifacts::checked(path).is_ok() };
    if !test {
        let _ = fs::remove_file(path);
        let _ = fs::remove_file(proof);
        return Err(ERROR);
    }
    Ok(())
}
pub(super) fn date(s: &str) -> bool {
    s.len() == 15 && chrono::NaiveDateTime::parse_from_str(s, "%Y%m%dT%H%M%S").is_ok()
}
fn family(name: &str) -> Option<&str> {
    for env in STAGES {
        for (prefix, ext) in [("tempo_", ".dump"), ("uploads-", ".tar.gz")] {
            let part = name.strip_suffix(ext).and_then(|n| n.rsplit_once('-'));
            if let Some((family, stamp)) = part
                && family.strip_prefix(prefix) == Some(env)
                && date(stamp)
            {
                return Some(family);
            }
        }
    }
    None
}
fn purge(root: &Path, now: SystemTime) -> Result<u64> {
    let mut groups = BTreeMap::<String, Vec<(SystemTime, PathBuf, u64)>>::new();
    for entry in root.read_dir().map_err(|_| FILE)? {
        let item = entry.map_err(|_| FILE)?;
        if !item.file_type().map_err(|_| FILE)?.is_file() {
            continue;
        }
        let path = item.path();
        let name = path.file_name().and_then(|s| s.to_str()).ok_or(FILE)?;
        let meta = item.metadata().map_err(|_| FILE)?;
        let modified = meta.modified().map_err(|_| FILE)?;
        if let Some(key) = family(name) {
            groups.entry(key.into()).or_default().push((modified, path, meta.len()));
        } else if name.strip_suffix(".sha256").is_some_and(|s| family(s).is_some() && !root.join(s).exists())
            || name.strip_suffix(".partial").is_some_and(|s| family(s).is_some())
            || (name.starts_with("tempo_prod-before-dev-refresh-")
                || STAGES.iter().any(|e| name.starts_with(&format!("uploads-{e}-before-refresh-"))))
                && now.duration_since(modified).is_ok_and(|d| d.as_secs() > 31 * 86400)
        {
            fs::remove_file(path).map_err(|_| FILE)?;
        }
    }
    let mut total = 0u64;
    for files in groups.values_mut() {
        files.sort_unstable_by(|a, b| b.cmp(a));
        total = total.saturating_add(files[0].2);
        let mut kept = 0;
        for (t, path, _) in files {
            let proof = side(path)?;
            if kept < 3 && crate::artifacts::checked(path).is_ok() {
                kept += 1;
                continue;
            }
            if now.duration_since(*t).is_ok_and(|d| d.as_secs() > 31 * 86400) {
                fs::remove_file(path).map_err(|_| FILE)?;
                if proof.is_file() && !proof.is_symlink() {
                    fs::remove_file(proof).map_err(|_| FILE)?
                }
            }
        }
    }
    Ok(total)
}
pub(super) struct Db {
    pub(super) bin: PathBuf,
    pub(super) port: u16,
    pub(super) role: String,
    pub(super) password: String,
}
impl Db {
    pub(super) fn at(site: &Site, role: &str) -> Result<Self> {
        let file = if role == "tempo_su" { "superuser" } else { role };
        let password = private(&site.shared.join(format!("postgres/{file}.pw")))?.trim_end().to_owned();
        if password.is_empty() {
            return Err(FILE);
        }
        Ok(Self { bin: PathBuf::from(PG), port: 55440, role: role.to_owned(), password })
    }
    pub(super) fn cmd(&self, tool: &str, db: &str) -> Command {
        let mut c = Command::new(self.bin.join(tool));
        c.env_clear().env("PGPASSWORD", &self.password).args([
            "-w",
            "-h",
            "127.0.0.1",
            "-p",
            &self.port.to_string(),
            "-U",
            &self.role,
            "-d",
            db,
        ]);
        c
    }
    pub(super) fn dump(&self, db: &str, path: &Path) -> Result<()> {
        if !self
            .cmd("pg_dump", db)
            .arg("-Fc")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(create(path)?)
            .status()
            .map_err(|_| ERROR)?
            .success()
        {
            return Err(ERROR);
        }
        regular(path).and_then(|f| f.sync_all()).map_err(|_| FILE)?;
        call(Command::new(self.bin.join("pg_restore")).env_clear().arg("--list").arg(path))?;
        Ok(())
    }
    pub(super) fn sql(&self, db: &str, sql: &str) -> Result<String> {
        output(self.cmd("psql", db).args(["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", sql]))
    }
    pub(super) fn options(&self, db: &str) -> sqlx::postgres::PgConnectOptions {
        sqlx::postgres::PgConnectOptions::new()
            .host("127.0.0.1")
            .port(self.port)
            .username(&self.role)
            .password(&self.password)
            .database(db)
            .ssl_mode(sqlx::postgres::PgSslMode::Disable)
    }
}
pub(super) fn create_set(s: &Site) -> Result<String> {
    let _lease = lock(&s.shared, "backup.lock", false)?;
    let root = s.shared.join("backups");
    if !root.exists() {
        fs::DirBuilder::new().mode(0o700).create(&root).map_err(|_| FILE)?;
    }
    dir(&root)?;
    if root.metadata().map_err(|_| FILE)?.mode() & 0o077 != 0 {
        return Err(FILE);
    }
    let last = purge(&root, SystemTime::now())?;
    let min =
        std::env::var("BACKUP_MIN_FREE_KB").unwrap_or_else(|_| "1048576".into()).parse::<u64>().map_err(|_| INVALID)?;
    let stat = rustix::fs::statvfs(&root).map_err(|_| FILE)?;
    if stat.f_bavail.saturating_mul(stat.f_frsize) < min.saturating_mul(1024).max(last.saturating_mul(2)) {
        return Err("Espace disque insuffisant pour la sauvegarde.");
    }
    let work = Temp::new(&root)?;
    let stamp = chrono::Local::now().format("%Y%m%dT%H%M%S").to_string();
    let mut files = vec![];
    for stage in STAGES {
        let source = format!("uploads-{stage}");
        let name = format!("{source}-{stamp}.tar.gz");
        archive(&s.shared.join(source), stage, &work.0.join(&name))?;
        files.push((name, Some(stage)));
        let db = format!("tempo_{stage}");
        let name = format!("{db}-{stamp}.dump");
        Db::at(s, &db)?.dump(&db, &work.0.join(&name))?;
        files.push((name, None));
    }
    for (name, env) in files {
        publish(&work.0.join(&name), &root.join(name), env)?;
    }
    purge(&root, SystemTime::now())?;
    Ok(stamp)
}
#[derive(PartialEq, Eq, Clone, Copy)]
pub(super) enum Mode {
    Normal,
    Empty,
    Migrate,
}
impl Mode {
    pub(super) fn parse(options: &[String]) -> Result<Self> {
        match options {
            [] => Ok(Self::Normal),
            [a] if a == "--expect-empty" => Ok(Self::Empty),
            [a] if a == "--migrate" => Ok(Self::Migrate),
            _ => Err(INVALID),
        }
    }
}
impl Db {
    pub(super) async fn check_copy(&self, name: &str, mode: Mode) -> Result<()> {
        use sqlx::Connection;
        let mut conn = sqlx::PgConnection::connect_with(&self.options(name)).await.map_err(|_| ERROR)?;
        if mode == Mode::Empty {
            sqlx::raw_sql(include_str!("verify-restored-empty.sql")).execute(&mut conn).await.map_err(|_| ERROR)?;
        } else {
            if mode == Mode::Migrate {
                crate::migrations::apply_locked(&mut conn).await?;
            }
            let n=sqlx::query_scalar::<_,i64>("SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'").fetch_one(&mut conn).await.map_err(|_|ERROR)?;
            if n < 20 {
                return Err(ERROR);
            }
            for table in [
                "Organization",
                "User",
                "Team",
                "LeaveRequest",
                "LeaveBalanceAccount",
                "AuditEvent",
                "_prisma_migrations",
            ] {
                let filter = if table == "_prisma_migrations" { "WHERE finished_at IS NOT NULL" } else { "" };
                let count = sqlx::query_scalar::<_, i64>(&format!(r#"SELECT count(*) FROM public."{table}" {filter}"#))
                    .fetch_one(&mut conn)
                    .await
                    .map_err(|_| ERROR)?;
                if matches!(table, "Organization" | "_prisma_migrations") && count == 0 {
                    return Err(ERROR);
                }
            }
        }
        conn.close().await.map_err(|_| ERROR)
    }
    pub(super) fn restore(&self, name: &str, dump: &Path) -> Result<()> {
        if !name.starts_with("tempo_")
            || !name.ends_with("_test")
            || !name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        {
            return Err(ERROR);
        }
        let status = self
            .cmd("pg_restore", name)
            .args(["--exit-on-error", "--no-owner", "--no-privileges", "--single-transaction"])
            .stdin(crate::artifacts::checked(dump).map_err(|_| FILE)?)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| ERROR)?;
        if status.success() { Ok(()) } else { Err(ERROR) }
    }
    async fn restore_test(&self, owner: &Db, path: &Path, mode: Mode) -> Result<()> {
        if !matches!(owner.role.as_str(), "tempo_prod" | "tempo") || self.port != owner.port {
            return Err(ERROR);
        }
        let name = format!("tempo_restore_{}_test", Uuid::new_v4().simple());
        self.sql(
            "postgres",
            &format!("CREATE DATABASE {name} OWNER {} TEMPLATE template0 ENCODING 'UTF8'", owner.role),
        )?;
        let restored = async {
            owner.restore(&name, path)?;
            owner.check_copy(&name, mode).await
        }
        .await;
        self.sql("postgres", &format!("DROP DATABASE {name}"))?;
        restored
    }
}
pub(super) async fn verify(s: &Site, mode: Mode) -> Result<()> {
    let _test = lock(&s.shared, "restore-test.lock", false)?;
    let _backup = lock(&s.shared, "backup.lock", false)?;
    let root = s.shared.join("backups");
    dir(&root)?;
    let stamp = crate::artifacts::latest_snapshot(&root, SystemTime::now()).map_err(|_| ERROR)?;
    if !date(&stamp) {
        return Err(ERROR);
    }
    let temp = Temp::new(&s.shared)?;
    for env in STAGES {
        let dir = temp.0.join(env);
        fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|_| FILE)?;
        verify_uploads(&root.join(format!("uploads-{env}-{stamp}.tar.gz")), env, Some(&dir)).map_err(|_| ERROR)?;
    }
    let path = root.join(format!("tempo_prod-{stamp}.dump"));
    Db::at(s, "tempo_su")?.restore_test(&Db::at(s, "tempo_prod")?, &path, mode).await
}
#[test]
fn three_snapshots_survive_purge_and_bad_links_do_not_publish() {
    let root = Temp::new(&std::env::temp_dir().canonicalize().unwrap()).unwrap();
    let src = root.0.join("uploads-prod");
    fs::create_dir(&src).unwrap();
    fs::write(src.join("one"), b"1").unwrap();
    let now = SystemTime::now();
    for day in 1..=4 {
        let path = root.0.join(format!("uploads-prod-2026020{day}T012345.tar.gz"));
        let work = Temp::new(&root.0).unwrap();
        let data = work.0.join("tar");
        archive(&src, "prod", &data).unwrap();
        publish(&data, &path, Some("prod")).unwrap();
        assert!(publish(&data, &path, Some("prod")).is_err());
    }
    assert!(purge(&root.0, now + Duration::from_secs(33 * 86400)).unwrap() > 0);
    assert_eq!(fs::read_dir(&root.0).unwrap().count(), 7);
    std::os::unix::fs::symlink(src.join("one"), src.join("link")).unwrap();
    archive(&src, "prod", &root.0.join("bad")).unwrap();
    assert!(publish(&root.0.join("bad"), &root.0.join("unsafe"), Some("prod")).is_err());
    assert!(!root.0.join("unsafe").exists());
    for name in [
        "tempo_prod-20260230T152015.dump",
        "uploads-prod-before-refresh-20260101T141230.tar.gz",
        "tempo_prod-20260301T142415.tar.gz",
    ] {
        assert_eq!(family(name), None)
    }
}
#[tokio::test]
#[ignore = "PostgreSQL de test local déjà migré"]
async fn empty_dump_and_isolated_copy() {
    let raw = std::env::var("DATABASE_URL").unwrap();
    let url = url::Url::parse(&raw).unwrap();
    let target = crate::tenant::reset_url_target(&raw, "dev").unwrap_or_else(|_| panic!("cible de test"));
    assert!(
        target.host == "127.0.0.1"
            && target.database_name == "tempo_rust_test"
            && url.username() == "tempo"
            && url.query().is_none()
    );
    let bin = if cfg!(target_os = "macos") { PathBuf::from("/opt/homebrew/opt/libpq/bin") } else { PathBuf::new() };
    let db = Db {
        bin,
        port: url.port().unwrap(),
        role: url.username().into(),
        password: percent_encoding::percent_decode_str(url.password().unwrap()).decode_utf8().unwrap().into_owned(),
    };
    let temp = Temp::new(&std::env::temp_dir()).unwrap();
    let original = &target.database_name;
    let input = temp.0.join("scratch");
    let file = temp.0.join("copy.dump");
    db.dump(original, &input).unwrap();
    publish(&input, &file, None).unwrap();
    db.restore_test(&db, &file, Mode::Empty).await.unwrap();
    assert!(db.restore_test(&db, &file, Mode::Migrate).await.is_err());
    assert!(db.restore("tempo_prod", &file).is_err());
}

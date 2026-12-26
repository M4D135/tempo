use super::*;
use crate::artifacts::file_digest;
use backup::VOLUMES;
use docker::{call, output};
use std::io::{BufReader, IsTerminal};
use std::os::unix::fs::PermissionsExt;
use std::process::{Command, Stdio};
const FAILED: &str = "Sauvegarde ou restauration interrompue. Vérifiez le reçu et les services.";
const RESTART: &str = "Redémarrage incomplet après la sauvegarde.";
const SQL: &str = include_str!("snapshot.sql");
const APPS: [&str; 4] = ["tempo-prod", "tempo-dev", "tempo-staging", "proxy"];
fn unique() -> String {
    Uuid::new_v4().simple().to_string()[..16].to_owned()
}
fn guard(root: &Path, target: &Path) -> Result<()> {
    if target.parent() != Some(root)
        || target.try_exists().map_err(|_| DIR)?
        || target.is_symlink()
        || !target.file_name().and_then(|v| v.to_str()).is_some_and(|s| {
            s.starts_with(|c: char| c.is_ascii_alphanumeric())
                && !s.ends_with(".partial")
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    {
        return Err(DIR);
    }
    Ok(())
}
fn copy_tree(source: &Path, dest: &Path, public: bool) -> Result<()> {
    if source.is_symlink() {
        return Err(READ);
    }
    let files = if source.is_dir() {
        fs::DirBuilder::new().mode(if public { 0o755 } else { 0o700 }).create(dest).map_err(|_| WRITE)?;
        inventory(source)?.into_iter().map(|name| (source.join(&name), dest.join(name))).collect()
    } else {
        vec![(source.to_owned(), dest.to_owned())]
    };
    for (from, to) in files {
        let bytes = read(&from, false, 16 * 1024 * 1024)?;
        fs::DirBuilder::new().mode(0o700).recursive(true).create(parent(&to)).map_err(|_| WRITE)?;
        atomic(&to, &bytes, true)?;
        if public {
            fs::set_permissions(&to, fs::Permissions::from_mode(0o644)).map_err(|_| WRITE)?
        }
    }
    Ok(())
}
fn stream(cmd: &mut Command, stdin: Stdio, stdout: Stdio) -> Result<()> {
    if cmd.stdin(stdin).stdout(stdout).stderr(Stdio::null()).status().map_err(|_| FAILED)?.success() {
        Ok(())
    } else {
        Err(FAILED)
    }
}
fn save_stream(cmd: &mut Command, path: &Path) -> Result<()> {
    let out = OpenOptions::new().create_new(true).write(true).mode(0o600).open(path).map_err(|_| WRITE)?;
    stream(cmd, Stdio::null(), out.try_clone().map_err(|_| WRITE)?.into())?;
    out.sync_all().map_err(|_| WRITE)?;
    if out.metadata().map_err(|_| READ)?.len() == 0 {
        return Err(FAILED);
    }
    Ok(())
}
fn feed(cmd: &mut Command, path: &Path) -> Result<()> {
    stream(cmd, regular(path).map_err(|_| READ)?.into(), Stdio::null())
}
fn fingerprint(mut cmd: Command, prefix: &Path) -> Result<()> {
    let mut process = cmd
        .args(["-f", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| FAILED)?;
    let result = || -> Result<()> {
        process.stdin.take().ok_or(FAILED)?.write_all(SQL.as_bytes()).map_err(|_| FAILED)?;
        let reader = BufReader::new(process.stdout.take().ok_or(FAILED)?);
        backup::fingerprint::from_reader(prefix.to_str().ok_or(INVALID)?, reader)
    };
    let res = { result }();
    if res.is_err() {
        let _ = process.kill();
    }
    if !process.wait().map_err(|_| FAILED)?.success() {
        return Err(FAILED);
    }
    res
}
struct Context<'a> {
    d: &'a Docker,
    i: &'a Instance,
    values: render::Vars,
}
impl<'a> Context<'a> {
    fn new(i: &'a Instance, d: &'a Docker) -> Result<Self> {
        Ok(Self { d, i, values: i.secrets()? })
    }
    fn pg(&self, bootstrap: bool, db: &str, command: &str) -> Result<Command> {
        if db.is_empty() || !db.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_') {
            return Err(SCOPE);
        }
        let (role, pw) =
            if bootstrap { ("tempo_bootstrap", "BOOTSTRAP_PASSWORD") } else { ("tempo_operator", "OPERATOR_PASSWORD") };
        let mut cmd = self.d.compose(self.i)?;
        cmd.env("PGPASSWORD", &self.values[pw]).args([
            "exec",
            "-T",
            "-e",
            "PGPASSWORD",
            "-e",
            "PGOPTIONS=-c timezone=UTC -c datestyle=ISO,YMD -c extra_float_digits=3",
            "postgres",
            command,
            "-w",
            "-h",
            "127.0.0.1",
            "-U",
            role,
            "-d",
            db,
        ]);
        Ok(cmd)
    }
    fn psql(&self, bootstrap: bool, db: &str) -> Result<Command> {
        let mut cmd = self.pg(bootstrap, db, "psql")?;
        cmd.args(["-X", "-qAt", "-v", "ON_ERROR_STOP=1"]);
        Ok(cmd)
    }
    fn sql(&self, bootstrap: bool, db: &str, statement: &str) -> Result<String> {
        output(self.psql(bootstrap, db)?.args(["-c", statement]))
    }
    fn proof(&self, bootstrap: bool, db: &str, prefix: &Path) -> Result<()> {
        fingerprint(self.psql(bootstrap, db)?, prefix)
    }
    fn volume(&self, suffix: &str) -> Result<String> {
        if !VOLUMES.contains(&suffix) {
            return Err(SCOPE);
        }
        let name = format!("{}_{suffix}", self.i.field("volumePrefix"));
        let format = r#"{{index .Labels "com.docker.compose.project"}} {{index .Labels "com.docker.compose.volume"}}"#;
        let found = output(self.d.cmd().args(["volume", "inspect", "--format", format, &name]))?;
        if found != format!("{} tempo_{suffix}", self.i.field("project")) {
            return Err(SCOPE);
        }
        Ok(name)
    }
    fn running(&self) -> Result<Vec<&'static str>> {
        let mut names = vec![];
        for name in APPS.into_iter().chain(["postgres"]) {
            let id = self.d.container(self.i, name)?;
            let format = r#"{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Running}}"#;
            let info = output(self.d.cmd().args(["inspect", "--format", format, &id]))?;
            let active = info.strip_prefix(&format!("{} {name} ", self.i.field("project"))).ok_or(SCOPE)?;
            match active {
                "true" if name != "postgres" => names.push(name),
                "true" => (),
                "false" if name != "postgres" => (),
                _ => return Err(SCOPE),
            }
        }
        Ok(names)
    }
    fn pause(&self, names: &[&str]) -> Result<()> {
        if !names.is_empty() {
            self.d.exec(self.i, &[&["stop"][..], names].concat())?;
        }
        Ok(())
    }
    fn resume(&self, names: &[&str]) -> Result<()> {
        if !names.is_empty() {
            self.d.exec(self.i, &[&["start"][..], names].concat()).map_err(|_| RESTART)?;
            for name in names {
                self.d.wait(self.i, name).map_err(|_| RESTART)?
            }
        }
        Ok(())
    }
    fn image(&self, name: &str) -> Result<String> {
        let id = output(self.d.cmd().args(["image", "inspect", "--format", "{{.Id}}", name]))?;
        if id.strip_prefix("sha256:").is_none_or(|v| !crate::setup::is_setup_code_hash(v)) {
            return Err(SCOPE);
        }
        Ok(id)
    }
    fn ids(&self, release: &Value) -> Result<Value> {
        let mut ids = json!({});
        for (k, key) in [("app", "image"), ("postgres", "postgresImage"), ("proxy", "caddyImage")] {
            ids[k] = json!(self.image(&self.i.reference(release, key)?)?);
        }
        if !release["imageId"].is_null() && release["imageId"] != ids["app"] {
            return Err(SCOPE);
        }
        Ok(ids)
    }
    fn mount(&self, volume: &str, program: &str, image: &str, write: bool) -> Command {
        let mut cmd = self.d.cmd();
        cmd.args([
            "run",
            "--pull=never",
            "--rm",
            "-i",
            "--network",
            "none",
            "--read-only",
            "--user",
            "0:0",
            "--cap-drop",
            "ALL",
            "--cap-add",
            "DAC_OVERRIDE",
            "--security-opt",
            "no-new-privileges:true",
        ]);
        if write {
            cmd.args(["--cap-add", "CHOWN", "--cap-add", "FOWNER"]);
        }
        let suffix = if write { "" } else { ",readonly" };
        cmd.args(["--mount", &format!("type=volume,src={volume},dst=/data{suffix}"), "--entrypoint", program, image]);
        cmd
    }
    fn create(&self, path: &Path, running: &[&str], images: &Value) -> Result<()> {
        let databases = path.join("databases");
        let volumes = path.join("volumes");
        let config = path.join("config");
        for dir in [&databases, &volumes, &config] {
            directory(dir, true)?
        }
        for stage in STAGES {
            let database = format!("tempo_{stage}{}", self.i.suffix());
            save_stream(
                self.pg(false, &database, "pg_dump")?.args(["--format=custom", "--no-owner", "--no-privileges"]),
                &databases.join(format!("{stage}.dump")),
            )?;
            self.proof(false, &database, &databases.join(stage))?;
        }
        for suffix in VOLUMES {
            let dest = volumes.join(format!("{suffix}.tar.gz"));
            let volume = self.volume(suffix)?;
            let mut cmd = self.mount(&volume, "tar", images["app"].as_str().ok_or(SCOPE)?, false);
            save_stream(cmd.args(["--format=posix", "--numeric-owner", "-C", "/data", "-czf", "-", "."]), &dest)?;
            backup::archive::validate(&dest)?;
        }
        for item in ["instance.json", "compose.env", "secrets", "caddy"] {
            copy_tree(&self.i.root.join(item), &config.join(item), false)?;
        }
        backup::seal(path, &json!({"runningServices":running,"imageIds":images}))?;
        backup::verify(path, &self.i.state)
    }
}
pub(super) fn create(i: &Instance, d: &Docker, dest: Option<&str>) -> Result<PathBuf> {
    let ctx = Context::new(i, d)?;
    let base = i.root.join("backups");
    directory(&base, true)?;
    let name = format!("{}-{}", chrono::Utc::now().format("%Y%m%dT%H%M%SZ"), unique());
    let path = dest.map_or_else(|| base.join(&name), PathBuf::from);
    guard(&base, &path)?;
    let partial = base.join(format!("{}.partial", path.file_name().and_then(|v| v.to_str()).ok_or(INVALID)?));
    fs::DirBuilder::new().mode(0o700).create(&partial).map_err(|_| WRITE)?;
    let names = ctx.running()?;
    for suffix in VOLUMES {
        ctx.volume(suffix)?;
    }
    let ids = ctx.ids(&i.state["release"])?;
    let saved = ctx.pause(&names).and_then(|_| ctx.create(&partial, &names, &ids)).and_then(|_| {
        guard(&base, &path)?;
        fs::rename(&partial, &path).map_err(|_| WRITE)
    });
    ctx.resume(&names)?;
    saved?;
    Ok(path)
}
struct Work(PathBuf);
impl Drop for Work {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
struct Restore<'a> {
    ctx: Context<'a>,
    dir: PathBuf,
    work: Work,
    manifest: Value,
    hash: String,
    nonce: String,
    stage: String,
    test: bool,
}
impl Restore<'_> {
    fn receipt(&self, status: &str, availability: &str, names: &[&str]) -> Result<()> {
        let i = self.ctx.i;
        let receipts = i.root.join("receipts");
        directory(&receipts, true)?;
        let file = receipts.join(format!("restore-{}.json", self.nonce));
        let kind = if self.test { "restore-control" } else { "restore" };
        save(
            &file,
            &json!({"schemaVersion":1,"kind":kind,"instanceId":i.field("instanceId"),"status":status,"availability":availability,
          "environment":self.stage,"sourceSha":self.manifest["instance"]["release"]["sourceSha"],"backupManifestSha256":self.hash,
          "previouslyRunning":names,"updatedAt":timestamp()}),
            false,
        )
    }
    fn verify(&self) -> Result<()> {
        backup::verify(&self.dir, &self.ctx.i.state)?;
        if file_digest(&self.dir.join("manifest.json")).map_err(|_| READ)? != self.hash {
            return Err(SCOPE);
        }
        for suffix in VOLUMES {
            backup::archive::validate(&self.dir.join(format!("volumes/{suffix}.tar.gz")))?;
        }
        Ok(())
    }
    fn restore_database(&self, stage: &str, name: &str) -> Result<()> {
        let dbdir = self.dir.join("databases");
        let ctx = &self.ctx;
        let mut command = ctx.pg(self.test, name, "pg_restore")?;
        command.args(["--no-owner", "--no-privileges", "--exit-on-error", "--single-transaction"]);
        if !self.test {
            ctx.sql(false,name,"BEGIN;DROP SCHEMA public CASCADE;CREATE SCHEMA public AUTHORIZATION tempo_operator;REVOKE CREATE ON SCHEMA public FROM PUBLIC;COMMIT;")?;
            command.args(["--clean", "--if-exists"]);
        }
        feed(&mut command, &dbdir.join(format!("{stage}.dump")))?;
        if !self.test {
            feed(
                ctx.psql(false, name)?.args([
                    "-v",
                    "operator_role=tempo_operator",
                    "-v",
                    &format!("runtime_role=tempo_{stage}"),
                    "-f",
                    "-",
                ]),
                &ctx.d.pack.join("deploy/linux/sql/runtime-grants.sql"),
            )?;
            ctx.sql(false, name, &format!("REVOKE ALL ON TABLE public._prisma_migrations FROM tempo_{stage}"))?;
        }
        ctx.proof(self.test, name, &self.work.0.join(stage))?;
        for ext in ["fingerprints.tsv", "migrations.tsv"] {
            let key = format!("{stage}.{ext}");
            let digest = |dir: &Path| file_digest(&dir.join(&key)).map_err(|_| READ);
            if digest(&dbdir)? != digest(&self.work.0)? {
                return Err(FAILED);
            }
        }
        Ok(())
    }
    fn scratch_database(&self, stage: &str) -> Result<()> {
        let name = format!("tempo_restore_{}_{}_test", self.nonce, stage);
        let tag = format!("tempo-restore-{}", self.nonce);
        let sql = |query: &str| self.ctx.sql(true, "postgres", query);
        sql(&format!(
            "CREATE DATABASE {name} OWNER tempo_bootstrap ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0"
        ))?;
        sql(&format!("COMMENT ON DATABASE {name} IS '{tag}'; REVOKE ALL ON DATABASE {name} FROM PUBLIC"))?;
        let completed = self.restore_database(stage, &name);
        let marker = sql(&format!(
            "SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname='{name}' AND pg_get_userbyid(datdba)='tempo_bootstrap'"
        ))?;
        if marker != tag {
            return Err(SCOPE);
        }
        sql(&format!("DROP DATABASE {name}"))?;
        completed
    }
    fn restore_volume(&self, suffix: &str, volume: &str) -> Result<()> {
        let image = self.manifest["imageIds"]["app"].as_str().ok_or(SCOPE)?;
        let archive = self.dir.join(format!("volumes/{suffix}.tar.gz"));
        backup::archive::validate(&archive)?;
        if !self.test {
            if volume != self.ctx.volume(suffix)? {
                return Err(SCOPE);
            }
            call(self.ctx.mount(volume, "find", image, true).args(["/data", "-mindepth", "1", "-delete"]))?;
        }
        feed(
            self.ctx.mount(volume, "tar", image, true).args([
                "--numeric-owner",
                "--same-owner",
                "-C",
                "/data",
                "-xzf",
                "-",
            ]),
            &archive,
        )?;
        feed(
            self.ctx.mount(volume, "tar", image, false).args([
                "--numeric-owner",
                "-C",
                "/data",
                "--compare",
                "-zf",
                "-",
            ]),
            &archive,
        )
    }
    fn scratch_volume(&self, suffix: &str) -> Result<()> {
        let name = format!("{}_restore_{}_{}", self.ctx.i.field("volumePrefix"), self.nonce, suffix);
        let d = self.ctx.d;
        let check = || {
            output(d.cmd().args([
                "volume",
                "inspect",
                "--format",
                r#"{{index .Labels "com.tempo.restore-owner"}}"#,
                &name,
            ]))
        };
        if check().is_ok() {
            return Err(SCOPE);
        }
        call(d.cmd().args([
            "volume",
            "create",
            "--label",
            &format!("com.tempo.restore-owner={}", self.nonce),
            "--label",
            &format!("com.tempo.instance={}", self.ctx.i.field("instanceId")),
            &name,
        ]))?;
        if check()? != self.nonce {
            return Err(SCOPE);
        }
        let done = self.restore_volume(suffix, &name);
        if check()? != self.nonce {
            return Err(SCOPE);
        }
        call(d.cmd().args(["volume", "rm", &name]))?;
        done
    }
    fn test(&self) -> Result<()> {
        for stage in STAGES {
            if self.stage == "all" || self.stage == stage {
                self.scratch_database(stage)?;
            }
        }
        for suffix in VOLUMES {
            self.scratch_volume(suffix)?;
        }
        self.verify()
    }
}
impl Restore<'_> {
    fn replace(&self, running: &[&str], pack: PathBuf) -> Result<()> {
        let ctx = &self.ctx;
        let i = ctx.i;
        let previous = self.work.0.join("original");
        let replacement = self.work.0.join("config");
        directory(&previous, true)?;
        directory(&replacement, true)?;
        let items = ["instance.json", "compose.env", "secrets", "caddy"];
        for key in items {
            if i.root.join(key).is_symlink() {
                return Err(SCOPE);
            }
            copy_tree(&self.dir.join("config").join(key), &replacement.join(key), key == "caddy")?;
        }
        let backup = Instance { root: replacement.clone(), state: state::load(&replacement.join("instance.json"))? };
        backup.render(false)?;
        let new_values = backup.secrets()?;
        for key in [
            "POSTGRES_PASSWORD",
            "OPERATOR_PASSWORD",
            "BOOTSTRAP_PASSWORD",
            "DEV_DB_PASSWORD",
            "PROD_DB_PASSWORD",
            "STAGING_DB_PASSWORD",
        ] {
            if new_values[key] != ctx.values[key] {
                return Err(SCOPE);
            }
        }
        for suffix in VOLUMES {
            ctx.volume(suffix)?;
        }
        if let Err(e) = ctx.pause(running) {
            ctx.resume(running)?;
            return Err(e);
        }
        self.receipt("running", "stopped", running)?;
        for stage in STAGES {
            self.restore_database(stage, &format!("tempo_{stage}{}", i.suffix()))?;
        }
        for suffix in VOLUMES {
            self.restore_volume(suffix, &ctx.volume(suffix)?)?;
        }
        self.verify()?;
        for key in items {
            let path = i.root.join(key);
            fs::rename(&path, previous.join(key)).map_err(|_| WRITE)?;
            if fs::rename(replacement.join(key), &path).is_err() {
                let _ = fs::rename(previous.join(key), &path);
                return Err(WRITE);
            }
        }
        let restored = Instance::open(i.root.clone())?;
        release::select(&i.root, restored.state["release"]["sourceSha"].as_str().ok_or(SCOPE)?)?;
        let docker = Docker { endpoint: ctx.d.endpoint.clone(), pack };
        docker.exec(
            &restored,
            &["up", "--no-start", "--no-deps", "--force-recreate", "tempo-prod", "tempo-dev", "tempo-staging", "proxy"],
        )?;
        Context::new(&restored, &docker)?.resume(running)?;
        if running.len() == APPS.len() {
            docker.health(&restored)?;
            docker.tls_health(&restored)?
        }
        self.receipt("passed", "restored", running)
    }
}
fn confirm(i: &Instance, opts: &Options) -> Result<()> {
    if opts.has("confirm-instance") {
        if i.disposable() && opts.require("confirm-instance")? == i.field("instanceId") {
            return Ok(());
        }
        return Err(SCOPE);
    }
    if !std::io::stdin().is_terminal() {
        return Err(SCOPE);
    }
    eprintln!(
        "La restauration remplace les trois bases, les fichiers et les secrets. Ressaisissez l’identifiant de l’instance pour confirmer."
    );
    let mut value = String::new();
    std::io::stdin().read_line(&mut value).map_err(|_| READ)?;
    if value.trim() != i.field("instanceId") {
        return Err(SCOPE);
    }
    Ok(())
}
pub(super) fn restore(i: &Instance, d: &Docker, opts: &Options) -> Result<String> {
    let test = opts.has("disposable");
    let dir = PathBuf::from(opts.require("from")?);
    let stage = opts.get("env", "all");
    if !dir.is_absolute() || dir.is_symlink() || !(stage == "all" || test && STAGES.contains(&stage)) {
        return Err(INVALID);
    }
    directory(&dir, false)?;
    let manifest = backup::manifest(&dir)?;
    let hash = file_digest(&dir.join("manifest.json")).map_err(|_| READ)?;
    let nonce = unique();
    let tmp = i.root.join(format!(".restore-{nonce}"));
    fs::DirBuilder::new().mode(0o700).create(&tmp).map_err(|_| WRITE)?;
    let mut r =
        Restore { ctx: Context::new(i, d)?, dir, work: Work(tmp), manifest, hash, nonce, stage: stage.into(), test };
    r.verify()?;
    for component in ["app", "postgres", "proxy"] {
        let id = r.manifest["imageIds"][component].as_str().ok_or(SCOPE)?;
        if r.ctx.image(id)? != id {
            return Err(SCOPE);
        }
    }
    let names = r.ctx.running()?;
    let run = |r: &Restore<'_>| -> Result<()> {
        r.receipt("running", "not_applicable", &[])?;
        if let Err(e) = r.test() {
            r.receipt("failed", "not_applicable", &[])?;
            return Err(e);
        }
        r.receipt("passed", "not_applicable", &[])
    };
    if test {
        run(&r)?;
    } else {
        let saved = &r.manifest["instance"]["release"];
        let commit = saved["sourceSha"].as_str().filter(|s| release::sha(s)).ok_or(SCOPE)?;
        if saved["postgresImage"] != i.state["release"]["postgresImage"] || r.ctx.ids(saved)? != r.manifest["imageIds"]
        {
            return Err(SCOPE);
        }
        let pack = i.root.join("releases").join(commit).join("pack");
        if pack.is_symlink() || release::verify(&pack)?.manifest["sourceSha"] != commit {
            return Err(SCOPE);
        }
        confirm(i, opts)?;
        create(i, d, None)?;
        r.test = true;
        run(&r)?;
        r.test = false;
        r.nonce = unique();
        if let Err(e) = r.replace(&names, pack) {
            let path = i.root.join("instance.json");
            if let Ok(mut state) = state::load(&path) {
                state["status"] = json!("a-verifier");
                save(&path, &state, false)?;
            }
            r.receipt("failed", "a-verifier", &names)?;
            return Err(e);
        }
    }
    Ok(format!("{}\n", json!({"status":"passed","receipt":format!("restore-{}.json",r.nonce)})))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn destinations_and_scope() {
        let base = Path::new("/tempo/backups");
        for name in ["../other", "a/b", "x.partial", "/tmp/other", ".", "a b"] {
            assert!(guard(base, &base.join(name)).is_err())
        }
        let mut opts =
            Options::parse(&["--confirm-instance".into(), "1234567890abcdef".into()], &["confirm-instance"], &[])
                .unwrap();
        assert!(confirm(&super::super::tests::instance(true), &opts).is_ok());
        assert!(confirm(&super::super::tests::instance(false), &opts).is_err());
        opts.0.insert("confirm-instance".into(), "unknown".into());
        assert!(confirm(&super::super::tests::instance(true), &opts).is_err());
    }
    #[test]
    fn framing_matches_migrations() {
        assert!(SQL.contains("REPEATABLE READ READ ONLY") && SQL.contains("@tempo-backup-v1:complete"));
        assert!(!SQL.contains("INSERT") && !SQL.contains("UPDATE ") && !SQL.contains("DELETE "));
    }
}

#[cfg(test)]
#[tokio::test]
#[ignore = "PostgreSQL 18 jetable et outils locaux pg_dump, pg_restore, psql"]
async fn restore_local_copy_and_compare_all_tables() {
    let raw = std::env::var("DATABASE_URL").unwrap();
    let target = crate::tenant::reset_url_target(&raw, "dev").unwrap_or_else(|_| panic!("cible"));
    let url = url::Url::parse(&raw).unwrap();
    assert!(
        target.host == "127.0.0.1"
            && target.database_name == "tempo_rust_test"
            && url.username() == "tempo"
            && url.query().is_none()
    );
    let mut db = sqlx::PgConnection::connect(&raw).await.unwrap_or_else(|_| panic!("connexion de test"));
    use sqlx::Connection;
    let ok=sqlx::query_scalar::<_,bool>(r#"SELECT current_database()='tempo_rust_test' AND current_user='tempo' AND host(inet_server_addr())='127.0.0.1' AND NOT EXISTS(SELECT FROM "User")"#).fetch_one(&mut db).await.unwrap();
    assert!(ok);
    let pw = percent_encoding::percent_decode_str(url.password().unwrap()).decode_utf8().unwrap();
    let name = format!("tempo_proof_{}_test", unique());
    let command = |app: &str, database: &str| {
        let p = Path::new("/opt/homebrew/opt/libpq/bin").join(app);
        let mut c = if cfg!(target_os = "macos") && p.is_file() { Command::new(p) } else { Command::new(app) };
        c.env_clear()
            .env("PGPASSWORD", pw.as_ref())
            .env("PGOPTIONS", "-c timezone=UTC -c datestyle=ISO,YMD -c extra_float_digits=3")
            .args(["-w", "-h", "127.0.0.1", "-p", &url.port().unwrap().to_string(), "-U", "tempo", "-d", database]);
        c
    };
    let psql = |database: &str| {
        let mut cmd = command("psql", database);
        cmd.args(["-X", "-qAt", "-v", "ON_ERROR_STOP=1"]);
        cmd
    };
    let temp = std::env::temp_dir().join(&name);
    fs::DirBuilder::new().mode(0o700).create(&temp).unwrap();
    let work = Work(temp);
    let prefix = |key: &str| work.0.join(key);
    let original = &target.database_name;
    let dump = prefix("copy.dump");
    fingerprint(psql(original), &prefix("a")).unwrap();
    save_stream(command("pg_dump", original).args(["--format=custom", "--no-owner", "--no-privileges"]), &dump)
        .unwrap();
    sqlx::query(&format!("CREATE DATABASE {name} TEMPLATE template0")).execute(&mut db).await.unwrap();
    let result = || -> Result<()> {
        feed(
            command("pg_restore", &name).args([
                "--no-owner",
                "--no-privileges",
                "--exit-on-error",
                "--single-transaction",
            ]),
            &dump,
        )?;
        fingerprint(psql(&name), &prefix("b"))?;
        for ext in ["fingerprints.tsv", "migrations.tsv"] {
            let before = read(&prefix(&format!("a.{ext}")), true, 1 << 20)?;
            let after = read(&prefix(&format!("b.{ext}")), true, 1 << 20)?;
            if before != after {
                return Err(FAILED);
            }
            if ext == "migrations.tsv" {
                assert_eq!(before.split(|b| *b == b'\n').filter(|s| !s.is_empty()).count(), 73);
            }
        }
        Ok(())
    };
    let result = result();
    sqlx::query(&format!("DROP DATABASE {name}")).execute(&mut db).await.unwrap();
    assert!(result.is_ok());
}
pub(super) fn history(i: &Instance, d: &Docker) -> Result<Value> {
    let ctx = Context::new(i, d)?;
    let mut snapshot = json!({});
    for env in STAGES {
        let name = format!("tempo_{env}{}", i.suffix());
        let migrations=ctx.sql(false,&name,r#"SELECT COALESCE(json_agg(json_build_object('name',migration_name,'checksum',checksum,'finished',finished_at IS NOT NULL,'rolledBack',rolled_back_at IS NOT NULL) ORDER BY migration_name COLLATE "C",id),'[]') FROM public._prisma_migrations"#)?;
        snapshot[env] = serde_json::from_str(&migrations).map_err(|_| FAILED)?;
    }
    Ok(snapshot)
}

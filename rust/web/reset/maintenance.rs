//! Commande opérateur ponctuelle. L'état confirmé par PostgreSQL prime sur
//! le dernier point écrit sur disque si la connexion tombe pendant le commit.
use super::{database::Operator, files::Checked, *};
use std::{
    collections::BTreeMap,
    io::{IsTerminal, Read},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::process::Command;

const ROOT: &str = "/home/ddd/apps/tempo";
#[derive(PartialEq, Eq, Clone, Copy)]
enum Mode {
    Inspect,
    Execute,
    Reopen,
    Resume,
}
struct Options<'a> {
    mode: Mode,
    env: &'a str,
    id: &'a str,
}
fn invalid() -> Problem {
    fail("reset_cli", "Commande, installation ou état de maintenance incohérent.")
}
fn token(id: &str) -> bool {
    id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
fn parse(args: &[String]) -> Result<Options<'_>> {
    let [cmd, a, b, c, d] = args else { return Err(invalid()) };
    let mode = match cmd.as_str() {
        "inspect" => Mode::Inspect,
        "execute" => Mode::Execute,
        "resume" => Mode::Resume,
        "reopen" => Mode::Reopen,
        _ => return Err(invalid()),
    };
    let (env, id) = match (a.as_str(), c.as_str()) {
        ("--environment", "--request") => (b, d),
        ("--request", "--environment") => (d, b),
        _ => return Err(invalid()),
    };
    if !matches!(env.as_str(), "dev" | "staging" | "prod") || !(16..=128).contains(&id.len()) || !token(id) {
        return Err(invalid());
    }
    Ok(Options { mode, env, id })
}
fn input(id: &str, stream: impl Read) -> Result<ResetExecutionInput> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        confirmation: String,
        nonce: String,
    }
    let mut raw = Vec::new();
    stream.take(2049).read_to_end(&mut raw).checked()?;
    if raw.len() > 2048 {
        return Err(invalid());
    }
    let Input { confirmation, nonce } = serde_json::from_slice(&raw).checked()?;
    if nonce.len() != 43 || !token(&nonce) || confirmation.encode_utf16().count() > 300 {
        return Err(invalid());
    }
    Ok(ResetExecutionInput { request_id: id.into(), nonce, confirmation })
}
fn config(raw: &str) -> Result<BTreeMap<String, String>> {
    // dotenv d'origine ne substitue pas les variables du processus appelant.
    let marker = format!("__TEMPO_{}__", Uuid::new_v4().simple());
    let literal = raw.replace('$', &marker);
    let mut map = BTreeMap::new();
    for row in dotenvy::from_read_iter(literal.as_bytes()) {
        let (key, value) = row.checked()?;
        if map.insert(key, value.replace(&marker, "$")).is_some() {
            return Err(invalid());
        }
    }
    Ok(map)
}
struct Installation {
    shared: PathBuf,
    repo: PathBuf,
    config: Config,
    source: String,
    db: Operator,
    service: String,
}
impl Installation {
    fn load(opts: &Options) -> Result<Self> {
        let root = Path::new(ROOT);
        let shared = root.join("shared");
        files::canonical(&shared)?;
        let repo = root.join("repo-jobs");
        files::canonical(&repo)?;
        let source = files::text(&shared.join(format!("env.{}", opts.env)), 65536)?;
        let values = config(&source)?;
        let get = |k: &str| values.get(k).cloned().unwrap_or_default();
        if get("TEMPO_ENV") != opts.env {
            return Err(invalid());
        }
        let url = Url::parse(&get("DATABASE_URL")).checked()?;
        let config = Config::from_values(get).checked()?;
        let target = config.reset.target.clone().ok_or_else(invalid)?;
        let runtime = percent_encoding::percent_decode_str(url.username()).decode_utf8().checked()?.into_owned();
        if url.path() != format!("/{}", target.database_name)
            || url.query().is_some()
            || url.password().is_none_or(str::is_empty)
            || runtime.is_empty()
            || runtime == "tempo_su"
            || runtime.chars().any(char::is_control)
            || target.database_name.bytes().any(|b| b.is_ascii_uppercase())
            || config.uploads != shared.join(format!("uploads-{}", opts.env))
        {
            return Err(invalid());
        }
        if opts.mode != Mode::Resume || config.uploads.try_exists().checked()? {
            files::canonical(&config.uploads)?
        }
        let password = files::text(&shared.join("postgres/superuser.pw"), 65536)?.trim().to_owned();
        if password.is_empty() {
            return Err(invalid());
        }
        let db = Operator { runtime, target, password, app: format!("tempo-reset-core-{}", opts.id) };
        let service = if opts.env == "prod" { "tempo.service".into() } else { format!("tempo-{}.service", opts.env) };
        Ok(Self { shared, repo, config, source, db, service })
    }
    async fn assert_source(&self) -> Result<()> {
        let release = &self.config.reset.release;
        let env = self.config.environment;
        let marker = std::fs::read_to_string(Path::new(ROOT).join("current/source-commit")).checked()?;
        if !release_id(release)
            || marker.trim() != release
            || files::text(&self.shared.join(format!("env.{env}")), 65536)? != self.source
        {
            return Err(invalid());
        }
        files::canonical(&self.repo)?;
        for (args, value) in [
            (&["rev-parse", "--verify", "HEAD^{commit}"][..], release.as_str()),
            (&["status", "--porcelain=v1"][..], ""),
        ] {
            let out = Command::new("/usr/bin/git")
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .current_dir(&self.repo)
                .args(args)
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output()
                .await
                .checked()?;
            if !out.status.success() || String::from_utf8_lossy(&out.stdout).trim() != value {
                return Err(invalid());
            }
        }
        Ok(())
    }
    async fn jobs_stopped(&self) -> Result<()> {
        let mut count = 0;
        for entry in self.repo.join("deploy/vps").read_dir().checked()? {
            let name = entry.checked()?.file_name().into_string().checked()?;
            if !name.starts_with("tempo") || !name.ends_with(".timer") {
                continue;
            }
            if !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.@-".contains(&b))
                || system("is-active", &name).await?
                || system("is-enabled", &name).await?
                || system("is-active", &format!("{}.service", name.trim_end_matches(".timer"))).await?
            {
                return Err(fail("reset_jobs", "Des tâches restent actives ou programmées."));
            }
            count += 1;
        }
        if count == 0 {
            return Err(invalid());
        }
        Ok(())
    }
    async fn open(&self, conn: &mut PgConnection, j: &Journal) -> Result<()> {
        self.assert_source().await?;
        if j.target != inventory::physical(&self.config, conn).await? {
            return Err(invalid());
        }
        self.db.limit(conn, j.connection_limit).await?;
        if j.service_was_active {
            system("start", &self.service).await?;
        }
        Ok(())
    }
}

async fn system(action: &str, unit: &str) -> Result<bool> {
    let mut cmd = Command::new("/usr/bin/systemctl");
    cmd.arg("--user").arg(action);
    if action.starts_with("is-") {
        cmd.arg("--quiet");
    }
    let code = cmd
        .arg(unit)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .status()
        .await
        .checked()?
        .code();
    match (action, code) {
        (_, Some(0)) => Ok(true),
        ("is-active" | "is-enabled", Some(3 | 4)) | ("is-enabled", Some(1)) => Ok(false),
        _ => Err(invalid()),
    }
}
#[derive(Serialize, Deserialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum Stage {
    Locked,
    BarrierPending,
    Barrier,
    BackupVerified,
    Executing,
    UploadsPending,
    Completed,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Journal {
    version: u8,
    request_id: String,
    target: ResetPhysicalTarget,
    plan: ResetOperation,
    phase: Stage,
    connection_limit: i32,
    service_was_active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    backup: Option<VerifiedResetBackup>,
}
impl Journal {
    fn save(&mut self, dir: &Path, phase: Stage) -> Result<()> {
        self.phase = phase;
        files::store_json(&dir.join("operation.json"), self, phase != Stage::Locked)
    }
    fn committed(&self, op: &ResetOperation) -> Result<&VerifiedResetBackup> {
        let proof = self.backup.as_ref().ok_or_else(invalid)?;
        if !matches!(op.status, ResetPhase::DatabaseResetUploadsPending | ResetPhase::Completed)
            || op.restore_receipt_sha256.as_ref() != Some(&proof.restore_receipt_sha256)
            || self.target != op.target
            || op.request_id != self.request_id
            || proof.operation_id != self.request_id
            || proof.plan_digest != op.plan_digest
        {
            return Err(invalid());
        }
        Ok(proof)
    }
    async fn can_reopen(&self, op: &ResetOperation, conn: &mut PgConnection, dir: &Path) -> Result<()> {
        if matches!(self.phase, Stage::UploadsPending | Stage::Completed)
            || (matches!(self.phase, Stage::Executing | Stage::BackupVerified) && self.backup.is_none())
            || !matches!(op.status, ResetPhase::Prepared | ResetPhase::Expired | ResetPhase::Cancelled)
            || op.target != self.target
        {
            return Err(invalid());
        }
        if let Some(proof) = &self.backup {
            let receipt = files::verify(dir, proof)?;
            if receipt["database"] != database::fingerprint(conn).await? {
                return Err(invalid());
            }
        }
        Ok(())
    }
}

impl Installation {
    async fn maintain(
        &self,
        opt: &Options<'_>,
        input: Option<&ResetExecutionInput>,
        conn: &mut PgConnection,
    ) -> Result<Option<VerifiedResetBackup>> {
        let _locks = files::lease(&self.shared)?;
        self.assert_source().await?;
        let root = self.shared.join("reset-backups");
        files::directory(&root, !root.try_exists().checked()?)?;
        let dir = root.join(opt.id);
        let uploads = &self.config.uploads;
        let limit = self.db.check(conn).await?;
        let target = inventory::physical(&self.config, conn).await?;
        let mut j = if let Some(input) = input {
            let plan = operator::validate(&self.config, conn, input).await?;
            if plan.target != target {
                return Err(invalid());
            }
            self.jobs_stopped().await?;
            let active = system("is-active", &self.service).await?;
            files::directory(&dir, true)?;
            let mut j = Journal {
                version: 1,
                request_id: opt.id.into(),
                target,
                plan,
                phase: Stage::Locked,
                connection_limit: limit,
                service_was_active: active,
                backup: None,
            };
            j.save(&dir, Stage::Locked)?;
            j
        } else {
            files::directory(&dir, false)?;
            let j: Journal = files::json_file(&dir.join("operation.json"))?;
            if j.version != 1
                || j.request_id != opt.id
                || j.target != target
                || j.plan.target != target
                || j.plan.request_id != opt.id
            {
                return Err(invalid());
            }
            let op = operator::read(conn, opt.id).await?;
            if opt.mode == Mode::Reopen {
                j.can_reopen(&op, conn, &dir).await?;
                self.open(conn, &j).await?;
                return Ok(j.backup);
            }
            let proof = j.committed(&op)?;
            files::verify(&dir, proof)?;
            if j.phase == Stage::Completed
                && op.status == ResetPhase::Completed
                && limit == j.connection_limit
                && (!j.service_was_active || system("is-active", &self.service).await?)
            {
                return Ok(j.backup);
            }
            j
        };
        let mut source = uploads.clone();
        if opt.mode == Mode::Resume && !source.try_exists().checked()? {
            source = dir.join(format!("uploads-{}.quarantine", opt.env));
        }
        files::canonical(&source)?;
        if source.metadata().checked()?.dev() != dir.metadata().checked()?.dev() {
            return Err(invalid());
        }
        self.jobs_stopped().await?;
        if system("is-active", &self.service).await? {
            system("stop", &self.service).await?;
        }
        if system("is-active", &self.service).await? {
            return Err(invalid());
        }
        if input.is_some() {
            j.save(&dir, Stage::BarrierPending)?;
        }
        self.db.isolate(conn).await?;
        if let Some(input) = input {
            j.save(&dir, Stage::Barrier)?;
            if operator::validate(&self.config, conn, input).await? != j.plan {
                return Err(invalid());
            }
            j.backup = Some(self.db.backup(conn, &dir, uploads, &j.plan).await?);
            j.save(&dir, Stage::BackupVerified)?;
            j.save(&dir, Stage::Executing)?;
            self.assert_source().await?;
            let proof = j.backup.as_ref().ok_or_else(invalid)?;
            let receipt = files::verify(&dir, proof)?;
            if receipt["uploads"] != files::fingerprint(uploads)?
                || receipt["database"] != database::fingerprint(conn).await?
            {
                return Err(invalid());
            }
            operator::execute(&self.config, conn, input, proof).await?;
            let op = operator::read(conn, opt.id).await?;
            j.committed(&op)?;
            if op.status != ResetPhase::DatabaseResetUploadsPending {
                return Err(invalid());
            }
            j.save(&dir, Stage::UploadsPending)?;
        }
        let proof = j.committed(&operator::read(conn, opt.id).await?)?;
        let receipt = files::verify(&dir, proof)?;
        files::quarantine(&dir, uploads, opt.env, &receipt["uploads"])?;
        operator::complete(&self.config, conn, opt.id, &proof.restore_receipt_sha256).await?;
        let op = operator::read(conn, opt.id).await?;
        j.committed(&op)?;
        if op.status != ResetPhase::Completed {
            return Err(invalid());
        }
        j.save(&dir, Stage::Completed)?;
        self.open(conn, &j).await?;
        Ok(j.backup)
    }
}
async fn run(opts: &Options<'_>) -> Result<Value> {
    let id = opts.id;
    let data = if opts.mode == Mode::Execute {
        let stdin = std::io::stdin();
        if stdin.is_terminal() {
            return Err(invalid());
        }
        Some(input(id, stdin.lock())?)
    } else {
        None
    };
    let install = Installation::load(opts)?;
    install.assert_source().await?;
    let mut conn = install.db.connect(&install.db.target.database_name).await?;
    if opts.mode == Mode::Inspect {
        install.db.check(&mut conn).await?;
        let op = operator::read(&mut conn, id).await?;
        if op.target != inventory::physical(&install.config, &mut conn).await? {
            return Err(invalid());
        }
        return Ok(
            json!({"requestId":id,"status":op.status,"target":op.target,"expiresAt":op.expires_at,"release":op.release}),
        );
    }
    let proof = install.maintain(opts, data.as_ref(), &mut conn).await?;
    let result = if opts.mode == Mode::Reopen { "reopened" } else { "completed" };
    Ok(json!({"requestId":id,"result":result,"restoreReceiptSha256":proof.map(|p|p.restore_receipt_sha256)}))
}

pub async fn reset_environment(args: &[String]) -> std::result::Result<Value, &'static str> {
    let opt = parse(args).map_err(
        |_| "Usage : tempo reset-environment inspect|execute|reopen|resume --environment dev|staging|prod --request ID",
    )?;
    run(&opt).await.map_err(|_|"Maintenance refusée ou interrompue. Vérifiez le journal privé et gardez la cible fermée si son état est incertain.")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_target_and_input() {
        let args = |s: &str| s.split_ascii_whitespace().map(str::to_owned).collect::<Vec<_>>();
        let id = "a_bCdEf-12345678";
        for mode in ["inspect", "execute", "resume", "reopen"] {
            assert!(parse(&args(&format!("{mode} --request {id} --environment dev"))).is_ok());
        }
        for options in [
            "--request ../badbadbadbadbad --environment dev",
            "--environment prod --environment dev",
            "--environment test --request a_bCdEf-12345678",
        ] {
            assert!(parse(&args(&format!("execute {options}"))).is_err());
        }
        let mut value = json!({"nonce":"a".repeat(43),"confirmation":"OK"});
        assert!(input(id, value.to_string().as_bytes()).is_ok());
        value["extra"] = json!(true);
        assert!(input(id, value.to_string().as_bytes()).is_err());
        assert!(input(id, &vec![32u8; 2049][..]).is_err());
        assert!(input(id, br#"{"nonce":"abc","confirmation":""}"#.as_slice()).is_err());
    }
    #[test]
    fn config_never_interpolates_process() {
        let data = config("A=$HOME\nB='${USER}'\n").unwrap_or_else(|_| panic!("configuration"));
        assert_eq!(data["A"], "$HOME");
        assert_eq!(data["B"], "${USER}");
        assert!(config("A=a\nA=b\n").is_err());
    }
}

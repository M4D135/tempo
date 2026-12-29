//! Gestion des instances Linux. Le fichier d'état décide des noms de
//! conteneurs, des volumes et de l'origine publique pour chaque opération.
use super::*;
use std::{
    collections::BTreeMap,
    os::unix::fs::DirBuilderExt,
    path::{Component, PathBuf},
};
mod addresses;
mod docker;
mod host;
mod install;
pub(super) mod launcher;
pub(super) mod offline;
mod proxy;
mod relay_service;
mod render;
mod snapshot;
mod tasks;
mod update;
mod watch;
use docker::Docker;
const STAGES: [&str; 3] = ["prod", "dev", "staging"];
const DIR: &str = "Répertoire d’instance invalide ou non privé.";
const SCOPE: &str = "Cette opération ne correspond pas à l’instance.";
const BUSY: &str = "Une autre opération est en cours sur cette instance.";
struct Options(BTreeMap<String, String>);
impl Options {
    fn parse(args: &[String], keys: &[&str], flags: &[&str]) -> Result<Self> {
        let mut map = BTreeMap::new();
        let mut iter = args.iter();
        while let Some(k) = iter.next() {
            let name = k.strip_prefix("--").ok_or(INVALID)?;
            let value = if flags.contains(&name) {
                String::new()
            } else if keys.contains(&name) || matches!(name, "state-dir" | "pack-root") {
                iter.next()
                    .filter(|v| !v.is_empty() && !v.starts_with("--") && !v.chars().any(char::is_control))
                    .ok_or(INVALID)?
                    .to_string()
            } else {
                return Err(INVALID);
            };
            if map.insert(name.into(), value).is_some() {
                return Err(INVALID);
            }
        }
        Ok(Self(map))
    }
    fn has(&self, k: &str) -> bool {
        self.0.contains_key(k)
    }
    fn get<'a>(&'a self, k: &str, default: &'a str) -> &'a str {
        self.0.get(k).map(|s| s.as_str()).unwrap_or(default)
    }
    fn require(&self, k: &str) -> Result<&str> {
        self.0.get(k).map(|s| s.as_str()).ok_or(INVALID)
    }
    fn state_dir(&self) -> Result<PathBuf> {
        let path = Path::new(self.require("state-dir")?);
        if !path.is_absolute()
            || path.parent().is_none()
            || path.components().any(|c| matches!(c, Component::ParentDir))
            || path.is_symlink()
        {
            return Err(DIR);
        }
        Ok(path.into())
    }
    fn initial(&self, manifest: &Value, id: &str) -> Result<Value> {
        let disposable = self.has("disposable-test");
        let first = self.has("first-run-setup");
        let has_admin = ["admin-email", "admin-first-name", "admin-last-name"].iter().any(|k| self.has(k));
        if first && has_admin {
            return Err(INVALID);
        }
        let profile = if disposable { "disposable-test" } else { "standard" };
        let host = if disposable { "tempo.test" } else { self.require("lan-host")? };
        if host.bytes().all(|c| c.is_ascii_digit() || c == b'.') {
            if host.parse::<std::net::Ipv4Addr>().is_err() {
                return Err(INVALID);
            }
        } else if host.split('.').any(|p| p.is_empty() || p.len() > 63 || p.starts_with('-') || p.ends_with('-')) {
            return Err(INVALID);
        }
        let bind = if disposable { "127.0.0.1" } else { self.get("lan-bind", "0.0.0.0") };
        let https = if disposable { "443" } else { self.get("https-port", "443") };
        let http = if disposable { "80" } else { self.get("http-port", "80") };
        let org = if first { self.get("organization", "tempo") } else { self.require("organization")? };
        let authority = if disposable { "127.0.0.1:3010" } else { "tempo-prod:3000" };
        let mut fields = vec![
            format!("profile={profile}"),
            format!("lanHost={host}"),
            format!("lanBind={bind}"),
            format!("httpsPort={https}"),
            format!("httpPort={http}"),
            format!("organization={org}"),
            "devAdminLogin=admin".to_string(),
            format!("authorityUrl=http://{authority}/api/internal/identity"),
        ];
        if first {
            fields.push("adminSetup=first-run".into())
        } else {
            for (field, key, default) in [
                ("adminEmail", "admin-email", ""),
                ("adminFirstName", "admin-first-name", "Administrateur"),
                ("adminLastName", "admin-last-name", "Tempo"),
            ] {
                fields.push(format!("{field}={}", self.get(key, default)));
            }
        }
        for (field, key) in [
            ("version", "version"),
            ("sourceSha", "sourceSha"),
            ("postgresImage", "images.postgres"),
            ("caddyImage", "images.caddy"),
        ] {
            fields.push(format!("{field}={}", scalar(&release::nested(manifest, key)?)?));
        }
        state::init(id, &fields)
    }
}
struct Instance {
    root: PathBuf,
    state: Value,
}
fn directory(path: &Path, new: bool) -> Result<()> {
    if new && !path.try_exists().map_err(|_| DIR)? {
        fs::DirBuilder::new().recursive(true).mode(0o700).create(path).map_err(|_| DIR)?;
    }
    let meta = path.symlink_metadata().map_err(|_| DIR)?;
    if !meta.is_dir() || meta.mode() & 0o077 != 0 || path.canonicalize().map_err(|_| DIR)? == Path::new("/") {
        return Err(DIR);
    }
    Ok(())
}
impl Instance {
    fn field(&self, name: &str) -> &str {
        self.state[name].as_str().unwrap_or_default()
    }
    fn disposable(&self) -> bool {
        self.state["profile"] == "disposable-test"
    }
    fn first(&self) -> bool {
        self.state["adminSetup"] == "first-run"
    }
    fn port(&self, stage: &str) -> u16 {
        if self.disposable() {
            match stage {
                "prod" => 3010,
                "dev" => 3011,
                _ => 3012,
            }
        } else {
            3000
        }
    }
    fn origin(&self) -> String {
        let host = self.field("lanHost");
        if self.state["httpsPort"] == 443 {
            format!("https://{host}")
        } else {
            format!("https://{host}:{}", self.state["httpsPort"])
        }
    }
    fn suffix(&self) -> &'static str {
        if self.disposable() { "_test" } else { "" }
    }
    fn runtime<'a>(&self, stage: &'a str) -> &'a str {
        if self.disposable() { "dev" } else { stage }
    }
    fn private(&self, name: &str) -> PathBuf {
        self.root.join("secrets").join(name)
    }
    fn admin_email(&self, stage: &str) -> String {
        if stage == "prod" {
            self.field("adminEmail").to_owned()
        } else {
            format!("{stage}-admin@{}.lan", self.field("organization"))
        }
    }
    fn lock(root: &Path, create: bool) -> Result<File> {
        directory(root, create)?;
        let file = File::open(root).map_err(|_| DIR)?;
        file.try_lock().map_err(|error| match error {
            std::fs::TryLockError::WouldBlock => BUSY,
            std::fs::TryLockError::Error(_) => DIR,
        })?;
        Ok(file)
    }
    fn open(root: PathBuf) -> Result<Self> {
        directory(&root, false)?;
        directory(&root.join("secrets"), false)?;
        let state = state::load(&root.join("instance.json"))?;
        let instance = Self { root, state };
        if instance.disposable()
            && (!instance.root.as_os_str().as_encoded_bytes().ends_with(b"_test")
                || read(&instance.root.join(".disposable-test"), true, 90)? != instance.field("instanceId").as_bytes())
        {
            return Err(SCOPE);
        }
        Ok(instance)
    }
    fn current(&self) -> Result<PathBuf> {
        let sha = self.state["release"]["sourceSha"].as_str().ok_or(SCOPE)?;
        let expected = self.root.join("releases").join(sha).join("pack");
        let p = release::verify(&self.root.join("current-package"))?;
        if expected.is_symlink()
            || p.root != expected.canonicalize().map_err(|_| SCOPE)?
            || p.manifest["sourceSha"] != sha
        {
            return Err(SCOPE);
        }
        Ok(p.root)
    }
    fn describe(&self) -> Value {
        json!({"instanceId":self.state["instanceId"],"origin":self.origin(),"status":self.state["status"],"version":self.state["release"]["version"],
            "profile":self.field("profile"),"firstRun":self.first()})
    }
}
// Le suivi des adresses peut encore détenir le verrou lors des premières sondes.
fn probe_lock(root: &Path, timeout: std::time::Duration) -> Result<File> {
    let start = std::time::Instant::now();
    loop {
        match Instance::lock(root, false) {
            Err(BUSY) if start.elapsed() < timeout => {
                let left = timeout.saturating_sub(start.elapsed());
                std::thread::sleep(left.min(std::time::Duration::from_millis(200)));
            }
            result => return result,
        }
    }
}
pub(super) fn run(args: &[String]) -> Result<String> {
    let (cmd, args) = args.split_first().ok_or(INVALID)?;
    if cmd == "menu" || cmd == "wizard" {
        let dir = std::env::current_exe().map_err(|_| READ)?;
        let mut opts = vec![if cmd == "menu" { "--menu".into() } else { "--assistant".into() }];
        opts.extend_from_slice(args);
        return launcher::launch(parent(&dir), None, &opts);
    }
    if cmd == "jobs" {
        return tasks::run(args);
    }
    if cmd == "install" {
        return install::run(args);
    }
    let opts = if cmd == "update" {
        Options::parse(args, &["package", "offline-dir"], &["plan"])?
    } else if cmd == "rollback" {
        Options::parse(args, &["receipt"], &["plan"])?
    } else if cmd == "backup" {
        Options::parse(args, &["dest"], &[])?
    } else if cmd == "restore" {
        Options::parse(args, &["from", "env", "confirm-instance"], &["disposable"])?
    } else if cmd == "identity-check" {
        Options::parse(args, &["phase"], &[])?
    } else if cmd == "addresses" {
        Options::parse(args, &["ajouter", "retirer", "suivi"], &["appliquer", "surveiller"])?
    } else {
        Options::parse(args, &[], &[])?
    };
    let root = opts.state_dir()?;
    if opts.has("surveiller") || opts.has("suivi") {
        if opts.0.len() != 2 {
            return Err(INVALID);
        }
        if opts.has("surveiller") {
            return watch::listen(&root);
        }
        let _lock = Instance::lock(&root, false)?;
        return watch::configure(&Instance::open(root)?, opts.require("suivi")?);
    }
    let _lock = if matches!(cmd.as_str(), "validate" | "health" | "identity-check") {
        probe_lock(&root, std::time::Duration::from_secs(30))?
    } else {
        Instance::lock(&root, false)?
    };
    let instance = Instance::open(root)?;
    match cmd.as_str() {
        "health" | "identity-setup" | "identity-check" | "bootstrap" | "migrate" | "addresses" | "backup"
        | "restore" | "update" | "rollback" => {
            instance.render(false)?;
            let docker = Docker::new(instance.current()?)?;
            match cmd.as_str() {
                "update" | "rollback" => return update::run(instance, docker, &opts, cmd == "rollback"),
                "backup" => {
                    let path = snapshot::create(&instance, &docker, opts.0.get("dest").map(String::as_str))?;
                    return Ok(format!("{}\n", json!({"backup":path})));
                }
                "restore" => return snapshot::restore(&instance, &docker, &opts),
                "addresses" => return addresses::run(&instance, &docker, &opts),
                "identity-setup" => {
                    docker.run_app(&instance, "prod", &["migrate-identity-host"], &[])?;
                    docker.applications(&instance)?;
                    docker.health(&instance)?;
                }
                "identity-check" => match opts.0.get("phase").map(String::as_str).unwrap_or("all") {
                    "pre" => docker.health(&instance)?,
                    "post" => docker.tls_health(&instance)?,
                    "all" => {
                        docker.health(&instance)?;
                        docker.tls_health(&instance)?;
                    }
                    _ => return Err(INVALID),
                },
                "bootstrap" => docker.bootstrap(&instance)?,
                "migrate" => docker.migrate(&instance)?,
                _ => {
                    docker.health(&instance)?;
                    docker.tls_health(&instance)?
                }
            }
            Ok(format!("{}\n", instance.describe()))
        }
        "certificate" => launcher::certificate(&instance),
        "access" => launcher::access(&instance.root),
        "validate" => {
            instance.render(false)?;
            Ok(format!("{}\n", instance.describe()))
        }
        _ => Err(INVALID),
    }
}
#[cfg(test)]
mod tests;

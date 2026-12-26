//! Exploitation du VPS. Les commandes de gestion sont distinctes de celles
//! de l'application et n'acceptent pas de répertoire de production arbitraire.
use crate::linux::{atomic, read};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use uuid::Uuid;
mod backup;
mod caddy;
mod install;
mod offsite;
mod provision;
mod publish;
mod refresh;
mod restore;
mod tasks;
mod transition;
const ROOT: &str = "/home/ddd/apps/tempo";
const INVALID: &str = "Commande ou paramètre VPS invalide.";
const FILE: &str = "Fichier ou répertoire de l’installation absent ou non conforme.";
const FAIL: &str = "Échec d’une commande système de maintenance.";
const SOURCE: &str = "La révision locale ne correspond pas à la version attendue.";
const LOCK: &str = "Une maintenance est déjà en cours.";
type Result<T> = std::result::Result<T, &'static str>;
type Vars = BTreeMap<String, String>;
pub(crate) fn config(raw: &str) -> Result<Vars> {
    let marker = format!("__TEMPO_{}__", Uuid::new_v4().simple());
    let literal = raw.replace('$', &marker);
    let mut map = Vars::new();
    for row in dotenvy::from_read_iter(literal.as_bytes()) {
        let (key, value) = row.map_err(|_| FILE)?;
        if map.insert(key, value.replace(&marker, "$")).is_some() {
            return Err(FILE);
        }
    }
    Ok(map)
}
fn dir(path: &Path) -> Result<()> {
    if !path.is_dir() || path.canonicalize().map_err(|_| FILE)? != path {
        return Err(FILE);
    }
    Ok(())
}
fn private(p: &Path) -> Result<String> {
    if p.canonicalize().map_err(|_| FILE)? != p
        || p.metadata().map_err(|_| FILE)?.uid() != rustix::process::getuid().as_raw()
    {
        return Err(FILE);
    }
    String::from_utf8(read(p, true, 65536)?).map_err(|_| FILE)
}
fn lock(root: &Path, name: &str, shared: bool) -> Result<File> {
    dir(root)?;
    let f = OpenOptions::new()
        .read(true)
        .write(true)
        .truncate(false)
        .create(true)
        .mode(0o600)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32)
        .open(root.join(name))
        .map_err(|_| FILE)?;
    let m = f.metadata().map_err(|_| FILE)?;
    if !m.is_file() || m.nlink() != 1 || m.uid() != rustix::process::getuid().as_raw() || m.mode() & 0o077 != 0 {
        return Err(FILE);
    }
    if shared { f.try_lock_shared() } else { f.try_lock() }.map_err(|_| LOCK)?;
    Ok(f)
}
fn call(cmd: &mut Command) -> Result<Vec<u8>> {
    let out = cmd.stdin(Stdio::null()).stderr(Stdio::null()).output().map_err(|_| FAIL)?;
    if !out.status.success() {
        return Err(FAIL);
    }
    Ok(out.stdout)
}
fn output(cmd: &mut Command) -> Result<String> {
    String::from_utf8(call(cmd)?).map(|s| s.trim().into()).map_err(|_| FAIL)
}
fn git(repo: &Path) -> Command {
    let mut cmd = Command::new("/usr/bin/git");
    cmd.env_clear().env("PATH", "/usr/bin:/bin").current_dir(repo);
    cmd
}
fn commit(s: &str) -> Result<&str> {
    if matches!(s.len(), 40 | 64) && s.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) {
        Ok(s)
    } else {
        Err(SOURCE)
    }
}
fn revision(repo: &Path) -> Result<String> {
    dir(repo)?;
    let id = output(git(repo).args(["rev-parse", "--verify", "HEAD^{commit}"]))?;
    commit(&id)?;
    if !output(git(repo).args(["status", "--porcelain=v1"]))?.is_empty()
        || Path::new(&output(git(repo).args(["rev-parse", "--show-toplevel"]))?) != repo
    {
        return Err(SOURCE);
    }
    Ok(id)
}
struct Site {
    root: PathBuf,
    shared: PathBuf,
    jobs: PathBuf,
    work: PathBuf,
}
impl Site {
    fn local() -> Result<Self> {
        let root = PathBuf::from(ROOT);
        if !cfg!(target_os = "linux")
            || rustix::process::geteuid().is_root()
            || std::env::var("HOME").as_deref() != Ok("/home/ddd")
        {
            return Err("Cette commande est réservée à l’installation VPS de Tempo.");
        }
        dir(&root)?;
        Ok(Self { shared: root.join("shared"), jobs: root.join("repo-jobs"), work: root.join("repo-work"), root })
    }
    fn active(&self) -> Result<PathBuf> {
        let path = self.root.join("current").canonicalize().map_err(|_| SOURCE)?;
        if path.parent() != Some(&self.root.join("releases")) || !path.is_dir() {
            return Err(SOURCE);
        }
        Ok(path)
    }
    fn marker(&self) -> Result<String> {
        let active = self.active()?;
        let raw = String::from_utf8(read(&active.join("source-commit"), false, 128)?).map_err(|_| SOURCE)?;
        Ok(commit(raw.trim_end_matches(['\n', '\r']))?.into())
    }
    fn source(&self) -> Result<()> {
        if self.marker()? != revision(&self.jobs)? {
            return Err(SOURCE);
        }
        let exe = std::env::current_exe().map_err(|_| SOURCE)?;
        if exe != self.active()?.join("prod/tempo") {
            return Err(SOURCE);
        }
        Ok(())
    }
    fn sync(&self) -> Result<()> {
        let id = self.marker()?;
        if !self.jobs.try_exists().map_err(|_| FILE)? {
            call(git(&self.work).args(["worktree", "add", "--detach", "--quiet"]).arg(&self.jobs).arg(&id))?;
        }
        if revision(&self.jobs)? != id {
            call(git(&self.jobs).args(["checkout", "--detach", "--quiet", &id]))?;
        }
        if revision(&self.jobs)? != self.marker()? {
            return Err(SOURCE);
        }
        Ok(())
    }
}
pub async fn run(args: &[String]) -> Result<()> {
    if args == ["deploy-from-mac"] {
        return publish::run().await;
    }
    let site = Site::local()?;
    match args {
        [op, opts @ ..] if op == "install" => install::run(&site, opts).await,
        [op] if op == "backup-offsite" => offsite::run(&site),
        [op] if op == "refresh-dev-from-prod" => refresh::run(&site),
        [op, opts @ ..] if op == "check-identity-transition" => transition::check(&site, opts).await,
        [op, path] if op == "validate-vhost" => caddy::validate(&site, Path::new(path)).await,
        [op] if op == "apply-vhosts" => caddy::apply().await,
        [op] if op == "assert-active-source" => site.source(),
        [op] if op == "sync-jobs-checkout" => {
            let _lease = lock(&site.shared, "maintenance.lock", false)?;
            site.sync()
        }
        [op, stage, file] if op == "restore-uploads" => restore::uploads(&site, stage, Path::new(file)),
        [op, flag, stage, file] if op == "backup" && flag == "--restore-uploads" => {
            restore::uploads(&site, stage, Path::new(file))
        }
        [op, opts @ ..] if op == "reconstruction-check" => restore::reconstruction(&site, opts).await,
        [op] if op == "backup" => {
            println!("{}", backup::create_set(&site)?);
            Ok(())
        }
        [op, rest @ ..] if op == "restore-test" => backup::verify(&site, backup::Mode::parse(rest)?).await,
        [op, name] if op == "task" => tasks::run(&site, name),
        [op, name] if op == "alert" => tasks::alert(&site, name).await,
        _ => Err(INVALID),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn constraints() {
        assert!(commit(&"a".repeat(40)).is_ok());
        assert!(commit(&"c".repeat(64)).is_ok());
        for v in ["", "HEAD", "main", "deadbeef", &"A".repeat(40), &"a".repeat(41)] {
            assert!(commit(v).is_err())
        }
        let root = std::env::temp_dir().canonicalize().unwrap().join(Uuid::new_v4().simple().to_string());
        fs::create_dir(&root).unwrap();
        let lease = lock(&root, "maintenance.lock", true).unwrap();
        assert!(lock(&root, "maintenance.lock", false).is_err());
        assert!(lock(&root, "maintenance.lock", true).is_ok());
        drop(lease);
        assert!(lock(&root, "maintenance.lock", false).is_ok());
        fs::remove_dir_all(&root).unwrap();
    }
}

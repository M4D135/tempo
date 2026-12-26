//! Commande opérateur réservée au Mac. Le transfert impose une avance rapide
//! depuis la révision confirmée sur le VPS et un bundle Git vérifié.
use super::*;
const REPO: &str = "/home/ddd/apps/tempo/repo-work";
const INCOMING: &str = "/home/ddd/apps/tempo/incoming";
const SSH: &[&str] = &["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes"];
fn remote(args: &[&str]) -> Result<String> {
    if args.iter().any(|a| a.is_empty() || !a.bytes().all(|b| b.is_ascii_alphanumeric() || b"._/-:=".contains(&b))) {
        return Err(INVALID);
    }
    output(Command::new("ssh").args(SSH).arg("amiga").args(args))
}
fn checked_sha(value: &str) -> Result<()> {
    if commit(value)?.len() == 40 { Ok(()) } else { Err(SOURCE) }
}
fn transfer(root: &Path, from: &str, to: &str, partial: &str) -> Result<()> {
    let temp = backup::Temp::new(&std::env::temp_dir())?;
    let bundle = temp.0.join("tempo.bundle");
    let run = |args: &[&str]| call(Command::new("git").current_dir(root).args(args));
    let local = bundle.to_str().ok_or(FILE)?;
    run(&["bundle", "create", local, "main", &format!("^{from}")])?;
    run(&["bundle", "verify", local])?;
    let digest = crate::artifacts::file_digest(&bundle).map_err(|_| FILE)?;
    remote(&["mkdir", "-p", "-m", "700", INCOMING])?;
    call(Command::new("scp").args(SSH).arg("-q").arg(&bundle).arg(format!("amiga:{partial}")))?;
    if remote(&["sha256sum", "--", partial])? != format!("{digest}  {partial}") {
        return Err(FILE);
    }
    remote(&["git", "-C", REPO, "bundle", "verify", partial])?;
    if !remote(&["git", "-C", REPO, "status", "--porcelain=v1"])?.is_empty()
        || remote(&["git", "-C", REPO, "rev-parse", "HEAD"])? != from
    {
        return Err(SOURCE);
    }
    remote(&["git", "-C", REPO, "fetch", partial, "refs/heads/main:refs/remotes/origin/main"])?;
    if remote(&["git", "-C", REPO, "rev-parse", "refs/remotes/origin/main"])? != to {
        return Err(SOURCE);
    }
    remote(&["git", "-C", REPO, "merge", "--ff-only", "refs/remotes/origin/main"])?;
    Ok(())
}
pub(super) async fn public_health() -> Result<()> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| FAIL)?;
    let response = client.get("https://tempo.estrasse.fr/api/health").send().await.map_err(|_| FAIL)?;
    if !response.status().is_success() {
        return Err(FAIL);
    }
    let result: serde_json::Value =
        serde_json::from_slice(&response.bytes().await.map_err(|_| FAIL)?).map_err(|_| FAIL)?;
    if result["status"] != "ok" || result["environment"] != "prod" {
        return Err(FAIL);
    }
    Ok(())
}
pub(super) async fn run() -> Result<()> {
    if !cfg!(target_os = "macos") {
        return Err(INVALID);
    }
    let root = PathBuf::from(output(Command::new("git").args(["rev-parse", "--show-toplevel"]))?);
    let id = revision(&root)?;
    checked_sha(&id)?;
    let repo = |args: &[&str]| output(Command::new("git").current_dir(&root).args(args));
    if repo(&["branch", "--show-current"])? != "main" {
        return Err(SOURCE);
    }
    repo(&["push", "--porcelain", "origin", "main"])?;
    if repo(&["ls-remote", "origin", "refs/heads/main"])?.split_whitespace().next() != Some(id.as_str())
        || revision(&root)? != id
    {
        return Err(SOURCE);
    }
    let base = remote(&["git", "-C", REPO, "rev-parse", "HEAD"])?;
    checked_sha(&base)?;
    repo(&["merge-base", "--is-ancestor", &base, &id])?;
    if base != id {
        let partial = format!("{INCOMING}/.tempo-{id}-{}.bundle.partial", Uuid::new_v4().simple());
        let res = transfer(&root, &base, &id, &partial);
        let _ = remote(&["rm", "-f", "--", &partial]);
        res?;
    }
    if remote(&["git", "-C", REPO, "rev-parse", "HEAD"])? != id
        || !remote(&["git", "-C", REPO, "status", "--porcelain=v1"])?.is_empty()
    {
        return Err(SOURCE);
    }
    remote(&[
        "systemd-run",
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        "-p",
        "MemoryHigh=6G",
        "-p",
        "MemoryMax=8G",
        "-p",
        "CPUWeight=25",
        "nice",
        "-n",
        "10",
        "/home/ddd/.cargo/bin/cargo",
        "build",
        "--locked",
        "--release",
        "--bin",
        "tempo",
        "--manifest-path",
        "/home/ddd/apps/tempo/repo-work/Cargo.toml",
    ])?;
    if remote(&["git", "-C", REPO, "rev-parse", "HEAD"])? != id {
        return Err(SOURCE);
    }
    remote(&["/home/ddd/apps/tempo/repo-work/target/release/tempo", "vps", "install"])?;
    if remote(&["cat", "/home/ddd/apps/tempo/current/source-commit"])? != id {
        return Err(SOURCE);
    }
    public_health().await
}

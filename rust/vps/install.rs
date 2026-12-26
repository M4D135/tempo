//! Mise en service depuis un checkout propre. Les contrôles précèdent la
//! migration de production. Une activation ratée conserve les données migrées
//! et restaure l'ancien code, compatible avec les migrations additives.
use super::*;
use backup::{Db, Mode, PG, Temp};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
mod activation;
const SCOPE: &str = "TEMPO_INSTALL_SCOPE";
const TOOLS: &str = "/home/ddd/.cargo/bin:/usr/lib/postgresql/16/bin:/usr/local/bin:/usr/bin:/bin";
const GATE: &str = "La vérification de la version candidate a échoué.";
#[derive(Debug, PartialEq, Eq)]
enum Action {
    Update,
    First,
    Provision,
}
impl Action {
    fn parse(args: &[String]) -> Result<Self> {
        match args {
            [] => Ok(Self::Update),
            [flag] if flag == "--initialize-prod" => Ok(Self::First),
            [flag] if flag == "--provision-only" => Ok(Self::Provision),
            _ => Err(INVALID),
        }
    }
}
fn valid_scope(unit: &str, groups: &str) -> bool {
    unit.strip_prefix("tempo-install-")
        .and_then(|v| v.strip_suffix(".scope"))
        .is_some_and(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        && groups.lines().any(|line| line.rsplit_once('/').is_some_and(|(_, v)| v == unit))
}
fn scoped(args: &[String]) -> Result<bool> {
    if let Some(value) = std::env::var_os(SCOPE) {
        let raw = fs::read_to_string("/proc/self/cgroup").map_err(|_| FAIL)?;
        if !valid_scope(value.to_str().ok_or(FAIL)?, &raw) {
            return Err(FAIL);
        }
        return Ok(true);
    }
    let unit = format!("tempo-install-{}.scope", Uuid::new_v4().simple());
    let status = Command::new("/usr/bin/systemd-run")
        .args([
            "--user",
            "--scope",
            "--quiet",
            "--collect",
            "--unit",
            &unit,
            "-p",
            "MemoryHigh=6G",
            "-p",
            "MemoryMax=8G",
            "-p",
            "CPUWeight=25",
            "/usr/bin/env",
            &format!("{SCOPE}={unit}"),
            "/usr/bin/nice",
            "-n",
            "10",
        ])
        .arg(std::env::current_exe().map_err(|_| SOURCE)?)
        .args(["vps", "install"])
        .args(args)
        .status()
        .map_err(|_| FAIL)?;
    if status.success() { Ok(false) } else { Err(FAIL) }
}
fn check_source(site: &Site, id: &str) -> Result<()> {
    if revision(&site.work)? != id {
        return Err(SOURCE);
    }
    Ok(())
}
fn compile(site: &Site, id: &str) -> Result<PathBuf> {
    let app = site.work.join("target/release/tempo");
    let mut c = Command::new("/home/ddd/.cargo/bin/cargo");
    c.args(["build", "--locked", "--bin", "tempo", "--release"]);
    verify(site, &mut c)?;
    let executable = std::env::current_exe().map_err(|_| SOURCE)?;
    if executable != app
        || fs::metadata("/proc/self/exe").map_err(|_| SOURCE)?.ino() != fs::metadata(&app).map_err(|_| SOURCE)?.ino()
    {
        return Err("Relancez la commande avec le binaire issu de cette révision.");
    }
    check_source(site, id)?;
    Ok(app)
}
fn verify(site: &Site, cmd: &mut Command) -> Result<()> {
    let status = cmd
        .current_dir(&site.work)
        .env_clear()
        .env("PATH", TOOLS)
        .env("HOME", "/home/ddd")
        .env("TEMPO_PG_BIN", PG)
        .stdin(Stdio::null())
        .status()
        .map_err(|_| GATE)?;
    if status.success() { Ok(()) } else { Err(GATE) }
}
fn checks(site: &Site, app: &Path, id: &str) -> Result<()> {
    let skip = |k| std::env::var(k).as_deref() == Ok("1");
    let audit = if skip("TEMPO_SKIP_AUDIT") {
        "skipped"
    } else {
        verify(site, Command::new("cargo").args(["audit", "--deny", "warnings"]))?;
        "passed"
    };
    atomic(
        &site.root.join(".last-audit"),
        format!("audit={audit} {}\n", chrono::Utc::now().to_rfc3339()).as_bytes(),
        false,
    )?;
    let status = if skip("TEMPO_SKIP_GATE") {
        "gate=skipped\n"
    } else {
        verify(site, Command::new("cargo").args(["fmt", "--all", "--check"]))?;
        verify(site, Command::new("cargo").args(["clippy", "--locked", "--all-targets", "--", "-D", "warnings"]))?;
        verify(
            site,
            Command::new("cargo").args([
                "clippy",
                "--locked",
                "-p",
                "tempo-ui",
                "--target",
                "wasm32-unknown-unknown",
                "--",
                "-D",
                "warnings",
            ]),
        )?;
        verify(site, Command::new(app).args(["verify", "--browser"]))?;
        "gate=passed\nbrowser=passed\n"
    };
    check_source(site, id)?;
    atomic(&site.root.join(".last-gate"), status.as_bytes(), false)
}
fn operator(site: &Site, app: &Path, env: &str, args: &[&str]) -> Result<()> {
    let mut cmd = Command::new(app);
    cmd.env_clear().envs(refresh::environment(site, env)?).env("PATH", TOOLS).current_dir(&site.work).args(args);
    if args.first() == Some(&"bootstrap-prod") {
        cmd.env("TEMPO_BOOTSTRAP_CREDENTIALS_FILE", site.shared.join("bootstrap-admin.credentials"));
    }
    call(&mut cmd).map(|_| ())
}
fn compatible(site: &Site, app: &Path, first: bool) -> Result<()> {
    operator(site, app, "prod", &["check-production-state", if first { "--empty" } else { "--initialized" }])?;
    if first {
        return Ok(());
    }
    let tmp = Temp::new(&site.shared)?;
    let path = tmp.0.join("applied");
    let names = Db::at(site, "tempo_su")?.sql(
        "tempo_prod",
        r#"SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL"#,
    )?;
    atomic(&path, names.as_bytes(), true)?;
    crate::migrations::check(&[
        "--applied".into(),
        path.to_str().ok_or(FILE)?.into(),
        "--dir".into(),
        site.work.join("prisma/migrations").to_str().ok_or(FILE)?.into(),
    ])
}
fn release(site: &Site, app: &Path, id: &str) -> Result<PathBuf> {
    let stage = Temp::new(&site.root.join("releases"))?;
    let root = &stage.0;
    for name in ["prod", "deploy", "deploy/vps"] {
        fs::DirBuilder::new().mode(0o700).create(root.join(name)).map_err(|_| FILE)?;
    }
    let bin = root.join("prod/tempo");
    fs::copy(app, &bin).map_err(|_| FILE)?;
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).map_err(|_| FILE)?;
    if crate::artifacts::file_digest(&bin).map_err(|_| FILE)? != crate::artifacts::file_digest(app).map_err(|_| FILE)? {
        return Err(SOURCE);
    }
    for item in fs::read_dir(site.work.join("deploy/vps")).map_err(|_| FILE)? {
        let f = item.map_err(|_| FILE)?;
        if !matches!(
            f.path().extension().and_then(|s| s.to_str()),
            Some("timer" | "service" | "Caddyfile" | "md" | "sql")
        ) {
            continue;
        }
        atomic(&root.join("deploy/vps").join(f.file_name()), &read(&f.path(), false, 1024 * 1024)?, true)?;
    }
    atomic(&root.join("source-commit"), format!("{id}\n").as_bytes(), true)?;
    for k in ["gate", "audit"] {
        atomic(&root.join(format!("{k}-status")), &read(&site.root.join(format!(".last-{k}")), true, 512)?, true)?;
    }
    let dest = site.root.join("releases").join(chrono::Local::now().format("%Y%m%dT%H%M%S").to_string());
    check_source(site, id)?;
    if dest.try_exists().map_err(|_| FILE)? || dest.is_symlink() {
        return Err(FILE);
    }
    fs::rename(root, &dest).map_err(|_| FILE)?;
    Ok(dest)
}
fn rotate(root: &Path, active: &Path, old: Option<&Path>) -> Result<()> {
    let mut dirs = vec![];
    for item in fs::read_dir(root).map_err(|_| FILE)? {
        let f = item.map_err(|_| FILE)?;
        if !f.file_type().map_err(|_| FILE)?.is_dir() || !backup::date(&f.file_name().to_string_lossy()) {
            continue;
        }
        let path = f.path();
        if let Ok(bytes) = read(&path.join("source-commit"), false, 128)
            && std::str::from_utf8(&bytes).is_ok_and(|s| commit(s.trim_end()).is_ok())
            && path.join("prod/tempo").is_file()
        {
            dirs.push(path)
        }
    }
    dirs.sort_unstable();
    for old_dir in dirs.iter().rev().skip(5) {
        if old_dir != active && Some(old_dir.as_path()) != old {
            fs::remove_dir_all(old_dir).map_err(|_| FILE)?;
        }
    }
    Ok(())
}
pub(super) async fn run(site: &Site, args: &[String]) -> Result<()> {
    let action = Action::parse(args)?;
    if !scoped(args)? {
        return Ok(());
    }
    let id = revision(&site.work)?;
    let app = compile(site, &id)?;
    provision::layout(site)?;
    let _lease = lock(&site.shared, "maintenance.lock", false)?;
    check_source(site, &id)?;
    provision::run(site)?;
    if action == Action::Provision {
        return Ok(());
    }
    let first = action == Action::First;
    compatible(site, &app, first)?;
    checks(site, &app, &id)?;
    let next = release(site, &app, &id)?;
    let app = next.join("prod/tempo");
    provision::access()?;
    let vhost = next.join("deploy/vps").join(caddy::NAME);
    caddy::validate(site, &vhost).await?;
    for env in ["dev", "staging"] {
        operator(site, &app, env, &["migrate"])?;
    }
    backup::create_set(site)?;
    backup::verify(site, if first { Mode::Empty } else { Mode::Migrate }).await?;
    check_source(site, &id)?;
    compatible(site, &app, first)?;
    operator(site, &app, "prod", &["migrate"])?;
    if first {
        operator(site, &app, "prod", &["bootstrap-prod", "--initialize-empty-production"])?;
    }
    operator(site, &app, "prod", &["check-production-state", "--initialized"])?;
    caddy::validate(site, &vhost).await?;
    let old = activation::activate(site, &next).await?;
    site.sync().map_err(|_| "Version activée. La copie des tâches doit être synchronisée.")?;
    activation::tasks(&next)?;
    rotate(&site.root.join("releases"), &next, old.as_deref())?;
    println!("Version active {id}");
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_first_installation() {
        assert_eq!(Action::parse(&[]), Ok(Action::Update));
        assert_eq!(Action::parse(&["--initialize-prod".into()]), Ok(Action::First));
        assert_eq!(Action::parse(&["--provision-only".into()]), Ok(Action::Provision));
        assert!(Action::parse(&["--initialize-prod".into(), "--provision-only".into()]).is_err());
        assert!(Action::parse(&["--skip-gate".into()]).is_err());
    }
    #[test]
    fn scope_must_match_process() {
        let unit = format!("tempo-install-{}.scope", Uuid::new_v4().simple());
        assert!(valid_scope(&unit, &format!("0::/user.slice/{unit}\n")));
        assert!(!valid_scope(&unit, &format!("0::/user.slice/{unit}/other")));
        assert!(!valid_scope(".scope", "0::/.scope"));
    }
}

use super::*;
use backup::{ERROR, PG, STAGES, Temp};
pub(super) fn service(env: &str) -> Result<(&'static str, u16)> {
    match env {
        "prod" => Ok(("tempo.service", 3400)),
        "dev" => Ok(("tempo-dev.service", 3401)),
        "staging" => Ok(("tempo-staging.service", 3402)),
        _ => Err(INVALID),
    }
}
pub(super) fn system(args: &[&str]) -> Result<()> {
    call(Command::new("systemctl").arg("--user").args(args)).map(|_| ())
}
pub(super) fn health(env: &str) -> Result<()> {
    let (_, port) = service(env)?;
    let url = format!("http://127.0.0.1:{port}/api/health");
    for _ in 0..30 {
        if let Ok(data) =
            call(Command::new("curl").args(["--disable", "--noproxy", "*", "-fsS", "--max-time", "3", &url]))
            && let Ok(v) = serde_json::from_slice::<serde_json::Value>(&data)
            && v["environment"] == env
        {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
    Err("Le service n’a pas confirmé l’environnement attendu.")
}
fn exchange(root: &Path, env: &str, archive: &Path, mut control: impl FnMut(&str) -> Result<()>) -> Result<()> {
    let backups = root.join("backups");
    dir(&backups)?;
    let folder = format!("uploads-{env}");
    let file = archive.canonicalize().map_err(|_| FILE)?;
    if archive.is_symlink()
        || file.parent() != Some(&backups)
        || file
            .file_name()
            .and_then(|f| f.to_str())
            .and_then(|s| s.strip_prefix(&format!("{folder}-"))?.strip_suffix(".tar.gz"))
            .is_none_or(|t| !backup::date(t))
    {
        return Err(FILE);
    }
    let temp = Temp::new(root)?;
    crate::artifacts::verify_uploads(&file, env, Some(&temp.0)).map_err(|_| ERROR)?;
    let live = root.join(&folder);
    dir(&live)?;
    let stage = temp.0.join(&folder);
    dir(&stage)?;
    let suffix = Uuid::new_v4().simple();
    let previous = root.join(format!("{folder}-before-restore-{suffix}"));
    let failed = root.join(format!("{folder}-failed-restore-{suffix}"));
    let mut switched = false;
    let result = (|| {
        control("stop")?;
        fs::rename(&live, &previous).map_err(|_| FILE)?;
        switched = true;
        fs::rename(&stage, &live).map_err(|_| FILE)?;
        control("start")?;
        control("health")
    })();
    if let Err(e) = result {
        if switched {
            control("stop")?;
            if live.exists() {
                fs::rename(&live, failed).map_err(|_| FILE)?;
            }
            fs::rename(previous, &live).map_err(|_| FILE)?;
        }
        control("start")?;
        return Err(e);
    }
    fs::remove_dir_all(previous).map_err(|_| FILE)
}
pub(super) fn uploads(site: &Site, env: &str, archive: &Path) -> Result<()> {
    let (unit, _) = service(env)?;
    if std::env::var("TEMPO_CONFIRM_UPLOAD_RESTORE").as_deref() != Ok(env) {
        return Err("Confirmez l’environnement à restaurer avec TEMPO_CONFIRM_UPLOAD_RESTORE.");
    }
    let _lease = lock(&site.shared, "maintenance.lock", false)?;
    let _backup = lock(&site.shared, "backup.lock", false)?;
    exchange(&site.shared, env, archive, |action| match action {
        "health" => health(env),
        "start" | "stop" => system(&[action, unit]),
        _ => Err(INVALID),
    })
}
pub(super) async fn reconstruction(site: &Site, args: &[String]) -> Result<()> {
    let rehearse = match args {
        [] => false,
        [k] if k == "--check" => false,
        [k] if k == "--rehearse" => true,
        _ => return Err(INVALID),
    };
    for name in ["pg_dump", "pg_restore", "psql"] {
        call(Command::new(Path::new(PG).join(name)).arg("--version"))?;
    }
    for (name, arg) in [
        ("cargo", "--version"),
        ("logrotate", "--version"),
        ("openssl", "version"),
        ("caddy", "version"),
        ("curl", "--version"),
        ("git", "--version"),
    ] {
        call(Command::new(name).arg(arg))?;
    }
    system(&["show", "--property=Version", "--value"])?;
    for item in ["mail-action-secret.key", "sso-secret.key", "postgres/superuser.pw"] {
        if private(&site.shared.join(item))?.is_empty() {
            return Err(FILE);
        }
    }
    dir(&site.shared.join("backups"))?;
    for stage in STAGES {
        let vars = config(&private(&site.shared.join(format!("env.{stage}")))?)?;
        if vars.get("TEMPO_ENV").map(String::as_str) != Some(stage)
            || private(&site.shared.join(format!("postgres/tempo_{stage}.pw")))?.is_empty()
        {
            return Err(FILE);
        }
        dir(&site.shared.join(format!("uploads-{stage}")))?;
    }
    if rehearse {
        backup::verify(site, backup::Mode::Normal).await?;
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn upload_swap_rolls_back_even_after_failed_start() {
        let root = Temp::new(&std::env::temp_dir().canonicalize().unwrap()).unwrap();
        let base = &root.0;
        let live = base.join("uploads-dev");
        fs::create_dir(&live).unwrap();
        fs::write(live.join("one"), b"new").unwrap();
        let backups = base.join("backups");
        fs::create_dir(&backups).unwrap();
        let input = base.join("archive");
        let archive = backups.join("uploads-dev-20261206T083001.tar.gz");
        backup::archive(&live, "dev", &input).unwrap();
        backup::publish(&input, &archive, Some("dev")).unwrap();
        fs::write(live.join("one"), b"old").unwrap();
        for failure in ["stop", "start", "health"] {
            let mut failed = false;
            assert!(
                exchange(base, "dev", &archive, |cmd| {
                    if !failed && cmd == failure {
                        failed = true;
                        return Err(ERROR);
                    }
                    Ok(())
                })
                .is_err()
            );
            assert!(failed);
            assert_eq!(fs::read(live.join("one")).unwrap(), b"old");
        }
        assert!(exchange(base, "prod", &archive, |_| panic!()).is_err());
        exchange(base, "dev", &archive, |_| Ok(())).unwrap();
        assert_eq!(fs::read(live.join("one")).unwrap(), b"new");
    }
}

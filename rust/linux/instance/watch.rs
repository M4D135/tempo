//! Le suivi ne garde ni le verrou de l'instance ni un accès Docker pendant
//! l'attente. La commande de gestion suit toujours le paquet actif.
use super::*;
use std::time::{Duration, Instant};
const SYSTEM: &str = "Le suivi des adresses demande une instance installée par root avec systemd.";
fn unit(i: &Instance) -> String {
    format!("tempo-adresses-{}.service", i.field("instanceId"))
}
fn content(i: &Instance) -> Result<String> {
    let id = i.field("instanceId");
    let bin = tasks::unit_arg(&i.root.join("current-package/tempo"))?;
    let arg = tasks::unit_arg(&i.root)?;
    Ok(format!(
        "[Unit]\nDescription=Tempo - suivi des adresses et du certificat ({id})\nAfter=network-online.target docker.service\nWants=network-online.target\nRequires=docker.service\n\n[Service]\nType=simple\nExecStart={bin} linux instance addresses --state-dir {arg} --surveiller\nRestart=always\nRestartSec=15\nNice=10\nUMask=0077\n\n[Install]\nWantedBy=multi-user.target\n"
    ))
}
fn supported(i: &Instance) -> bool {
    cfg!(target_os = "linux")
        && rustix::process::geteuid().is_root()
        && !i.disposable()
        && i.state["status"] == "pret"
        && i.root.metadata().is_ok_and(|m| m.uid() == 0)
        && Path::new("/run/systemd/system").is_dir()
}
pub(super) fn configure(i: &Instance, mode: &str) -> Result<String> {
    if !matches!(mode, "auto" | "on" | "off") {
        return Err(INVALID);
    }
    if !supported(i) {
        if mode == "auto" {
            return Ok(String::new());
        }
        return Err(SYSTEM);
    }
    i.current()?;
    let name = unit(i);
    let path = Path::new("/etc/systemd/system").join(&name);
    if path.is_symlink() {
        return Err(SYSTEM);
    }
    if mode == "off" {
        if path.exists() {
            tasks::system(&["disable", "--now", &name])?;
            fs::remove_file(path).map_err(|_| WRITE)?;
            tasks::system(&["daemon-reload"])?;
        }
    } else {
        let text = content(i)?;
        if proxy::optional(&path)? != text {
            proxy::public(&path, text.as_bytes())?;
            tasks::system(&["daemon-reload"])?;
        }
        tasks::system(&["enable", &name])?;
        tasks::system(&["restart", &name])?;
        tasks::system(&["is-active", "--quiet", &name])?;
    }
    Ok(format!("{}\n", json!({"service":name,"active":mode!="off"})))
}
pub(super) fn after_install(i: &Instance) -> Result<()> {
    if supported(i) {
        tasks::configure(i, "--retablir", &[])?;
        if let Err(e) = configure(i, "auto") {
            eprintln!("Suivi des adresses indisponible. {e}")
        }
    }
    Ok(())
}
fn tick(root: &Path) -> Result<()> {
    let _lock = Instance::lock(root, false)?;
    let i = Instance::open(root.to_owned())?;
    if !supported(&i) {
        return Err(SYSTEM);
    }
    addresses::discover(&i, false)?;
    if proxy::valid(&i)? {
        return Ok(());
    }
    i.render(false)?;
    let d = Docker::new(i.current()?)?;
    d.proxy(&i, false)?;
    d.tls_health(&i)
}
pub(super) fn listen(root: &Path) -> Result<String> {
    if !supported(&Instance::open(root.to_owned())?) {
        return Err(SYSTEM);
    }
    let mut due = Instant::now();
    let mut last = None;
    loop {
        let now = Instant::now();
        let host = relay::host(None)?;
        if last.as_ref() != Some(&host) || now >= due {
            let interval = match tick(root) {
                Ok(()) if addresses::gateway(false).is_some() => 60,
                Ok(()) => 3600,
                Err(BUSY) => 15,
                Err(e) => {
                    eprintln!("Contrôle des adresses différé. {e}");
                    60
                }
            };
            due = now + Duration::from_secs(interval);
            last = Some(host);
        }
        std::thread::sleep(Duration::from_secs(3));
    }
}
#[test]
fn command_paths_are_literal() {
    let mut i = tests::instance(false);
    i.root = PathBuf::from("/var/lib/x %i $HOME");
    let body = content(&i).unwrap();
    assert!(body.contains("%%i $$HOME/current-package/tempo\" linux instance addresses"));
    assert!(!body.contains("bash"));
    i.root = "/var/lib/test\nExecStart=x".into();
    assert!(content(&i).is_err());
}

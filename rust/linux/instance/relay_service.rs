//! L'installation du relais est une action explicite sur le PC hôte.
//! Le retrait concerne uniquement le service et les règles consignées par Tempo.
use super::*;
use docker::{call, output};
use std::{net::Ipv4Addr, os::unix::fs::PermissionsExt, process::Command};
const BASE: &str = "/opt/tempo-linux/relais";
const SERVICE: &str = "tempo-relais.service";
const UNIT: &str = "/etc/systemd/system/tempo-relais.service";
const ERR: &str = "Configuration du relais impossible sur cet hôte.";
struct Plan {
    target: Ipv4Addr,
    https: u16,
    http: u16,
    to_https: u16,
    to_http: u16,
}
impl Plan {
    fn parse(args: &[String]) -> Result<Self> {
        let o = Options::parse(args, &["relais", "port-https", "port-http", "cible-https", "cible-http"], &["plan"])?;
        if o.has("pack-root") || o.has("state-dir") {
            return Err(INVALID);
        }
        let target = o.require("relais")?.parse::<Ipv4Addr>().map_err(|_| INVALID)?;
        let port = |k, v| o.get(k, v).parse::<u16>().ok().filter(|n| *n > 0).ok_or(INVALID);
        let https = port("port-https", "443")?;
        let http = port("port-http", "80")?;
        if https == http
            || target.is_loopback()
            || target.is_multicast()
            || target.is_broadcast()
            || target.is_unspecified()
        {
            return Err(INVALID);
        }
        Ok(Self { target, https, http, to_https: port("cible-https", "443")?, to_http: port("cible-http", "80")? })
    }
    fn unit(&self) -> String {
        let Self { target, https, http, to_https, to_http } = self;
        format!(
            "[Unit]\nDescription=Tempo - relais vers {target}\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart={BASE}/tempo linux relay --cible {target} --port-https {https} --port-http {http} --cible-https {to_https} --cible-http {to_http}\nRestart=always\nRestartSec=3\nDynamicUser=yes\nAmbientCapabilities=CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE\nNoNewPrivileges=yes\nProtectSystem=strict\nProtectHome=yes\nPrivateTmp=yes\nPrivateDevices=yes\nProtectKernelTunables=yes\nProtectControlGroups=yes\nRestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK AF_UNIX\nLimitNOFILE=65536\n\n[Install]\nWantedBy=multi-user.target\n"
        )
    }
}
fn firewall(home: &Path, ports: &[u16]) -> Result<()> {
    let log = home.join("pare-feu");
    let mut existing = String::new();
    if log.try_exists().map_err(|_| READ)? {
        existing = String::from_utf8(read(&log, false, 4096)?).map_err(|_| READ)?;
    }
    let fw = |op: &str| call(Command::new("firewall-cmd").args(["--quiet", "--permanent", op]));
    let ufw = || output(Command::new("ufw").env("LC_ALL", "C").arg("status"));
    let mut reload = false;
    for rule in existing.lines() {
        let (kind, n) = rule.split_once(' ').ok_or(ERR)?;
        let port = n.parse::<u16>().map_err(|_| ERR)?;
        let tcp = format!("{port}/tcp");
        match kind {
            "ufw" => {
                call(Command::new("ufw").args(["--force", "delete", "allow", &tcp]))?;
            }
            "firewalld" => {
                fw(&format!("--remove-port={tcp}"))?;
                reload = true;
            }
            _ => return Err(ERR),
        }
    }
    if log.exists() {
        fs::remove_file(&log).map_err(|_| WRITE)?;
    }
    let status = ufw().unwrap_or_default();
    let ufw = status.starts_with("Status: active");
    let firewalld = !ufw && output(Command::new("firewall-cmd").arg("--state")).as_deref() == Ok("running");
    let mut rules = String::new();
    for port in ports {
        let tcp = format!("{port}/tcp");
        let kind = if ufw {
            if status.lines().any(|s| s.split_whitespace().next() == Some(&tcp)) {
                continue;
            }
            call(Command::new("ufw").args(["allow", &tcp, "comment", "Tempo relais"]))?;
            "ufw"
        } else if firewalld {
            if fw(&format!("--query-port={tcp}")).is_ok() {
                continue;
            }
            fw(&format!("--add-port={tcp}"))?;
            reload = true;
            "firewalld"
        } else {
            continue;
        };
        rules += &format!("{kind} {port}\n");
        atomic(&log, rules.as_bytes(), false)?;
    }
    if reload {
        call(Command::new("firewall-cmd").args(["--quiet", "--reload"]))?;
    }
    Ok(())
}
pub(super) fn run(pack: &Path, args: &[String]) -> Result<String> {
    let remove = args == ["--relais-retirer"];
    let plan = if remove { None } else { Some(Plan::parse(args)?) };
    if let Some(p) = &plan
        && args.iter().any(|a| a == "--plan")
    {
        return Ok(p.unit());
    }
    if !cfg!(target_os = "linux") || !rustix::process::geteuid().is_root() || !Path::new("/run/systemd/system").is_dir()
    {
        return Err(ERR);
    }
    let base = Path::new(BASE);
    let unit = Path::new(UNIT);
    let bin = base.join("tempo");
    if base.is_symlink() || unit.is_symlink() || parent(base).is_symlink() {
        return Err(ERR);
    }
    if remove && !base.exists() && !unit.exists() {
        return Ok(String::new());
    }
    if !remove {
        fs::DirBuilder::new().recursive(true).mode(0o755).create(base).map_err(|_| WRITE)?;
    }
    for path in [base, parent(base)] {
        let meta = path.metadata().map_err(|_| ERR)?;
        if meta.uid() != 0 || meta.mode() & 0o022 != 0 {
            return Err(ERR);
        }
    }
    let lock = File::open(base).map_err(|_| DIR)?;
    lock.try_lock().map_err(|_| BUSY)?;
    let Some(p) = plan else {
        if unit.exists() {
            tasks::system(&["disable", "--now", SERVICE])?;
            fs::remove_file(unit).map_err(|_| WRITE)?;
            tasks::system(&["daemon-reload"])?;
        }
        firewall(base, &[])?;
        if bin.exists() {
            fs::remove_file(bin).map_err(|_| WRITE)?;
        }
        let _ = fs::remove_dir(base);
        return Ok("Relais retiré.\n".into());
    };
    if if_addrs::get_if_addrs().map_err(|_| ERR)?.iter().any(|a| a.ip() == p.target) {
        return Err("Choisissez l’adresse de la machine virtuelle.");
    }
    let checked = release::verify(pack)?;
    if checked.manifest["sourceStamp"] != env!("TEMPO_SOURCE_STAMP") || checked.manifest["installEntry"] != "tempo" {
        return Err(SCOPE);
    }
    let data = read(&pack.join("tempo"), false, 256 * 1024 * 1024)?;
    if unit.exists() {
        tasks::system(&["stop", SERVICE])?;
    }
    for port in [p.https, p.http] {
        if let Err(e) = launcher::available(port) {
            if unit.exists() {
                let _ = tasks::system(&["start", SERVICE]);
            }
            return Err(e);
        }
    }
    atomic(&bin, &data, false)?;
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).map_err(|_| WRITE)?;
    proxy::public(unit, p.unit().as_bytes())?;
    for op in [&["daemon-reload"][..], &["enable", SERVICE], &["restart", SERVICE]] {
        tasks::system(op)?;
    }
    std::thread::sleep(std::time::Duration::from_secs(2));
    tasks::system(&["is-active", "--quiet", SERVICE])?;
    firewall(base, &[p.https, p.http])?;
    let suffix = if p.https == 443 { String::new() } else { format!(":{}", p.https) };
    let urls = relay::host(Some(p.target))?.iter().map(|ip| format!("https://{ip}{suffix}")).collect::<Vec<_>>();
    Ok(format!("{}\n", json!({"service":SERVICE,"urls":urls})))
}
#[test]
fn no_shell_or_unvalidated_target() {
    let args = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let unit = Plan::parse(&args(&["--relais", "192.0.2.3", "--port-https", "8443"])).unwrap().unit();
    assert!(unit.contains("linux relay --cible 192.0.2.3 --port-https 8443"));
    assert!(unit.contains("DynamicUser=yes"));
    for opts in [
        "--relais 127.0.0.1",
        "--relais 10.1.1.1 --port-http 443",
        "--relais 0.0.0.0",
        "--relais example.com",
        "--relais 10.1.1.1 --port-http 0",
    ] {
        assert!(Plan::parse(&args(&opts.split_whitespace().collect::<Vec<_>>())).is_err());
    }
}

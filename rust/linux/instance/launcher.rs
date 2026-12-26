//! Parcours de la première installation, reprise et menu d'exploitation.
//! Les confirmations sont lues uniquement sur un terminal. Les options de
//! lecture et de simulation ne déclenchent aucune préparation de l'hôte.
use super::*;
use std::io::{self, IsTerminal};
use std::process::Command;
const DEFAULT: &str = "/var/lib/tempo-linux";
const CONFIRM: &str = "Action annulée.";
const HELP: &str = "TEMPO · Installation et gestion locale
  --verify-bundle                Vérifier la livraison
  --bundle-info                  Lire la version du paquet
  --extract-to DOSSIER           Extraire dans un nouveau dossier
  --assistant                    Préparer une installation guidée
  --menu                         Gérer une instance
  --install                      Installer ou reprendre sans dialogue
  --plan                         Vérifier les paramètres sans installation
  --non-interactive              Transmettre les paramètres d’installation
  --lan-host NOM                 Indiquer une adresse IPv4 ou un nom
  --http-port N --https-port N   Choisir les ports publiés
  --state-dir DOSSIER            Choisir le répertoire privé de l’instance
  --taches                       Gérer les tâches de production
  --relais IP | --relais-retirer Gérer le relais de la machine virtuelle";
fn read_line(label: &str, default: &str) -> Result<String> {
    if !io::stdin().is_terminal() {
        return Err(CONFIRM);
    }
    if default.is_empty() {
        eprint!("{label}  ")
    } else {
        eprint!("{label} [{default}]  ")
    }
    io::stderr().flush().map_err(|_| WRITE)?;
    let mut line = String::new();
    if io::stdin().read_line(&mut line).map_err(|_| READ)? == 0 {
        return Err(CONFIRM);
    }
    let s = line.trim();
    if s.len() > 4096 || s.chars().any(char::is_control) {
        return Err(INVALID);
    }
    Ok(if s.is_empty() { default.to_owned() } else { s.to_owned() })
}
fn confirm(text: &str) -> Result<()> {
    eprintln!("{text}");
    if read_line("Écrivez OUI pour confirmer. Entrée annule l’opération.", "")? == "OUI" {
        Ok(())
    } else {
        Err(CONFIRM)
    }
}
fn resources(disk: Option<u64>, memory: Option<u64>) -> Result<()> {
    if disk.is_some_and(|m| m < 3072) {
        return Err("Prévoyez au moins 3 Go d’espace libre pour Docker.");
    }
    if memory.is_some_and(|m| m < 1500) {
        return Err("Mémoire insuffisante pour les services de Tempo.");
    }
    if disk.is_some_and(|m| m < 10240) {
        eprintln!("Prévoyez 10 Go libres pour conserver les sauvegardes.")
    }
    if memory.is_some_and(|m| m < 2900) {
        eprintln!("4 Go de mémoire sont conseillés.")
    }
    Ok(())
}
pub(super) fn available(port: u16) -> Result<()> {
    if port == 0 {
        return Err(INVALID);
    }
    if let Ok(ports) = docker::output(Command::new("ss").args(["-ltnH", &format!("sport = :{port}")]))
        && !ports.is_empty()
    {
        return Err("Port déjà occupé sur cet hôte.");
    }
    Ok(())
}
fn preflight(o: &Options) -> Result<()> {
    for (k, v) in [("http-port", "80"), ("https-port", "443")] {
        available(o.get(k, v).parse().map_err(|_| INVALID)?)?;
    }
    let path = if Path::new("/var/lib/docker").is_dir() { "/var/lib/docker" } else { "/var/lib" };
    let disk = rustix::fs::statvfs(path).ok().map(|s| s.f_bavail.saturating_mul(s.f_frsize) / 1048576);
    let memory = fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|s| {
            s.lines().find_map(|l| l.strip_prefix("MemTotal:")?.split_whitespace().next()?.parse::<u64>().ok())
        })
        .map(|s| s / 1024);
    resources(disk, memory)
}
pub(super) fn certificate(i: &Instance) -> Result<String> {
    let dir = i.root.join("caddy");
    let path = dir.join("tempo-lan-root-ca.crt");
    if inventory(&dir)?.iter().any(|name| name.ends_with(".key")) {
        return Err(SCOPE);
    }
    let raw = read(&path, false, 65536)?;
    if !raw.starts_with(b"-----BEGIN CERTIFICATE-----") || raw.windows(11).any(|s| s == b"PRIVATE KEY") {
        return Err(SCOPE);
    }
    let hash =
        docker::output(Command::new("openssl").args(["x509", "-noout", "-sha256", "-fingerprint", "-in"]).arg(&path))?;
    let port = if i.state["httpPort"] == 80 { String::new() } else { format!(":{}", i.state["httpPort"]) };
    let url = format!("http://{}{port}/certificat", i.field("lanHost"));
    Ok(format!("{}\n", json!({"certificate":path,"fingerprint":hash,"help":url})))
}
pub(super) fn access(root: &Path) -> Result<String> {
    let i = Instance::open(root.to_owned())?;
    let mut s =
        format!("Connexion  {}/login\nCertificat public  {}/caddy/tempo-lan-root-ca.crt\n", i.origin(), root.display());
    if i.first() && proxy::optional(&root.join("first-run-state"))?.trim() != "completed" {
        s += &format!(
            "Premier compte  {}/premiere-installation\nCode à consulter en privé  {}\n",
            i.origin(),
            i.private("first-run-code.txt").display()
        );
    }
    s += &format!("Identifiants initiaux à consulter en privé  {}\n", i.private("initial-credentials.txt").display());
    Ok(s)
}
fn path_args(root: &Path) -> Result<[String; 2]> {
    Ok(["--state-dir".into(), root.to_str().ok_or(DIR)?.into()])
}
fn selected(input: &str) -> Result<PathBuf> {
    Options::parse(&["--state-dir".into(), input.into()], &[], &[])?.state_dir()
}
fn action(cmd: &str, root: &Path) -> Result<String> {
    let mut args = vec![cmd.into()];
    args.extend(path_args(root)?);
    super::run(&args)
}
fn host() -> String {
    relay::host(None).ok().and_then(|v| v.first().map(ToString::to_string)).unwrap_or_default()
}
fn wizard(pack: &Path, media: Option<&Path>, root: &Path) -> Result<String> {
    let first = match std::env::var("TEMPO_WIZARD_ADMIN_SETUP").as_deref() {
        Err(_) | Ok("first-run") => true,
        Ok("installer") => false,
        _ => return Err(INVALID),
    };
    let mut state = root.to_owned();
    loop {
        let path = read_line("Dossier privé de l’instance", state.to_str().ok_or(DIR)?)?;
        state = selected(&path)?;
        let mut args = path_args(&state)?.to_vec();
        if !state.join("instance.json").try_exists().map_err(|_| DIR)? {
            for (name, label, init) in [
                ("lan-host", "Adresse du serveur", host().as_str()),
                ("lan-bind", "Adresse d’écoute", "0.0.0.0"),
                ("https-port", "Port HTTPS", "443"),
                ("http-port", "Port HTTP", "80"),
                ("organization", "Identifiant de l’organisation", "tempo"),
            ] {
                args.extend([format!("--{name}"), read_line(label, init)?]);
            }
            if first {
                args.push("--first-run-setup".into())
            } else {
                for (name, label, default) in [
                    ("email", "Courriel de connexion", ""),
                    ("first-name", "Prénom", "Administrateur"),
                    ("last-name", "Nom", "Tempo"),
                ] {
                    args.extend([format!("--admin-{name}"), read_line(label, default)?]);
                }
            }
        }
        let mut plan = args.clone();
        plan.push("--plan".into());
        match install_with(pack, media, &plan) {
            Ok(summary) => eprintln!("\n{summary}"),
            Err(e) => {
                eprintln!("Vérification impossible. {e}");
                if read_line("R pour reprendre, Entrée pour quitter", "")? == "R" {
                    continue;
                }
                return Err(e);
            }
        }
        if read_line("M pour modifier, Entrée pour passer à la confirmation", "")? == "M" {
            continue;
        }
        confirm(
            "L’installation peut installer Docker, créer des données, publier les ports choisis et activer les tâches système.",
        )?;
        return install_with(pack, media, &args);
    }
}
fn menu(pack: &Path, media: Option<&Path>, mut root: PathBuf) -> Result<String> {
    loop {
        eprintln!(
            "\nTEMPO · Gestion locale\n{}\n1  Installer ou reprendre\n2  Vérifier la santé\n3  Accès et chemins utiles\n4  Certificat public\n5  Sauvegarde privée\n6  Aide\n7  Choisir une instance\n8  Tâches de production\n0  Quitter",
            root.display()
        );
        let res = match read_line("Votre choix", "0")?.as_str() {
            "1" => wizard(pack, media, &root),
            "2" => action("health", &root),
            "3" => access(&root),
            "4" => action("certificate", &root),
            "5" => confirm("Les services seront suspendus pendant la création de la sauvegarde privée.")
                .and_then(|_| action("backup", &root)),
            "6" => Ok(format!("{HELP}\n")),
            "7" => selected(&read_line("Dossier privé", root.to_str().ok_or(DIR)?)?).map(|path| {
                root = path;
                String::new()
            }),
            "8" => action("jobs", &root),
            "0" | "q" | "Q" => return Ok(String::new()),
            _ => Err(INVALID),
        };
        match res {
            Ok(out) => print!("{out}"),
            Err(e) => eprintln!("{e}"),
        }
    }
}
fn install_with(pack: &Path, media: Option<&Path>, args: &[String]) -> Result<String> {
    let mut request = args.to_vec();
    for (key, value) in [("--pack-root", Some(pack)), ("--offline-dir", media)] {
        if let Some(value) = value {
            request.extend([key.into(), value.to_str().ok_or(DIR)?.into()]);
        }
    }
    let opts = Options::parse(&request, install::KEYS, install::FLAGS)?;
    let root = opts.state_dir()?;
    if !opts.has("plan") && !opts.has("disposable-test") && !root.join("instance.json").try_exists().map_err(|_| DIR)? {
        preflight(&opts)?
    }
    let mut out = install::run(&request)?;
    if !opts.has("plan") {
        out += &access(&root)?
    }
    Ok(out)
}
fn newer(old: &str, new: &str) -> bool {
    let stamp = |s: &str| {
        s.strip_prefix("linux-")?
            .get(..16)
            .and_then(|t| chrono::NaiveDateTime::parse_from_str(t, "%Y%m%dT%H%M%SZ").ok())
    };
    matches!((stamp(old),stamp(new)),(Some(a),Some(b)) if a<b)
}
fn automatic(pack: &Path, media: Option<&Path>, args: &[String]) -> Result<String> {
    let o = Options::parse(args, &["lan-host", "http-port", "https-port"], &["plan", "skip-docker-install"])?;
    if o.has("pack-root") {
        return Err(INVALID);
    }
    let root = selected(o.get("state-dir", DEFAULT))?;
    let plan = o.has("plan");
    if !plan && (!cfg!(target_os = "linux") || !rustix::process::geteuid().is_root()) {
        return Err("L’installation automatique requiert les droits administrateur sur Linux.");
    }
    let mut request = path_args(&root)?.to_vec();
    if plan {
        request.push("--plan".into());
    }
    if root.join("instance.json").try_exists().map_err(|_| DIR)? {
        let i = Instance::open(root.clone())?;
        if i.disposable() {
            return Err(SCOPE);
        }
        let current = scalar(&i.state["release"]["version"])?;
        let target = release::verify(pack)?.manifest;
        let version = scalar(&target["version"])?;
        let extra = o.get("lan-host", "");
        if !extra.is_empty() {
            proxy::san(extra)?;
        }
        for (port, key) in [("http-port", "httpPort"), ("https-port", "httpsPort")] {
            if o.has(port) && o.require(port)? != scalar(&i.state[key])? {
                return Err(SCOPE);
            }
        }
        let mut out = if current == version {
            if o.has("skip-docker-install") {
                request.push("--skip-docker-install".into());
            }
            install_with(pack, media, &request)?
        } else {
            if !newer(&current, &version) || i.field("status") != "pret" {
                return Err(SCOPE);
            }
            let source = media.ok_or("Utilisez la commande de mise à jour pour ce paquet.")?;
            if plan {
                offline::Media::verify(source, &target)?;
                return Ok(format!("{}\n", json!({"from":current,"to":version,"operation":"update"})));
            }
            let mut cmd = vec!["update".into()];
            cmd.extend(request);
            cmd.extend([
                "--package".into(),
                pack.to_str().ok_or(DIR)?.into(),
                "--offline-dir".into(),
                source.to_str().ok_or(DIR)?.into(),
            ]);
            super::run(&cmd)?
        };
        if !plan && !extra.is_empty() {
            let mut cmd = vec!["addresses".into()];
            cmd.extend(path_args(&root)?);
            cmd.extend(["--appliquer".into(), "--ajouter".into(), extra.into()]);
            out += &super::run(&cmd)?;
        }
        return Ok(out);
    }
    let h = o.0.get("lan-host").cloned().unwrap_or_else(host);
    if h.is_empty() {
        return Err("Aucune adresse IPv4 détectée. Indiquez --lan-host.");
    }
    request.extend(["--first-run-setup".into(), "--lan-host".into(), h]);
    for key in ["http-port", "https-port"] {
        if o.has(key) {
            request.extend([format!("--{key}"), o.require(key)?.into()])
        }
    }
    if o.has("skip-docker-install") {
        request.push("--skip-docker-install".into())
    }
    install_with(pack, media, &request)
}
pub(crate) fn launch(pack: &Path, media: Option<&Path>, args: &[String]) -> Result<String> {
    match args {
        [op] if matches!(op.as_str(), "--help" | "-h" | "--launcher-help") => Ok(format!("{HELP}\n")),
        [op, ..] if matches!(op.as_str(), "--relais" | "--relais-retirer") => relay_service::run(pack, args),
        [op, rest @ ..] if op == "--taches" => tasks::run(rest),
        [op, rest @ ..] if matches!(op.as_str(), "--assistant" | "--menu") => {
            let opts = Options::parse(rest, &[], &[])?;
            if opts.has("pack-root") {
                return Err(INVALID);
            }
            let state = selected(opts.get("state-dir", DEFAULT))?;
            if op == "--menu" { menu(pack, media, state) } else { wizard(pack, media, &state) }
        }
        [op, rest @ ..] if op == "--install" => automatic(pack, media, rest),
        _ if args.iter().any(|a| a == "--non-interactive") => install_with(pack, media, args),
        [] if media.is_none() => wizard(pack, media, Path::new(DEFAULT)),
        _ => automatic(pack, media, args),
    }
}
#[test]
fn machine_and_release_guards() {
    assert!(resources(None, None).is_ok());
    assert!(resources(Some(3071), Some(4096)).is_err());
    assert!(resources(Some(3072), Some(1499)).is_err());
    assert!(resources(Some(3072), Some(1500)).is_ok());
    assert!(newer("linux-20260101T070000Z-a", "linux-20260203T070000Z-b"));
    assert!(!newer("linux-20260101T070000Z-a", "linux-20250101T070000Z-b"));
    assert!(!newer("linux-20260101T070000Z-a", "linux-20260101T070000Z-b"));
    assert!(!newer("invalid", "linux-20260101T070000Z-b"));
    assert!(selected("../oops").is_err());
    assert!(selected("/").is_err());
    assert!(selected("/var/lib/tempo").is_ok());
}

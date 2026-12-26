use super::*;
pub(super) const KEYS: &[&str] = &[
    "organization",
    "admin-email",
    "admin-first-name",
    "admin-last-name",
    "lan-host",
    "lan-bind",
    "http-port",
    "https-port",
    "offline-dir",
];
pub(super) const FLAGS: &[&str] =
    &["non-interactive", "disposable-test", "skip-docker-install", "first-run-setup", "plan"];
pub(super) fn run(args: &[String]) -> Result<String> {
    let opts = Options::parse(args, KEYS, FLAGS)?;
    let root = opts.state_dir()?;
    let pack = if opts.has("pack-root") {
        PathBuf::from(opts.require("pack-root")?)
    } else {
        parent(&std::env::current_exe().map_err(|_| READ)?).to_owned()
    };
    let checked = release::verify(&pack)?;
    if checked.manifest["sourceStamp"] != env!("TEMPO_SOURCE_STAMP") || checked.manifest["installEntry"] != "tempo" {
        return Err(SCOPE);
    }
    let existing = root.join("instance.json").try_exists().map_err(|_| READ)?;
    let plan = opts.has("plan");
    let _lock = if plan && !existing { None } else { Some(Instance::lock(&root, !existing)?) };
    let mut i = if existing {
        let old = Instance::open(root)?;
        if old.disposable() != opts.has("disposable-test")
            || opts.has("first-run-setup") && !old.first()
            || old.state["release"]["sourceSha"] != checked.manifest["sourceSha"]
        {
            return Err(SCOPE);
        }
        for (k, key) in [
            ("organization", "organization"),
            ("lan-host", "lanHost"),
            ("lan-bind", "lanBind"),
            ("https-port", "httpsPort"),
            ("http-port", "httpPort"),
            ("admin-email", "adminEmail"),
            ("admin-first-name", "adminFirstName"),
            ("admin-last-name", "adminLastName"),
        ] {
            if opts.has(k) && opts.require(k)? != scalar(&old.state[key])? {
                return Err(SCOPE);
            }
        }
        old
    } else {
        let id = Uuid::new_v4().simple().to_string()[..18].to_owned();
        Instance { root, state: opts.initial(&checked.manifest, &id)? }
    };
    if i.disposable()
        && (!i.root.as_os_str().as_encoded_bytes().ends_with(b"_test")
            || std::env::var("TEMPO_ALLOW_DISPOSABLE_TEST").as_deref() != Ok("1"))
    {
        return Err(SCOPE);
    }
    let media = offline::requested(&opts, &checked.manifest)?;
    if i.offline()? && media.is_none() && i.state["release"]["imageId"].is_null() {
        return Err(offline::BAD);
    }
    if plan {
        return Ok(format!("{}\n", i.describe()));
    }
    if !cfg!(target_os = "linux") {
        return Err("L’installation requiert Linux.");
    }
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        _ => return Err(SCOPE),
    };
    if checked.manifest["architecture"] != arch {
        return Err(SCOPE);
    }
    if !existing && fs::read_dir(&i.root).map_err(|_| DIR)?.next().is_some() {
        return Err(DIR);
    }
    host::prepare(&pack, media.as_ref(), opts.has("skip-docker-install") || i.offline()? && media.is_none(), arch)?;
    for sub in ["secrets", "backups", "receipts"] {
        directory(&i.root.join(sub), true)?;
    }
    let caddy = i.root.join("caddy");
    if !caddy.exists() {
        fs::DirBuilder::new().mode(0o755).create(&caddy).map_err(|_| WRITE)?;
    }
    if !caddy.is_dir() || caddy.is_symlink() {
        return Err(DIR);
    }
    if !existing {
        save(&i.root.join("instance.json"), &i.state, true)?;
        if i.disposable() {
            atomic(&i.root.join(".disposable-test"), i.field("instanceId").as_bytes(), true)?
        }
    }
    let pack = release::retain(&checked.root, &i.root)?;
    i.render(true)?;
    let docker = Docker::new(pack)?;
    i.persist("installant")?;
    if let Some(media) = media {
        media.load(&mut i, &docker, false)?;
    }
    let id = docker.image(&i)?;
    i.state["release"]["imageId"] = json!(id);
    i.persist("installant")?;
    let init = || -> Result<()> {
        docker.exec(&i, &["up", "-d", "postgres"])?;
        docker.wait(&i, "postgres")?;
        docker.exec(&i, &["run", "--rm", "--no-deps", "-T", "db-init"])?;
        docker.migrate(&i)?;
        docker.applications(&i)?;
        docker.bootstrap(&i)?;
        docker.health(&i)?;
        addresses::discover(&i, true)?;
        docker.proxy(&i, false)?;
        docker.tls_health(&i)?;
        release::select(&i.root, i.state["release"]["sourceSha"].as_str().ok_or(SCOPE)?)?;
        Ok(())
    };
    if let Err(e) = init() {
        i.persist("a-verifier")?;
        return Err(e);
    }
    i.persist("pret")?;
    watch::after_install(&i)?;
    Ok(format!("{}\n", i.describe()))
}
impl Instance {
    pub(super) fn persist(&mut self, status: &str) -> Result<()> {
        self.state["status"] = json!(status);
        state::validate(&self.state)?;
        atomic(&self.root.join("compose.env"), &render::encode(&self.compose_values()?)?, false)?;
        save(&self.root.join("instance.json"), &self.state, false)
    }
}

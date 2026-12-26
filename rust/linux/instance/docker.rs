use super::*;
use std::ffi::OsStr;
use std::process::{Command, Stdio};
use std::thread::sleep;
use std::time::Duration;
pub(super) const DOCKER: &str = "Docker local indisponible ou opération refusée.";
const HEALTH: &str = "Le service demandé n’est pas opérationnel.";
const IDENTITY: &str = "Les contrôles d’identité de l’instance ont échoué.";
pub(super) fn call(cmd: &mut Command) -> Result<Vec<u8>> {
    let out = cmd.stdin(Stdio::null()).stderr(Stdio::null()).output().map_err(|_| DOCKER)?;
    if !out.status.success() {
        return Err(DOCKER);
    }
    Ok(out.stdout)
}
pub(super) fn output(cmd: &mut Command) -> Result<String> {
    String::from_utf8(call(cmd)?).map(|s| s.trim().into()).map_err(|_| DOCKER)
}
fn local(endpoint: &str) -> bool {
    endpoint.strip_prefix("unix://").is_some_and(|s| {
        s.starts_with('/') && !s.chars().any(|c| c.is_control() || c.is_whitespace()) && !s.contains("..")
    })
}
pub(super) struct Docker {
    pub(super) endpoint: String,
    pub(super) pack: PathBuf,
}
impl Docker {
    pub(super) fn new(pack: PathBuf) -> Result<Self> {
        let mut inspect = Command::new("docker");
        inspect.args(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
        let endpoint = match (std::env::var("DOCKER_CONTEXT"), std::env::var("DOCKER_HOST")) {
            (Ok(ctx), _) if !ctx.is_empty() && !ctx.starts_with('-') => output(inspect.arg(ctx))?,
            (_, Ok(host)) if !host.is_empty() => host,
            _ => output(&mut inspect)?,
        };
        if !local(&endpoint) {
            return Err(DOCKER);
        }
        let docker = Self { endpoint, pack };
        call(docker.cmd().args(["info", "--format", "{{.ServerVersion}}"]))?;
        call(docker.cmd().args(["compose", "version"]))?;
        Ok(docker)
    }
    pub(super) fn cmd(&self) -> Command {
        let mut c = Command::new("docker");
        c.env_remove("DOCKER_CONTEXT").env_remove("DOCKER_HOST").args(["--host", &self.endpoint]);
        c
    }
    pub(super) fn compose(&self, i: &Instance) -> Result<Command> {
        let file = if i.disposable() { "docker-compose.disposable.yml" } else { "docker-compose.yml" };
        let mut c = self.cmd();
        for (k, _) in std::env::vars_os() {
            if k.as_encoded_bytes().starts_with(b"COMPOSE_") || k.as_encoded_bytes().starts_with(b"TEMPO_") {
                c.env_remove(k);
            }
        }
        c.args(["compose", "--project-directory"])
            .arg(&i.root)
            .arg("--env-file")
            .arg(i.root.join("compose.env"))
            .arg("-f")
            .arg(self.pack.join("deploy/linux/compose").join(file))
            .args(["-p", i.field("project")]);
        c.envs(i.compose_values()?);
        Ok(c)
    }
    pub(super) fn exec(&self, i: &Instance, args: &[&str]) -> Result<String> {
        output(self.compose(i)?.args(args))
    }
    pub(super) fn container(&self, i: &Instance, service: &str) -> Result<String> {
        let id = self.exec(i, &["ps", "-aq", service])?;
        if !(12..=64).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(HEALTH);
        }
        Ok(id)
    }
    pub(super) fn wait(&self, i: &Instance, service: &str) -> Result<()> {
        for _ in 0..90 {
            let id = self.container(i, service)?;
            let info = output(self.cmd().args([
                "inspect",
                "--format",
                "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}",
                &id,
            ]))?;
            if info == "healthy" || service == "proxy" && info == "running" {
                return Ok(());
            }
            if matches!(info.as_str(), "dead" | "exited") {
                return Err(HEALTH);
            }
            sleep(Duration::from_secs(2));
        }
        Err(HEALTH)
    }
    pub(super) fn run_app(&self, i: &Instance, stage: &str, args: &[&str], env: &[(&str, &str)]) -> Result<String> {
        if !STAGES.contains(&stage) {
            return Err(INVALID);
        }
        let mut cmd = self.compose(i)?;
        cmd.args(["run", "--rm", "--no-deps", "-T"]);
        for &(name, val) in env {
            cmd.args(["-e", name]).env(name, val);
        }
        output(cmd.arg(format!("tempo-{stage}")).arg("/app/tempo").args(args))
    }
    pub(super) fn migrate(&self, i: &Instance) -> Result<()> {
        let values = i.secrets()?;
        for stage in STAGES {
            self.run_app(
                i,
                stage,
                &["linux", "db-migrate", stage],
                &[("TEMPO_OPERATOR_PASSWORD", &values["OPERATOR_PASSWORD"]), ("TEMPO_DATABASE_SUFFIX", i.suffix())],
            )?;
        }
        Ok(())
    }
    pub(super) fn applications(&self, i: &Instance) -> Result<()> {
        self.exec(i, &["up", "-d", "--no-deps", "tempo-prod", "tempo-dev", "tempo-staging"])?;
        for stage in STAGES {
            self.wait(i, &format!("tempo-{stage}"))?;
        }
        Ok(())
    }
    pub(super) fn bootstrap(&self, i: &Instance) -> Result<()> {
        let values = i.secrets()?;
        for stage in STAGES {
            if stage == "prod" && i.first() {
                let file = i.private("first-run-code.txt");
                let current = self.run_app(i, stage, &["arm-first-run", "--status"], &[])?;
                let status = if current == "first-run: closed" {
                    "completed"
                } else {
                    if !file.try_exists().map_err(|_| READ)? {
                        if current != "first-run: absent" {
                            return Err(IDENTITY);
                        }
                        let code = crate::setup::generate_setup_code();
                        atomic(&file, format!("{}\n", crate::setup::format_setup_code(&code)).as_bytes(), true)?;
                    }
                    let data = read(&file, true, 128)?;
                    let code = std::str::from_utf8(&data).map_err(|_| READ)?.trim();
                    if !crate::setup::is_well_formed_setup_code(code) {
                        return Err(IDENTITY);
                    }
                    let hash = crate::setup::hash_setup_code(code);
                    match self
                        .run_app(
                            i,
                            stage,
                            &["arm-first-run", "--organization", i.field("organization")],
                            &[("TEMPO_FIRST_RUN_CODE_HASH", &hash)],
                        )?
                        .as_str()
                    {
                        "first-run: armed" | "first-run: already-armed" | "first-run: rearmed" => "pending",
                        "first-run: already-completed" => "completed",
                        _ => return Err(IDENTITY),
                    }
                };
                atomic(&i.root.join("first-run-state"), format!("{status}\n").as_bytes(), false)?;
                continue;
            }
            let mut env = vec![(
                "TEMPO_BOOTSTRAP_ADMIN_PASSWORD",
                values[&format!("{}_ADMIN_PASSWORD", stage.to_ascii_uppercase())].as_str(),
            )];
            if i.disposable() && stage == "staging" {
                env.extend([
                    ("TEMPO_DEV_ADMIN_PASSWORD", values["DEV_ADMIN_PASSWORD"].as_str()),
                    ("TEMPO_DEV_ADMIN_ORG", i.field("organization")),
                ]);
            }
            let first = if i.first() { "Administrateur" } else { i.field("adminFirstName") };
            let last = if i.first() { "Tempo" } else { i.field("adminLastName") };
            self.run_app(
                i,
                stage,
                &[
                    "bootstrap-tenant",
                    "--environment",
                    i.runtime(stage),
                    "--organization",
                    i.field("organization"),
                    "--admin-email",
                    &i.admin_email(stage),
                    "--admin-first-name",
                    first,
                    "--admin-last-name",
                    last,
                ],
                &env,
            )?;
        }
        self.run_app(i, "prod", &["migrate-identity-host"], &[])?;
        Ok(())
    }
    pub(super) fn health(&self, i: &Instance) -> Result<()> {
        for stage in STAGES {
            let service = format!("tempo-{stage}");
            self.wait(i, &service)?;
            for uri in ["health", "ready"] {
                let url = format!("http://127.0.0.1:{}/api/{uri}", i.port(stage));
                let reply =
                    self.exec(i, &["exec", "-T", &service, "curl", "--fail", "--silent", "--max-time", "8", &url])?;
                let data = serde_json::from_str::<Value>(&reply).map_err(|_| HEALTH)?;
                if uri == "health" && data["environment"] != i.runtime(stage) {
                    return Err(HEALTH);
                }
            }
        }
        self.exec(i, &["exec", "-T", "tempo-dev", "/app/tempo", "check-linux-identity"])?;
        Ok(())
    }
    pub(super) fn image(&self, i: &Instance) -> Result<String> {
        let image = i.state["release"]["image"].as_str().ok_or(DOCKER)?;
        let inspect = || output(self.cmd().args(["image", "inspect", "--format", "{{.Id}}", image]));
        if let Some(recorded) = i.state["release"]["imageId"].as_str() {
            let found = inspect()?;
            if found != recorded {
                return Err(SCOPE);
            }
            return Ok(found);
        }
        if i.offline()? {
            return Err(offline::BAD);
        }
        let source = &self.pack;
        let mut c = self.cmd();
        c.args(["build", "--tag", image, "--file"]).arg(source.join("deploy/linux/Dockerfile")).arg(source);
        if !c.stdin(Stdio::null()).status().map_err(|_| DOCKER)?.success() {
            return Err(DOCKER);
        }
        inspect()
    }
    pub(super) fn copy(&self, i: &Instance, service: &str, source: &Path, dest: &str) -> Result<()> {
        let id = self.container(i, service)?;
        call(self.cmd().args([OsStr::new("cp"), source.as_os_str(), OsStr::new(&format!("{id}:{dest}"))]))?;
        Ok(())
    }
}
#[cfg(test)]
#[test]
fn docker_local_only() {
    for bad in ["tcp://127.0.0.1:2376", "ssh://host", "unix://relative", "unix:///x/../y"] {
        assert!(!local(bad))
    }
    let docker = Docker { endpoint: "unix:///var/run/docker.sock".into(), pack: "/tmp/tempo".into() };
    assert!(local(&docker.endpoint));
    let i = super::tests::instance(true);
    let cmd = docker.compose(&i).unwrap();
    assert!(cmd.get_args().any(|a| a.to_string_lossy().ends_with("docker-compose.disposable.yml")));
}

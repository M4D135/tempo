use super::*;
use crate::jobs::{JobName, job_schedules, parse_job_name};
use std::time::Duration;
fn rotate(s: &Site) -> Result<()> {
    dir(&s.shared.join("log"))?;
    let _lease = match lock(&s.shared, "logrotate.lock", false) {
        Err(LOCK) => return Ok(()),
        v => v?,
    };
    let text = format!(
        "\"{}/log/*.log\" {{\n size 10M\n rotate 14\n maxage 30\n missingok\n notifempty\n compress\n delaycompress\n copytruncate\n}}\n",
        s.shared.display()
    );
    let tmp = s.shared.join(format!(".logrotate-{}", Uuid::new_v4().simple()));
    atomic(&tmp, text.as_bytes(), true)?;
    let result = call(Command::new("logrotate").arg("--state").arg(s.shared.join("logrotate.state")).arg(&tmp));
    fs::remove_file(tmp).map_err(|_| FILE)?;
    result.map(|_| ())
}
pub(super) fn run(s: &Site, name: &str) -> Result<()> {
    let job = parse_job_name(name).ok_or(INVALID)?;
    if job == JobName::Logrotate {
        return rotate(s);
    }
    let _lease = match lock(&s.shared, "maintenance.lock", true) {
        Err(LOCK) => {
            println!("Tâche reportée pendant la maintenance.");
            return Ok(());
        }
        v => v?,
    };
    s.source()?;
    let mut cmd = if job == JobName::DependencyAudit {
        let mut c = Command::new("cargo");
        c.args(["audit", "--deny", "warnings"]);
        c
    } else {
        let command = job_schedules().remove(&job).and_then(|j| j.script).ok_or(INVALID)?;
        if std::env::var("TEMPO_ENV").as_deref() != Ok("prod")
            || std::env::var("DATABASE_URL").unwrap_or_default().is_empty()
        {
            return Err(INVALID);
        }
        let mut c = Command::new(std::env::current_exe().map_err(|_| SOURCE)?);
        c.arg(command);
        c
    };
    if cmd.current_dir(&s.jobs).stdin(Stdio::null()).status().map_err(|_| FAIL)?.success() { Ok(()) } else { Err(FAIL) }
}
fn unit(s: &str) -> bool {
    s.strip_prefix("tempo-").and_then(|v| v.strip_suffix(".service")).is_some_and(|name| parse_job_name(name).is_some())
}
pub(super) async fn alert(site: &Site, unit_name: &str) -> Result<()> {
    if !unit(unit_name) {
        return Err(INVALID);
    }
    eprintln!("Échec de {unit_name} le {}", crate::linux::timestamp());
    let internal = async {
        let vars = config(&private(&site.shared.join("env.prod"))?)?;
        if vars.get("TEMPO_ENV").map(String::as_str) != Some("prod") {
            return Err(INVALID);
        }
        let c = crate::web::Config::from_values(|key| vars.get(key).cloned().unwrap_or_default())?;
        crate::web::failure_job(&c, unit_name, chrono::Utc::now()).await.map(|_| ())
    };
    if !matches!(tokio::time::timeout(Duration::from_secs(60), internal).await, Ok(Ok(()))) {
        eprintln!("Notification interne indisponible.")
    }
    let path = Path::new("/home/ddd/.config/tempo/alert.env");
    if !path.exists() {
        return Ok(());
    }
    let vars = config(&private(path)?)?;
    if let Some(url) = vars.get("TEMPO_ALERT_URL").filter(|s| !s.is_empty()) {
        let host = output(&mut Command::new("hostname"))?;
        let body = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("unit", unit_name)
            .append_pair("host", &host)
            .finish();
        let client = reqwest::Client::builder()
            .https_only(true)
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| FAIL)?;
        if !client
            .post(url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(body)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
        {
            eprintln!("Notification externe indisponible.")
        }
    }
    Ok(())
}
#[test]
fn only_known_units() {
    for k in job_schedules().keys() {
        assert!(unit(&format!("tempo-{}.service", crate::jobs::job_name_str(*k))))
    }
    for v in [
        "tempo-foo.service",
        "tempo-alert@.service",
        "other.service",
        "tempo-reminders.timer",
        "tempo-../../log.service",
    ] {
        assert!(!unit(v))
    }
}
#[test]
fn units_run_current_binary_in_correct_environment() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("deploy/vps");
    for (stage, port, suffix) in [("prod", 3400, ""), ("dev", 3401, "-dev"), ("staging", 3402, "-staging")] {
        let text = fs::read_to_string(root.join(format!("tempo{suffix}.service"))).unwrap();
        for row in [
            "ExecStart=%h/apps/tempo/current/prod/tempo serve",
            "Environment=HOSTNAME_TEMPO=127.0.0.1",
            &format!("Environment=PORT={port}"),
            &format!("Environment=TEMPO_ENV={stage}"),
        ] {
            assert!(text.lines().any(|s| s == row));
        }
    }
    for key in job_schedules().keys() {
        let name = crate::jobs::job_name_str(*key);
        let text = fs::read_to_string(root.join(format!("tempo-{name}.service"))).unwrap();
        let kind =
            if matches!(key, JobName::Backup | JobName::BackupOffsite | JobName::RestoreTest) { "" } else { "task " };
        assert!(text.contains(&format!("ExecStart=%h/apps/tempo/current/prod/tempo vps {kind}{name}\n")));
        assert!(text.contains("OnFailure=tempo-alert@%n.service"));
    }
}

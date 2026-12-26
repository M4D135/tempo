use super::*;
use backup::{Db, PG, STAGES};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use std::{io::Write, os::unix::fs::DirBuilderExt};
const CONFIG: &str = "/home/ddd/.config/tempo";
pub(super) const UNITS: &str = "/home/ddd/.config/systemd/user";
fn directory(path: &Path) -> Result<()> {
    if !path.try_exists().map_err(|_| FILE)? {
        fs::DirBuilder::new().recursive(true).mode(0o700).create(path).map_err(|_| FILE)?;
    }
    dir(path)
}
pub(super) fn layout(site: &Site) -> Result<()> {
    for old in ["env.demo", "uploads-demo", "postgres/tempo_demo.pw"] {
        let p = site.shared.join(old);
        if p.try_exists().map_err(|_| FILE)? || p.is_symlink() {
            return Err("Retirez l’ancienne installation de démonstration après sauvegarde.");
        }
    }
    for name in ["postgres", "log", "uploads-prod", "uploads-dev", "uploads-staging", "retired", "backups"] {
        directory(&site.shared.join(name))?;
    }
    directory(&site.root.join("releases"))?;
    directory(Path::new(UNITS))?;
    directory(Path::new(CONFIG))?;
    directory(&Path::new(caddy::DIR).join("vhosts.d"))
}
fn input(cmd: &mut Command, value: &str) -> Result<()> {
    let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(|_| FAIL)?;
    let sent = child.stdin.take().is_some_and(|mut pipe| writeln!(pipe, "{value}").is_ok());
    if !child.wait().map_err(|_| FAIL)?.success() || !sent {
        return Err(FAIL);
    }
    Ok(())
}
fn stable(file: &Path, make: impl FnOnce() -> String) -> Result<String> {
    if !file.try_exists().map_err(|_| FILE)? {
        atomic(file, make().as_bytes(), true)?;
    }
    let data = private(file)?.trim_end().to_owned();
    if data.is_empty() || data.chars().any(char::is_control) {
        return Err(FILE);
    }
    Ok(data)
}
fn generate() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}
fn cluster(site: &Site) -> Result<Db> {
    let pg = site.shared.join("postgres");
    let dir = pg.join("data");
    if dir.is_symlink() {
        return Err(FILE);
    }
    if !dir.join("PG_VERSION").exists() {
        let value = stable(&pg.join("superuser.pw"), generate)?;
        input(
            Command::new(Path::new(PG).join("initdb")).arg("-D").arg(&dir).args([
                "-U",
                "tempo_su",
                "--auth=scram-sha-256",
                "--pwfile=/dev/stdin",
                "--locale=C",
                "-E",
                "UTF8",
            ]),
            &value,
        )?;
        let mut settings = OpenOptions::new().append(true).open(dir.join("postgresql.conf")).map_err(|_| FILE)?;
        writeln!(settings,"\nport = 55440\nlisten_addresses = '127.0.0.1'\nunix_socket_directories = '{}'\nmax_connections = 60\ntimezone = 'UTC'\nlog_timezone = 'UTC'",pg.display()).map_err(|_|FILE)?;
    }
    if read(&dir.join("PG_VERSION"), false, 64)?.as_slice() != b"16\n" {
        return Err(FILE);
    }
    let db = Db::at(site, "tempo_su")?;
    let unit = "tempo-postgres.service";
    atomic(&Path::new(UNITS).join(unit), &read(&site.work.join("deploy/vps").join(unit), false, 65536)?, false)?;
    restore::system(&["daemon-reload"])?;
    restore::system(&["enable", "--now", unit])?;
    for _ in 0..30 {
        if let Ok(actual) = db.sql("postgres", "SHOW data_directory") {
            if Path::new(&actual) != dir {
                return Err(FILE);
            }
            return Ok(db);
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
    Err(FAIL)
}
fn databases(site: &Site, db: &Db) -> Result<()> {
    let sql = |query: &str| db.sql("postgres", query);
    if sql(
        "SELECT EXISTS(SELECT FROM pg_database WHERE datname='tempo_demo') OR EXISTS(SELECT FROM pg_roles WHERE rolname='tempo_demo')",
    )? != "f"
    {
        return Err(FILE);
    }
    for stage in STAGES {
        let role = format!("tempo_{stage}");
        let exists = sql(&format!("SELECT count(*) FROM pg_roles WHERE rolname='{role}'"))? == "1";
        let path = site.shared.join(format!("postgres/{role}.pw"));
        if exists && !path.is_file() {
            return Err(FILE);
        }
        let pw = stable(&path, generate)?;
        if !exists {
            let value = pw.replace(char::from(39), "''");
            input(
                db.cmd("psql", "postgres").args(["-X", "-qAt", "-v", "ON_ERROR_STOP=1"]),
                &format!("CREATE ROLE {role} LOGIN PASSWORD '{value}';"),
            )?;
        }
        if sql(&format!(
            "SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname='{role}'"
        ))? != "f"
        {
            return Err(FILE);
        }
        if sql(&format!("SELECT count(*) FROM pg_database WHERE datname='{role}'"))? == "0" {
            sql(&format!("CREATE DATABASE {role} OWNER {role} TEMPLATE template0 ENCODING 'UTF8'"))?;
        }
        if sql(&format!("SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='{role}'"))? != role {
            return Err(FILE);
        }
        sql(&format!("ALTER ROLE {role} SET timezone TO 'UTC'; ALTER DATABASE {role} SET timezone TO 'UTC'"))?;
        Db::at(site, &role)?.sql(&role, "SELECT 1")?;
    }
    for stage in STAGES {
        let db = format!("tempo_{stage}");
        sql(&format!(
            "REVOKE CONNECT,TEMPORARY ON DATABASE {db} FROM PUBLIC; GRANT CONNECT,TEMPORARY ON DATABASE {db} TO {db}"
        ))?;
        for other in STAGES.into_iter().filter(|v| *v != stage) {
            sql(&format!("REVOKE ALL PRIVILEGES ON DATABASE {db} FROM tempo_{other}"))?;
            if sql(&format!("SELECT has_database_privilege('tempo_{other}','{db}','CONNECT')"))? != "f" {
                return Err(FILE);
            }
        }
    }
    sql("ALTER SYSTEM SET timezone TO 'UTC'")?;
    sql("ALTER SYSTEM SET log_timezone TO 'UTC'")?;
    sql("SELECT pg_reload_conf()")?;
    Ok(())
}
fn render(raw: &str, mut forced: Vars, defaults: Vars) -> Result<String> {
    let prev = config(raw)?;
    for (name, value) in defaults {
        if !prev.contains_key(&name) {
            forced.insert(name, value);
        }
    }
    let mut next = String::new();
    for line in raw.lines() {
        let name = line.split_once('=').map(|p| p.0.trim()).unwrap_or_default();
        if !forced.contains_key(name) && !matches!(name, "TEMPO_SALES_EMAIL" | "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY") {
            next.push_str(line);
            next.push('\n');
        }
    }
    for (key, value) in &forced {
        if value.contains(['\n', '\r', '\0']) {
            return Err(FILE);
        }
        next += &format!("{key}={value}\n");
    }
    let parsed = config(&next)?;
    if forced.iter().any(|(k, v)| parsed.get(k) != Some(v)) {
        return Err(FILE);
    }
    Ok(next)
}
fn configure(site: &Site) -> Result<()> {
    let mail = stable(&site.shared.join("mail-action-secret.key"), generate)?;
    let sso = stable(&site.shared.join("sso-secret.key"), || STANDARD.encode(rand::random::<[u8; 32]>()))?;
    if mail.len() < 32 || crate::setup::sso_key(&sso).is_none() {
        return Err(FILE);
    }
    for env in STAGES {
        let role = format!("tempo_{env}");
        let file = site.shared.join(format!("env.{env}"));
        let previous = if file.exists() { private(&file)? } else { String::new() };
        let mut url = url::Url::parse(&format!("postgresql://{role}@127.0.0.1:55440/{role}")).map_err(|_| FILE)?;
        url.set_password(Some(&Db::at(site, &role)?.password)).map_err(|_| FILE)?;
        let mut defaults = Vars::from([
            ("DATABASE_URL".into(), url.to_string()),
            ("LOG_LEVEL".into(), "info".into()),
            ("TEMPO_IDENTITY_AUTHORITY".into(), "local".into()),
        ]);
        let cookie = if env == "prod" { "tempo_session".into() } else { format!("tempo_{env}_session") };
        let mut fields = Vars::from([
            ("TEMPO_ENV".into(), env.into()),
            ("APP_BASE_URL".into(), "https://tempo.estrasse.fr".into()),
            ("UPLOADS_DIR".into(), site.shared.join(format!("uploads-{env}")).to_str().ok_or(FILE)?.to_owned()),
            ("SESSION_COOKIE_NAME".into(), cookie),
            ("SSO_SECRET_KEY".into(), sso.clone()),
            ("MAIL_ACTION_SECRET".into(), mail.clone()),
        ]);
        if env == "prod" {
            defaults.insert("TEMPO_PLATFORM_ADMIN_EMAIL".into(), "admin@estrasse.fr".into());
            fields.insert("TEMPO_JOB_CONTROL".into(), "systemd".into());
        } else if env == "dev" {
            defaults.insert("TEMPO_DEV_ADMIN_LOGIN".into(), "admin".into());
            defaults.insert("TEMPO_DEV_SELF_PROVISION_ORG".into(), String::new());
        }
        atomic(&file, render(&previous, fields, defaults)?.as_bytes(), false)?;
        refresh::environment(site, env)?;
    }
    Ok(())
}
pub(super) fn access() -> Result<()> {
    let base = Path::new(CONFIG);
    let auth = base.join("nonprod-auth.env");
    if !auth.try_exists().map_err(|_| FILE)? {
        let pw = stable(&base.join("nonprod-password"), generate)?;
        let hash = bcrypt::hash(pw, 12).map_err(|_| FAIL)?;
        atomic(&auth, format!("TEMPO_NONPROD_USER=tempo-acces\nTEMPO_NONPROD_HASH={hash}\n").as_bytes(), true)?;
    }
    let values = config(&private(&auth)?)?;
    if !values.get("TEMPO_NONPROD_HASH").is_some_and(|value| value.starts_with("$2") && value.len() == 60)
        || values.get("TEMPO_NONPROD_USER").is_none_or(String::is_empty)
    {
        return Err(FILE);
    }
    Ok(())
}
pub(super) fn run(site: &Site) -> Result<()> {
    let _ = restore::system(&["disable", "--now", "tempo-demo.service"]);
    if restore::system(&["is-active", "--quiet", "tempo-demo.service"]).is_ok() {
        return Err(FAIL);
    }
    let db = cluster(site)?;
    databases(site, &db)?;
    configure(site)
}
#[test]
fn preserve_customization_without_variable_expansion() {
    let fields = Vars::from([("TEMPO_ENV".into(), "prod".into())]);
    let defaults = Vars::from([("COLOR".into(), "red".into())]);
    let s = render("TEMPO_ENV=demo\nCOLOR=blue\nA=$HOME\n# example\n", fields.clone(), defaults.clone()).unwrap();
    assert!(s.contains("A=$HOME\n# example\n"));
    assert_eq!(config(&s).unwrap()["COLOR"], "blue");
    assert_eq!(render(&s, fields, defaults).unwrap(), s);
}

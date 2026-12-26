//! Renouvellement de DEV. Le changement de nom des bases et la permutation
//! des fichiers ne surviennent qu'après assainissement de la copie isolée.
use super::*;
use backup::{Db, ERROR, Temp};
use std::os::unix::fs::DirBuilderExt;
const CONFIG: &str = "/home/ddd/.config/tempo";
const COUNT: &str = r#"SELECT (SELECT count(*) FROM "Organization"),(SELECT count(*) FROM "User"),(SELECT count(*) FROM "LeaveRequest")"#;
const CLEAR: &str = r#"SELECT (SELECT count(*) FROM "Session"),(SELECT count(*) FROM "CalendarSubscription"),(SELECT count(*) FROM "EmailOutbox"),(SELECT count(*) FROM "IdentitySubject")"#;
const DEV: &str = "tempo-dev.service";
pub(super) fn environment(site: &Site, env: &str) -> Result<Vars> {
    let vars = config(&private(&site.shared.join(format!("env.{env}")))?)?;
    let get = |key: &str| vars.get(key).map(|s| s.as_str()).ok_or(FILE);
    let account = format!("tempo_{env}");
    let cookie = if env == "prod" { "tempo_session".into() } else { format!("tempo_{env}_session") };
    let raw = get("DATABASE_URL")?;
    let db = url::Url::parse(raw).map_err(|_| FILE)?;
    if get("TEMPO_ENV")? != env
        || get("SESSION_COOKIE_NAME")? != cookie
        || Path::new(get("UPLOADS_DIR")?) != site.shared.join(format!("uploads-{env}"))
        || db.scheme() != "postgresql"
        || db.username() != account
        || db.path() != format!("/{account}")
        || db.host_str() != Some("127.0.0.1")
        || db.port() != Some(55440)
        || db.query().is_some()
        || db.fragment().is_some()
        || percent_encoding::percent_decode_str(db.password().ok_or(FILE)?).decode_utf8().map_err(|_| FILE)?
            != Db::at(site, &account)?.password
    {
        return Err(FILE);
    }
    Ok(vars)
}
fn local_value(name: &str) -> Result<String> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let p = Path::new(CONFIG).join(name);
    if !p.try_exists().map_err(|_| FILE)? {
        atomic(&p, URL_SAFE_NO_PAD.encode(rand::random::<[u8; 24]>()).as_bytes(), true)?
    }
    let s = private(&p)?.trim_end().to_owned();
    if s.len() < 12 {
        return Err(FILE);
    }
    Ok(s)
}
fn same(before: &str, after: &str, inserted: bool) -> bool {
    let parse = |s: &str| -> Option<[u64; 3]> {
        s.split('|').map(|s| s.parse::<u64>().ok()).collect::<Option<Vec<_>>>()?.try_into().ok()
    };
    match (parse(before), parse(after)) {
        (Some([o, u, r]), Some([a, b, c])) => o > 0 && a == o && u.checked_add(inserted as u64) == Some(b) && c == r,
        _ => false,
    }
}
fn copy_uploads(src: &Path, to: &Path) -> Result<()> {
    dir(src)?;
    fs::DirBuilder::new().mode(0o700).create(to).map_err(|_| FILE)?;
    for item in crate::linux::inventory(src)? {
        if item == "avatars" || item.starts_with("avatars/") {
            continue;
        }
        let mut f = crate::artifacts::regular(&src.join(&item)).map_err(|_| FILE)?;
        let dest = to.join(item);
        fs::DirBuilder::new().recursive(true).mode(0o700).create(dest.parent().ok_or(FILE)?).map_err(|_| FILE)?;
        let mut out = OpenOptions::new().write(true).create_new(true).mode(0o600).open(dest).map_err(|_| FILE)?;
        if std::io::copy(&mut f, &mut out).map_err(|_| FILE)? != f.metadata().map_err(|_| FILE)?.len() {
            return Err(FILE);
        }
        out.sync_all().map_err(|_| FILE)?;
    }
    Ok(())
}
fn clean(site: &Site, name: &str, stage: &Path, prod: &Vars, dev: &Vars) -> Result<bool> {
    let mut url = url::Url::parse(&dev["DATABASE_URL"]).map_err(|_| FILE)?;
    url.set_path(name);
    let admin = local_value("dev-admin-password")?;
    let user = local_value("dev-password")?;
    if admin == user {
        return Err(FILE);
    }
    let command = |cmd: &str| {
        let mut c = Command::new(site.active()?.join("prod/tempo"));
        c.env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("TEMPO_ENV", "dev")
            .env("DATABASE_URL", url.as_str())
            .env("UPLOADS_DIR", stage)
            .env("SESSION_COOKIE_NAME", "tempo_dev_refresh_session");
        for (k, v) in
            [("TEMPO_PLATFORM_ADMIN_EMAIL", prod), ("TEMPO_DEV_ADMIN_LOGIN", dev), ("TEMPO_DEV_ADMIN_ORG", dev)]
        {
            if let Some(value) = v.get(k) {
                c.env(k, value);
            }
        }
        if cmd == "anonymize-dev-copy" {
            c.env("TEMPO_DEV_ADMIN_PASSWORD", &admin).env("TEMPO_DEV_PASSWORD", &user);
        }
        call(c.arg(cmd))
    };
    command("migrate")?;
    command("migrate-acl")?;
    let result: serde_json::Value = serde_json::from_slice(&command("anonymize-dev-copy")?).map_err(|_| ERROR)?;
    if result["ok"] != true {
        return Err(ERROR);
    }
    result["devAdminCreated"].as_bool().ok_or(ERROR)
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Step {
    Stop,
    Unname,
    Replace,
    Save,
    Move,
    Start,
    Health,
    RestoreFiles,
    Unmove,
    RestoreDb,
    RemoveNew,
    Restart,
}
fn switch(mut execute: impl FnMut(Step) -> Result<()>) -> Result<()> {
    use Step::*;
    let steps = [Stop, Unname, Replace, Save, Move, Start, Health];
    for (index, step) in steps.iter().enumerate() {
        if let Err(e) = execute(*step) {
            if index >= 5 {
                execute(Stop)?;
            }
            if index > 4 {
                execute(Unmove)?;
            }
            if index > 3 {
                execute(RestoreFiles)?;
            }
            if index > 2 {
                execute(RemoveNew)?;
            }
            if index > 1 {
                execute(RestoreDb)?;
            }
            execute(Restart)?;
            return Err(e);
        }
    }
    Ok(())
}
pub(super) fn run(site: &Site) -> Result<()> {
    let _lease = lock(&site.shared, "maintenance.lock", false)?;
    site.source()?;
    if revision(&site.work)? != site.marker()? {
        return Err(SOURCE);
    }
    let cfg = Path::new(CONFIG);
    if !cfg.exists() {
        fs::DirBuilder::new().mode(0o700).create(cfg).map_err(|_| FILE)?
    }
    dir(cfg)?;
    let prod = environment(site, "prod")?;
    let dev = environment(site, "dev")?;
    let owner = Db::at(site, "tempo_dev")?;
    let su = Db::at(site, "tempo_su")?;
    let root = &site.shared;
    let live = root.join("uploads-dev");
    let source = root.join("uploads-prod");
    dir(&source)?;
    dir(&live)?;
    restore::system(&["cat", DEV])?;
    su.sql("postgres","REVOKE CONNECT,TEMPORARY ON DATABASE tempo_prod FROM PUBLIC; REVOKE CONNECT,TEMPORARY ON DATABASE tempo_dev FROM PUBLIC; REVOKE ALL ON DATABASE tempo_prod FROM tempo_dev; REVOKE ALL ON DATABASE tempo_dev FROM tempo_prod; GRANT CONNECT,TEMPORARY ON DATABASE tempo_prod TO tempo_prod; GRANT CONNECT,TEMPORARY ON DATABASE tempo_dev TO tempo_dev;")?;
    let stamp = backup::create_set(site)?;
    let _backup = lock(root, "backup.lock", false)?;
    let backups = root.join("backups");
    let temp = Temp::new(root)?;
    let uploads = temp.0.join("next");
    let previous = root.join(format!("uploads-dev-previous-{stamp}"));
    let failed = root.join(format!("uploads-dev-failed-{stamp}"));
    if previous.try_exists().map_err(|_| FILE)? || failed.try_exists().map_err(|_| FILE)? {
        return Err(FILE);
    }
    let snapshot = backups.join(format!("tempo_prod-before-dev-refresh-{stamp}.dump"));
    backup::publish(&backups.join(format!("tempo_prod-{stamp}.dump")), &snapshot, None)?;
    backup::publish(
        &backups.join(format!("uploads-dev-{stamp}.tar.gz")),
        &backups.join(format!("uploads-dev-before-refresh-{stamp}.tar.gz")),
        Some("dev"),
    )?;
    copy_uploads(&source, &uploads)?;
    let id = Uuid::new_v4().simple();
    let name = format!("tempo_dev_refresh_{id}_test");
    let old = format!("tempo_dev_previous_{id}");
    let bad = format!("tempo_dev_failed_{id}");
    let sql = |query: &str| su.sql("postgres", query).map(|_| ());
    sql(&format!("CREATE DATABASE {name} OWNER tempo_dev TEMPLATE template0 ENCODING 'UTF8'"))?;
    let prepare = || {
        sql(&format!(
            "REVOKE ALL ON DATABASE {name} FROM PUBLIC; GRANT CONNECT,TEMPORARY ON DATABASE {name} TO tempo_dev"
        ))?;
        owner.restore(&name, &snapshot)?;
        let inserted = clean(site, &name, &uploads, &prod, &dev)?;
        if !same(&su.sql("tempo_prod", COUNT)?, &su.sql(&name, COUNT)?, inserted) || su.sql(&name, CLEAR)? != "0|0|0|0"
        {
            return Err(ERROR);
        }
        site.source()
    };
    if let Err(e) = prepare() {
        sql(&format!("DROP DATABASE {name}"))?;
        return Err(e);
    }
    let active = restore::system(&["is-active", "--quiet", DEV]).is_ok();
    let rename = |a: &str, b: &str| sql(&format!("ALTER DATABASE {a} RENAME TO {b}"));
    let mv = |from: &Path, to: &Path| fs::rename(from, to).map_err(|_| FILE);
    use Step::*;
    switch(|step| match step {
        Stop => restore::system(&["stop", DEV]),
        Unname => rename("tempo_dev", &old),
        Replace => rename(&name, "tempo_dev"),
        Save => mv(&live, &previous),
        Move => mv(&uploads, &live),
        Start => restore::system(&["start", DEV]),
        Health => restore::health("dev"),
        Unmove => mv(&live, &failed),
        RestoreFiles => mv(&previous, &live),
        RemoveNew => rename("tempo_dev", &bad),
        RestoreDb => rename(&old, "tempo_dev"),
        Restart if active => restore::system(&["start", DEV]),
        Restart => Ok(()),
    })?;
    let receipt = format!("database=tempo_dev\nat={}\nanonymized=1\n", crate::linux::timestamp());
    atomic(&cfg.join("dev-anonymized.stamp"), receipt.as_bytes(), false)?;
    sql(&format!("DROP DATABASE {old}"))?;
    fs::remove_dir_all(previous).map_err(|_| FILE)
}
#[test]
fn comparison_and_fallback() {
    assert!(same("2|8|3", "2|9|3", true));
    assert!(!same("2|8|3", "2|9|3", false));
    assert!(!same("2|8|3", "2|9|4", true));
    assert!(!same("0|0|0", "0|0|0", false));
    use Step::*;
    for step in [Stop, Unname, Replace, Save, Move, Start, Health] {
        let mut events = vec![];
        assert!(
            switch(|s| {
                let fail = s == step && !events.contains(&s);
                events.push(s);
                if fail { Err(FAIL) } else { Ok(()) }
            })
            .is_err()
        );
        assert_eq!(events.last(), Some(&Restart));
        assert_eq!(events.contains(&RestoreDb), !matches!(step, Stop | Unname));
        assert_eq!(events.contains(&RestoreFiles), matches!(step, Move | Start | Health));
    }
}

use super::*;
use regex::Regex;
const BAD: &str = "État d’instance incorrect ou incompatible.";
const PERSON: &str = r"^[a-zA-ZÀ-ÖØ-öø-ÿ](?:[a-zA-ZÀ-ÖØ-öø-ÿ' -]{0,58}[a-zA-ZÀ-ÖØ-öø-ÿ])?$";
const ADMIN: [&str; 3] = ["adminEmail", "adminFirstName", "adminLastName"];
const RELEASE: [&str; 7] = ["version", "sourceSha", "image", "imageId", "postgresImage", "caddyImage", "updatedAt"];
const INPUT: [&str; 9] = [
    "lanHost",
    "lanBind",
    "httpsPort",
    "httpPort",
    "organization",
    "devAdminLogin",
    "authorityUrl",
    "adminSetup",
    "profile",
];
fn check(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(BAD) }
}
fn matches(re: &str, s: &str) -> bool {
    Regex::new(re).is_ok_and(|r| r.is_match(s))
}
fn valid(v: &Value, name: &str, re: &str) -> Result<()> {
    check(v[name].as_str().is_some_and(|s| matches(re, s)))
}
fn iso(v: &Value, name: &str) -> Result<()> {
    valid(v, name, r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")?;
    check(v[name].as_str().is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok()))
}
pub(super) fn pinned(s: &str) -> bool {
    matches("^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$", s)
}
pub(super) fn release(v: &Value) -> Result<()> {
    check(v.as_object().is_some_and(|m| m.len() == RELEASE.len() && RELEASE.iter().all(|k| m.contains_key(*k))))?;
    valid(v, "version", "^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$")?;
    valid(v, "sourceSha", "^[0-9a-f]{40}$")?;
    valid(v, "image", "^tempo:[a-z0-9][a-z0-9._:-]{0,79}$")?;
    if !v["imageId"].is_null() {
        valid(v, "imageId", "^sha256:[0-9a-f]{64}$")?
    }
    for key in ["postgresImage", "caddyImage"] {
        check(v[key].as_str().is_some_and(pinned))?
    }
    iso(v, "updatedAt")
}
pub(super) fn validate(v: &Value) -> Result<()> {
    let id = v["instanceId"].as_str().ok_or(BAD)?;
    check(v["schemaVersion"] == 1 && matches("^[a-z0-9]{16,64}$", id))?;
    let fields = v.as_object().ok_or(BAD)?;
    check(fields.keys().all(|k| {
        INPUT.contains(&k.as_str())
            || ADMIN.contains(&k.as_str())
            || matches!(
                k.as_str(),
                "instanceId"
                    | "schemaVersion"
                    | "createdAt"
                    | "project"
                    | "containerPrefix"
                    | "network"
                    | "volumePrefix"
                    | "status"
                    | "release"
            )
    }))?;
    check(matches!(v["status"].as_str(), Some("installant" | "installe" | "a-verifier" | "pret" | "mise-a-jour")))?;
    for name in ["project", "containerPrefix", "network"] {
        check(v[name] == format!("tempo-{id}"))?;
        valid(v, name, "^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$")?;
    }
    check(v["volumePrefix"] == format!("tempo_{id}"))?;
    valid(v, "volumePrefix", "^[a-z0-9_]{3,64}$")?;
    iso(v, "createdAt")?;
    valid(v, "organization", "^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$")?;
    valid(v, "devAdminLogin", "^[a-z0-9][a-z0-9._-]{1,62}$")?;
    valid(v, "lanHost", "^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,252}[a-zA-Z0-9])?$")?;
    check(
        v["lanBind"] == "localhost" || v["lanBind"].as_str().is_some_and(|s| s.parse::<std::net::Ipv4Addr>().is_ok()),
    )?;
    for port in ["httpPort", "httpsPort"] {
        check(v[port].as_u64().is_some_and(|n| (1..=65535).contains(&n)))?
    }
    check(v["httpPort"] != v["httpsPort"])?;
    valid(v, "authorityUrl", r"(?i)^https?://[a-z0-9.-]+(:[0-9]{1,5})?/api/internal/identity$")?;
    check(v["authorityUrl"].as_str().and_then(|s| url::Url::parse(s).ok()).is_some_and(|u| u.port() != Some(0)))?;
    match v.get("adminSetup") {
        Some(a) if a == "first-run" => check(ADMIN.iter().all(|f| v.get(*f).is_none()))?,
        setup if setup.is_none_or(|a| a == "installer") => {
            valid(v, "adminEmail", r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")?;
            for key in &ADMIN[1..] {
                valid(v, key, PERSON)?;
            }
        }
        _ => return Err(BAD),
    }
    match v.get("profile") {
        Some(p) if p == "disposable-test" => check(
            v["lanHost"] == "tempo.test"
                && v["lanBind"] == "127.0.0.1"
                && v["httpsPort"] == 443
                && v["httpPort"] == 80
                && v["authorityUrl"] == "http://127.0.0.1:3010/api/internal/identity",
        )?,
        profile if profile.is_none_or(|p| p == "standard") => (),
        _ => return Err(BAD),
    }
    release(&v["release"])
}
pub(super) fn load(path: &Path) -> Result<Value> {
    let state = parse(path, true)?;
    validate(&state)?;
    Ok(state)
}
pub(super) fn init(id: &str, fields: &[String]) -> Result<Value> {
    let now = timestamp();
    let mut v = json!({"status":"installant","schemaVersion":1,"instanceId":id,"createdAt":now,
        "project":format!("tempo-{id}"),"containerPrefix":format!("tempo-{id}"),"network":format!("tempo-{id}"),
        "volumePrefix":format!("tempo_{id}"),"release":{"updatedAt":now,"imageId":null}});
    for field in fields {
        let (key, value) = field.split_once('=').ok_or(INVALID)?;
        let target = if INPUT.contains(&key) || ADMIN.contains(&key) {
            &mut v
        } else if RELEASE.contains(&key) && !matches!(key, "updatedAt" | "image" | "imageId") {
            &mut v["release"]
        } else {
            return Err(INVALID);
        };
        if target.get(key).is_some() {
            return Err(INVALID);
        }
        target[key] = if matches!(key, "httpPort" | "httpsPort") {
            json!(value.parse::<u16>().map_err(|_| INVALID)?)
        } else {
            json!(value)
        };
    }
    let short = v["release"]["sourceSha"].as_str().and_then(|s| s.get(..12)).ok_or(BAD)?;
    v["release"]["image"] = json!(format!("tempo:{id}-{short}"));
    if v.get("profile").is_none() {
        v["profile"] = json!("standard");
    }
    if v["adminSetup"] == "installer" {
        v.as_object_mut().ok_or(BAD)?.remove("adminSetup");
    }
    validate(&v)?;
    Ok(v)
}
fn edit(path: &Path, change: impl FnOnce(&mut Value) -> Result<String>) -> Result<String> {
    let dir = File::open(parent(path)).map_err(|_| READ)?;
    dir.lock().map_err(|_| WRITE)?;
    let mut v = load(path)?;
    let result = change(&mut v)?;
    validate(&v)?;
    save(path, &v, false)?;
    Ok(result)
}
pub(super) fn run(args: &[String]) -> Result<String> {
    match args {
        [cmd] if cmd == "new-instance-id" => Ok(Uuid::new_v4().simple().to_string()[..18].to_owned()),
        [cmd, value] if cmd == "check-person-name" => {
            check(matches(PERSON, value))?;
            Ok(String::new())
        }
        [cmd, file, id, fields @ ..] if cmd == "init" => {
            let value = init(id, fields)?;
            save(Path::new(file), &value, true)?;
            Ok(format!("{id}\n"))
        }
        [cmd, file] if cmd == "validate" => {
            load(Path::new(file))?;
            Ok("état d'instance valide\n".into())
        }
        [cmd, file, key] if cmd == "get" => {
            let v = load(Path::new(file))?;
            if let Some(k) = key.strip_prefix("release.") {
                return scalar(v["release"].get(k).ok_or(INVALID)?);
            }
            match v.get(key) {
                Some(s) => scalar(s),
                None if key == "profile" => Ok("standard".into()),
                None if key == "adminSetup" => Ok("installer".into()),
                _ => Err(INVALID),
            }
        }
        [cmd, file, key, value] if cmd == "set" && key == "status" => edit(Path::new(file), |v| {
            v[key] = json!(value);
            Ok(String::new())
        }),
        [cmd, file, key, value] if cmd == "release-set" => edit(Path::new(file), |v| {
            let k = key.strip_prefix("release.").filter(|k| RELEASE.contains(k) && *k != "updatedAt").ok_or(INVALID)?;
            v["release"][k] = if k == "imageId" && value == "null" { Value::Null } else { json!(value) };
            v["release"]["updatedAt"] = json!(timestamp());
            scalar(&v["release"][k])
        }),
        [cmd, file, block] if cmd == "release-replace" => edit(Path::new(file), |v| {
            v["release"] = parse(Path::new(block), false)?;
            Ok(String::new())
        }),
        _ => Err(INVALID),
    }
}
#[cfg(test)]
mod tests;

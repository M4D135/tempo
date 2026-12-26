//! Construit la configuration partagée dans un répertoire privé. Le fichier
//! racine de l'administrateur n'est jamais modifié.
use super::*;
use serde_json::{Value, json};
pub(super) const DIR: &str = "/home/ddd/apps/caddy-shared";
pub(super) const NAME: &str = "tempo.estrasse.fr.Caddyfile";
const ROOT_FILE: &str = "/etc/caddy/Caddyfile";
const PERSIST: &str = "# SHARED-VHOSTS-PERSISTENT";
const ERROR: &str = "Configuration partagée de Caddy absente, invalide ou non vérifiée.";
const CONTACT: &str = "admin@vps-8c0a93cf.vps.ovh.net";
fn text(p: &Path) -> Result<String> {
    String::from_utf8(read(p, false, 4 * 1024 * 1024)?).map_err(|_| ERROR)
}
fn normalized(value: &mut Value, generated: &str) {
    match value {
        Value::Array(children) => children.iter_mut().for_each(|c| normalized(c, generated)),
        Value::Object(map) => {
            for (key, child) in map {
                if key == "hide"
                    && let Some(list) = child.as_array_mut()
                {
                    for item in list {
                        if item == generated {
                            *item = json!(ROOT_FILE);
                        }
                    }
                } else {
                    normalized(child, generated)
                }
            }
        }
        _ => (),
    }
}
fn array<'a>(v: &'a mut Value, key: &str) -> Result<&'a mut Vec<Value>> {
    v.as_object_mut().ok_or(ERROR)?.entry(key).or_insert_with(|| json!([])).as_array_mut().ok_or(ERROR)
}
fn object<'a>(v: &'a mut Value, key: &str) -> Result<&'a mut Value> {
    let obj = v.as_object_mut().ok_or(ERROR)?.entry(key).or_insert_with(|| json!({}));
    if !obj.is_object() {
        return Err(ERROR);
    }
    Ok(obj)
}
fn desired(mut v: Value, generated: &str, names: &[String]) -> Result<Value> {
    normalized(&mut v, generated);
    let apps = object(&mut v, "apps")?;
    let tls = object(apps, "tls")?;
    object(tls, "certificates")?["automate"] = json!(names);
    array(object(tls,"automation")?,"policies")?.insert(0,json!({"subjects":names,"issuers":[{"module":"acme","email":CONTACT},{"module":"acme","email":CONTACT,"ca":"https://acme.zerossl.com/v2/DV90"}]}));
    for server in apps
        .get_mut("http")
        .and_then(|v| v.get_mut("servers"))
        .and_then(Value::as_object_mut)
        .ok_or(ERROR)?
        .values_mut()
    {
        if server["listen"].as_array().is_some_and(|ports| ports.iter().any(|p| p == ":443")) {
            array(server, "tls_connection_policies")?.insert(0, json!({"match":{"sni":names}}));
        }
    }
    Ok(v)
}
fn guard(vhost: &str) -> Result<bool> {
    let lines = vhost.lines().map(str::trim).filter(|s| !s.starts_with('#') && !s.is_empty()).collect::<Vec<_>>();
    let index = |k: &str| {
        let mut found = lines.iter().enumerate().filter(|(_, l)| **l == k);
        let (i, _) = found.next().ok_or(ERROR)?;
        if found.next().is_some() {
            return Err(ERROR);
        }
        Ok(i)
    };
    let internal = index("@internal {")?;
    let dev = index("handle @tempoDev {")?;
    let staging = index("handle @tempoStaging {")?;
    if lines.get(internal..internal + 6)
        != Some(
            &["@internal {", "path /api/internal /api/internal/*", "}", "handle @internal {", "respond 404", "}"][..],
        )
        || internal >= dev
        || dev >= staging
        || lines[..dev].iter().any(|l| l.starts_with("reverse_proxy "))
    {
        return Err(ERROR);
    }
    let protected = |start: usize, upstream: &str| -> Result<bool> {
        let mut depth = 1;
        let mut auth = false;
        for row in &lines[start + 1..] {
            if *row == "}" {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            if depth == 1 && row.starts_with("reverse_proxy ") {
                return if *row == upstream { Ok(auth) } else { Err(ERROR) };
            }
            if depth == 1 && *row == "basic_auth {" {
                auth = true;
            }
            if row.ends_with(" {") {
                depth += 1
            }
        }
        Err(ERROR)
    };
    if !protected(staging, "reverse_proxy 127.0.0.1:3402")? {
        return Err(ERROR);
    }
    Ok(!protected(dev, "reverse_proxy 127.0.0.1:3401")?)
}
fn load(candidate: Option<&Path>) -> Result<Option<Value>> {
    let mut source = text(Path::new(ROOT_FILE))?;
    if candidate.is_none() && source.contains(PERSIST) {
        return Ok(None);
    }
    let root = Path::new(DIR).join("vhosts.d");
    dir(&root)?;
    let mut files = BTreeMap::new();
    for entry in root.read_dir().map_err(|_| FILE)? {
        let path = entry.map_err(|_| FILE)?.path();
        let name = path.file_name().and_then(|f| f.to_str()).ok_or(FILE)?;
        if !name.ends_with(".Caddyfile")
            || name.starts_with('.')
            || candidate.is_some() && matches!(name, NAME | "staging.estrasse.fr.Caddyfile")
        {
            continue;
        }
        let domain = name.trim_end_matches(".Caddyfile");
        if !domain.split('.').all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')) {
            return Err(ERROR);
        }
        let real = path.canonicalize().map_err(|_| FILE)?;
        if path.is_symlink() && (!real.starts_with("/home/ddd/apps") || real.file_name() != path.file_name()) {
            return Err(ERROR);
        }
        if source.lines().any(|l| l.trim().strip_suffix('{').is_some_and(|s| s.trim() == domain)) {
            return Err(ERROR);
        }
        files.insert(domain.to_owned(), text(&real)?);
    }
    if let Some(path) = candidate {
        files.insert("tempo.estrasse.fr".into(), text(path)?);
    }
    if files.is_empty() {
        return Ok(None);
    }
    let mut domains = vec![];
    for (name, block) in files {
        if name == "tempo.estrasse.fr" {
            guard(&block)?;
        }
        domains.push(name);
        source.push('\n');
        source.push_str(&block);
        source.push('\n');
    }
    let tmp = backup::Temp::new(Path::new(DIR))?;
    let path = tmp.0.join("Caddyfile");
    atomic(&path, source.as_bytes(), true)?;
    let vars = config(&private(Path::new("/home/ddd/.config/tempo/nonprod-auth.env"))?)?;
    let mut cmd = Command::new("/usr/bin/caddy");
    for key in ["TEMPO_NONPROD_USER", "TEMPO_NONPROD_HASH"] {
        cmd.env(key, vars.get(key).filter(|s| !s.is_empty()).ok_or(ERROR)?);
    }
    let raw = call(cmd.args(["adapt", "--adapter", "caddyfile", "--config"]).arg(&path))?;
    desired(serde_json::from_slice(&raw).map_err(|_| ERROR)?, path.to_str().ok_or(FILE)?, &domains).map(Some)
}
pub(super) async fn validate(site: &Site, path: &Path) -> Result<()> {
    if guard(&text(path)?)? {
        transition::check(site, &[]).await?;
    }
    load(Some(path))?.ok_or(ERROR)?;
    Ok(())
}
pub(super) async fn apply() -> Result<()> {
    let _lease = lock(Path::new(DIR), "apply.lock", false)?;
    let Some(next) = load(None)? else { return Ok(()) };
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(3))
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|_| ERROR)?;
    let current = client.get("http://127.0.0.1:2019/config/").send().await.map_err(|_| ERROR)?;
    if !current.status().is_success() {
        return Err(ERROR);
    }
    let body = current.bytes().await.map_err(|_| ERROR)?;
    if serde_json::from_slice::<Value>(&body).map_err(|_| ERROR)? == next {
        return Ok(());
    }
    if !client
        .post("http://127.0.0.1:2019/load")
        .header("Content-Type", "application/json")
        .body(serde_json::to_vec(&next).map_err(|_| ERROR)?)
        .send()
        .await
        .map_err(|_| ERROR)?
        .status()
        .is_success()
    {
        return Err(ERROR);
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn protected_routes() {
        let template = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("deploy/vps").join(NAME)).unwrap();
        assert_eq!(guard(&template), Ok(true));
        for bad in [
            template.replace("basic_auth {", ""),
            template.replace("path /api/internal ", "path "),
            template.replace("respond 404", "respond 200"),
            template.replace("127.0.0.1:3401", "127.0.0.1:3402"),
        ] {
            assert!(guard(&bad).is_err());
        }
    }
    #[test]
    fn stable_hide_and_tls() {
        let config = json!({"apps":{"http":{"servers":{"main":{"listen":[":443"],"tls_connection_policies":[{"old":true}]},"other":{"listen":[":80"]}}}},"routes":[{"hide":["/tmp/file","another"],"root":"/tmp/file"}]});
        let v = desired(config, "/tmp/file", &["a.invalid".into()]).unwrap();
        assert_eq!(v["routes"][0]["hide"], json!([ROOT_FILE, "another"]));
        assert_eq!(v["routes"][0]["root"], "/tmp/file");
        assert_eq!(v["apps"]["http"]["servers"]["main"]["tls_connection_policies"][1]["old"], true);
        assert!(v["apps"]["http"]["servers"]["other"]["tls_connection_policies"].is_null());
        assert_eq!(v["apps"]["tls"]["certificates"]["automate"], json!(["a.invalid"]));
    }
}

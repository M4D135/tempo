use super::*;
use crate::artifacts::file_digest;
use std::collections::BTreeSet;
pub(super) mod archive;
pub(super) mod fingerprint;

const BAD: &str = "Lot de sauvegarde incomplet ou modifié.";
const CONFIG: [&str; 9] = [
    "config/instance.json",
    "config/compose.env",
    "config/secrets/env.secrets",
    "config/secrets/env.postgres",
    "config/secrets/env.prod",
    "config/secrets/env.dev",
    "config/secrets/env.staging",
    "config/secrets/env.proxy",
    "config/caddy/Caddyfile",
];
pub(super) const VOLUMES: [&str; 5] = ["uploads_prod", "uploads_dev", "uploads_staging", "caddy_data", "caddy_config"];
const STAGES: [&str; 3] = ["prod", "dev", "staging"];
fn required() -> impl Iterator<Item = String> {
    CONFIG
        .into_iter()
        .map(str::to_string)
        .chain(STAGES.into_iter().flat_map(|stage| {
            ["dump", "fingerprints.tsv", "migrations.tsv"].map(|ext| format!("databases/{stage}.{ext}"))
        }))
        .chain(VOLUMES.into_iter().map(|name| format!("volumes/{name}.tar.gz")))
}
fn metadata(m: &Value) -> Result<()> {
    let mut seen = BTreeSet::new();
    for v in m["runningServices"].as_array().ok_or(BAD)? {
        let service = v.as_str().ok_or(BAD)?;
        if !matches!(service, "tempo-prod" | "tempo-dev" | "tempo-staging" | "proxy") || !seen.insert(service) {
            return Err(BAD);
        }
    }
    for key in ["app", "postgres", "proxy"] {
        if !m["imageIds"][key]
            .as_str()
            .and_then(|v| v.strip_prefix("sha256:"))
            .is_some_and(crate::setup::is_setup_code_hash)
        {
            return Err(BAD);
        }
    }
    Ok(())
}
pub(super) fn manifest(root: &Path) -> Result<Value> {
    let m: Value = serde_json::from_slice(&read(&root.join("manifest.json"), false, 16 << 20)?).map_err(|_| BAD)?;
    if m["schemaVersion"] != 1
        || m["status"] != "complete"
        || m["instance"]["instanceId"].as_str().is_none_or(str::is_empty)
        || !m["files"].is_object()
    {
        return Err(BAD);
    }
    metadata(&m)?;
    Ok(m)
}
fn files(root: &Path) -> Result<Value> {
    let mut files = json!({});
    for rel in inventory(root)? {
        if matches!(rel.as_str(), "SHA256SUMS.txt" | "manifest.json") {
            continue;
        }
        let p = root.join(&rel);
        let info = regular(&p).and_then(|f| f.metadata()).map_err(|_| READ)?;
        let sum = file_digest(&p).map_err(|_| READ)?;
        files[&rel] = json!({"bytes":info.len(),"sha256":sum});
    }
    if required().any(|k| files[k]["bytes"].as_u64().unwrap_or_default() == 0) {
        return Err(BAD);
    }
    Ok(files)
}
fn index(root: &Path, files: &Value) -> Result<Vec<String>> {
    let mut lines = Vec::new();
    for (name, v) in files.as_object().ok_or(BAD)? {
        lines.push(format!("{}  {name}", v["sha256"].as_str().ok_or(BAD)?));
    }
    let sum = file_digest(&root.join("manifest.json")).map_err(|_| BAD)?;
    lines.push(format!("{sum}  manifest.json"));
    Ok(lines)
}
pub(super) fn seal(root: &Path, input: &Value) -> Result<()> {
    metadata(input)?;
    let dir = File::open(root).map_err(|_| READ)?;
    dir.lock().map_err(|_| WRITE)?;
    let file = root.join("manifest.json");
    let list = root.join("SHA256SUMS.txt");
    if file.exists() || list.exists() {
        return Err(WRITE);
    }
    let files = files(root)?;
    let instance = parse(&root.join("config/instance.json"), false)?;
    if instance["instanceId"].as_str().is_none_or(str::is_empty) {
        return Err(BAD);
    }
    let m = json!({"schemaVersion":1,"status":"complete","createdAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true),
        "instance":instance,"imageIds":input["imageIds"],"runningServices":input["runningServices"],"files":files});
    save(&file, &m, true)?;
    let outcome = index(root, &files).and_then(|v| atomic(&list, (v.join("\n") + "\n").as_bytes(), true));
    if outcome.is_err() {
        let _ = fs::remove_file(&file);
    }
    outcome
}
pub(super) fn verify(root: &Path, current: &Value) -> Result<()> {
    let m = manifest(root)?;
    let state = &m["instance"];
    for field in [
        "instanceId",
        "project",
        "containerPrefix",
        "network",
        "volumePrefix",
        "lanBind",
        "lanHost",
        "httpsPort",
        "httpPort",
        "organization",
        "adminEmail",
        "adminFirstName",
        "adminLastName",
        "devAdminLogin",
        "authorityUrl",
        "schemaVersion",
        "createdAt",
    ] {
        if state.get(field) != current.get(field) {
            return Err(BAD);
        }
    }
    for (field, default) in [("profile", "standard"), ("adminSetup", "installer")] {
        if state[field].as_str().unwrap_or(default) != current[field].as_str().unwrap_or(default) {
            return Err(BAD);
        }
    }
    if files(root)? != m["files"] || parse(&root.join("config/instance.json"), false)? != *state {
        return Err(BAD);
    }
    let text = String::from_utf8(read(&root.join("SHA256SUMS.txt"), false, 16 << 20)?).map_err(|_| BAD)?;
    let mut stored = text.lines().map(str::to_owned).collect::<Vec<_>>();
    let mut expected = index(root, &m["files"])?;
    stored.sort_unstable();
    expected.sort_unstable();
    if stored != expected {
        return Err(BAD);
    }
    Ok(())
}
pub(super) fn run(args: &[String]) -> Result<String> {
    match args {
        [cmd, prefix] if cmd == "fingerprint" => fingerprint::write(prefix)?,
        [cmd, file] if cmd == "validate-tar" => archive::validate(Path::new(file))?,
        [cmd, root, meta] if cmd == "seal" => seal(Path::new(root), &parse(Path::new(meta), false)?)?,
        [cmd, root, file] if cmd == "verify" => {
            verify(Path::new(root), &parse(Path::new(file), false)?)?;
            return Ok("Lot complet et empreintes vérifiés.\n".into());
        }
        [cmd, root, key] if cmd == "get" => {
            let value = release::nested(&manifest(Path::new(root))?, key)?;
            return Ok(value.as_str().map_or_else(|| value.to_string(), str::to_owned));
        }
        _ => return Err(INVALID),
    }
    Ok(String::new())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn verify_volume_bytes_inventory_and_tenant_before_restore() {
        let root = std::env::temp_dir().join(format!("tempo-bundle-{}", Uuid::new_v4().simple()));
        fs::create_dir(&root).unwrap();
        let state = json!({"instanceId":"demo","organization":"demo","release":{"version":"1"}});
        for name in required() {
            let file = root.join(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, b"fixture").unwrap();
        }
        save(&root.join("config/instance.json"), &state, false).unwrap();
        let sha = format!("sha256:{}", "1".repeat(64));
        let meta = json!({"imageIds":{"app":sha,"postgres":sha,"proxy":sha},"runningServices":["tempo-prod","proxy"]});
        seal(&root, &meta).unwrap();
        assert!(seal(&root, &meta).is_err());
        let mut current = state.clone();
        current["release"]["version"] = json!("2");
        verify(&root, &current).unwrap();
        current["organization"] = json!("other");
        assert!(verify(&root, &current).is_err());
        fs::write(root.join("volumes/caddy_data.tar.gz"), b"changed").unwrap();
        assert!(verify(&root, &state).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}

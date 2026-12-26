//! Comparaison des versions et des migrations. Aucune commande externe
//! n'est tirée d'un paquet examiné.
use super::*;
use crate::artifacts::file_digest;
use regex::Regex;
use std::{
    collections::{BTreeMap, BTreeSet},
    os::unix::fs::{DirBuilderExt, symlink},
    path::PathBuf,
};
const BAD: &str = "Paquet incomplet, incohérent ou modifié.";
const INFRA: &str = "Changement d’infrastructure à planifier séparément.";
const DB: &str = "Migrations incompatibles avec la mise à jour demandée.";
pub(super) fn sha(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
fn require(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(BAD) }
}
pub(super) struct Package {
    pub root: PathBuf,
    pub manifest: Value,
    pub checksums: BTreeMap<String, String>,
    pub sum: String,
}
pub(super) fn images(data: &str, native: bool) -> Result<BTreeMap<String, String>> {
    let names: &[&str] =
        if native { &["rust", "runtime", "postgres", "caddy"] } else { &["node", "postgres", "caddy"] };
    let mut section = None;
    let mut result = BTreeMap::new();
    for line in data.lines().map(str::trim) {
        if line.starts_with('[') {
            section = line.strip_prefix('[').and_then(|s| s.strip_suffix(']')).filter(|k| names.contains(k));
        } else if let Some(name) = section
            && let Some(reference) = line.strip_prefix("ref=")
        {
            require(state::pinned(reference) && result.insert(name.to_owned(), reference.to_owned()).is_none())?;
        }
    }
    require(result.len() == names.len())?;
    Ok(result)
}
pub(super) fn dockerfile(data: &str, images: &BTreeMap<String, String>) -> Result<()> {
    for (arg, name) in [("RUST_BASE", "rust"), ("RUNTIME_BASE", "runtime")] {
        let prefix = format!("ARG {arg}=");
        let refs = data.lines().filter_map(|s| s.trim().strip_prefix(&prefix)).collect::<Vec<_>>();
        require(refs == [images.get(name).ok_or(BAD)?.as_str()])?;
    }
    let from = data.lines().map(str::trim).filter(|s| s.starts_with("FROM ")).collect::<Vec<_>>();
    require(from == ["FROM ${RUST_BASE} AS engine", "FROM ${RUNTIME_BASE} AS runner"])
}
pub(super) fn safe_name(name: &str) -> bool {
    safe(name)
        && !name.split('/').any(|p| {
            matches!(p, ".git" | ".next" | ".devdb" | "node_modules" | "secrets" | "target") || p.starts_with(".env")
        })
        && !name
            .rsplit_once('.')
            .is_some_and(|(_, s)| matches!(s.to_ascii_lowercase().as_str(), "pem" | "key" | "pfx" | "p12"))
}
fn text(p: &Path) -> Result<String> {
    String::from_utf8(read(p, false, 16 * 1024 * 1024)?).map_err(|_| READ)
}
pub(super) fn verify(dir: &Path) -> Result<Package> {
    let root = dir.canonicalize().map_err(|_| READ)?;
    let files = inventory(&root)?;
    let manifest = parse(&root.join("MANIFEST.json"), false)?;
    let commit = manifest["sourceSha"].as_str().filter(|s| sha(s)).ok_or(BAD)?;
    let version = manifest["version"].as_str().ok_or(BAD)?;
    require(
        manifest["schemaVersion"] == 1
            && manifest["sourceCommit"] == commit
            && manifest["pack"] == "deploy/linux"
            && Regex::new(r"^linux-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{7}$").unwrap().is_match(version)
            && version.ends_with(&commit[..7]),
    )?;
    let native = manifest["installEntry"] == "tempo";
    require(native || manifest["installEntry"] == "install-tempo.sh")?;
    let index = root.join("SHA256SUMS.txt");
    let checks = text(&index)?;
    let mut checksums = BTreeMap::new();
    for line in checks.lines() {
        let (sum, path) = line.split_once("  ./").ok_or(BAD)?;
        require(
            safe_name(path)
                && path != "SHA256SUMS.txt"
                && crate::setup::is_setup_code_hash(sum)
                && checksums.insert(path.to_owned(), sum.to_owned()).is_none(),
        )?;
    }
    require(files.len() == checksums.len() + 1)?;
    for path in files.iter().filter(|p| *p != "SHA256SUMS.txt") {
        require(checksums.get(path).ok_or(BAD)? == &file_digest(&root.join(path)).map_err(|_| READ)?)?;
    }
    let required: &[&str] = if native {
        &["tempo", "Cargo.toml", "Cargo.lock", "rust/main.rs", "rust/lib.rs", "build.rs"]
    } else {
        &[
            "install-tempo.sh",
            "deploy/linux/bin/install-tempo.sh",
            "deploy/linux/bin/tempo-state.mjs",
            "deploy/linux/bin/tempo-release.mjs",
            "deploy/linux/bin/tempo-update.sh",
            "deploy/linux/bin/tempo-rollback.sh",
            "pnpm-lock.yaml",
            "pnpm-workspace.yaml",
        ]
    };
    require(checksums.contains_key("deploy/linux/Dockerfile") && required.iter().all(|k| checksums.contains_key(*k)))?;
    let images = images(&text(&root.join("deploy/linux/images.lock"))?, native)?;
    if native {
        dockerfile(&text(&root.join("deploy/linux/Dockerfile"))?, &images)?;
    }
    for (name, reference) in images {
        require(manifest["images"][&name] == reference)?;
    }
    let sum = file_digest(&index).map_err(|_| READ)?;
    Ok(Package { root, manifest, checksums, sum })
}
fn release_parent(dir: &Path, commit: &str, create: bool) -> Result<PathBuf> {
    require(sha(commit))?;
    let mut root = dir.canonicalize().map_err(|_| READ)?;
    for name in ["releases", commit] {
        root.push(name);
        if create && !root.exists() {
            fs::DirBuilder::new().mode(0o700).create(&root).map_err(|_| WRITE)?;
        }
        require(!root.is_symlink() && root.is_dir())?;
    }
    Ok(root)
}
pub(super) fn retain(src: &Path, root: &Path) -> Result<PathBuf> {
    let checked = verify(src)?;
    let parent = release_parent(root, checked.manifest["sourceSha"].as_str().ok_or(BAD)?, true)?;
    let target = parent.join("pack");
    require(!target.is_symlink())?;
    if target.exists() {
        require(verify(&target)?.sum == checked.sum)?;
        return Ok(target);
    }
    let temp = parent.join(format!(".pack-{}", Uuid::new_v4().simple()));
    fs::DirBuilder::new().mode(0o700).create(&temp).map_err(|_| WRITE)?;
    let copy = || -> Result<()> {
        for name in checked.checksums.keys().map(String::as_str).chain(["SHA256SUMS.txt"]) {
            let mut input = regular(&checked.root.join(name)).map_err(|_| READ)?;
            let mode = input.metadata().map_err(|_| READ)?.mode() & 0o755;
            let file = temp.join(name);
            fs::create_dir_all(super::parent(&file)).map_err(|_| WRITE)?;
            let mut out = OpenOptions::new().create_new(true).write(true).mode(mode).open(&file).map_err(|_| WRITE)?;
            std::io::copy(&mut input, &mut out).map_err(|_| WRITE)?;
        }
        require(verify(&temp)?.sum == checked.sum)?;
        fs::rename(&temp, &target).map_err(|_| WRITE)
    };
    if let Err(e) = copy() {
        let _ = fs::remove_dir_all(&temp);
        return Err(e);
    }
    Ok(target)
}
pub(super) fn select(dir: &Path, commit: &str) -> Result<()> {
    let parent = release_parent(dir, commit, false)?;
    let pack = parent.join("pack");
    require(!pack.is_symlink() && verify(&pack)?.manifest["sourceSha"] == commit)?;
    let link = dir.join("current-package");
    require(!link.exists() || link.is_symlink())?;
    let temp = dir.join(format!(".current-{}", Uuid::new_v4().simple()));
    symlink(format!("releases/{commit}/pack"), &temp).map_err(|_| WRITE)?;
    if fs::rename(&temp, link).is_err() {
        let _ = fs::remove_file(temp);
        return Err(WRITE);
    }
    Ok(())
}
pub(super) fn compatible(a: &Package, b: &Package) -> Result<()> {
    for name in ["postgres", "caddy"] {
        if a.manifest["images"][name] != b.manifest["images"][name] {
            return Err(INFRA);
        }
    }
    for k in a.checksums.keys().chain(b.checksums.keys()) {
        if (k.starts_with("deploy/linux/compose/")
            || k.starts_with("deploy/linux/templates/")
            || k == "deploy/linux/lib/render.sh")
            && a.checksums.get(k) != b.checksums.get(k)
        {
            return Err(INFRA);
        }
    }
    Ok(())
}

fn additive(sql: &str) -> bool {
    let marked = Regex::new(r"(?m)^[ \t]*--\s*tempo:migration-destructive\b").unwrap();
    if marked.is_match(sql) || crate::migrations::destructive(sql) {
        return false;
    }
    let comments = Regex::new(r"(?s:/\*.*?\*/)|--[^\n]*").unwrap();
    let allowed = Regex::new(
        r#"(?i)^(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TYPE)\b|ALTER\s+TABLE\s+(?:"[^"]+"|[\w.]+)\s+ADD\b)"#,
    )
    .unwrap();
    comments.replace_all(sql, " ").split(';').map(str::trim).all(|s| s.is_empty() || allowed.is_match(s))
}
pub(super) fn migrations(directory: &Path, snapshot: &Value, mode: &str) -> Result<Value> {
    if !matches!(mode, "update" | "equal") {
        return Err(DB);
    }
    let mut sql = BTreeMap::new();
    let root = directory.join("prisma/migrations");
    if root.is_symlink() || directory.join("prisma").is_symlink() {
        return Err(DB);
    }
    for entry in fs::read_dir(&root).map_err(|_| DB)? {
        let entry = entry.map_err(|_| DB)?;
        let ty = entry.file_type().map_err(|_| DB)?;
        if ty.is_file() {
            continue;
        }
        let name = entry.file_name().into_string().map_err(|_| DB)?;
        if !ty.is_dir() || !name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')) {
            return Err(DB);
        }
        let path = entry.path().join("migration.sql");
        let body = text(&path)?;
        use sha2::{Digest, Sha256};
        let sum = format!("{:x}", Sha256::digest(body.as_bytes()));
        sql.insert(name, (sum, body));
    }
    let mut result = json!({"environments":{},"schemaChanged":false});
    for env in ["prod", "dev", "staging"] {
        let mut applied = BTreeSet::new();
        for row in snapshot[env].as_array().ok_or(DB)? {
            if row["rolledBack"] == true {
                continue;
            }
            let name = row["name"].as_str().ok_or(DB)?;
            if row["finished"] != true
                || !applied.insert(name)
                || sql.get(name).is_none_or(|(sum, _)| row["checksum"] != *sum)
            {
                return Err(DB);
            }
        }
        if applied.is_empty() {
            return Err(DB);
        }
        let mut pending = Vec::new();
        for (name, (_, body)) in &sql {
            if applied.contains(name.as_str()) {
                continue;
            }
            if mode == "equal" || !additive(body) {
                return Err(DB);
            }
            pending.push(name);
        }
        if !pending.is_empty() {
            result["schemaChanged"] = json!(true);
        }
        result["environments"][env] = json!({"applied":applied.len(),"pending":pending});
    }
    Ok(result)
}
pub(super) fn rollback(j: &Value, state: &Value) -> Result<Value> {
    // Le plan hors ligne accepte aussi les reçus historiques réduits.
    // L'écriture effective repasse par la validation complète de l'état.
    require(state["instanceId"].as_str().is_some_and(|id| !id.is_empty()))?;
    require(
        j["schemaVersion"] == 1
            && j["kind"] == "update"
            && j["phase"] == "passed"
            && j["instanceId"] == state["instanceId"]
            && j["schemaChanged"] == false,
    )?;
    for key in ["sourceSha", "image", "imageId", "postgresImage", "caddyImage"] {
        require(state["release"][key].is_string() && j["nextRelease"][key] == state["release"][key])?;
    }
    let previous = &j["previousRelease"];
    require(
        previous["sourceSha"].as_str().is_some_and(sha)
            && previous["imageId"]
                .as_str()
                .and_then(|v| v.strip_prefix("sha256:"))
                .is_some_and(crate::setup::is_setup_code_hash),
    )?;
    Ok(previous.clone())
}
pub(super) fn nested(v: &Value, key: &str) -> Result<Value> {
    let s = key
        .split('.')
        .try_fold(v, |v, k| match v {
            Value::Array(a) => a.get(k.parse::<usize>().ok()?),
            _ => v.get(k),
        })
        .ok_or(INVALID)?;
    Ok(s.clone())
}
fn field(v: &Value, key: &str) -> Result<String> {
    let item = nested(v, key)?;
    if item.is_null() {
        return Err(INVALID);
    }
    scalar(&item)
}
pub(super) fn run(args: &[String]) -> Result<String> {
    let read_json = |file: &str| {
        serde_json::from_slice::<Value>(&read(Path::new(file), false, 16 * 1024 * 1024)?).map_err(|_| READ)
    };
    match args {
        [cmd, dir] if cmd == "verify" => Ok(format!("{}\n", verify(Path::new(dir))?.manifest)),
        [cmd, dir, k] if cmd == "get" => field(&verify(Path::new(dir))?.manifest, k),
        [cmd, dir, root] if cmd == "retain" => {
            Ok(retain(Path::new(dir), Path::new(root))?.to_str().ok_or(READ)?.to_string())
        }
        [cmd, root, id] if cmd == "select" => {
            select(Path::new(root), id)?;
            Ok(String::new())
        }
        [cmd, a, b] if cmd == "compatible" => {
            compatible(&verify(Path::new(a))?, &verify(Path::new(b))?)?;
            Ok(String::new())
        }
        [cmd, j, file, out] if cmd == "rollback-plan" => {
            save(Path::new(out), &rollback(&read_json(j)?, &read_json(file)?)?, false)?;
            Ok(String::new())
        }
        [cmd, dir, snapshot, rest @ ..] if cmd == "migrations" && rest.len() <= 1 => {
            let mode = rest.first().map_or("update", String::as_str);
            Ok(format!("{}\n", migrations(Path::new(dir), &read_json(snapshot)?, mode)?))
        }
        [cmd, file, key] if cmd == "json-get" => field(&read_json(file)?, key),
        [cmd, file, key, out] if cmd == "json-extract" => {
            save(Path::new(out), &nested(&read_json(file)?, key)?, false)?;
            Ok(String::new())
        }
        [cmd, file, phase] if cmd == "journal" => {
            let p = Path::new(file);
            let mut item = if p.try_exists().map_err(|_| READ)? { read_json(file)? } else { json!({}) };
            require(item.is_object())?;
            item["phase"] = json!(phase);
            item["updatedAt"] = json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            save(p, &item, false)?;
            Ok(String::new())
        }
        _ => Err(INVALID),
    }
}

#[cfg(test)]
mod tests;

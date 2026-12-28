//! Fabrication du pack séparé. Les fichiers d'entrée ne sont jamais exécutés.
//! Seuls deux chemins d'image fixes sont écrits et chaque empreinte est vérifiée.
use super::*;
use crate::artifacts::{file_digest, regular};
use flate2::{Compression, write::GzEncoder};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom, Write},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};
const INVALID: &str = "Installateur, manifeste ou empreinte incompatible.";
const IO: &str = "Pack absent, incomplet ou inaccessible.";
const ARCHIVE: &str = "Tempo-services-amd64.tar.gz";
const MARKER: &[u8] = b"__TEMPO_PAYLOAD_BELOW__\n";
const GUIDE: &str = "Tempo-guide-administration.pdf";

fn digest(input: impl Read) -> Result<String> {
    use sha2::{Digest, Sha256};
    let mut sha = Sha256::new();
    io::copy(&mut { input }, &mut sha).map_err(|_| IO)?;
    Ok(format!("{:x}", sha.finalize()))
}
fn payload(path: &Path, expected: &str) -> Result<File> {
    let mut file = regular(path).map_err(|_| IO)?;
    if !oci::sha(expected) || digest(&mut file)? != expected {
        return Err(INVALID);
    }
    if crate::linux::offline_payload(&mut file)?.is_some() {
        return Ok(file);
    }
    file.rewind().map_err(|_| IO)?;
    let mut head = vec![];
    (&mut file).take(512 * 1024).read_to_end(&mut head).map_err(|_| IO)?;
    let end = head.windows(MARKER.len()).position(|w| w == MARKER).ok_or(INVALID)?;
    let offset = (end + MARKER.len()) as u64;
    let header = std::str::from_utf8(&head[..end]).map_err(|_| INVALID)?;
    let sum = header
        .lines()
        .find_map(|s| s.strip_prefix("PAYLOAD_SHA256='")?.strip_suffix('\''))
        .filter(|s| oci::sha(s))
        .ok_or(INVALID)?;
    file.seek(SeekFrom::Start(offset)).map_err(|_| IO)?;
    if digest(&mut file)? != sum {
        return Err(INVALID);
    }
    file.seek(SeekFrom::Start(offset)).map_err(|_| IO)?;
    Ok(file)
}
fn sums(data: &str) -> Result<BTreeMap<&str, &str>> {
    let mut result = BTreeMap::new();
    for line in data.lines() {
        let (sum, raw) = line.split_once("  ").ok_or(INVALID)?;
        let name = raw.strip_prefix("./").unwrap_or(raw);
        if !oci::sha(sum)
            || name.split('/').any(|p| matches!(p, "" | "." | ".."))
            || name.contains('\\')
            || name.chars().any(char::is_control)
            || result.insert(name, sum).is_some()
        {
            return Err(INVALID);
        }
    }
    Ok(result)
}
fn extract(path: &Path, expected: &str, root: &Path) -> Result<Value> {
    let mut archive = tar::Archive::new(payload(path, expected)?);
    let mut text = BTreeMap::new();
    let mut seen = BTreeSet::new();
    fs::create_dir(root.join("images")).map_err(|_| IO)?;
    for item in archive.entries().map_err(|_| INVALID)? {
        let mut item = item.map_err(|_| INVALID)?;
        let name = String::from_utf8(item.path_bytes().into_owned()).map_err(|_| INVALID)?;
        let path = name.strip_prefix("./").unwrap_or(&name);
        let image = match path {
            "offline/images/app.tar.gz" | "offline/images/postgres.tar.gz" => true,
            "offline/OFFLINE.json" | "offline/SHA256SUMS" | "tempo/MANIFEST.json" => false,
            _ => continue,
        };
        if !item.header().entry_type().is_file() || !seen.insert(path.to_owned()) {
            return Err(INVALID);
        }
        if image {
            let mut out = File::create_new(root.join(&path[8..])).map_err(|_| IO)?;
            if io::copy(&mut item, &mut out).map_err(|_| IO)? != item.size() {
                return Err(INVALID);
            }
        } else {
            if item.size() > 2 * 1024 * 1024 {
                return Err(INVALID);
            }
            let mut data = String::new();
            item.read_to_string(&mut data).map_err(|_| INVALID)?;
            text.insert(path.to_string(), data);
        }
    }
    let get = |name: &str| text.get(name).ok_or(INVALID);
    let info: Value = serde_json::from_str(get("offline/OFFLINE.json")?).map_err(|_| INVALID)?;
    let app: Value = serde_json::from_str(get("tempo/MANIFEST.json")?).map_err(|_| INVALID)?;
    let sums = sums(get("offline/SHA256SUMS")?)?;
    let source = info["sourceSha"].as_str().ok_or(INVALID)?;
    if info["architecture"] != "amd64"
        || source != app["sourceSha"]
        || source.len() != 40
        || !source.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err(INVALID);
    }
    let mut data = json!({"source":source,"architecture":"linux/amd64","images":{}});
    for name in ["app", "postgres"] {
        let key = format!("images/{name}.tar.gz");
        let reference = info["images"][name]["ref"].as_str().ok_or(INVALID)?;
        data["images"][name] = oci::inspect(&root.join(&key), name, reference, sums.get(key.as_str()).ok_or(INVALID)?)?;
    }
    Ok(data)
}
fn tree(root: &Path) -> Result<Vec<String>> {
    fn add(dir: &Path, base: &str, paths: &mut Vec<String>, depth: u8) -> Result<()> {
        if depth > 8 {
            return Err(INVALID);
        }
        for e in fs::read_dir(dir).map_err(|_| IO)? {
            let e = e.map_err(|_| IO)?;
            let name = e.file_name().into_string().map_err(|_| IO)?;
            if name.contains('\\') || name.chars().any(char::is_control) {
                return Err(INVALID);
            }
            let kind = e.file_type().map_err(|_| IO)?;
            if kind.is_dir() {
                add(&e.path(), &format!("{base}{name}/"), paths, depth + 1)?;
            } else if kind.is_file() {
                paths.push(format!("{base}{name}"));
            } else {
                return Err(INVALID);
            }
        }
        Ok(())
    }
    if root.is_symlink() {
        return Err(INVALID);
    }
    let mut paths = Vec::new();
    add(root, "", &mut paths, 0)?;
    paths.sort_unstable();
    Ok(paths)
}
fn index(root: &Path) -> Result<()> {
    let mut out = String::new();
    for rel in tree(root)? {
        let hash = file_digest(&root.join(&rel)).map_err(|_| IO)?;
        out.push_str(&format!("{hash}  {rel}\n"));
    }
    write(&root.join("SHA256SUMS"), out.as_bytes())
}
fn write(path: &Path, data: &[u8]) -> Result<()> {
    File::create_new(path).and_then(|mut f| f.write_all(data)).map_err(|_| IO)
}
fn archive(root: &Path) -> Result<()> {
    let dir = root.parent().ok_or(IO)?;
    let path = dir.join(ARCHIVE);
    let out = File::create_new(&path).map_err(|_| IO)?;
    let gz = GzEncoder::new(out, Compression::fast());
    let mut tar = tar::Builder::new(gz);
    for rel in tree(root)? {
        let mut h = tar::Header::new_ustar();
        let f = regular(&root.join(&rel)).map_err(|_| IO)?;
        h.set_mode(if rel == "tempo" { 0o755 } else { 0o644 });
        h.set_size(f.metadata().map_err(|_| IO)?.len());
        h.set_uid(0);
        h.set_gid(0);
        h.set_mtime(0);
        h.set_cksum();
        tar.append_data(&mut h, format!("Tempo-services/{rel}"), f).map_err(|_| IO)?;
    }
    tar.into_inner().and_then(|g| g.finish()).and_then(|f| f.sync_all()).map_err(|_| IO)?;
    let sum = file_digest(&path).map_err(|_| IO)?;
    write(&dir.join(format!("{ARCHIVE}.sha256")), format!("{sum}  {ARCHIVE}\n").as_bytes())
}
fn copy(from: &Path, to: &Path) -> Result<()> {
    let mut input = regular(from).map_err(|_| IO)?;
    let mut out = File::create_new(to).map_err(|_| IO)?;
    io::copy(&mut input, &mut out).map_err(|_| IO)?;
    Ok(())
}
fn assemble(root: &Path, data: &Value, tool: &Path, guide: Option<&Path>) -> Result<()> {
    let reference = data["images"]["app"]["ref"].as_str().ok_or(INVALID)?;
    let pg = data["images"]["postgres"]["ref"].as_str().ok_or(INVALID)?;
    let tag = reference.rsplit_once(':').ok_or(INVALID)?.1;
    let docs = include_str!("../../deploy/services/LISEZ-MOI.md")
        .replace("tempo-bundle/app:be430f5628a2", reference)
        .replace("be430f5628a2", tag);
    write(&root.join("LISEZ-MOI.md"), docs.as_bytes())?;
    write(&root.join("RECETTE.md"), include_bytes!("../../deploy/services/RECETTE.md"))?;
    write(&root.join("images.json"), &serde_json::to_vec_pretty(data).map_err(|_| INVALID)?)?;
    let mut header = [0; 20];
    regular(tool).and_then(|mut f| f.read_exact(&mut header)).map_err(|_| IO)?;
    if &header[..6] != b"\x7fELF\x02\x01" || header[18..] != [62, 0] {
        return Err("Binaire tempo Linux amd64 requis. Utilisez --outil.");
    }
    if tool != root.join("tempo") {
        copy(tool, &root.join("tempo"))?;
    }
    fs::set_permissions(root.join("tempo"), fs::Permissions::from_mode(0o755)).map_err(|_| IO)?;
    let common = templates::model(false, pg)?;
    let mut production = templates::model(true, pg)?;
    production.retain(|name, v| common.get(name) != Some(v));
    site::save(&root.join("modeles/commun"), common)?;
    site::save(&root.join("modeles/production"), production)?;
    if let Some(pdf) = guide {
        let mut magic = [0; 5];
        regular(pdf).and_then(|mut f| f.read_exact(&mut magic)).map_err(|_| IO)?;
        if &magic != b"%PDF-" {
            return Err(INVALID);
        }
        copy(pdf, &root.join(GUIDE))?;
    }
    index(root)
}
pub(super) fn check(root: &Path) -> Result<()> {
    let paths = tree(root)?;
    let read = |name: &str| -> Result<String> {
        let mut f = regular(&root.join(name)).map_err(|_| IO)?;
        if f.metadata().map_err(|_| IO)?.len() > 1024 * 1024 {
            return Err(INVALID);
        }
        let mut s = String::new();
        f.read_to_string(&mut s).map_err(|_| IO)?;
        Ok(s)
    };
    let raw = read("SHA256SUMS")?;
    let sums = sums(&raw)?;
    if paths.len() != sums.len() + 1 || sums.contains_key("SHA256SUMS") {
        return Err(INVALID);
    }
    for path in paths.iter().filter(|s| s.as_str() != "SHA256SUMS") {
        if file_digest(&root.join(path)).map_err(|_| IO)? != *sums.get(path.as_str()).ok_or(INVALID)? {
            return Err(INVALID);
        }
    }
    let data: Value = serde_json::from_str(&read("images.json")?).map_err(|_| INVALID)?;
    if data["architecture"] != "linux/amd64" || data["images"].as_object().is_none_or(|m| m.len() != 2) {
        return Err(INVALID);
    }
    for name in ["app", "postgres"] {
        let m = &data["images"][name];
        let path = format!("images/{name}.tar.gz");
        if m["archive"] != path || m["sha256"] != *sums.get(path.as_str()).ok_or(INVALID)? {
            return Err(INVALID);
        }
        if oci::inspect(
            &root.join(path),
            name,
            m["ref"].as_str().ok_or(INVALID)?,
            m["sha256"].as_str().ok_or(INVALID)?,
        )? != *m
        {
            return Err(INVALID);
        }
    }
    let pg = data["images"]["postgres"]["ref"].as_str().ok_or(INVALID)?;
    let base = templates::model(false, pg)?;
    for (name, v) in templates::model(true, pg)? {
        if let Some(common) = base.get(&name) {
            if read(&format!("modeles/commun/{name}"))? != *common {
                return Err(INVALID);
            }
            if common == &v {
                continue;
            }
        }
        if read(&format!("modeles/production/{name}"))? != v {
            return Err(INVALID);
        }
    }
    Ok(())
}
/// Variante pour les ateliers qui exportent directement les deux images.
/// Le paquet Linux vérifié fournit le binaire et les références attendues.
pub(super) fn from_images(args: &[String]) -> Result<()> {
    let [package, input, output, flag, pdf] = args else { return Err(INVALID) };
    if flag != "--guide" {
        return Err(INVALID);
    }
    let (manifest, tool) = crate::linux::service_source(Path::new(package))?;
    let input = Path::new(input);
    let expected = fs::read_to_string(input.join("SHA256SUMS")).map_err(|_| IO)?;
    let hashes = sums(&expected)?;
    if hashes.len() != 2 {
        return Err(INVALID);
    }
    let root = Path::new(output);
    site::create(root)?;
    fs::create_dir(root.join("images")).map_err(|_| IO)?;
    let mut data = json!({"source":manifest["sourceSha"],"architecture":"linux/amd64","images":{}});
    for name in ["app", "postgres"] {
        let reference = crate::linux::image_reference(&manifest, name)?;
        let file = format!("{name}.tar.gz");
        let target = root.join("images").join(&file);
        copy(&input.join(&file), &target)?;
        data["images"][name] = oci::inspect(&target, name, &reference, hashes.get(file.as_str()).ok_or(INVALID)?)?;
        if name == "app" {
            oci::check_executable(&target, &tool)?;
        }
    }
    write(&root.join("tempo"), &tool)?;
    assemble(root, &data, &root.join("tempo"), Some(Path::new(pdf)))?;
    check(root)?;
    archive(root)
}
pub(super) fn build(args: &[String]) -> Result<()> {
    let [installer, sum, output, rest @ ..] = args else { return Err("Installateur, empreinte et dossier attendus.") };
    let opts = site::pairs(rest, &["--outil", "--guide"])?;
    let guide = opts.get("--guide").map(Path::new);
    let tool = match opts.get("--outil") {
        Some(p) => PathBuf::from(p),
        None => std::env::current_exe().map_err(|_| IO)?,
    };
    let root = Path::new(output);
    site::create(root)?;
    let data = extract(Path::new(installer), sum, root)?;
    assemble(root, &data, &tool, guide)?;
    check(root)?;
    if guide.is_some() {
        archive(root)?
    }
    println!("Pack vérifié dans {}", root.display());
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests;

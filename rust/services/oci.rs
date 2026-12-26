//! Images Docker avec index OCI. Vérification en flux, sans charger
//! l'image dans Docker et sans extraire les chemins de l'archive.
use super::*;
use crate::artifacts::regular;
use flate2::read::MultiGzDecoder;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, Read},
    path::Path,
};
const BAD: &str = "Archive OCI incompatible ou altérée.";
const MAX: u64 = 8 * 1024 * 1024 * 1024;
pub(super) fn sha(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
fn blob(digest: &str) -> Result<String> {
    let d = digest.strip_prefix("sha256:").filter(|d| sha(d)).ok_or(BAD)?;
    Ok(format!("blobs/sha256/{d}"))
}
struct Catalog {
    files: BTreeMap<String, Value>,
    blobs: BTreeSet<String>,
}
impl Catalog {
    fn read(path: &Path) -> Result<Self> {
        let file = regular(path).map_err(|_| BAD)?;
        let mut archive = tar::Archive::new(MultiGzDecoder::new(file).take(MAX));
        let mut files = BTreeMap::new();
        let mut blobs = BTreeSet::new();
        let mut buffered = 0;
        for (i, entry) in archive.entries().map_err(|_| BAD)?.enumerate() {
            let mut item = entry.map_err(|_| BAD)?;
            if i >= 32_768 {
                return Err(BAD);
            }
            let raw = item.path_bytes();
            let raw = std::str::from_utf8(&raw).map_err(|_| BAD)?;
            let name = raw.strip_prefix("./").unwrap_or(raw).to_string();
            if item.header().entry_type().is_dir() {
                continue;
            }
            if !item.header().entry_type().is_file() {
                return Err(BAD);
            }
            let digest = name.strip_prefix("blobs/sha256/");
            if digest.is_none() && !matches!(name.as_str(), "manifest.json" | "index.json") {
                continue;
            }
            if let Some(d) = digest
                && (!sha(d) || !blobs.insert(name.clone()))
            {
                return Err(BAD);
            }
            let size = item.size();
            if size > MAX {
                return Err(BAD);
            }
            let mut h = Sha256::new();
            if size <= 4 * 1024 * 1024 {
                let mut data = Vec::new();
                item.read_to_end(&mut data).map_err(|_| BAD)?;
                if data.len() as u64 != size {
                    return Err(BAD);
                }
                h.update(&data);
                if matches!(data.iter().find(|c| !c.is_ascii_whitespace()), Some(b'{' | b'['))
                    && let Ok(v) = serde_json::from_slice::<Value>(&data)
                {
                    buffered += size;
                    if buffered > 32 * 1024 * 1024 || files.insert(name.clone(), v).is_some() {
                        return Err(BAD);
                    }
                }
            } else if io::copy(&mut item, &mut h).map_err(|_| BAD)? != size {
                return Err(BAD);
            }
            if digest.is_some_and(|d| d != format!("{:x}", h.finalize())) {
                return Err(BAD);
            }
        }
        Ok(Self { files, blobs })
    }
    fn get(&self, key: &str) -> Result<&Value> {
        self.files.get(key).ok_or(BAD)
    }
    fn validate(&self, name: &str, reference: &str, arch: &str) -> Result<(String, String)> {
        let [m] = self.get("manifest.json")?.as_array().ok_or(BAD)?.as_slice() else { return Err(BAD) };
        let path = m["Config"].as_str().ok_or(BAD)?;
        let config = self.get(path)?;
        let hash = path.strip_prefix("blobs/sha256/").ok_or(BAD)?;
        if !self.blobs.contains(path)
            || !m["RepoTags"].as_array().is_some_and(|list| list.iter().any(|tag| tag == reference))
            || config["os"] != "linux"
            || !matches!(arch, "amd64" | "arm64")
            || config["architecture"] != arch
        {
            return Err(BAD);
        }
        if name == "app"
            && (config["config"]["User"] != "tempo" || config["config"]["Cmd"] != json!(["/app/tempo", "serve"]))
        {
            return Err(BAD);
        }
        let digest = format!("sha256:{hash}");
        let mut matches = BTreeSet::new();
        let layers = m["Layers"].as_array().filter(|l| !l.is_empty()).ok_or(BAD)?;
        for entry in self.get("index.json")?["manifests"].as_array().ok_or(BAD)? {
            let key = entry["digest"].as_str().ok_or(BAD)?;
            let manifest = self.get(&blob(key)?)?;
            if manifest["config"]["digest"] != digest {
                continue;
            }
            let refs = manifest["layers"].as_array().ok_or(BAD)?;
            if refs.len() != layers.len() {
                continue;
            }
            let paths = refs.iter().map(|r| blob(r["digest"].as_str().ok_or(BAD)?)).collect::<Result<Vec<_>>>()?;
            if paths.iter().zip(layers).all(|(p, l)| self.blobs.contains(p) && l == p) {
                matches.insert(key.to_owned());
            }
        }
        if matches.len() != 1 || matches.contains(&digest) {
            return Err(BAD);
        }
        Ok((digest, matches.pop_first().ok_or(BAD)?))
    }
}
pub(super) fn inspect(path: &Path, name: &str, reference: &str, sum: &str) -> Result<Value> {
    inspect_arch(path, name, reference, sum, "amd64")
}
pub(crate) fn inspect_arch(path: &Path, name: &str, reference: &str, sum: &str, arch: &str) -> Result<Value> {
    site::image(reference)?;
    if !sha(sum) || crate::artifacts::file_digest(path).map_err(|_| BAD)? != sum {
        return Err(BAD);
    }
    let (config, manifest) = Catalog::read(path)?.validate(name, reference, arch)?;
    Ok(
        json!({"ref":reference,"archive":format!("images/{name}.tar.gz"),"sha256":sum,"config_digest":config,"manifest_digest":manifest}),
    )
}

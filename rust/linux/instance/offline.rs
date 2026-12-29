//! Chaque référence locale est dérivée du verrou fourni avec la version.
//! Docker ne reçoit une archive qu'après validation de toutes les images.
use super::*;
use crate::artifacts::file_digest;
use docker::{call, output};
use sha2::{Digest, Sha256};
pub(super) const BAD: &str = "Support hors ligne absent, altéré ou incompatible avec cette version.";
const IMAGES: [&str; 3] = ["app", "postgres", "caddy"];
fn alias(pin: &str) -> Result<String> {
    if !state::pinned(pin) {
        return Err(BAD);
    }
    let (repo, sha) = pin.split_once("@sha256:").ok_or(BAD)?;
    let name = repo.split(':').next().ok_or(BAD)?.replace('/', "-");
    Ok(format!("tempo-pinned/{name}:{sha}"))
}
impl Instance {
    pub(super) fn offline(&self) -> Result<bool> {
        if self.root.as_os_str().is_empty() {
            return Ok(false);
        }
        let marker = self.root.join("offline-images");
        if marker.is_symlink() {
            return Err(SCOPE);
        }
        if !marker.try_exists().map_err(|_| READ)? {
            return Ok(false);
        }
        read(&marker, true, 1024)?;
        Ok(true)
    }
    pub(super) fn reference(&self, release: &Value, key: &str) -> Result<String> {
        let full = release[key].as_str().ok_or(SCOPE)?;
        if key != "image" && self.offline()? { alias(full) } else { Ok(full.to_owned()) }
    }
}
fn checksum(root: &Path) -> Result<String> {
    let mut list = String::new();
    for file in inventory(root)? {
        if file == "SHA256SUMS" {
            continue;
        }
        if !release::safe_name(&file) || !file.bytes().all(|c| c.is_ascii_alphanumeric() || b"._/+%~-:".contains(&c)) {
            return Err(BAD);
        }
        let sha = file_digest(&root.join(&file)).map_err(|_| READ)?;
        list += &format!("{sha}  ./{file}\n");
    }
    Ok(list)
}
pub(crate) fn reference(m: &Value, key: &str) -> Result<String> {
    if key == "app" {
        let sha =
            m["sourceSha"].as_str().filter(|s| s.len() == 40 && s.bytes().all(|c| c.is_ascii_hexdigit())).ok_or(BAD)?;
        Ok(format!("tempo-bundle/app:{}", &sha[..12]))
    } else {
        alias(m["images"][key].as_str().ok_or(BAD)?)
    }
}
pub(super) struct Media {
    pub(super) root: PathBuf,
    info: Value,
    ids: BTreeMap<String, ImageIds>,
}
// Les moteurs classiques désignent l’image par sa configuration. Le magasin
// containerd de Docker peut renvoyer le manifeste OCI qui la référence.
struct ImageIds {
    config: String,
    manifest: String,
}
impl ImageIds {
    fn accepts(&self, id: &str) -> bool {
        id == self.config || id == self.manifest
    }
}
pub(super) fn requested(opts: &Options, m: &Value) -> Result<Option<Media>> {
    if !opts.has("offline-dir") {
        return Ok(None);
    }
    Media::verify(Path::new(opts.require("offline-dir")?), m).map(Some)
}
fn layers(d: &Docker, name: &str) -> Result<String> {
    let data = call(d.cmd().args(["image", "inspect", "--format", "{{json .RootFS.Layers}}", name]))?;
    let list: Vec<String> = serde_json::from_slice(&data).map_err(|_| BAD)?;
    if list.is_empty()
        || list.iter().any(|id| !id.strip_prefix("sha256:").is_some_and(crate::setup::is_setup_code_hash))
    {
        return Err(BAD);
    }
    Ok(format!("{:x}", Sha256::digest(data)))
}
impl Media {
    pub(super) fn verify(dir: &Path, m: &Value) -> Result<Self> {
        if dir.is_symlink() || !dir.is_dir() {
            return Err(BAD);
        }
        let root = dir.canonicalize().map_err(|_| BAD)?;
        let list = checksum(&root)?;
        if read(&root.join("SHA256SUMS"), false, 8 * 1024 * 1024)? != list.as_bytes() {
            return Err(BAD);
        }
        let info = parse(&root.join("OFFLINE.json"), false)?;
        let arch = m["architecture"].as_str().ok_or(BAD)?;
        if info["schemaVersion"] != 1
            || info["sourceSha"] != m["sourceSha"]
            || info["packVersion"] != m["version"]
            || info["architecture"] != arch
            || info["images"].as_object().is_none_or(|o| o.len() != 3)
        {
            return Err(BAD);
        }
        let mut ids = BTreeMap::new();
        for key in IMAGES {
            let record = &info["images"][key];
            let path = format!("images/{key}.tar.gz");
            let tag = reference(m, key)?;
            if record["ref"] != tag
                || record["archive"] != path
                || key != "app" && record["pinned"] != m["images"][key]
                || !record["layers"].as_str().is_some_and(crate::setup::is_setup_code_hash)
            {
                return Err(BAD);
            }
            let sum = list.lines().find_map(|s| s.strip_suffix(&format!("  ./{path}"))).ok_or(BAD)?;
            let id = crate::services::inspect_arch(&root.join(path), key, &tag, sum, arch)?;
            ids.insert(
                key.to_owned(),
                ImageIds { config: scalar(&id["config_digest"])?, manifest: scalar(&id["manifest_digest"])? },
            );
        }
        Ok(Self { root, info, ids })
    }
    pub(super) fn load(&self, i: &mut Instance, d: &Docker, app_only: bool) -> Result<()> {
        let release = &i.state["release"];
        if self.info["sourceSha"] != release["sourceSha"]
            || release["imageId"].as_str().is_some_and(|id| !self.ids["app"].accepts(id))
        {
            return Err(BAD);
        }
        let mut loaded_app = None;
        for key in IMAGES {
            if app_only && key != "app" {
                continue;
            }
            let record = &self.info["images"][key];
            let tag = record["ref"].as_str().ok_or(BAD)?;
            call(d.cmd().args(["load", "--quiet", "--input"]).arg(self.root.join(format!("images/{key}.tar.gz"))))?;
            let loaded = output(d.cmd().args(["image", "inspect", "--format", "{{.Id}}", tag]))?;
            if !self.ids[key].accepts(&loaded) || layers(d, tag)? != record["layers"] {
                return Err(BAD);
            }
            if key == "app" {
                loaded_app = Some(loaded);
            }
        }
        let app = loaded_app.ok_or(BAD)?;
        call(d.cmd().args(["tag", &app, release["image"].as_str().ok_or(SCOPE)?]))?;
        if !app_only {
            atomic(
                &i.root.join("offline-images"),
                format!("{}\n", scalar(&self.info["packVersion"])?).as_bytes(),
                false,
            )?;
        }
        i.state["release"]["imageId"] = json!(app);
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::test_image;
    #[test]
    fn only_a_complete_and_matching_set_can_be_loaded() {
        let mut i = super::super::tests::instance(true);
        i.root = std::env::temp_dir().join(Uuid::new_v4().simple().to_string());
        directory(&i.root, true).unwrap();
        let dir = i.root.join("support");
        fs::create_dir_all(dir.join("images")).unwrap();
        let r = &i.state["release"];
        let m = json!({"architecture":"arm64","version":r["version"],"sourceSha":r["sourceSha"],"images":{"postgres":r["postgresImage"],"caddy":r["caddyImage"]}});
        let mut info = json!({"schemaVersion":1,"architecture":"arm64","packVersion":r["version"],"sourceSha":r["sourceSha"],"images":{}});
        for key in IMAGES {
            let tag = reference(&m, key).unwrap();
            let path = format!("images/{key}.tar.gz");
            fs::write(dir.join(&path), test_image(&tag, false, "arm64")).unwrap();
            info["images"][key] = json!({"archive":path,"ref":tag,"pinned":m["images"][key],"layers":"c".repeat(64)});
        }
        let seal = |v: &Value| {
            save(&dir.join("OFFLINE.json"), v, false).unwrap();
            fs::write(dir.join("SHA256SUMS"), checksum(&dir).unwrap()).unwrap();
        };
        seal(&info);
        let media = Media::verify(&dir, &m).unwrap();
        let app = &media.ids["app"];
        assert_ne!(app.config, app.manifest);
        assert!(app.accepts(&app.config));
        assert!(app.accepts(&app.manifest));
        assert!(!app.accepts(&format!("sha256:{}", "0".repeat(64))));
        assert!(!app.accepts(&app.config[..20]));
        fs::write(dir.join("added"), b"xx").unwrap();
        assert!(Media::verify(&dir, &m).is_err());
        fs::remove_file(dir.join("added")).unwrap();
        let mut wrong = info.clone();
        wrong["images"]["caddy"]["pinned"] = m["images"]["postgres"].clone();
        seal(&wrong);
        assert!(Media::verify(&dir, &m).is_err());
        for (corrupt, arch) in [(true, "arm64"), (false, "amd64")] {
            fs::write(dir.join("images/app.tar.gz"), test_image(&reference(&m, "app").unwrap(), corrupt, arch))
                .unwrap();
            seal(&info);
            assert!(Media::verify(&dir, &m).is_err());
        }
        assert_eq!(i.compose_values().unwrap()["TEMPO_PG_IMAGE"], m["images"]["postgres"]);
        atomic(&i.root.join("offline-images"), b"v1", true).unwrap();
        let values = i.compose_values().unwrap();
        assert_eq!(values["TEMPO_PULL_POLICY"], "never");
        assert_eq!(values["TEMPO_PG_IMAGE"], format!("tempo-pinned/postgres:{}", "a".repeat(64)));
        assert_eq!(values["TEMPO_CADDY_IMAGE"], info["images"]["caddy"]["ref"]);
        fs::remove_dir_all(&i.root).unwrap();
    }
}
mod archive;
mod media;
pub(crate) use media::launch as launch_media;
mod build;
pub(crate) use archive::payload;
pub(crate) use archive::{run, start};

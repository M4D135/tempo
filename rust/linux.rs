//! Administration d'une installation Linux. Les opérations locales d'inventaire
//! fonctionnent sans connexion à une instance ou aux services de conteneurs.
use crate::artifacts::regular;
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};
use uuid::Uuid;
mod backup;
mod cluster;
mod instance;
pub use cluster::{init_cluster, migrate_cluster};
pub(crate) use instance::offline::payload as offline_payload;
mod package;
pub(crate) use instance::offline::reference as image_reference;
pub(crate) use package::service_source;
mod relay;
mod release;
#[path = "source.rs"]
mod source;
pub use relay::relay;
mod state;
type Result<T> = std::result::Result<T, &'static str>;
const READ: &str = "Fichier absent, non conforme ou illisible.";
const WRITE: &str = "Écriture du fichier refusée.";
const INVALID: &str = "Paramètres d’administration incorrects.";
pub(crate) fn timestamp() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}
fn parent(path: &Path) -> &Path {
    path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."))
}
pub(crate) fn read(path: &Path, private: bool, limit: u64) -> Result<Vec<u8>> {
    let f = regular(path).map_err(|_| READ)?;
    let meta = f.metadata().map_err(|_| READ)?;
    if meta.len() > limit || private && (meta.mode() & 0o077 != 0 || meta.nlink() != 1) {
        return Err(READ);
    }
    let mut data = Vec::new();
    f.take(limit + 1).read_to_end(&mut data).map_err(|_| READ)?;
    if data.len() as u64 > limit {
        return Err(READ);
    }
    Ok(data)
}
fn parse(path: &Path, private: bool) -> Result<Value> {
    serde_json::from_slice(&read(path, private, 65_536)?).map_err(|_| READ)
}
pub(crate) fn atomic(path: &Path, data: &[u8], create: bool) -> Result<()> {
    let dir = parent(path);
    let temp = dir.join(format!(".tempo-{}.tmp", Uuid::new_v4().simple()));
    let mut out = OpenOptions::new().create_new(true).write(true).mode(0o600).open(&temp).map_err(|_| WRITE)?;
    let mut save = || {
        out.write_all(data)?;
        out.sync_all()?;
        if create {
            fs::hard_link(&temp, path)?;
            fs::remove_file(&temp)?;
        } else {
            fs::rename(&temp, path)?;
        }
        File::open(dir)?.sync_all()
    };
    if (save)().is_err() {
        let _ = fs::remove_file(temp);
        return Err(WRITE);
    }
    Ok(())
}
pub(crate) fn save(path: &Path, value: &Value, create: bool) -> Result<()> {
    let mut data = serde_json::to_vec_pretty(value).map_err(|_| WRITE)?;
    data.push(b'\n');
    atomic(path, &data, create)
}
fn scalar(value: &Value) -> Result<String> {
    match value {
        Value::String(s) => Ok(s.to_owned()),
        Value::Number(_) | Value::Bool(_) | Value::Null => Ok(value.to_string()),
        _ => Err(INVALID),
    }
}
pub fn launch_installer(args: &[String]) -> Result<bool> {
    let exe = std::env::current_exe().map_err(|_| READ)?;
    if instance::offline::launch_media(&exe, args)? {
        return Ok(true);
    }
    if instance::offline::start(&exe, args)? {
        return Ok(true);
    }
    package::start(&exe, args)
}
pub fn run(args: &[String]) -> Result<()> {
    let (cmd, rest) = args.split_first().ok_or(INVALID)?;
    let output = match cmd.as_str() {
        "host-addresses" if rest.len() <= 1 => {
            let target = rest.first().map(|t| t.parse().map_err(|_| INVALID)).transpose()?;
            relay::host(target)?.into_iter().map(|a| format!("{a}\n")).collect()
        }
        "source" if rest.is_empty() => format!("{}\n", env!("TEMPO_SOURCE_STAMP")),
        "offline" => instance::offline::run(rest)?,
        "package" => package::run(rest)?,
        "instance" => instance::run(rest)?,
        "state" => state::run(rest)?,
        "backup" => backup::run(rest)?,
        "release" => release::run(rest)?,
        _ => return Err(INVALID),
    };
    print!("{output}");
    Ok(())
}

fn safe(name: &str) -> bool {
    !name.contains('\\')
        && !name.chars().any(char::is_control)
        && name.split('/').all(|segment| !matches!(segment, "" | "." | ".."))
}
pub(crate) fn inventory(root: &Path) -> Result<Vec<String>> {
    fn add(dir: &Path, base: &str, paths: &mut Vec<String>, depth: u8) -> Result<()> {
        if depth > 64 {
            return Err(READ);
        }
        for e in fs::read_dir(dir).map_err(|_| READ)? {
            let e = e.map_err(|_| READ)?;
            let name = e.file_name().into_string().map_err(|_| READ)?;
            if !safe(&name) {
                return Err(READ);
            }
            let kind = e.file_type().map_err(|_| READ)?;
            if kind.is_dir() {
                add(&e.path(), &format!("{base}{name}/"), paths, depth + 1)?;
            } else if kind.is_file() {
                paths.push(format!("{base}{name}"));
            } else {
                return Err(READ);
            }
        }
        Ok(())
    }
    if root.is_symlink() {
        return Err(READ);
    }
    let mut paths = Vec::new();
    add(root, "", &mut paths, 0)?;
    paths.sort_unstable();
    Ok(paths)
}

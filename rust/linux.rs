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
mod state;
type Result<T> = std::result::Result<T, &'static str>;
const READ: &str = "Fichier absent, non conforme ou illisible.";
const WRITE: &str = "Écriture du fichier refusée.";
const INVALID: &str = "Paramètres d’administration incorrects.";
fn timestamp() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}
fn parent(path: &Path) -> &Path {
    path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."))
}
fn read(path: &Path, private: bool, limit: u64) -> Result<Vec<u8>> {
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
fn atomic(path: &Path, data: &[u8], create: bool) -> Result<()> {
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
fn save(path: &Path, value: &Value, create: bool) -> Result<()> {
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
pub fn run(args: &[String]) -> Result<()> {
    let (cmd, rest) = args.split_first().ok_or(INVALID)?;
    let output = match cmd.as_str() {
        "state" => state::run(rest)?,
        _ => return Err(INVALID),
    };
    print!("{output}");
    Ok(())
}

use super::*;
use crate::artifacts::file_digest;
use rustix::fs::OFlags;
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::Path,
};
fn unsafe_file() -> Problem {
    fail("reset_artifact", "Dossier, archive ou preuve de sauvegarde non conforme.")
}
pub(super) trait Checked<T> {
    fn checked(self) -> Result<T>;
}
impl<T, E> Checked<T> for std::result::Result<T, E> {
    fn checked(self) -> Result<T> {
        self.map_err(|_| unsafe_file())
    }
}
pub(super) fn canonical(p: &Path) -> Result<()> {
    if p.canonicalize().checked()? != p || !p.is_dir() {
        return Err(unsafe_file());
    }
    Ok(())
}
pub(super) fn directory(dir: &Path, create: bool) -> Result<()> {
    if create {
        fs::DirBuilder::new().mode(0o700).create(dir).checked()?;
        sync_parent(dir)?;
    }
    canonical(dir)?;
    let meta = dir.symlink_metadata().checked()?;
    if meta.mode() & 0o077 != 0 || meta.uid() != rustix::process::getuid().as_raw() {
        return Err(unsafe_file());
    }
    Ok(())
}
fn sync_parent(p: &Path) -> Result<()> {
    File::open(p.parent().ok_or_else(unsafe_file)?).checked()?.sync_all().checked()
}
fn single(f: &File) -> Result<()> {
    let m = f.metadata().checked()?;
    if !m.is_file() || m.nlink() != 1 || m.uid() != rustix::process::getuid().as_raw() || m.mode() & 0o077 != 0 {
        return Err(unsafe_file());
    }
    Ok(())
}
pub(super) fn lease(dir: &Path) -> Result<[File; 2]> {
    let lock = |name: &str| -> Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
            .open(dir.join(name))
            .checked()?;
        single(&file)?;
        file.try_lock().map_err(|_| fail("reset_lock", "Une sauvegarde ou une maintenance est déjà en cours."))?;
        Ok(file)
    };
    Ok([lock("maintenance.lock")?, lock("backup.lock")?])
}
pub(super) fn text(p: &Path, limit: u64) -> Result<String> {
    if p.canonicalize().checked()? != p {
        return Err(unsafe_file());
    }
    let f = OpenOptions::new()
        .read(true)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
        .open(p)
        .checked()?;
    single(&f)?;
    let mut value = String::new();
    f.take(limit + 1).read_to_string(&mut value).checked()?;
    if value.len() as u64 > limit {
        return Err(unsafe_file());
    }
    Ok(value)
}
pub(super) fn json_file<T: serde::de::DeserializeOwned>(p: &Path) -> Result<T> {
    serde_json::from_str(&text(p, 64 << 20)?).checked()
}
pub(super) fn create(p: &Path) -> Result<File> {
    OpenOptions::new().write(true).create_new(true).mode(0o600).open(p).checked()
}
pub(super) fn store_json(p: &Path, value: &impl Serialize, replace: bool) -> Result<()> {
    let temp = p.with_extension(format!("{}.tmp", Uuid::new_v4().simple()));
    let file = create(&temp)?;
    serde_json::to_writer(&file, value).checked()?;
    file.sync_all().checked()?;
    if replace {
        fs::rename(&temp, p).checked()?
    } else {
        fs::hard_link(&temp, p).checked()?;
        fs::remove_file(&temp).checked()?;
    }
    sync_parent(p)
}
fn walk(p: &Path, relative: &str, entries: &mut Vec<Value>, total: &mut u64) -> Result<()> {
    let meta = p.symlink_metadata().checked()?;
    if relative.bytes().any(|b| b < 32 || b == b'\\') || meta.is_symlink() {
        return Err(unsafe_file());
    }
    if meta.is_dir() {
        entries.push(json!({"name":relative,"kind":"directory","bytes":0}));
        let mut names = vec![];
        for item in p.read_dir().checked()? {
            names.push(item.checked()?.file_name().into_string().checked()?)
        }
        names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        for name in names {
            let child = if relative.is_empty() { name.clone() } else { format!("{relative}/{name}") };
            walk(&p.join(name), &child, entries, total)?;
        }
    } else if meta.is_file() && meta.nlink() == 1 {
        *total = total.checked_add(meta.len()).ok_or_else(unsafe_file)?;
        entries.push(json!({"name":relative,"kind":"file","bytes":meta.len(),"sha256":file_digest(p).checked()?}));
    } else {
        return Err(unsafe_file());
    }
    Ok(())
}
pub(super) fn fingerprint(p: &Path) -> Result<Value> {
    canonical(p)?;
    let mut entries = Vec::new();
    let mut bytes = 0;
    walk(p, "", &mut entries, &mut bytes)?;
    Ok(json!({"entries":entries,"bytes":bytes}))
}
pub(super) fn verify(dir: &Path, proof: &VerifiedResetBackup) -> Result<Value> {
    let stored: VerifiedResetBackup = json_file(&dir.join("verified-backup.json"))?;
    if &stored != proof {
        return Err(unsafe_file());
    }
    for (name, digest) in [
        ("database.dump", &proof.database_dump_sha256),
        ("uploads.tar.gz", &proof.uploads_sha256),
        ("restore-receipt.json", &proof.restore_receipt_sha256),
    ] {
        if !digest_equals(&file_digest(&dir.join(name)).checked()?, digest) {
            return Err(unsafe_file());
        }
    }
    json_file(&dir.join("restore-receipt.json"))
}
pub(super) fn archive(dir: &Path, source: &Path, env: &str, expected: &Value) -> Result<String> {
    use flate2::{Compression, write::GzEncoder};
    let path = dir.join("uploads.tar.gz");
    let mut tar = tar::Builder::new(GzEncoder::new(create(&path)?, Compression::default()));
    tar.follow_symlinks(false);
    tar.append_dir_all(format!("uploads-{env}"), source).checked()?;
    tar.into_inner().checked()?.finish().checked()?.sync_all().checked()?;
    let sha = file_digest(&path).checked()?;
    let mut f = create(&dir.join("uploads.tar.gz.sha256"))?;
    writeln!(&mut f, "{sha}  {}", path.display()).checked()?;
    f.sync_all().checked()?;
    let restored = dir.join("restore-uploads");
    directory(&restored, true)?;
    crate::artifacts::verify_uploads(&path, env, Some(&restored)).checked()?;
    if fingerprint(&restored.join(format!("uploads-{env}")))? != *expected || fingerprint(source)? != *expected {
        return Err(unsafe_file());
    }
    Ok(sha)
}
pub(super) fn quarantine(dir: &Path, source: &Path, env: &str, expected: &Value) -> Result<()> {
    let old = dir.join(format!("uploads-{env}.quarantine"));
    if old.symlink_metadata().is_err() {
        if &fingerprint(source)? != expected {
            return Err(unsafe_file());
        }
        fs::rename(source, &old).checked()?;
        sync_parent(&old)?;
        sync_parent(source)?;
    }
    if &fingerprint(&old)? != expected {
        return Err(unsafe_file());
    }
    if source.symlink_metadata().is_err() {
        directory(source, true)?;
    }
    if fingerprint(source)?["entries"].as_array().is_none_or(|v| v.len() != 1) {
        return Err(unsafe_file());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn protected_and_resumable() {
        let dir = std::env::temp_dir().canonicalize().unwrap().join(format!("tempo-reset-{}", Uuid::new_v4()));
        let result = exercise(&dir);
        fs::remove_dir_all(&dir).unwrap();
        assert!(result.is_ok());
    }
    fn exercise(dir: &Path) -> Result<()> {
        directory(dir, true)?;
        let _locks = lease(dir)?;
        assert!(lease(dir).is_err());
        let source = dir.join("uploads-dev");
        let archive_dir = dir.join("archives");
        directory(&source, true)?;
        directory(&archive_dir, true)?;
        directory(&source.join("juillet"), true)?;
        let avatar = source.join("juillet/a.png");
        create(&avatar)?.write_all(b"image").checked()?;
        let link = source.join("lien");
        std::os::unix::fs::symlink(&avatar, &link).checked()?;
        assert!(fingerprint(&source).is_err());
        fs::remove_file(&link).checked()?;
        fs::hard_link(&avatar, &link).checked()?;
        assert!(fingerprint(&source).is_err());
        fs::remove_file(&link).checked()?;
        let expected = fingerprint(&source)?;
        let digest = archive(&archive_dir, &source, "dev", &expected)?;
        assert_eq!(digest.len(), 64);
        fs::write(&avatar, b"different").checked()?;
        assert!(quarantine(&archive_dir, &source, "dev", &expected).is_err());
        fs::write(&avatar, b"image").checked()?;
        quarantine(&archive_dir, &source, "dev", &expected)?;
        quarantine(&archive_dir, &source, "dev", &expected)?;
        create(&source.join("nouveau"))?;
        assert!(quarantine(&archive_dir, &source, "dev", &expected).is_err());
        Ok(())
    }
}

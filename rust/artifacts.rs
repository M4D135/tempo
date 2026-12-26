//! Vérification des copies de sauvegarde sur disque, sans connexion SQL.
//! Le premier passage valide tout le catalogue avant de créer un fichier.
use flate2::read::MultiGzDecoder;
use rustix::fs::{Mode, OFlags, mkdirat, open, openat};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::{self, Read, Seek},
    os::fd::OwnedFd,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
fn bad() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Sauvegarde absente, altérée ou non conforme.")
}
pub(crate) fn regular(p: &Path) -> io::Result<File> {
    let f = File::from(open(p, OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK, Mode::empty())?);
    if !f.metadata()?.is_file() {
        return Err(bad());
    }
    Ok(f)
}
pub(crate) fn file_digest(p: &Path) -> io::Result<String> {
    digest(&mut regular(p)?)
}
fn digest(f: &mut File) -> io::Result<String> {
    let mut sha = Sha256::new();
    io::copy(f, &mut sha)?;
    Ok(format!("{:x}", sha.finalize()))
}
pub(crate) fn checked(p: &Path) -> io::Result<File> {
    let mut f = regular(p)?;
    if f.metadata()?.len() == 0 {
        return Err(bad());
    }
    let path = p.to_str().ok_or_else(bad)?;
    let mut sidecar = String::new();
    regular(Path::new(&format!("{path}.sha256")))?.take(8192).read_to_string(&mut sidecar)?;
    let sum = sidecar.strip_suffix(&format!("  {path}\n")).ok_or_else(bad)?;
    if !sum.eq_ignore_ascii_case(&digest(&mut f)?) {
        return Err(bad());
    }
    f.rewind()?;
    Ok(f)
}
const DIRECTORY: OFlags = OFlags::RDONLY.union(OFlags::CLOEXEC).union(OFlags::DIRECTORY).union(OFlags::NOFOLLOW);
fn output(dir: &OwnedFd, name: &str, folder: bool) -> io::Result<Option<File>> {
    let mut parts = name.split('/').peekable();
    let mut parent = rustix::io::dup(dir)?;
    while let Some(part) = parts.next() {
        if !folder && parts.peek().is_none() {
            let flags = OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::WRONLY;
            return Ok(Some(File::from(openat(parent, part, flags, Mode::from_raw_mode(0o600))?)));
        }
        match mkdirat(&parent, part, Mode::from_raw_mode(0o700)) {
            Ok(()) | Err(rustix::io::Errno::EXIST) => {}
            Err(e) => return Err(e.into()),
        }
        parent = openat(parent, part, DIRECTORY, Mode::empty())?;
    }
    Ok(None)
}
#[derive(Serialize, PartialEq, Eq)]
pub struct UploadSummary {
    pub environment: String,
    pub files: u64,
    pub bytes: u64,
}
fn walk(f: &mut File, env: &str, dir: Option<&OwnedFd>) -> io::Result<UploadSummary> {
    let root = format!("uploads-{env}");
    let mut seen = BTreeMap::new();
    let mut parents = HashSet::new();
    let mut summary = UploadSummary { environment: env.into(), files: 0, bytes: 0 };
    let mut bundle = tar::Archive::new(MultiGzDecoder::new(f));
    for part in bundle.entries()? {
        let mut entry = part?;
        let path = entry.path_bytes().into_owned();
        let name = std::str::from_utf8(&path).map_err(|_| bad())?.trim_end_matches('/');
        let folder = entry.header().entry_type().is_dir();
        if (!folder && !entry.header().entry_type().is_file())
            || name.bytes().any(|b| b < 32 || b == b'\\')
            || name.split('/').any(|p| matches!(p, "" | "." | ".."))
            || name.split('/').next() != Some(root.as_str())
            || (folder && entry.size() != 0)
            || (!folder && (name == root || parents.contains(name)))
            || seen.insert(name.to_owned(), folder).is_some()
        {
            return Err(bad());
        }
        for (i, _) in name.match_indices('/') {
            if seen.get(&name[..i]) == Some(&false) {
                return Err(bad());
            }
            parents.insert(name[..i].to_owned());
        }
        let out = dir.map(|d| output(d, name, folder)).transpose()?.flatten();
        if !folder {
            summary.files += 1;
            let size = entry.size();
            summary.bytes = summary.bytes.checked_add(size).ok_or_else(bad)?;
            let n = if let Some(mut file) = out {
                let n = io::copy(&mut entry, &mut file)?;
                file.sync_all()?;
                n
            } else {
                io::copy(&mut entry, &mut io::sink())?
            };
            if n != size {
                return Err(bad());
            }
        }
    }
    if seen.get(&root) != Some(&true) {
        return Err(bad());
    }
    // Lire jusqu'au contrôle CRC du dernier flux gzip et refuser un second catalogue.
    let mut remaining = bundle.into_inner();
    let mut buf = [0u8; 8192];
    loop {
        let n = remaining.read(&mut buf)?;
        if n == 0 {
            break;
        }
        if buf[..n].iter().any(|v| *v != 0) {
            return Err(bad());
        }
    }
    Ok(summary)
}
pub fn verify_uploads(archive: &Path, env: &str, dest: Option<&Path>) -> io::Result<UploadSummary> {
    if !matches!(env, "prod" | "dev" | "staging") {
        return Err(bad());
    }
    let archive = std::path::absolute(archive)?;
    let mut file = checked(&archive)?;
    let summary = walk(&mut file, env, None)?;
    if let Some(path) = dest {
        let dir = open(path, DIRECTORY, Mode::empty())?;
        if path.read_dir()?.next().is_some() {
            return Err(bad());
        }
        file.rewind()?;
        if walk(&mut file, env, Some(&dir))? != summary {
            return Err(bad());
        }
    }
    Ok(summary)
}
pub fn latest_snapshot(dir: &Path, now: SystemTime) -> io::Result<String> {
    let dir = std::path::absolute(dir)?;
    let stamp = dir
        .read_dir()?
        .filter_map(|s| s.ok()?.file_name().into_string().ok())
        .filter_map(|s| {
            let stamp = s.strip_prefix("tempo_prod-")?.strip_suffix(".dump")?;
            (stamp.len() == 15
                && stamp.bytes().enumerate().all(|(i, b)| if i == 8 { b == b'T' } else { b.is_ascii_digit() }))
            .then(|| stamp.to_string())
        })
        .max()
        .ok_or_else(bad)?;
    let archive = dir.join(format!("uploads-prod-{stamp}.tar.gz"));
    for path in [&dir.join(format!("tempo_prod-{stamp}.dump")), &archive] {
        let modified = checked(path)?.metadata()?.modified()?;
        if modified < UNIX_EPOCH
            || now.duration_since(modified).is_ok_and(|d| d.as_secs_f64() > 172800.)
            || modified.duration_since(now).is_ok_and(|d| d.as_secs_f64() > 60.)
        {
            return Err(bad());
        }
    }
    verify_uploads(&archive, "prod", None)?;
    Ok(stamp)
}
pub fn run(args: &[String]) -> Result<String, &'static str> {
    match args {
        [action, archive, env, rest @ ..] if action == "uploads" && rest.len() <= 1 => {
            let out = rest.first().map(PathBuf::from);
            let result = verify_uploads(Path::new(archive), env, out.as_deref())
                .map_err(|_| "Archive des fichiers non conforme.")?;
            serde_json::to_string(&result).map_err(|_| "Rapport indisponible.")
        }
        [action, path] if action == "snapshot" => latest_snapshot(Path::new(path), SystemTime::now())
            .map_err(|_| "Dernière sauvegarde trop ancienne ou non conforme."),
        _ => Err(
            "Commande attendue, backup-artifacts uploads ARCHIVE ENV [DOSSIER_VIDE] ou backup-artifacts snapshot DOSSIER.",
        ),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    use std::{fs, os::unix::fs::PermissionsExt, time::Duration};
    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn temp() -> Dir {
        let dir = std::env::temp_dir().join(format!("tempo-files-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        Dir(dir)
    }
    fn sign(path: &Path) {
        let s = path.display();
        fs::write(format!("{s}.sha256"), format!("{}  {s}\n", file_digest(path).unwrap())).unwrap();
    }
    fn archive(p: &Path, extra: Option<(&str, tar::EntryType)>) {
        let mut b = tar::Builder::new(GzEncoder::new(File::create(p).unwrap(), Compression::fast()));
        let mut add = |name: &str, kind: tar::EntryType| {
            let mut h = tar::Header::new_gnu();
            let bytes = if kind.is_file() { b"image".as_slice() } else { &[] };
            h.set_size(bytes.len() as u64);
            h.set_mode(0o777);
            h.set_entry_type(kind);
            if kind.is_symlink() {
                h.set_link_name("ailleurs").unwrap()
            }
            b.append_data(&mut h, name, bytes).unwrap();
        };
        add("uploads-prod/", tar::EntryType::Directory);
        add("uploads-prod/a/b", tar::EntryType::Regular);
        if let Some((name, ty)) = extra {
            add(name, ty)
        }
        b.into_inner().unwrap().finish().unwrap();
        sign(p);
    }
    #[test]
    fn validates_before_any_extraction() {
        let dir = temp();
        let dest = temp();
        let a = dir.0.join("archive.tar.gz");
        use tar::EntryType::*;
        for extra in [
            ("uploads-prod/a/b", Regular),
            ("uploads-prod/a", Symlink),
            ("uploads-dev/z", Regular),
            ("uploads-prod/link", Link),
            ("uploads-prod/x\n", Regular),
            ("uploads-prod/a/b/c", Regular),
        ] {
            archive(&a, Some(extra));
            assert!(verify_uploads(&a, "prod", Some(&dest.0)).is_err());
            assert!(dest.0.read_dir().unwrap().next().is_none());
        }
        archive(&a, None);
        assert!(verify_uploads(&a, "dev", None).is_err());
        let s = verify_uploads(&a, "prod", Some(&dest.0)).unwrap();
        assert_eq!((s.files, s.bytes), (1, 5));
        let path = dest.0.join("uploads-prod/a/b");
        assert_eq!(fs::read(&path).unwrap(), b"image");
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        assert!(verify_uploads(&a, "prod", Some(&dest.0)).is_err());
    }
    #[test]
    fn newest_pair_must_be_recent_and_intact() {
        let dir = temp();
        let stamp = "20261208T040510";
        let a = dir.0.join(format!("uploads-prod-{stamp}.tar.gz"));
        let d = dir.0.join(format!("tempo_prod-{stamp}.dump"));
        fs::write(&d, "copie").unwrap();
        sign(&d);
        archive(&a, None);
        let now = SystemTime::now();
        assert_eq!(latest_snapshot(&dir.0, now).unwrap(), stamp);
        assert!(latest_snapshot(&dir.0, now + Duration::from_secs(172801)).is_err());
        assert!(latest_snapshot(&dir.0, now - Duration::from_secs(100)).is_err());
        fs::write(&d, "modifiée").unwrap();
        assert!(latest_snapshot(&dir.0, now).is_err());
        sign(&d);
        fs::write(dir.0.join("tempo_prod-20261209T050000.dump"), "copie").unwrap();
        assert!(latest_snapshot(&dir.0, now).is_err());
    }
}

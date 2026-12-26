use super::*;
use rustix::fs::{AtFlags, Mode, OFlags, linkat, open, openat, statat, unlinkat};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};
pub(in crate::web::commands) fn read(file: &str) -> Result<String> {
    let f = OpenOptions::new()
        .read(true)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
        .open(file)
        .map_err(|_| invalid())?;
    if !f.metadata().map_err(|_| invalid())?.is_file() {
        return Err(invalid());
    }
    let mut value = String::new();
    f.take((1 << 20) + 1).read_to_string(&mut value).map_err(|_| invalid())?;
    if value.len() > 1 << 20 {
        return Err(invalid());
    }
    Ok(value)
}
pub(in crate::web::commands) struct Output {
    folder: File,
    file: File,
    name: String,
    temp: String,
}
impl Drop for Output {
    fn drop(&mut self) {
        let _ = unlinkat(&self.folder, self.temp.as_str(), AtFlags::empty());
    }
}
impl Output {
    pub fn new(path: &str, private: bool) -> Result<Self> {
        let path = Path::new(path);
        let name = path.file_name().and_then(|n| n.to_str()).ok_or_else(invalid)?.to_string();
        let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
        let folder = File::from(
            open(parent, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty())
                .map_err(|_| invalid())?,
        );
        let info = folder.metadata().map_err(|_| invalid())?;
        if private && (info.mode() & 0o077 != 0 || info.uid() != rustix::process::getuid().as_raw()) {
            return Err(invalid());
        }
        if !matches!(statat(&folder, name.as_str(), AtFlags::SYMLINK_NOFOLLOW), Err(rustix::io::Errno::NOENT)) {
            return Err(invalid());
        }
        let temp = format!(".tempo-receipt-{}.tmp", Uuid::new_v4());
        let file = File::from(
            openat(
                &folder,
                temp.as_str(),
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
                Mode::from_raw_mode(0o600),
            )
            .map_err(|_| invalid())?,
        );
        let out = Self { folder, file, name, temp };
        out.file.sync_all().map_err(|_| invalid())?;
        Ok(out)
    }
    pub fn write(mut self, data: &str) -> Result<()> {
        self.file.write_all(data.as_bytes()).and_then(|_| self.file.sync_all()).map_err(|_| invalid())?;
        linkat(&self.folder, self.temp.as_str(), &self.folder, self.name.as_str(), AtFlags::empty())
            .map_err(|_| invalid())?;
        self.folder.sync_all().map_err(|_| invalid())?;
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exclusively_published() {
        use std::{fs, os::unix::fs::DirBuilderExt};
        let root = std::env::temp_dir().join(format!("tempo-receipt-{}", Uuid::new_v4()));
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        let p = root.join("receipt");
        let name = p.to_str().unwrap();
        let a = Output::new(name, true).unwrap_or_else(|_| panic!("dossier"));
        let b = Output::new(name, true).unwrap_or_else(|_| panic!("dossier"));
        assert!(a.write("premier").is_ok());
        assert!(b.write("second").is_err());
        assert!(Output::new(name, true).is_err());
        assert_eq!(fs::read_to_string(&p).unwrap(), "premier");
        assert_eq!(p.metadata().unwrap().mode() & 0o777, 0o600);
        assert_eq!(root.read_dir().unwrap().count(), 1);
        fs::remove_dir_all(&root).unwrap();
    }
}

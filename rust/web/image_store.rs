//! Accès relatif à un répertoire déjà ouvert. Refuser les liens, même
//! lorsqu'un autre processus remplace un fichier pendant la lecture.
use crate::people::{AvatarImageExtension as Format, sniff_avatar_image};
use rustix::fs::{AtFlags, Mode, OFlags, mkdirat, open, openat, unlinkat};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::{fd::OwnedFd, unix::fs::DirBuilderExt},
    path::Path,
};

pub(super) const MAX_BYTES: usize = 5 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Folder {
    Users,
    Teams,
}

impl Folder {
    fn name(self) -> &'static str {
        match self {
            Self::Users => "avatars",
            Self::Teams => "team-avatars",
        }
    }
    fn directory(self, root: &Path, create: bool) -> io::Result<OwnedFd> {
        if create {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(root)?;
        }
        let flags = OFlags::CLOEXEC | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::RDONLY;
        let root = open(root, flags, Mode::empty())?;
        if create {
            match mkdirat(&root, self.name(), Mode::RWXU) {
                Ok(()) | Err(rustix::io::Errno::EXIST) => (),
                Err(e) => return Err(e.into()),
            }
        }
        Ok(openat(&root, self.name(), flags, Mode::empty())?)
    }

    fn filename(self, stored: &str) -> Option<(&str, Format)> {
        let (prefix, name) = stored.split_once('/')?;
        if prefix != self.name() || name.contains(['\\', '/', '\0']) {
            return None;
        }
        let (stem, suffix) = name.rsplit_once('.')?;
        if stem.is_empty() || !stem.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) {
            return None;
        }
        let format = match suffix.to_ascii_lowercase().as_str() {
            "jpg" => Format::Jpg,
            "jpeg" if self == Self::Users => Format::Jpg,
            "png" => Format::Png,
            "gif" => Format::Gif,
            "webp" => Format::Webp,
            _ => return None,
        };
        Some((name, format))
    }

    pub(super) fn read(self, root: &Path, stored: &str) -> Option<(&'static str, Vec<u8>)> {
        let (file, format) = self.filename(stored)?;
        let fd = openat(
            self.directory(root, false).ok()?,
            file,
            OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
            Mode::empty(),
        )
        .ok()?;
        let file = File::from(fd);
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.len() > MAX_BYTES as u64 {
            return None;
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() > MAX_BYTES || sniff_avatar_image(&bytes) != Some(format) {
            return None;
        }
        let mime = match format {
            Format::Jpg => "image/jpeg",
            Format::Png => "image/png",
            Format::Gif => "image/gif",
            Format::Webp => "image/webp",
        };
        Some((mime, bytes))
    }

    pub(super) fn write(self, root: &Path, bytes: &[u8], kind: Format) -> io::Result<String> {
        use std::fmt::Write as _;
        let mut name = String::with_capacity(53);
        for b in rand::random::<[u8; 24]>() {
            let _ = write!(name, "{b:02x}");
        }
        name.push_str(match kind {
            Format::Jpg => ".jpg",
            Format::Png => ".png",
            Format::Gif => ".gif",
            Format::Webp => ".webp",
        });
        let dir = self.directory(root, true)?;
        let fd = openat(
            &dir,
            &name,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC | OFlags::NOFOLLOW,
            Mode::RUSR | Mode::WUSR,
        )?;
        let mut file = File::from(fd);
        if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
            let _ = unlinkat(&dir, &name, AtFlags::empty());
            return Err(e);
        }
        Ok(format!("{}/{name}", self.name()))
    }

    pub(super) fn remove(self, root: &Path, stored: &str) {
        // Les deux applications produisent des noms aléatoires de 24 octets.
        // Les anciens noms de fichiers importés sont conservés.
        if let Some((file, _)) = self.filename(stored)
            && file
                .split_once('.')
                .is_some_and(|(stem, _)| stem.len() == 48 && stem.bytes().all(|b| b.is_ascii_hexdigit()))
            && let Ok(dir) = self.directory(root, false)
        {
            let _ = unlinkat(dir, file, AtFlags::empty());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};
    #[test]
    fn confined_to_real_files() {
        let folder = Folder::Users;
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().simple().to_string());
        let name = folder.write(&root, b"GIF89a\x01", Format::Gif).unwrap();
        assert!(folder.read(&root, &name).is_some());
        assert!(Folder::Teams.read(&root, &name).is_none());
        for path in
            ["avatars/../a.gif", "avatars/sub/a.gif", "avatars/..\\a.gif", "avatars/a.html", "/avatars/test.gif"]
        {
            assert!(folder.filename(path).is_none())
        }
        symlink(root.join(&name), root.join("avatars/test.gif")).unwrap();
        assert!(folder.read(&root, "avatars/test.gif").is_none());
        symlink(root.join("avatars"), root.join("team-avatars")).unwrap();
        assert!(Folder::Teams.write(&root, b"GIF89a\x01", Format::Gif).is_err());
        folder.remove(&root, &name);
        assert!(folder.read(&root, &name).is_none());
        fs::remove_dir_all(&root).unwrap();
    }
}

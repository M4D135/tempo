//! Même exécutable pour l'archive et le DVD. L'entrée du kit vérifie
//! la copie de l'installateur par son empreinte avant de lire son contenu.
use super::*;
use archive::Temp;
use flate2::{Compression, write::GzEncoder};
use std::io::{self, Seek, SeekFrom};
use std::os::unix::fs::PermissionsExt;
use std::process::Command;
const MAGIC: &[u8; 16] = b"TEMPO-MEDIA-0001";
fn metadata(name: &str, sum: &str) -> Result<String> {
    if !name.starts_with("tempo-installer-hors-ligne-")
        || name.len() > 160
        || !name.bytes().all(|c| c.is_ascii_alphanumeric() || b".-".contains(&c))
        || !crate::setup::is_setup_code_hash(sum)
    {
        return Err(BAD);
    }
    Ok(format!("{sum}  {name}\n"))
}
fn stage(path: &Path, card: &Path, guide: &Path, media: &Path) -> Result<()> {
    let name = path.file_name().and_then(|s| s.to_str()).ok_or(BAD)?;
    let sum = file_digest(path).map_err(|_| READ)?;
    let data = metadata(name, &sum)?;
    if read(&path.with_file_name(format!("{name}.sha256")), false, 256)? != data.as_bytes() {
        return Err(BAD);
    }
    let mut f = regular(path).map_err(|_| READ)?;
    let (off, _) = payload(&mut f)?.ok_or(BAD)?;
    let dir = media.join("support");
    fs::create_dir(media).and_then(|_| fs::create_dir(&dir)).map_err(|_| WRITE)?;
    for (from, to) in [(card, media.join("LIRE.pdf")), (guide, dir.join("Guide-technique.pdf"))] {
        let bytes = read(from, false, 64 * 1024 * 1024)?;
        if !bytes.starts_with(b"%PDF-") {
            return Err(BAD);
        }
        fs::write(&to, bytes).map_err(|_| WRITE)?;
        fs::set_permissions(to, fs::Permissions::from_mode(0o644)).map_err(|_| WRITE)?;
    }
    let entry = media.join("installer");
    let mut kit = File::create_new(&entry).map_err(|_| WRITE)?;
    f.rewind().map_err(|_| READ)?;
    if io::copy(&mut (&mut f).take(off), &mut kit).map_err(|_| WRITE)? != off {
        return Err(BAD);
    }
    kit.write_all(data.as_bytes())
        .and_then(|_| kit.write_all(&(data.len() as u64).to_le_bytes()))
        .and_then(|_| kit.write_all(MAGIC))
        .map_err(|_| WRITE)?;
    kit.set_permissions(fs::Permissions::from_mode(0o755)).map_err(|_| WRITE)?;
    fs::write(dir.join(format!("{name}.sha256")), data).map_err(|_| WRITE)?;
    f.rewind().map_err(|_| READ)?;
    let mut copy = File::create_new(dir.join(name)).map_err(|_| WRITE)?;
    io::copy(&mut f, &mut copy).map_err(|_| WRITE)?;
    if installer(&entry)?.as_deref() != Some(dir.join(name).as_path()) {
        return Err(BAD);
    }
    Ok(())
}
fn installer(exe: &Path) -> Result<Option<PathBuf>> {
    let mut f = regular(exe).map_err(|_| READ)?;
    let n = f.metadata().map_err(|_| READ)?.len();
    if n < 24 {
        return Ok(None);
    }
    f.seek(SeekFrom::End(-24)).map_err(|_| READ)?;
    let mut footer = [0; 24];
    f.read_exact(&mut footer).map_err(|_| READ)?;
    if &footer[8..] != MAGIC {
        return Ok(None);
    }
    let len = u64::from_le_bytes(footer[..8].try_into().map_err(|_| BAD)?);
    if len > 256 || len >= n - 24 {
        return Err(BAD);
    }
    f.seek(SeekFrom::Start(n - 24 - len)).map_err(|_| READ)?;
    let mut data = String::new();
    f.take(len).read_to_string(&mut data).map_err(|_| READ)?;
    let (sum, name) = data.trim_end().split_once("  ").ok_or(BAD)?;
    let dir = parent(exe).join("support");
    if metadata(name, sum)? != data
        || dir.is_symlink()
        || read(&dir.join(format!("{name}.sha256")), false, 256)? != data.as_bytes()
        || file_digest(&dir.join(name)).map_err(|_| READ)? != sum
    {
        return Err(BAD);
    }
    Ok(Some(dir.join(name)))
}
pub(crate) fn launch(exe: &Path, args: &[String]) -> Result<bool> {
    let Some(path) = installer(exe)? else { return Ok(false) };
    if !args.is_empty() || !archive::start(&path, args)? {
        return Err(INVALID);
    }
    let root = Path::new("/var/lib/tempo-linux");
    let i = Instance::open(root.to_owned())?;
    print!("{}", launcher::certificate(&i)?);
    Ok(true)
}
fn tarball(media: &Path, dest: &Path) -> Result<()> {
    let mut tar = tar::Builder::new(GzEncoder::new(File::create_new(dest).map_err(|_| WRITE)?, Compression::fast()));
    for key in inventory(media)? {
        let mut h = tar::Header::new_gnu();
        let data = regular(&media.join(&key)).map_err(|_| READ)?;
        h.set_mode(if key == "installer" { 0o755 } else { 0o644 });
        h.set_size(data.metadata().map_err(|_| READ)?.len());
        h.set_cksum();
        tar.append_data(&mut h, format!("Tempo-kit/{key}"), data).map_err(|_| WRITE)?;
    }
    tar.into_inner().and_then(|g| g.finish()).map_err(|_| WRITE)?;
    Ok(())
}
pub(super) fn build(input: &str, card: &str, guide: &str, out: &str) -> Result<String> {
    let dest = Path::new(out);
    if dest.exists() || dest.is_symlink() {
        return Err(WRITE);
    }
    let tmp = Temp::new(parent(dest))?;
    let media = tmp.0.join("Tempo-kit");
    stage(Path::new(input), Path::new(card), Path::new(guide), &media)?;
    let tar = tmp.0.join("Tempo.tar.gz");
    tarball(&media, &tar)?;
    let iso = tmp.0.join("Tempo-VM.iso");
    call(
        Command::new("xorriso")
            .args(["-as", "mkisofs", "-quiet", "-R", "-J", "-joliet-long", "-V", "TEMPO", "-o"])
            .arg(&iso)
            .arg(&media),
    )
    .map_err(|_| "La fabrication de l’image ISO requiert xorriso.")?;
    fs::create_dir(dest).map_err(|_| WRITE)?;
    for (from, name) in [(tar, "Tempo.tar.gz"), (iso, "Tempo-VM.iso"), (media.join("LIRE.pdf"), "Installer-Tempo.pdf")]
    {
        if fs::hard_link(from, dest.join(name)).is_err() {
            let _ = fs::remove_dir_all(dest);
            return Err(WRITE);
        }
    }
    Ok(format!("{}\n", dest.display()))
}
#[cfg(test)]
pub(super) fn exercise(input: &Path, root: &Path) {
    let pdf = root.join("guide.pdf");
    fs::write(&pdf, b"%PDF-1.6").unwrap();
    let dir = root.join("media");
    stage(input, &pdf, &pdf, &dir).unwrap();
    let dest = root.join("kit.tar.gz");
    tarball(&dir, &dest).unwrap();
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(File::open(dest).unwrap()));
    let files = archive.entries().unwrap().map(|e| e.unwrap().path().unwrap().into_owned()).collect::<Vec<_>>();
    assert_eq!(files.len(), 5);
    assert!(files.contains(&PathBuf::from("Tempo-kit/installer")));
    let entry = dir.join("installer");
    let file = installer(&entry).unwrap().unwrap();
    fs::write(file, b"changed").unwrap();
    assert!(installer(&entry).is_err());
}

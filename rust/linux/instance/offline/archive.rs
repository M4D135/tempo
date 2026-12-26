use super::*;
use std::io::{self, Seek, SeekFrom};
const MAGIC: &[u8; 16] = b"TEMPO-OFFLINE-01";
const MAX: u64 = 24 * 1024 * 1024 * 1024;
const BIN: u64 = 256 * 1024 * 1024;
pub(crate) fn payload(f: &mut File) -> Result<Option<(u64, u64)>> {
    let size = f.metadata().map_err(|_| READ)?.len();
    if size < 56 {
        return Ok(None);
    }
    f.seek(SeekFrom::End(-56)).map_err(|_| READ)?;
    let mut footer = [0; 56];
    f.read_exact(&mut footer).map_err(|_| READ)?;
    if &footer[40..] != MAGIC {
        return Ok(None);
    }
    let n = u64::from_le_bytes(footer[32..40].try_into().map_err(|_| BAD)?);
    let offset = (size - 56).checked_sub(n).filter(|b| *b > 0 && *b <= BIN && (1024..=MAX).contains(&n)).ok_or(BAD)?;
    f.seek(SeekFrom::Start(offset)).map_err(|_| READ)?;
    let mut sha = Sha256::new();
    if io::copy(&mut (&mut *f).take(n), &mut sha).map_err(|_| READ)? != n || sha.finalize()[..] != footer[..32] {
        return Err(BAD);
    }
    f.seek(SeekFrom::Start(offset)).map_err(|_| READ)?;
    Ok(Some((offset, n)))
}
fn pack_files(pack: &release::Package) -> Result<()> {
    let stamp = source::stamp(&pack.checksums);
    if pack.manifest["sourceStamp"] != stamp
        || pack.manifest["installEntry"] != "tempo"
        || pack.manifest["architecture"] != package::architecture(&read(&pack.root.join("tempo"), false, BIN)?, &stamp)?
        || pack.checksums.keys().any(|k| !matches!(k.as_str(), "tempo" | "MANIFEST.json") && !package::allowed(k))
    {
        return Err(BAD);
    }
    Ok(())
}
fn extract(mut f: File, dir: &Path, offset: u64, n: u64) -> Result<Value> {
    f.rewind().map_err(|_| READ)?;
    let mut prefix = Sha256::new();
    if io::copy(&mut (&mut f).take(offset), &mut prefix).map_err(|_| READ)? != offset {
        return Err(BAD);
    }
    let prefix = format!("{:x}", prefix.finalize());
    let mut tar = tar::Archive::new(f.take(n));
    let mut total = 0u64;
    for (count, e) in tar.entries().map_err(|_| BAD)?.enumerate() {
        let mut item = e.map_err(|_| BAD)?;
        let name = String::from_utf8(item.path_bytes().into_owned()).map_err(|_| BAD)?;
        if count >= 65536
            || !item.header().entry_type().is_file()
            || !release::safe_name(&name)
            || !(name.starts_with("tempo/") || name.starts_with("offline/"))
        {
            return Err(BAD);
        }
        total = total.checked_add(item.size()).filter(|s| *s <= n).ok_or(BAD)?;
        let path = dir.join(&name);
        fs::create_dir_all(parent(&path)).map_err(|_| WRITE)?;
        let mode = if name == "tempo/tempo" { 0o755 } else { 0o644 };
        let mut out = OpenOptions::new().create_new(true).write(true).mode(mode).open(&path).map_err(|_| WRITE)?;
        if io::copy(&mut item, &mut out).map_err(|_| READ)? != item.size() {
            return Err(BAD);
        }
    }
    let pack = release::verify(&dir.join("tempo"))?;
    if pack.checksums.get("tempo") != Some(&prefix) {
        return Err(BAD);
    }
    pack_files(&pack)?;
    Media::verify(&dir.join("offline"), &pack.manifest)?;
    Ok(pack.manifest)
}
pub(super) struct Temp(pub(super) PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
impl Temp {
    pub(super) fn new(root: &Path) -> Result<Self> {
        let dir = root.join(format!("tempo-support-{}", Uuid::new_v4().simple()));
        fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|_| WRITE)?;
        Ok(Self(dir))
    }
}
fn unpack(f: File, dest: Option<&Path>, size: (u64, u64)) -> Result<Value> {
    if let Some(dir) = dest {
        if !dir.is_absolute() || dir.exists() || dir.is_symlink() {
            return Err(DIR);
        }
        fs::DirBuilder::new().mode(0o700).create(dir).map_err(|_| WRITE)?;
        let result = extract(f, dir, size.0, size.1);
        if result.is_err() {
            let _ = fs::remove_dir_all(dir);
        }
        result
    } else {
        let tmp = Temp::new(&std::env::temp_dir())?;
        extract(f, &tmp.0, size.0, size.1)
    }
}
pub(super) fn produce(pack: &release::Package, offline: &Path, dir: &Path) -> Result<String> {
    pack_files(pack)?;
    Media::verify(offline, &pack.manifest)?;
    let name = format!(
        "tempo-installer-hors-ligne-{}-{}",
        scalar(&pack.manifest["version"])?,
        scalar(&pack.manifest["architecture"])?
    );
    fs::create_dir_all(dir).map_err(|_| WRITE)?;
    let stage = Temp::new(dir)?;
    let path = stage.0.join(&name);
    let mut f =
        OpenOptions::new().create_new(true).read(true).write(true).mode(0o755).open(&path).map_err(|_| WRITE)?;
    let off = io::copy(&mut regular(&pack.root.join("tempo")).map_err(|_| READ)?, &mut f).map_err(|_| WRITE)?;
    {
        let mut tar = tar::Builder::new(&mut f);
        for (prefix, root) in [("tempo", pack.root.as_path()), ("offline", offline)] {
            for key in inventory(root)? {
                let input = regular(&root.join(&key)).map_err(|_| READ)?;
                let mut h = tar::Header::new_gnu();
                h.set_mode(if key == "tempo" { 0o755 } else { 0o644 });
                h.set_size(input.metadata().map_err(|_| READ)?.len());
                h.set_cksum();
                tar.append_data(&mut h, format!("{prefix}/{key}"), input).map_err(|_| WRITE)?;
            }
        }
        tar.finish().map_err(|_| WRITE)?;
    }
    let count = f.stream_position().map_err(|_| READ)?.checked_sub(off).filter(|s| *s <= MAX).ok_or(BAD)?;
    f.seek(SeekFrom::Start(off)).map_err(|_| READ)?;
    let mut sha = Sha256::new();
    if io::copy(&mut f, &mut sha).map_err(|_| READ)? != count {
        return Err(BAD);
    }
    f.write_all(&sha.finalize())
        .and_then(|_| f.write_all(&count.to_le_bytes()))
        .and_then(|_| f.write_all(MAGIC))
        .and_then(|_| f.sync_all())
        .map_err(|_| WRITE)?;
    let size = payload(&mut f)?.ok_or(BAD)?;
    if size != (off, count) {
        return Err(BAD);
    }
    let sum = file_digest(&path).map_err(|_| READ)?;
    let dest = dir.join(&name);
    fs::hard_link(&path, &dest).map_err(|_| WRITE)?;
    if let Err(e) = atomic(&dir.join(format!("{name}.sha256")), format!("{sum}  {name}\n").as_bytes(), true) {
        let _ = fs::remove_file(&dest);
        return Err(e);
    }
    Ok(format!("{}\n", json!({"file":dest,"sha256":sum})))
}
pub(crate) fn start(path: &Path, args: &[String]) -> Result<bool> {
    let mut f = regular(path).map_err(|_| READ)?;
    let Some(size) = payload(&mut f)? else { return Ok(false) };
    let dest = match args {
        [op] if matches!(op.as_str(), "--verify" | "--verify-bundle" | "--bundle-info") => None,
        [op, out] if matches!(op.as_str(), "--extract" | "--extract-to") => Some(Path::new(out)),
        _ => {
            let tmp = Temp::new(&std::env::temp_dir())?;
            extract(f, &tmp.0, size.0, size.1)?;
            print!("{}", launcher::launch(&tmp.0.join("tempo"), Some(&tmp.0.join("offline")), args)?);
            return Ok(true);
        }
    };
    println!("{}", unpack(f, dest, size)?);
    Ok(true)
}
pub(crate) fn run(args: &[String]) -> Result<String> {
    if let [op, input, card, guide, out] = args
        && op == "media"
    {
        return media::build(input, card, guide, out);
    }
    if let [op, pack, out, rest @ ..] = args
        && op == "build"
    {
        return build::run(Path::new(pack), Path::new(out), rest);
    }
    match args {
        [op, file, rest @ ..] if op == "inspect" => {
            if !matches!(rest,[op] if matches!(op.as_str(),"--verify"|"--verify-bundle"|"--bundle-info"))
                && !matches!(rest,[op,_] if matches!(op.as_str(),"--extract"|"--extract-to"))
            {
                return Err(INVALID);
            }
            if !start(Path::new(file), rest)? {
                return Err(BAD);
            }
            Ok(String::new())
        }
        [op, pack, offline, out] if op == "installer" => {
            produce(&release::verify(Path::new(pack))?, Path::new(offline), Path::new(out))
        }
        [op, pack, offline] if op == "verify" => {
            let p = release::verify(Path::new(pack))?;
            pack_files(&p)?;
            let info = Media::verify(Path::new(offline), &p.manifest)?.info;
            Ok(format!("{info}\n"))
        }
        _ => Err(INVALID),
    }
}
#[test]
fn round_trip_and_corruption() {
    use crate::services::test_image;
    let work = Temp::new(&std::env::temp_dir()).unwrap();
    let pack = work.0.join("tempo");
    let m = package::tests::fixture(&pack);
    let p = release::verify(&pack).unwrap();
    let dir = work.0.join("offline");
    fs::create_dir_all(dir.join("images")).unwrap();
    let mut info = json!({"schemaVersion":1,"architecture":"amd64","packVersion":m["version"],"sourceSha":m["sourceSha"],"images":{}});
    for key in IMAGES {
        let tag = reference(&m, key).unwrap();
        let path = format!("images/{key}.tar.gz");
        fs::write(dir.join(&path), test_image(&tag, false, "amd64")).unwrap();
        info["images"][key] = json!({"archive":path,"ref":tag,"pinned":m["images"][key],"layers":"e".repeat(64)});
    }
    save(&dir.join("OFFLINE.json"), &info, true).unwrap();
    fs::write(dir.join("SHA256SUMS"), checksum(&dir).unwrap()).unwrap();
    let output = work.0.join("out");
    let res: Value = serde_json::from_str(&produce(&p, &dir, &output).unwrap()).unwrap();
    let file = Path::new(res["file"].as_str().unwrap());
    assert_eq!(file_digest(file).unwrap(), res["sha256"]);
    media::exercise(file, &work.0);
    assert!(produce(&p, &dir, &output).is_err());
    let mut f = regular(file).unwrap();
    let size = payload(&mut f).unwrap().unwrap();
    let dest = work.0.join("extracted");
    assert_eq!(unpack(f, Some(&dest), size).unwrap(), m);
    assert!(unpack(regular(file).unwrap(), Some(&dest), size).is_err());
    let data = fs::read(file).unwrap();
    for pos in [1, size.0 as usize + 1, data.len() - 18] {
        let mut bad = data.clone();
        bad[pos] ^= 1;
        fs::write(file, bad).unwrap();
        assert!(start(file, &["--verify".into()]).is_err());
    }
    fs::write(file, &data[..data.len() - 1]).unwrap();
    assert!(!start(file, &["--verify".into()]).unwrap());
}

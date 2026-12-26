use super::*;
use flate2::read::MultiGzDecoder;
use std::io;
const BAD: &str = "Archive de volume vide, altérée ou interdite.";
fn checked(path: &str, folder: bool) -> Result<()> {
    let p = path.strip_prefix("./").unwrap_or(path);
    let name = if folder { p.strip_suffix('/').unwrap_or(p) } else { p };
    if safe(name) || folder && matches!(name, "" | ".") { Ok(()) } else { Err(BAD) }
}
fn pax(mut data: &[u8]) -> Result<Option<String>> {
    let mut name = None;
    while !data.is_empty() {
        let sep = data.iter().position(|v| *v == b' ').ok_or(BAD)?;
        let size = std::str::from_utf8(&data[..sep])
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|n| *n > sep + 2 && *n <= data.len())
            .ok_or(BAD)?;
        if data[size - 1] != b'\n' {
            return Err(BAD);
        }
        let record = std::str::from_utf8(&data[sep + 1..size - 1]).map_err(|_| BAD)?;
        let (key, value) = record.split_once('=').ok_or(BAD)?;
        if key.starts_with("GNU.sparse.") || matches!(key, "linkpath" | "size") {
            return Err(BAD);
        }
        if key == "path" && name.replace(value.to_owned()).is_some() {
            return Err(BAD);
        }
        data = &data[size..];
    }
    Ok(name)
}
fn verify(mut reader: impl Read) -> Result<()> {
    let mut block = [0; 512];
    let mut pending = None;
    let mut entries = 0;
    loop {
        reader.read_exact(&mut block).map_err(|_| BAD)?;
        if block.iter().all(|n| *n == 0) {
            break;
        }
        let header = tar::Header::from_byte_slice(&block);
        let sum: u32 =
            block.iter().enumerate().map(|(i, b)| if (148..156).contains(&i) { 32 } else { u32::from(*b) }).sum();
        if header.cksum().map_err(|_| BAD)? != sum || block[124] & 128 != 0 {
            return Err(BAD);
        }
        let size = header.entry_size().map_err(|_| BAD)?;
        let folder = block[156] == b'5';
        match block[156] {
            kind @ (b'L' | b'x') => {
                if !(1..=65536).contains(&size) || pending.is_some() {
                    return Err(BAD);
                }
                let mut data = vec![0; size as usize];
                reader.read_exact(&mut data).map_err(|_| BAD)?;
                pending = if kind == b'L' {
                    Some(std::str::from_utf8(&data).map_err(|_| BAD)?.trim_end_matches('\0').to_owned())
                } else {
                    pax(&data)?
                };
            }
            0 | b'0' | b'5' => {
                if folder && size != 0 {
                    return Err(BAD);
                }
                let name = header.path_bytes();
                let raw = std::str::from_utf8(&name).map_err(|_| BAD)?;
                checked(raw, folder)?;
                if let Some(long) = pending.take() {
                    checked(&long, folder)?
                }
                if io::copy(&mut (&mut reader).take(size), &mut io::sink()).map_err(|_| BAD)? != size {
                    return Err(BAD);
                }
                entries += 1;
            }
            _ => return Err(BAD),
        }
        let pad = (512 - (size % 512)) % 512;
        reader.read_exact(&mut block[..pad as usize]).map_err(|_| BAD)?;
    }
    if entries == 0 || pending.is_some() {
        return Err(BAD);
    }
    let mut rest = [0; 8192];
    let mut bytes = 0;
    loop {
        let n = reader.read(&mut rest).map_err(|_| BAD)?;
        if n == 0 {
            break;
        }
        if rest[..n].iter().any(|b| *b != 0) {
            return Err(BAD);
        }
        bytes = (bytes + n) % 512;
    }
    if bytes != 0 {
        return Err(BAD);
    }
    Ok(())
}
pub(in crate::linux) fn validate(file: &Path) -> Result<()> {
    verify(MultiGzDecoder::new(regular(file).map_err(|_| READ)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn object(name: &[u8], kind: u8, data: &[u8]) -> Vec<u8> {
        let mut h = tar::Header::new_ustar();
        h.as_mut_bytes()[..name.len()].copy_from_slice(name);
        h.as_mut_bytes()[156] = kind;
        h.set_size(data.len() as u64);
        h.set_cksum();
        let mut bytes = h.as_bytes().to_vec();
        bytes.extend(data);
        bytes.resize(bytes.len().next_multiple_of(512), 0);
        bytes
    }
    #[test]
    fn only_regular_files_and_safe_metadata() {
        let good = object(b"./normal", b'0', b"demo");
        let zero = vec![0; 1024];
        let tar = [good.clone(), zero.clone()].concat();
        assert!(verify(&tar[..]).is_ok());
        assert!(verify(&good[..]).is_err());
        for v in [
            object(b"../file", b'0', b""),
            object(b"./link", b'2', b""),
            object(b"/root", b'5', b""),
            object(b"x", b'1', b""),
        ] {
            assert!(verify(&[v, zero.clone()].concat()[..]).is_err())
        }
        for (kind, s, ok) in [
            (b'L', "./été/long", true),
            (b'L', "../outside", false),
            (b'x', "14 path=été\n", true),
            (b'x', "14 path=../x\n", false),
            (b'x', "14 linkpath=x\n", false),
        ] {
            let v = [object(b"./meta", kind, s.as_bytes()), tar.clone()].concat();
            assert_eq!(verify(&v[..]).is_ok(), ok, "{s}");
        }
        assert!(verify(&[tar.clone(), tar].concat()[..]).is_err());
    }
}

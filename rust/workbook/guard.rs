//! Lecture intégralement en mémoire. Les limites s'appliquent aux octets
//! réellement lus et aux feuilles masquées, avant création de la grille dense.
use super::*;
use std::io::{Cursor, Read};
use zip::{CompressionMethod, ZipArchive};
const EXPANDED: usize = 30 * 1024 * 1024;
const CELLS: usize = 150_000;
pub(super) fn size() -> DomainError {
    invalid("Le classeur dépasse 150 000 cellules. Réduisez les données à lire.")
}
pub(super) fn xml(s: &str) -> Result<Document<'_>> {
    if s.contains("<!DOCTYPE") {
        return Err(invalid("Les déclarations XML externes ne sont pas acceptées."));
    }
    Document::parse_with_options(s, roxmltree::ParsingOptions { allow_dtd: false, nodes_limit: 1_000_000 })
        .map_err(|_| invalid("Le contenu XML du classeur est invalide ou trop volumineux."))
}
pub(super) fn row_index(raw: &str) -> Result<usize> {
    raw.parse::<usize>()
        .ok()
        .filter(|n| !raw.starts_with('0') && raw.bytes().all(|b| b.is_ascii_digit()) && (1..=2500).contains(n))
        .ok_or_else(|| invalid("Une feuille dépasse 2 500 lignes ou contient un numéro de ligne invalide."))
}
pub(super) fn column(raw: &str) -> Result<usize> {
    raw.parse::<usize>()
        .ok()
        .filter(|n| !raw.starts_with('0') && raw.bytes().all(|b| b.is_ascii_digit()) && (1..=128).contains(n))
        .ok_or_else(|| invalid("Une feuille dépasse 128 colonnes de mise en forme."))
}
pub(super) fn reference(raw: &str) -> Result<(usize, usize)> {
    let pos = raw.bytes().take_while(u8::is_ascii_uppercase).count();
    if !(1..=3).contains(&pos) {
        return Err(malformed());
    }
    let col = raw.as_bytes()[..pos].iter().fold(0usize, |v, b| v * 26 + usize::from(*b - 64));
    if col > 128 {
        return Err(invalid("Une feuille dépasse 128 colonnes."));
    }
    Ok((row_index(&raw[pos..])?, col))
}
#[derive(Default)]
struct Budget {
    cells: usize,
    merged: usize,
    custom: bool,
    nodes: usize,
}
impl Budget {
    fn check(&mut self, doc: &Document<'_>, mode: ReadMode) -> Result<()> {
        for node in doc.descendants().filter(Node::is_element) {
            self.nodes += 1;
            if self.nodes > 1_500_000 {
                return Err(size());
            }
            match node.tag_name().name() {
                "row" => {
                    row_index(attr(node, "r")?)?;
                }
                "c" => {
                    self.cells += 1;
                    if self.cells > CELLS {
                        return Err(size());
                    }
                    reference(attr(node, "r")?)?;
                }
                "col" => {
                    column(attr(node, "min")?)?;
                    column(attr(node, "max")?)?;
                }
                "mergeCell" => {
                    let range = attr(node, "ref")?;
                    let (a, b) = range.split_once(':').unwrap_or((range, range));
                    let (y, x) = reference(a)?;
                    let (r, c) = reference(b)?;
                    let area = (y.abs_diff(r) + 1) * (x.abs_diff(c) + 1);
                    self.merged += area;
                    if area > 4096 || self.merged > CELLS {
                        return Err(invalid("Le classeur contient des fusions de cellules trop étendues."));
                    }
                }
                "conditionalFormatting" if mode == ReadMode::Compare => {
                    return Err(invalid(
                        "Les couleurs conditionnelles empêchent une comparaison fiable. Utilisez des fonds fixes.",
                    ));
                }
                "indexedColors" => self.custom = true,
                "Relationship"
                    if node
                        .attribute("Type")
                        .is_some_and(|s| s.ends_with("/externalLink") || s.ends_with("/vbaProject")) =>
                {
                    return Err(malformed());
                }
                _ => (),
            }
        }
        Ok(())
    }
}
fn u16_at(b: &[u8], at: usize) -> Result<usize> {
    Ok(u16::from_le_bytes(b.get(at..at + 2).ok_or_else(malformed)?.try_into().map_err(|_| malformed())?) as usize)
}
fn u32_at(b: &[u8], at: usize) -> Result<usize> {
    Ok(u32::from_le_bytes(b.get(at..at + 4).ok_or_else(malformed)?.try_into().map_err(|_| malformed())?) as usize)
}
fn directory(bytes: &[u8]) -> Result<(usize, usize)> {
    if bytes.len() < 22 || !bytes.starts_with(b"PK\x03\x04") {
        return Err(malformed());
    }
    let end = (bytes.len().saturating_sub(65557)..=bytes.len() - 22)
        .rev()
        .find(|&at| {
            &bytes[at..at + 4] == b"PK\x05\x06" && at + 22 + u16_at(bytes, at + 20).unwrap_or_default() == bytes.len()
        })
        .ok_or_else(malformed)?;
    let count = u16_at(bytes, end + 10)?;
    let start = u32_at(bytes, end + 16)?;
    if u32_at(bytes, end + 4)? != 0
        || u16_at(bytes, end + 8)? != count
        || !(1..=1500).contains(&count)
        || start.checked_add(u32_at(bytes, end + 12)?) != Some(end)
    {
        return Err(malformed());
    }
    let mut at = start;
    let mut total = 0usize;
    for _ in 0..count {
        if at + 46 > end || &bytes[at..at + 4] != b"PK\x01\x02" {
            return Err(malformed());
        }
        let local = u32_at(bytes, at + 42)?;
        let method = u16_at(bytes, at + 10)?;
        let flags = u16_at(bytes, at + 8)?;
        let name = u16_at(bytes, at + 28)?;
        if local + 30 > start
            || &bytes[local..local + 4] != b"PK\x03\x04"
            || flags & 1 != 0
            || !matches!(method, 0 | 8)
            || u16_at(bytes, local + 8)? != method
            || u16_at(bytes, local + 6)? & 1 != 0
            || u16_at(bytes, at + 34)? != 0
            || name != u16_at(bytes, local + 26)?
            || name == 0
            || at + 46 + name > end
            || local + 30 + name + u16_at(bytes, local + 28)? + u32_at(bytes, at + 20)? > start
            || bytes[at + 46..at + 46 + name] != bytes[local + 30..local + 30 + name]
        {
            return Err(malformed());
        }
        let raw = std::str::from_utf8(&bytes[at + 46..at + 46 + name]).map_err(|_| malformed())?;
        check_name(raw)?;
        total += u32_at(bytes, at + 24)?;
        if total > EXPANDED {
            return Err(invalid("Le classeur décompressé dépasse 30 Mo."));
        }
        at += 46 + name + u16_at(bytes, at + 30)? + u16_at(bytes, at + 32)?;
    }
    if at != end {
        return Err(malformed());
    }
    Ok((start, count))
}
fn check_name(name: &str) -> Result<()> {
    let lower = name.to_ascii_lowercase();
    if name.contains(['\\', '\0'])
        || name.starts_with('/')
        || name.split('/').any(|s| s == ".." || s == ".")
        || lower.contains("vbaproject")
        || lower.contains("externallinks")
    {
        return Err(malformed());
    }
    Ok(())
}
pub(super) struct Package {
    pub files: BTreeMap<String, String>,
    pub custom: bool,
}
pub(super) fn unpack(bytes: &[u8], mode: ReadMode) -> Result<Package> {
    let (start, count) = directory(bytes)?;
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|_| malformed())?;
    if archive.len() != count {
        return Err(malformed());
    }
    let mut budget = Budget::default();
    let mut remaining = EXPANDED;
    let mut files = BTreeMap::new();
    for index in 0..count {
        let mut item = archive.by_index(index).map_err(|_| malformed())?;
        if item.encrypted()
            || item.is_symlink()
            || !matches!(item.compression(), CompressionMethod::Stored | CompressionMethod::Deflated)
            || item
                .data_start()
                .and_then(|offset| offset.checked_add(item.compressed_size()))
                .is_none_or(|n| n > start as u64)
            || item.size() > remaining as u64
        {
            return Err(malformed());
        }
        let name = item.name().map_err(|_| malformed())?.into_owned();
        check_name(&name)?;
        let mut data = Vec::new();
        (&mut item).take(remaining as u64 + 1).read_to_end(&mut data).map_err(|_| malformed())?;
        if data.len() > remaining || data.len() as u64 != item.size() {
            return Err(malformed());
        }
        remaining -= data.len();
        if name.to_ascii_lowercase().ends_with(".xml")
            || name.ends_with(".rels")
            || data.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'<')
        {
            let text = String::from_utf8(data).map_err(|_| malformed())?;
            budget.check(&xml(&text)?, mode)?;
            if files.insert(name, text).is_some() {
                return Err(malformed());
            }
        }
    }
    Ok(Package { files, custom: budget.custom })
}

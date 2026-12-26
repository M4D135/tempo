//! Lecture des classeurs Office Open XML utilisés pour les anciens plannings,
//! les comparaisons et les listes de collaborateurs. Aucune formule n'est évaluée.
use crate::{
    DomainError,
    interchange::{ExcelCell, ExcelSheet},
    visual::{ExcelColorContext, ExcelColorReference, parse_theme_palette, resolve_excel_color},
};
use roxmltree::{Document, Node};
use std::collections::{BTreeMap, BTreeSet};
mod guard;
mod styles;
use guard::{Package, xml};
use styles::{Style, styles};
#[cfg(test)]
mod tests;
pub const MAX_FILE: usize = 5 * 1024 * 1024;
type Result<T> = std::result::Result<T, DomainError>;
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ReadMode {
    Compare,
    Planning,
    Values,
}
fn invalid(message: &str) -> DomainError {
    DomainError::new("excel_invalid", message)
}
fn malformed() -> DomainError {
    invalid("Classeur Excel invalide. Choisissez un fichier .xlsx sans macros, chiffrement ou liens externes.")
}
fn attr<'a>(node: Node<'a, '_>, key: &str) -> Result<&'a str> {
    node.attribute(key).ok_or_else(malformed)
}
fn index(s: &str) -> Result<usize> {
    s.parse::<usize>().map_err(|_| malformed())
}
fn number(node: Node<'_, '_>, key: &str) -> Result<usize> {
    node.attribute(key).map(index).unwrap_or(Ok(0))
}
fn child<'a, 'b>(node: Node<'a, 'b>, key: &str) -> Option<Node<'a, 'b>> {
    node.children().find(|n| n.has_tag_name(key))
}
fn bounded(text: String) -> Result<String> {
    if text.encode_utf16().count() > 2048 {
        return Err(invalid("Une cellule dépasse 2 048 caractères."));
    }
    Ok(text)
}
fn rich(item: Node<'_, '_>) -> Result<String> {
    let mut text = String::new();
    for n in item.children().filter(Node::is_element) {
        if n.has_tag_name("t") {
            text.push_str(n.text().unwrap_or_default())
        } else if n.has_tag_name("r") {
            text.push_str(child(n, "t").and_then(|t| t.text()).unwrap_or_default())
        }
    }
    bounded(text)
}
fn date(value: f64, epoch1904: bool) -> Result<String> {
    let days = value.floor() + if epoch1904 { 1462. } else { 0. };
    let base = chrono::NaiveDate::from_ymd_opt(1899, 12, 30).ok_or_else(malformed)?;
    if !(-700_000.0..=2_958_465.0).contains(&days) {
        return Err(malformed());
    }
    base.checked_add_signed(chrono::Duration::days(days as i64)).map(|d| d.to_string()).ok_or_else(malformed)
}
struct Reader {
    mode: ReadMode,
    epoch1904: bool,
    styles: Vec<Style>,
    shared: Vec<String>,
    remaining: usize,
    remaining_bytes: usize,
}
impl Reader {
    fn cell(&mut self, node: Node<'_, '_>, style: usize) -> Result<ExcelCell> {
        let style = self.styles.get(style).ok_or_else(malformed)?;
        let formula = child(node, "f").is_some();
        let values = self.mode == ReadMode::Values;
        let v = child(node, "v").and_then(|n| n.text()).unwrap_or_default();
        let mut day = None;
        let text = if formula && !values {
            "[Formule]".to_owned()
        } else {
            match node.attribute("t").unwrap_or("n") {
                "inlineStr" => child(node, "is").map(rich).transpose()?.unwrap_or_default(),
                "s" => self.shared.get(index(v)?).ok_or_else(malformed)?.clone(),
                "b" => if matches!(v, "1" | "true") { "true" } else { "false" }.to_owned(),
                "d" if !v.is_empty() => {
                    let d = v.get(..10).and_then(crate::people::parse_iso_date).ok_or_else(malformed)?.to_string();
                    day = Some(d.clone());
                    d
                }
                "n" if !v.is_empty() => {
                    let n = v.parse::<f64>().ok().filter(|n| n.is_finite()).ok_or_else(malformed)?;
                    if style.date {
                        let d = date(n, self.epoch1904)?;
                        day = Some(d.clone());
                        d
                    } else {
                        n.to_string()
                    }
                }
                "e" if formula => String::new(),
                _ => v.to_owned(),
            }
        };
        let text = bounded(text)?;
        self.remaining_bytes = self.remaining_bytes.checked_sub(text.len()).ok_or_else(guard::size)?;
        let mut cell = ExcelCell::cell(text);
        if !values {
            cell.formula = formula.then_some(true);
            cell.date = day;
            cell.color = style.color.clone().transpose()?;
        }
        Ok(cell)
    }
    fn sheet(&mut self, name: &str, s: &str) -> Result<ExcelSheet> {
        let doc = xml(s)?;
        let root = doc.root_element();
        if !root.has_tag_name("worksheet") {
            return Err(malformed());
        }
        let conditional = doc.descendants().any(|n| n.has_tag_name("conditionalFormatting"));
        let mut defaults = [0usize; 128];
        if let Some(cols) = child(root, "cols") {
            for c in cols.children().filter(|n| n.has_tag_name("col")) {
                let a = guard::column(attr(c, "min")?)?;
                let b = guard::column(attr(c, "max")?)?;
                if b < a {
                    return Err(malformed());
                }
                defaults[a - 1..b].fill(number(c, "style")?);
            }
        }
        let mut height = 0;
        let mut width = 0;
        let mut seen = BTreeSet::new();
        let data = child(root, "sheetData").ok_or_else(malformed)?;
        for row in data.children().filter(|n| n.has_tag_name("row")) {
            let y = guard::row_index(attr(row, "r")?)?;
            if !seen.insert(y) {
                return Err(malformed());
            }
            height = height.max(y);
            let mut used = [false; 128];
            for node in row.children().filter(|n| n.has_tag_name("c")) {
                let (r, x) = guard::reference(attr(node, "r")?)?;
                if y != r || used[x - 1] {
                    return Err(malformed());
                }
                used[x - 1] = true;
                width = width.max(x);
            }
        }
        self.remaining = self.remaining.checked_sub(height * width).ok_or_else(guard::size)?;
        let mut rows = vec![vec![ExcelCell::default(); width]; height];
        for row in data.children().filter(|n| n.has_tag_name("row")) {
            let r = guard::row_index(attr(row, "r")?)?;
            let style = row.attribute("s").map(index).transpose()?;
            for node in row.children().filter(|n| n.has_tag_name("c")) {
                let (_, x) = guard::reference(attr(node, "r")?)?;
                let style = node.attribute("s").map(index).transpose()?.or(style).unwrap_or(defaults[x - 1]);
                rows[r - 1][x - 1] = self.cell(node, style)?;
            }
        }
        Ok(ExcelSheet {
            name: name.to_owned(),
            rows,
            conditional_formatting_ignored: (conditional && self.mode == ReadMode::Planning).then_some(true),
        })
    }
}
impl Package {
    fn source(&self, path: &str) -> Result<&str> {
        self.files.get(path).map(String::as_str).ok_or_else(malformed)
    }
    fn shared(&self) -> Result<Vec<String>> {
        let Some(raw) = self.files.get("xl/sharedStrings.xml") else { return Ok(vec![]) };
        let doc = xml(raw)?;
        doc.root_element().children().filter(|n| n.has_tag_name("si")).map(rich).collect()
    }
    fn reader(&self, mode: ReadMode, epoch1904: bool) -> Result<Reader> {
        let theme = self.files.get("xl/theme/theme1.xml").and_then(|s| parse_theme_palette(s));
        let ctx = ExcelColorContext { theme, custom_indexed_palette: self.custom };
        let styles = if let Some(source) = self.files.get("xl/styles.xml") {
            styles(source, &ctx)?
        } else {
            vec![Style::default()]
        };
        Ok(Reader {
            mode,
            epoch1904,
            styles,
            shared: self.shared()?,
            remaining: 150_000,
            remaining_bytes: 64 * 1024 * 1024,
        })
    }
}
pub fn read(name: &str, bytes: &[u8], mode: ReadMode) -> Result<Vec<ExcelSheet>> {
    if !name.to_ascii_lowercase().ends_with(".xlsx") || bytes.is_empty() || bytes.len() > MAX_FILE {
        return Err(invalid("Choisissez un fichier .xlsx de 5 Mo maximum."));
    }
    let package = guard::unpack(bytes, mode)?;
    let workbook = xml(package.source("xl/workbook.xml")?)?;
    let root = workbook.root_element();
    let mut names = BTreeMap::new();
    let rels = xml(package.source("xl/_rels/workbook.xml.rels")?)?;
    for r in rels.descendants().filter(|n| n.has_tag_name("Relationship")) {
        if !attr(r, "Type")?.ends_with("/worksheet") {
            continue;
        }
        let target = attr(r, "Target")?;
        let path = target.strip_prefix('/').map_or_else(|| format!("xl/{target}"), str::to_owned);
        if !path.starts_with("xl/worksheets/")
            || r.attribute("TargetMode") == Some("External")
            || names.insert(attr(r, "Id")?, path).is_some()
        {
            return Err(malformed());
        }
    }
    let epoch1904 = matches!(child(root, "workbookPr").and_then(|n| n.attribute("date1904")), Some("1" | "true"));
    let sheets =
        child(root, "sheets").ok_or_else(malformed)?.children().filter(|n| n.has_tag_name("sheet")).collect::<Vec<_>>();
    if sheets.len() > 12 {
        return Err(invalid("Gardez au maximum 12 feuilles dans le classeur."));
    }
    let mut reader = package.reader(mode, epoch1904)?;
    let mut result = vec![];
    let mut used = BTreeSet::new();
    for sheet in sheets {
        if sheet.attribute("state").unwrap_or("visible") != "visible" {
            continue;
        }
        let id = sheet.attributes().find(|a| a.name() == "id").ok_or_else(malformed)?.value();
        let path = names.get(id).ok_or_else(malformed)?;
        if !used.insert(path) {
            return Err(malformed());
        }
        let name = attr(sheet, "name")?;
        if name.encode_utf16().count() > 255 {
            return Err(malformed());
        }
        result.push(reader.sheet(name, package.source(path)?)?);
    }
    if result.is_empty() {
        return Err(invalid("Le classeur ne contient aucune feuille visible."));
    }
    Ok(result)
}

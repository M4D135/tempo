use super::*;
#[derive(Default)]
pub(super) struct Style {
    pub date: bool,
    pub color: Option<Result<String>>,
}
fn calendar_format(format: &str) -> bool {
    let mut quoted = false;
    let mut bracket = false;
    let mut chars = format.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => quoted = !quoted,
            _ if quoted => (),
            '[' => bracket = true,
            ']' => bracket = false,
            _ if bracket => (),
            '\\' | '_' | '*' => {
                chars.next();
            }
            'y' | 'Y' | 'm' | 'M' | 'd' | 'D' | 'h' | 'H' | 's' | 'S' => return true,
            _ => (),
        }
    }
    false
}
fn fill(node: Node<'_, '_>, ctx: &ExcelColorContext) -> Option<Result<String>> {
    let pattern = child(node, "patternFill")?;
    if pattern.attribute("patternType") != Some("solid") {
        return None;
    }
    let fg = child(pattern, "fgColor")?;
    let color = ExcelColorReference {
        argb: fg.attribute("rgb").map(str::to_owned),
        theme: fg.attribute("theme").and_then(|v| v.parse().ok()),
        indexed: fg.attribute("indexed").and_then(|v| v.parse().ok()),
        tint: fg.attribute("tint").and_then(|v| v.parse().ok()),
    };
    Some(
        resolve_excel_color(&color, ctx).ok_or_else(|| {
            invalid("Couleur de fond indéterminée. Enregistrez le classeur avec des couleurs RVB fixes.")
        }),
    )
}
pub(super) fn styles(source: &str, ctx: &ExcelColorContext) -> Result<Vec<Style>> {
    let doc = xml(source)?;
    let root = doc.root_element();
    let mut formats = BTreeMap::new();
    if let Some(items) = child(root, "numFmts") {
        for fmt in items.children().filter(|n| n.has_tag_name("numFmt")) {
            formats.insert(number(fmt, "numFmtId")?, calendar_format(attr(fmt, "formatCode")?));
        }
    }
    let mut fills = vec![];
    if let Some(items) = child(root, "fills") {
        for item in items.children().filter(|n| n.has_tag_name("fill")) {
            fills.push(fill(item, ctx))
        }
    }
    let mut result = vec![];
    if let Some(items) = child(root, "cellXfs") {
        for item in items.children().filter(|n| n.has_tag_name("xf")) {
            let id = number(item, "numFmtId")?;
            let date = formats.get(&id).copied().unwrap_or(matches!(id,14..=22|27..=36|45..=47|50..=58));
            let fg = number(item, "fillId")?;
            if fg != 0 && fg >= fills.len() {
                return Err(malformed());
            }
            let color = fills.get(fg).cloned().flatten();
            result.push(Style { date, color })
        }
    }
    if result.is_empty() {
        result.push(Style::default())
    }
    Ok(result)
}

use super::*;
use rust_xlsxwriter::{ExcelDateTime, Format, Formula, Workbook};
use std::io::{Cursor, Write};
use zip::{ZipWriter, write::SimpleFileOptions};

fn sample() -> Vec<u8> {
    let mut book = Workbook::new();
    let sheet = book.add_worksheet();
    sheet.set_name("Planning").unwrap();
    let d = ExcelDateTime::parse_from_str("2030-01-08").unwrap();
    sheet.write_string(0, 0, "Personne").unwrap();
    sheet.write_datetime_with_format(0, 1, &d, &Format::new().set_num_format("dd/mm/yyyy")).unwrap();
    sheet.write_rich_string(1, 0, &[(&Format::new(), "Alice "), (&Format::new().set_bold(), "Équipe")]).unwrap();
    sheet.write_formula(1, 1, Formula::new("=2+2").set_result("4")).unwrap();
    sheet.write_string_with_format(1, 2, "=texte littéral", &Format::new().set_background_color(0xAA0011)).unwrap();
    book.add_worksheet().set_hidden(true).write_string(0, 0, "Cachée").unwrap();
    book.save_to_buffer().unwrap()
}
fn pack(entries: &[(&str, &str)]) -> Vec<u8> {
    let mut z = ZipWriter::new(Cursor::new(vec![]));
    for (name, data) in entries {
        z.start_file(*name, SimpleFileOptions::default()).unwrap();
        z.write_all(data.as_bytes()).unwrap();
    }
    z.finish().unwrap().into_inner()
}
fn minimal(grid: &str, style: &str) -> Vec<u8> {
    pack(&[
        (
            "xl/workbook.xml",
            r#"<workbook xmlns:r="urn:relationships"><sheets><sheet name="Essai" r:id="r1"/></sheets></workbook>"#,
        ),
        (
            "xl/_rels/workbook.xml.rels",
            r#"<Relationships><Relationship Id="r1" Target="/xl/worksheets/demo.xml" Type="urn:/worksheet"/></Relationships>"#,
        ),
        ("xl/styles.xml", style),
        ("xl/worksheets/demo.xml", &format!("<worksheet>{grid}</worksheet>")),
    ])
}
#[test]
fn workbook_visible_sheet_date_style_rich_text_and_formula_modes() {
    let bytes = sample();
    let sheets = read("essai.XLSX", &bytes, ReadMode::Compare).unwrap();
    assert_eq!(sheets.len(), 1);
    let s = &sheets[0];
    assert_eq!(s.name, "Planning");
    assert_eq!(s.rows[0][1].date.as_deref(), Some("2030-01-08"));
    assert_eq!(s.rows[1][0].text, "Alice Équipe");
    assert_eq!(s.rows[1][1].text, "[Formule]");
    assert!(s.rows[1][1].formula());
    assert_eq!(s.rows[1][2].color.as_deref(), Some("AA0011"));
    assert_eq!(s.rows[1][2].text, "=texte littéral");
    let values = read("essai.xlsx", &bytes, ReadMode::Values).unwrap();
    let rows = &values[0].rows;
    assert_eq!(rows[1][1], ExcelCell::cell("4"));
    assert_eq!(rows[0][1], ExcelCell::cell("2030-01-08"));
    assert_eq!(rows[1][2].color, None);
}
#[test]
fn conditional_formats_require_explicit_choice_and_indexed_colors_are_resolved() {
    let style = r#"<styleSheet><fills><fill><patternFill patternType="solid"><fgColor indexed="2"/></patternFill></fill></fills><cellXfs><xf fillId="0"/></cellXfs></styleSheet>"#;
    let grid = r#"<sheetData><row r="2"><c r="B2" t="inlineStr"><is><t>Congé</t></is></c></row></sheetData><conditionalFormatting/>"#;
    let data = minimal(grid, style);
    assert!(read("a.xlsx", &data, ReadMode::Compare).is_err());
    let sheets = read("a.xlsx", &data, ReadMode::Planning).unwrap();
    assert_eq!(sheets[0].conditional_formatting_ignored, Some(true));
    assert_eq!(sheets[0].rows[1][1].color.as_deref(), Some("FF0000"));
    assert_eq!(sheets[0].rows[1][1].text, "Congé");
    let custom = minimal(grid, &style.replace("</styleSheet>", "<indexedColors/></styleSheet>"));
    assert!(read("a.xlsx", &custom, ReadMode::Planning).is_err());
    assert!(read("a.xlsx", &custom, ReadMode::Values).is_ok());
}
#[test]
fn references_and_allocations_are_bounded_before_building_dense_grid() {
    for s in [
        r#"<row r="2501"/>"#,
        r#"<row r="&#50;501"/>"#,
        r#"<row r="1"><c r="DY1"/></row>"#,
        r#"<col min="1" max="&#49;00000"/>"#,
        r#"<mergeCell ref="A1:DX1000"/>"#,
        r#"<row r="2000"><c r="BX2000"/></row>"#,
        r#"<row r="1"><c r="A1"/><c r="A1"/></row>"#,
    ] {
        let data = minimal(&format!("<sheetData>{s}</sheetData>"), "<styleSheet/>");
        assert!(read("a.xlsx", &data, ReadMode::Values).is_err(), "{s}");
    }
    let too_long = minimal(
        &format!(r#"<sheetData><row r="1"><c r="A1" t="str"><v>{}</v></c></row></sheetData>"#, "🎯".repeat(1025)),
        "<styleSheet/>",
    );
    assert!(read("a.xlsx", &too_long, ReadMode::Compare).is_err());
}
#[test]
fn refuse_suspicious_archives_and_impossible_sizes() {
    let data = sample();
    for file in ["a.zip", "a.xls", "a.xlsm"] {
        assert!(read(file, &data, ReadMode::Compare).is_err())
    }
    for path in ["xl/vbaProject.bin", "xl/externalLinks/link.xml", "xl/../sheet.xml"] {
        assert!(guard::unpack(&pack(&[(path, "<a/>")]), ReadMode::Values).is_err())
    }
    assert!(guard::unpack(&pack(&[("xl/sheet.xml", "<!DOCTYPE a><a/>")]), ReadMode::Compare).is_err());
    assert!(guard::unpack(&data[..data.len() - 3], ReadMode::Compare).is_err());
    for (pos, value) in [(4, 1u16), (10, 1501)] {
        let mut bad = data.clone();
        let at = data.len() - 22 + pos;
        bad[at..at + 2].copy_from_slice(&value.to_le_bytes());
        assert!(guard::unpack(&bad, ReadMode::Values).is_err());
    }
    let mut bad = pack(&[("meta.bin", "du contenu normal")]);
    let at = bad.windows(4).position(|w| w == b"PK\x01\x02").unwrap() + 24;
    bad[at..at + 4].copy_from_slice(&1u32.to_le_bytes());
    assert!(guard::unpack(&bad, ReadMode::Compare).is_err());
}
#[test]
fn epoch_and_custom_number_formats_respect_civil_days() {
    assert_eq!(date(0., true).unwrap(), "1904-01-01");
    assert_eq!(date(1462.99, false).unwrap(), "1904-01-01");
    let bytes = minimal(
        r#"<sheetData><row r="1"><c r="A1"><v>123</v></c></row></sheetData>"#,
        r#"<styleSheet><numFmts><numFmt numFmtId="165" formatCode="0.00 &quot;days&quot;"/></numFmts><cellXfs><xf numFmtId="165"/></cellXfs></styleSheet>"#,
    );
    assert_eq!(read("a.xlsx", &bytes, ReadMode::Compare).unwrap()[0].rows[0][0], ExcelCell::cell("123"));
}

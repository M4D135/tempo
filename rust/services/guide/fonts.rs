use super::*;
use pdf_writer::types::{CidFontType, FontFlags, SystemInfo, UnicodeCmap};
use std::collections::BTreeMap;
use subsetter::GlyphRemapper;
use ttf_parser::{Face, GlyphId, Permissions};
const FONT: &str = "Police absente, incompatible ou interdite d’incorporation.";
const GLYPH: &str = "Caractère absent de la police du guide.";
pub(super) const NAMES: [&str; 4] = ["Arial", "Arial Bold", "Courier New Bold", "Trebuchet MS Bold"];
pub(super) const BODY: usize = 0;
pub(super) const BOLD: usize = 1;
pub(super) const MONO: usize = 2;
pub(super) const DISPLAY: usize = 3;
pub(super) struct Font<'a> {
    source: &'a [u8],
    face: Face<'a>,
    used: GlyphRemapper,
    codes: BTreeMap<u16, char>,
    pub id: Ref,
    pub key: Name<'static>,
}
impl<'a> Font<'a> {
    pub fn new(source: &'a [u8], id: Ref, slot: usize) -> Result<Self> {
        let face = Face::parse(source, 0).map_err(|_| FONT)?;
        if matches!(face.permissions(), None | Some(Permissions::Restricted)) || !face.is_subsetting_allowed() {
            return Err(FONT);
        }
        Ok(Self {
            source,
            face,
            used: GlyphRemapper::new(),
            codes: BTreeMap::new(),
            id,
            key: Name([b"A", b"B", b"M", b"T"][slot]),
        })
    }
    fn advance(&self, glyph: GlyphId) -> f32 {
        f32::from(self.face.glyph_hor_advance(glyph).unwrap_or_default()) / f32::from(self.face.units_per_em())
    }
    pub fn width(&self, text: &str, size: f32) -> Result<f32> {
        text.chars().try_fold(0., |sum, c| Ok(sum + self.advance(self.face.glyph_index(c).ok_or(GLYPH)?) * size))
    }
    pub fn encode(&mut self, text: &str) -> Result<Vec<u8>> {
        let mut bytes = Vec::new();
        for c in text.chars() {
            let code = self.used.remap(self.face.glyph_index(c).ok_or(GLYPH)?.0);
            self.codes.insert(code, c);
            bytes.extend_from_slice(&code.to_be_bytes());
        }
        Ok(bytes)
    }
    pub fn embed(&self, pdf: &mut Pdf, ids: &mut Ref) -> Result<()> {
        let info = SystemInfo { registry: Str(b"Adobe"), ordering: Str(b"Identity"), supplement: 0 };
        let name = format!(
            "TEMPO{}+{}",
            char::from(self.key.0[0]),
            self.face
                .names()
                .into_iter()
                .filter(|n| n.name_id == ttf_parser::name_id::POST_SCRIPT_NAME)
                .find_map(|n| n.to_string())
                .ok_or(FONT)?
        );
        let name = Name(name.as_bytes());
        let (cid, desc, stream, cmap) = (ids.bump(), ids.bump(), ids.bump(), ids.bump());
        let bytes = subsetter::subset(self.source, 0, &self.used).map_err(|_| FONT)?;
        let mut unicode = UnicodeCmap::<u16>::new(Name(b"TempoUnicode"), info);
        for (&code, &ch) in &self.codes {
            unicode.pair(code, ch)
        }
        pdf.stream(cmap, &unicode.finish());
        pdf.stream(stream, &bytes).pair(Name(b"Length1"), bytes.len() as i32);
        pdf.type0_font(self.id)
            .base_font(name)
            .encoding_predefined(Name(b"Identity-H"))
            .descendant_font(cid)
            .to_unicode(cmap);
        let mut font = pdf.cid_font(cid);
        font.subtype(CidFontType::Type2)
            .base_font(name)
            .system_info(info)
            .font_descriptor(desc)
            .cid_to_gid_map_predefined(Name(b"Identity"));
        font.widths().consecutive(0, self.used.remapped_gids().map(|g| self.advance(GlyphId(g)) * 1000.));
        font.finish();
        let f = &self.face;
        let units = |v: i16| f32::from(v) * 1000. / f32::from(f.units_per_em());
        let b = f.global_bounding_box();
        pdf.font_descriptor(desc)
            .name(name)
            .flags(FontFlags::SYMBOLIC)
            .bbox(Rect::new(units(b.x_min), units(b.y_min), units(b.x_max), units(b.y_max)))
            .ascent(units(f.ascender()))
            .descent(units(f.descender()))
            .italic_angle(f.italic_angle())
            .cap_height(units(f.capital_height().unwrap_or(f.ascender())))
            .stem_v(if f.is_bold() { 120. } else { 80. })
            .font_file2(stream);
        Ok(())
    }
}

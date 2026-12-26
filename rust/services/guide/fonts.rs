use super::*;
use pdf_writer::types::{CidFontType, FontFlags, SystemInfo, UnicodeCmap};
use skrifa::{
    FontRef, GlyphId, MetadataProvider,
    attribute::Weight,
    charmap::Charmap,
    instance::{LocationRef, Size},
    metrics::{GlyphMetrics, Metrics},
    raw::TableProvider,
    string::StringId,
};
use std::collections::BTreeMap;
use subsetter::GlyphRemapper;
const FONT: &str = "Police absente, incompatible ou interdite d’incorporation.";
const GLYPH: &str = "Caractère absent de la police du guide.";
pub(super) const NAMES: [&str; 4] = ["Arial", "Arial Bold", "Courier New Bold", "Trebuchet MS Bold"];
pub(super) const BODY: usize = 0;
pub(super) const BOLD: usize = 1;
pub(super) const MONO: usize = 2;
pub(super) const DISPLAY: usize = 3;
pub(super) struct Font<'a> {
    source: &'a [u8],
    face: FontRef<'a>,
    metrics: Metrics,
    glyphs: GlyphMetrics<'a>,
    map: Charmap<'a>,
    used: GlyphRemapper,
    codes: BTreeMap<u16, char>,
    pub id: Ref,
    pub key: Name<'static>,
}
impl<'a> Font<'a> {
    pub fn new(source: &'a [u8], id: Ref, slot: usize) -> Result<Self> {
        let face = FontRef::new(source).map_err(|_| FONT)?;
        let flags = face.os2().map_err(|_| FONT)?.fs_type();
        let metrics = face.metrics(Size::unscaled(), LocationRef::default());
        if !embeddable(flags) || metrics.units_per_em == 0 || metrics.bounds.is_none() {
            return Err(FONT);
        }
        Ok(Self {
            source,
            metrics,
            glyphs: face.glyph_metrics(Size::unscaled(), LocationRef::default()),
            map: face.charmap(),
            face,
            used: GlyphRemapper::new(),
            codes: BTreeMap::new(),
            id,
            key: Name([b"A", b"B", b"M", b"T"][slot]),
        })
    }
    fn advance(&self, glyph: GlyphId) -> f32 {
        self.glyphs.advance_width(glyph).unwrap_or_default() / f32::from(self.metrics.units_per_em)
    }
    pub fn width(&self, text: &str, size: f32) -> Result<f32> {
        text.chars().try_fold(0., |sum, c| Ok(sum + self.advance(self.map.map(c).ok_or(GLYPH)?) * size))
    }
    pub fn encode(&mut self, text: &str) -> Result<Vec<u8>> {
        let mut bytes = Vec::new();
        for c in text.chars() {
            let code = self.used.remap(self.map.map(c).ok_or(GLYPH)?.to_u32().try_into().map_err(|_| GLYPH)?);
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
            self.face.localized_strings(StringId::POSTSCRIPT_NAME).english_or_first().ok_or(FONT)?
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
        font.widths().consecutive(0, self.used.remapped_gids().map(|g| self.advance(GlyphId::new(g.into())) * 1000.));
        font.finish();
        let f = &self.metrics;
        let units = |v: f32| v * 1000. / f32::from(f.units_per_em);
        let b = f.bounds.ok_or(FONT)?;
        pdf.font_descriptor(desc)
            .name(name)
            .flags(FontFlags::SYMBOLIC)
            .bbox(Rect::new(units(b.x_min), units(b.y_min), units(b.x_max), units(b.y_max)))
            .ascent(units(f.ascent))
            .descent(units(f.descent))
            .italic_angle(f.italic_angle)
            .cap_height(units(f.cap_height.unwrap_or(f.ascent)))
            .stem_v(if self.face.attributes().weight >= Weight::BOLD { 120. } else { 80. })
            .font_file2(stream);
        Ok(())
    }
}

// Droits OpenType OS/2 fsType. Ne jamais découper une police dont la licence
// interdit les sous-ensembles ou l'incorporation des contours.
fn embeddable(flags: u16) -> bool {
    matches!(flags, 0 | 4 | 8)
}

#[test]
fn guide_requires_embedding_and_subsetting_rights() {
    for f in [0, 4, 8] {
        assert!(embeddable(f));
    }
    for f in [1, 2, 6, 0x100, 0x104, 0x200, 0x208, 0xffff] {
        assert!(!embeddable(f));
    }
}

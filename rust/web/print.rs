//! Même mise en page pour le PDF, le PNG et l’aperçu. Le SVG intermédiaire
//! ne comporte que des caractères échappés et des formes statiques.
use super::*;
use crate::{calendar, visual::*};
use flate2::{Compression, write::ZlibEncoder};
use pdf_writer::{Content, Filter, Finish, Name, Pdf, Rect, Ref};
use resvg::{tiny_skia, usvg};
use std::{fmt::Write as _, io::Write as _, sync::OnceLock};
const INK: &str = "#172341";
const MUTED: &str = "#475976";
const ACCENT: &str = "#534fc8";
const PENDING: &str = "#ffd575";
const ABSENT: &str = "#c1bdf4";
const HOLIDAY: &str = "#ffd5d8";
const REST: &str = "#e9edf4";
const WHITE: &str = "#ffffff";
const LINE: &str = "#cdd4e0";
const GREEN: &str = "#3f8f5f";

fn fonts() -> Result<Arc<usvg::fontdb::Database>> {
    static FONTS: OnceLock<Arc<usvg::fontdb::Database>> = OnceLock::new();
    let db = FONTS.get_or_init(|| {
        let mut db = usvg::fontdb::Database::new();
        db.load_system_fonts();
        let first = ["DejaVu Sans", "Liberation Sans", "Arial", "Helvetica", "Arial Unicode MS", "Noto Sans"]
            .into_iter()
            .find(|f| db.faces().any(|face| face.families.iter().any(|(name, _)| name == f)));
        if let Some(f) = first {
            db.set_sans_serif_family(f);
        }
        Arc::new(db)
    });
    if db.faces().next().is_none() {
        return Err(Problem::rule(
            StatusCode::SERVICE_UNAVAILABLE,
            "fonts_missing",
            "Aucune police disponible sur ce serveur.",
        ));
    }
    Ok(db.clone())
}
struct Canvas(String);
impl Canvas {
    fn rect(&mut self, x: f64, y: f64, w: f64, h: f64, color: &str) {
        let _ = write!(self.0, r#"<rect x="{x:.2}" y="{y:.2}" width="{w:.2}" height="{h:.2}" fill="{color}"/>"#);
    }
    fn text(&mut self, point: (f64, f64), size: f64, bold: bool, color: &str, center: bool, s: &str) {
        let (x, y) = point;
        let weight = if bold { "bold" } else { "normal" };
        let anchor = if center { "middle" } else { "start" };
        let _ = write!(
            self.0,
            r#"<text x="{x:.2}" y="{y:.2}" fill="{color}" font-size="{size:.2}" font-weight="{weight}" text-anchor="{anchor}">"#
        );
        for c in s.chars() {
            match c {
                '&' => self.0.push_str("&amp;"),
                '<' => self.0.push_str("&lt;"),
                '>' => self.0.push_str("&gt;"),
                c if c.is_control() || matches!(c, '\u{fffe}' | '\u{ffff}') => self.0.push(' '),
                _ => self.0.push(c),
            }
        }
        self.0.push_str("</text>");
    }
    fn cell(&mut self, point: (f64, f64), w: f64, h: f64, value: &str, types: &[VisualExportLeaveType]) {
        let (x, y) = point;
        let c = cell_display(value);
        let color = match c.kind {
            CellKind::Present => WHITE,
            CellKind::Holiday => HOLIDAY,
            CellKind::Outside => LINE,
            CellKind::NonWorking => REST,
            CellKind::Pending | CellKind::Absent => types
                .iter()
                .find(|t| Some(&t.code) == c.type_code.as_ref())
                .and_then(|t| t.color.as_deref())
                .unwrap_or(ABSENT),
            _ => REST,
        };
        self.rect(x + 0.25, y + 0.25, w - 0.5, h - 0.5, color);
        match c.kind {
            CellKind::Present => {
                let _ = write!(
                    self.0,
                    r#"<circle cx="{}" cy="{}" r="{}" fill="{GREEN}"/>"#,
                    x + w / 2.,
                    y + h / 2.,
                    (w / 5.).clamp(0.6, 1.7)
                );
            }
            CellKind::Outside => self.rect(x, y, w, h, "url(#outside)"),
            CellKind::Pending => {
                self.rect(x, y, w, h, "url(#pending)");
                let _ = write!(
                    self.0,
                    r#"<rect x="{}" y="{}" width="{}" height="{}" fill="none" stroke="{PENDING}" stroke-width="1" stroke-dasharray="2 1"/>"#,
                    x + 0.6,
                    y + 0.6,
                    w - 1.2,
                    h - 1.2
                );
                if w >= 16. && h >= 13. {
                    self.text((x + w - 5., y + 4.4), 4.8, true, contrast(color), true, "NV");
                }
            }
            _ => {}
        }
        let code = &c.code;
        if w > 8. && !code.is_empty() {
            let size = (w / (0.7 * code.chars().count() as f64)).min(7.5);
            if size >= 4. {
                self.text((x + w / 2., y + h / 2. + size * 0.35), size, true, contrast(color), true, code);
            }
        }
    }
}
fn contrast(color: &str) -> &'static str {
    let rgb = u32::from_str_radix(color.trim_start_matches('#'), 16).unwrap_or_default();
    let sum = 299 * (rgb >> 16) + 587 * ((rgb >> 8) & 255) + 114 * (rgb & 255);
    if sum > 145000 { INK } else { WHITE }
}
fn swatch(s: &LegendSwatch) -> &str {
    match s {
        LegendSwatch::Type { color, .. } => color.as_deref().unwrap_or(ABSENT),
        LegendSwatch::Pending => PENDING,
        LegendSwatch::Private => ABSENT,
        LegendSwatch::Holiday => HOLIDAY,
        LegendSwatch::Outside => LINE,
        LegendSwatch::Temporary => ACCENT,
        LegendSwatch::Present => GREEN,
        _ => REST,
    }
}
fn canvas(s: &VisualExportSnapshot, plan: &ExportPlan, page: &ExportPage) -> Result<String> {
    let g = &plan.geometry;
    let (w, h, m) = (g.width, g.height, g.margin);
    let mut c = Canvas(format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" font-family="sans-serif">"#
    ));
    c.0.push_str(r##"<defs>
      <pattern id="pending" width="4" height="4" patternUnits="userSpaceOnUse"><path d="M0 4L4 0" stroke="white" stroke-opacity="0.48" stroke-width="1"/></pattern>
      <pattern id="outside" width="4" height="4" patternUnits="userSpaceOnUse"><path d="M0 4L4 0" stroke="#8290ab" stroke-width="0.7"/></pattern>
    </defs>"##);
    c.rect(0., 0., w, h, WHITE);
    let first = page.days.first().ok_or_else(Problem::internal)?;
    let last = page.days.last().ok_or_else(Problem::internal)?;
    let offset = plan.days.binary_search(first).map_err(|_| Problem::internal())?;
    let title = truncate_to_width(&s.meta.scope_label, w - 2. * m - 274., 14.);
    c.text((m, m + 13.), 14., true, ACCENT, false, "TEMPO");
    c.text((m + 65., m + 13.), 14., true, INK, false, &title);
    c.text(
        (m, m + 29.),
        9.,
        false,
        MUTED,
        false,
        &format!(
            "{}   –   {}    ·    {} personne{}",
            pages::date_fr(first),
            pages::date_fr(last),
            s.meta.member_count,
            if s.meta.member_count > 1 { "s" } else { "" }
        ),
    );
    c.text((w - m - 89., m + 12.), 9., true, MUTED, true, &s.meta.state_label);
    if s.meta.provisional {
        c.text((w - m - 89., m + 28.), 8., true, "#8b4f11", true, "PROVISOIRE · DEMANDES EN ATTENTE");
    }
    let x0 = m + g.name_col;
    let table_width = g.name_col + g.day_col * page.days.len() as f64;
    let mut y = m + g.title_height;
    c.rect(m, y, table_width, g.day_header_height, INK);
    c.text((m + 7., y + g.day_header_height / 2. + 3.), 9., true, WHITE, false, "Collaborateurs");
    for (i, d) in page.days.iter().enumerate() {
        let x = x0 + i as f64 * g.day_col;
        let wd = calendar::iso_weekday(d).map_err(|_| Problem::internal())?;
        if wd >= 6 {
            c.rect(x, y, g.day_col, g.day_header_height, MUTED);
        }
        let label = ["Lu", "Ma", "Me", "Je", "Ve", "Sa", "Di"][wd as usize - 1];
        let mid = x + g.day_col / 2.;
        let day = &d[8..];
        match g.day_label {
            DayLabelMode::Full => {
                c.text((mid, y + 21.), 8., true, WHITE, true, &format!("{label} {day}"));
                for (f, l) in [(0.25, "M"), (0.75, "A")] {
                    c.text((x + f * g.day_col, y + 31.), 6.5, false, WHITE, true, l);
                }
            }
            DayLabelMode::Short => {
                c.text((mid, y + 20.), 7.5, true, WHITE, true, day);
                c.text((mid, y + 28.), 6.5, false, WHITE, true, label);
            }
            DayLabelMode::Compact if i == 0 || wd == 1 => c.text((x + 0.6, y + 20.), 6., true, WHITE, false, day),
            _ => {}
        }
        if plan.holidays.contains_key(d) {
            c.rect(x, y + g.day_header_height - 1.6, g.day_col, 1.6, HOLIDAY);
        }
    }
    let mut pos = x0;
    for run in split_days_by_month(&page.days) {
        let width = run.len() as f64 * g.day_col;
        c.rect(pos, y, width - 0.4, 12., ACCENT);
        let month = calendar::month_name(&run[0]);
        let label = if width >= 76. { format!("{month} {}", &run[0][..4]) } else { month.chars().take(3).collect() };
        if width >= 22. {
            c.text((pos + 3., y + 8.5), 7.5, true, WHITE, false, &label);
        }
        pos += width;
    }
    y += g.day_header_height;
    let members = s.groups.iter().flat_map(|group| group.members.iter()).collect::<Vec<_>>();
    for item in &page.items {
        match item {
            PageItem::Group { name, continued, .. } => {
                c.rect(m, y, table_width, g.group_header_height, "#e5e5fb");
                let label = if *continued { format!("{name} (suite)") } else { name.clone() };
                c.text(
                    (m + 6., y + g.group_header_height / 2. + 3.),
                    8.5,
                    true,
                    INK,
                    false,
                    &truncate_to_width(&label, table_width - 16., 9.),
                );
                y += g.group_header_height;
            }
            PageItem::Member { row } => {
                let member = members.get(*row).ok_or_else(Problem::internal)?;
                c.rect(m, y, table_width, g.row_height, LINE);
                c.rect(m, y + 0.25, g.name_col - 0.25, g.row_height - 0.5, WHITE);
                let label = if member.temporary_contract == Some(true) {
                    format!("T · {}", member.name)
                } else {
                    member.name.clone()
                };
                c.text(
                    (m + 5., y + g.row_height / 2. + 3.),
                    8.5,
                    false,
                    INK,
                    false,
                    &truncate_to_width(&label, g.name_col - 13., 9.),
                );
                for (i, d) in member.days.iter().skip(offset).take(page.days.len()).enumerate() {
                    let x = x0 + i as f64 * g.day_col;
                    let half = g.day_col * 0.5;
                    c.cell((x, y), half, g.row_height, &d.morning, &s.leave_types);
                    c.cell((x + half, y), half, g.row_height, &d.afternoon, &s.leave_types);
                }
                y += g.row_height;
            }
        }
    }
    let f = frame();
    y += f.legend_gap;
    for line in &plan.legend.lines {
        for item in line {
            let x = m + item.x;
            c.rect(x, y, f.legend_swatch, f.legend_swatch, swatch(&item.entry.swatch));
            c.text(
                (x + f.legend_swatch + 3., y + f.legend_font_size),
                f.legend_font_size,
                false,
                INK,
                false,
                &item.text,
            );
        }
        y += f.legend_line_height;
    }
    if let Some(holiday) = holiday_legend_text(&plan.holidays, &page.days, w - 2. * m) {
        c.text((m, y + f.legend_font_size), f.legend_font_size, false, MUTED, false, &holiday);
    }
    c.text((m, h - m - 1.), 8., false, MUTED, false, "Tempo · Calendrier des absences");
    c.text((w - m - 20., h - m - 1.), 8., true, INK, true, &format!("{} / {}", page.index + 1, page.total));
    c.0.push_str("</svg>");
    Ok(c.0)
}
fn raster(s: &VisualExportSnapshot, p: &ExportPlan, page: &ExportPage, scale: f64) -> Result<tiny_skia::Pixmap> {
    let xml = canvas(s, p, page)?;
    let fonts = fonts()?;
    let font = usvg::FontdbResolver::new(move || fonts);
    let resolvers = usvg::Resolvers { font: &font, ..Default::default() };
    let tree = usvg::Tree::from_str(&xml, &usvg::Options::default(), &resolvers).map_err(|_| Problem::internal())?;
    let mut pixels =
        tiny_skia::Pixmap::new((p.geometry.width * scale).ceil() as u32, (p.geometry.height * scale).ceil() as u32)
            .ok_or_else(Problem::internal)?;
    pixels.fill(tiny_skia::Color::WHITE);
    resvg::render(&tree, tiny_skia::Transform::from_scale(scale as f32, scale as f32), &mut pixels.as_mut());
    Ok(pixels)
}
pub(super) fn png(s: &VisualExportSnapshot, p: &ExportPlan, index: usize) -> Result<Vec<u8>> {
    let page = p.pages.get(index).ok_or_else(Problem::internal)?;
    let scale = p.png.as_ref().and_then(|v| v.scale).unwrap_or(1.5);
    raster(s, p, page, scale)?.encode_png().map_err(|_| Problem::internal())
}
pub(super) fn pdf(s: &VisualExportSnapshot, p: &ExportPlan) -> Result<Vec<u8>> {
    let mut writer = Pdf::new();
    let root = Ref::new(2);
    writer.catalog(Ref::new(1)).pages(root);
    let ids = (0..p.pages.len()).map(|i| Ref::new(3 + i as i32 * 3)).collect::<Vec<_>>();
    writer.pages(root).kids(ids.iter().copied()).count(ids.len() as i32);
    let (w, h) = (p.geometry.width as f32, p.geometry.height as f32);
    for (i, page) in p.pages.iter().enumerate() {
        let pixels = raster(s, p, page, PDF_RENDER_SCALE)?;
        let mut deflate = ZlibEncoder::new(Vec::new(), Compression::fast());
        let mut line = Vec::with_capacity(pixels.width() as usize * 3);
        for row in pixels.data().chunks_exact(4 * pixels.width() as usize) {
            line.clear();
            for rgba in row.chunks_exact(4) {
                line.extend_from_slice(&rgba[..3]);
            }
            deflate.write_all(&line).map_err(|_| Problem::internal())?;
        }
        let bytes = deflate.finish().map_err(|_| Problem::internal())?;
        let image = Ref::new(4 + i as i32 * 3);
        let contents = Ref::new(5 + i as i32 * 3);
        let name = Name(b"page");
        let mut pic = writer.image_xobject(image, &bytes);
        pic.filter(Filter::FlateDecode);
        pic.width(pixels.width() as i32);
        pic.height(pixels.height() as i32);
        pic.color_space().device_rgb();
        pic.bits_per_component(8);
        pic.finish();
        let mut sheet = writer.page(ids[i]);
        sheet.media_box(Rect::new(0., 0., w, h));
        sheet.parent(root);
        sheet.contents(contents);
        sheet.resources().x_objects().pair(name, image);
        sheet.finish();
        let mut stream = Content::new();
        stream.transform([w, 0., 0., h, 0., 0.]);
        stream.x_object(name);
        writer.stream(contents, &stream.finish());
    }
    Ok(writer.finish())
}

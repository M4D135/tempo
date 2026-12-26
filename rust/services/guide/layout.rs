use super::*;
const INK: u32 = 0x162443;
const TEXT: u32 = 0x263951;
const VIOLET: u32 = 0x5048bb;
const PALE: u32 = 0xf1f1fc;
const MUTED: u32 = 0x52647b;
const LINE: u32 = 0xdde4ee;
const GREEN: u32 = 0x06675f;
const MINT: u32 = 0xe8f6f2;
const WHITE: u32 = 0xffffff;

fn rgb(c: u32) -> [f32; 3] {
    [(c >> 16) as f32 / 255., ((c >> 8) & 255) as f32 / 255., (c & 255) as f32 / 255.]
}
struct Run {
    font: usize,
    x: f32,
    y: f32,
    text: String,
}
struct Paragraph {
    size: f32,
    h: f32,
    runs: Vec<Run>,
}
impl Canvas<'_, '_> {
    fn fill(&mut self, c: u32) {
        let [r, g, b] = rgb(c);
        self.c.set_fill_rgb(r, g, b);
    }
    fn rect(&mut self, x: f32, y: f32, w: f32, h: f32, color: u32) {
        self.fill(color);
        self.c.rect(x, HEIGHT - y - h, w, h).fill_nonzero();
    }
    fn line(&mut self, a: (f32, f32), b: (f32, f32), color: u32, width: f32) {
        let [r, g, blue] = rgb(color);
        self.c
            .set_line_width(width)
            .set_stroke_rgb(r, g, blue)
            .move_to(a.0, HEIGHT - a.1)
            .line_to(b.0, HEIGHT - b.1)
            .stroke();
    }
    fn draw(&mut self, x: f32, y: f32, s: &str, f: usize, size: f32, color: u32) -> Result<()> {
        if x + self.fonts[f].width(s, size)? > RIGHT + 1.5 {
            return Err("Débordement sur la droite du guide.");
        }
        self.fill(color);
        let font = &mut self.fonts[f];
        let bytes = font.encode(s)?;
        self.c.begin_text().set_font(font.key, size).next_line(x, HEIGHT - y).show(Str(&bytes)).end_text();
        Ok(())
    }
    fn right(&mut self, x: f32, y: f32, s: &str, f: usize, size: f32, color: u32) -> Result<()> {
        self.draw(x - self.fonts[f].width(s, size)?, y, s, f, size, color)
    }
    fn center(&mut self, x: f32, y: f32, s: &str, f: usize, size: f32, color: u32) -> Result<()> {
        self.draw(x - self.fonts[f].width(s, size)? / 2., y, s, f, size, color)
    }
    fn wrap(&self, text: &str, width: f32, size: f32, lead: f32, font: usize) -> Result<Paragraph> {
        let mut runs = Vec::<Run>::new();
        let (mut x, mut y, mut bold) = (0., 0., false);
        for word in text.split_whitespace() {
            if word.contains("<b>") {
                bold = true;
            }
            let word = word.replace("<b>", "");
            let f = if bold { BOLD } else { font };
            if word.contains("</b>") {
                bold = false;
            }
            let word = word.replace("</b>", "");
            let w = self.fonts[f].width(&word, size)?;
            if w > width + 0.5 {
                return Err("Mot plus large que la colonne du guide.");
            }
            let space = self.fonts[f].width(" ", size)?;
            if x > 0. && x + space + w > width {
                x = 0.;
                y += lead;
            }
            if x > 0. {
                x += space;
            }
            if let Some(run) = runs.last_mut()
                && run.y == y
                && run.font == f
            {
                run.text.push(' ');
                run.text.push_str(&word);
            } else {
                runs.push(Run { font: f, x, y, text: word });
            }
            x += w;
        }
        Ok(Paragraph { size, h: y + lead, runs })
    }
    fn paint(&mut self, p: &Paragraph, x: f32, y: f32, color: u32) -> Result<()> {
        for r in &p.runs {
            self.draw(x + r.x, y + r.y + p.size, &r.text, r.font, p.size, color)?;
        }
        Ok(())
    }
    fn paragraph(&mut self, s: &str, size: f32, gap: f32, color: u32) -> Result<()> {
        let p = self.wrap(s, W - 1., size, size * 1.36, BODY)?;
        self.paint(&p, LEFT, self.y, color)?;
        self.y += p.h + gap;
        Ok(())
    }
    fn table(&mut self, cols: &[f32], rows: &[Vec<String>], s: f32, pad: f32) -> Result<()> {
        if (cols.iter().sum::<f32>() - 1.).abs() > 0.002 {
            return Err(BAD);
        }
        for (i, row) in rows.iter().enumerate() {
            if row.len() != cols.len() {
                return Err(BAD);
            }
            let mut cells = vec![];
            let mut h = 0_f32;
            for (j, (t, w)) in row.iter().zip(cols).enumerate() {
                let size = if i == 0 { s - 0.35 } else { s };
                let p = self.wrap(t, W * w - 16., size, size * 1.32, if i == 0 || j == 0 { BOLD } else { BODY })?;
                h = h.max(p.h);
                cells.push(p);
            }
            h += 2. * pad;
            self.rect(
                LEFT,
                self.y,
                W,
                h,
                if i == 0 {
                    INK
                } else if i % 2 == 1 {
                    0xf3f6fa
                } else {
                    WHITE
                },
            );
            let mut x = LEFT;
            for (j, (p, w)) in cells.iter().zip(cols).enumerate() {
                self.paint(
                    p,
                    x + 8.,
                    self.y + (h - p.h) / 2.,
                    if i == 0 {
                        WHITE
                    } else if j == 0 {
                        INK
                    } else {
                        TEXT
                    },
                )?;
                x += W * w;
            }
            self.y += h;
        }
        self.line((LEFT, self.y), (RIGHT, self.y), LINE, 0.65);
        self.y += 9.;
        Ok(())
    }
    fn diagram(&mut self) -> Result<()> {
        let y = self.y + 3.;
        for (x, w, t, s, web) in [
            (0., 102., "Navigateur", "Utilisateur", false),
            (126., 105., "Frontal", "HTTPS 443", false),
            (255., 113., "Tempo web", "HTTP privé 3000", true),
            (392., W - 392., "PostgreSQL", "TCP privé 5432", false),
        ] {
            let mid = LEFT + x + w / 2.;
            self.rect(LEFT + x, y, w, 54., if web { VIOLET } else { PALE });
            self.center(mid, y + 22., t, BOLD, 11., if web { WHITE } else { INK })?;
            self.center(mid, y + 39., s, BODY, 9.1, if web { WHITE } else { MUTED })?;
        }
        for dx in [102., 231., 368.] {
            let (x, v) = (LEFT + dx + 21., y + 27.);
            for start in [(x - 18., v), (x - 4., v - 3.), (x - 4., v + 3.)] {
                self.line(start, (x, v), VIOLET, 1.2)
            }
        }
        for (dx, w, t, s, bg, fg) in [
            (245., 133., "Volume persistant", "/app/uploads", MINT, GREEN),
            (392., W - 392., "Tâches et migration", "Accès privés", PALE, INK),
        ] {
            let x = LEFT + dx + w / 2.;
            self.line((x, y + 54.), (x, y + 70.), VIOLET, 1.15);
            self.rect(LEFT + dx, y + 70., w, 35., bg);
            self.center(x, y + 84., t, BOLD, 9.2, fg)?;
            self.center(x, y + 97., s, BODY, 9.25, fg)?;
        }
        self.draw(LEFT, y + 81., "Une seule entrée publique", BOLD, 10., INK)?;
        self.draw(LEFT, y + 97., "Les traitements accèdent directement à la base.", BODY, 9.35, MUTED)?;
        self.y = y + 120.;
        Ok(())
    }
    fn block(&mut self, b: &Block) -> Result<()> {
        let y = self.y;
        match b {
            Block::H2 { title } => {
                self.draw(LEFT, y + 16., title, DISPLAY, 14.2, INK)?;
                self.y += 24.;
            }
            Block::Text { text, size } => self.paragraph(text, size.unwrap_or(10.6), 6., TEXT)?,
            Block::Code { text } => {
                let mut size = 9.4_f32;
                for line in text.trim().lines() {
                    size = size.min((W - 24.) / self.fonts[MONO].width(line, 1.)?);
                }
                if size < 7.8 {
                    return Err("Commande trop longue pour le guide.");
                }
                let h = 16. + text.trim().lines().count() as f32 * 13.2;
                self.rect(LEFT, y, W, h, 0x172b46);
                for (i, line) in text.trim().lines().enumerate() {
                    self.draw(LEFT + 11., y + 17. + i as f32 * 13.2, line, MONO, size, 0xf5f9ff)?;
                }
                self.y += h + 7.;
            }
            Block::Point { n, title, text } => {
                self.rect(LEFT, y + 3., 22., 22., PALE);
                self.center(LEFT + 11., y + 18., &n.to_string(), BOLD, 10.3, VIOLET)?;
                self.draw(LEFT + 32., y + 15., title, BOLD, 11., INK)?;
                let p = self.wrap(text, W - 33., 10.35, 14.08, BODY)?;
                self.paint(&p, LEFT + 32., y + 21., TEXT)?;
                self.y += p.h + 29.;
            }
            Block::Notice { title, text, ok } => {
                let p = self.wrap(text, W - 29., 10.15, 14.4, BODY)?;
                let fg = if *ok { GREEN } else { VIOLET };
                self.rect(LEFT, y, W, 34. + p.h, if *ok { MINT } else { PALE });
                self.rect(LEFT, y + 5., 3.2, 24. + p.h, fg);
                self.draw(LEFT + 13., y + 16.7, title, BOLD, 10.4, fg)?;
                self.paint(&p, LEFT + 13., y + 23., TEXT)?;
                self.y += p.h + 43.;
            }
            Block::Table { cols, rows, s, pad } => self.table(cols, rows, s.unwrap_or(9.85), pad.unwrap_or(6.))?,
            Block::Link { text, url } => {
                self.draw(LEFT, y + 9., text, BOLD, 9., VIOLET)?;
                self.links.push((
                    Rect::new(LEFT, HEIGHT - y - 11., LEFT + self.fonts[BOLD].width(text, 9.)?, HEIGHT - y + 1.),
                    Link::Url(url.clone()),
                ));
                self.y += 15.;
            }
            Block::Toc => {
                for (x, dy, num, t, page) in [
                    (0., 0., "02–03", "Prérequis et accès", 2),
                    (265., 0., "04", "Kubernetes", 4),
                    (0., 25., "05", "Docker Compose", 5),
                    (265., 25., "06–09", "Recette et exploitation", 6),
                ] {
                    self.draw(LEFT + x, y + dy + 12., num, BOLD, 10.1, VIOLET)?;
                    self.draw(LEFT + x + 47., y + dy + 12., t, BOLD, 10.3, INK)?;
                    self.links.push((
                        Rect::new(LEFT + x, HEIGHT - y - dy - 16., LEFT + x + 228., HEIGHT - y - dy + 1.),
                        Link::Page(page),
                    ));
                }
                self.y += 62.;
            }
            Block::Diagram => self.diagram()?,
        }
        Ok(())
    }
    pub(super) fn render(&mut self, num: usize, page: &Page) -> Result<()> {
        self.rect(LEFT, 25., 23., 23., VIOLET);
        self.rect(LEFT + 5., 31., 13., 13., WHITE);
        self.line((LEFT + 8., 37.), (LEFT + 11., 40.), VIOLET, 1.6);
        self.line((LEFT + 11., 40.), (LEFT + 15., 35.), VIOLET, 1.6);
        self.rect(LEFT + 18., 23., 6., 6., 0xf4a424);
        self.draw(LEFT + 32., 43., "Tempo", DISPLAY, 18., INK)?;
        self.right(RIGHT, 42., &format!("EXPLOITATION     /     {}", page.section), BOLD, 9., MUTED)?;
        self.line((LEFT, 61.), (RIGHT, 61.), LINE, 0.65);
        self.draw(LEFT, 100., &page.title, DISPLAY, 25.5, INK)?;
        self.paragraph(&page.lead, 11.45, 12., MUTED)?;
        for (i, b) in page.blocks.iter().enumerate() {
            self.block(b).inspect_err(|_| eprintln!("Page {num} · bloc {}", i + 1))?;
        }
        if self.y > 781. {
            eprintln!("Page {num} · fin à {:.1} points", self.y);
            return Err("Marge basse du guide insuffisante.");
        }
        self.line((LEFT, 789.), (RIGHT, 789.), LINE, 0.65);
        self.draw(LEFT, 808., "TEMPO    /    SERVICES     •     DÉCEMBRE 2026", BOLD, 8.25, MUTED)?;
        self.right(RIGHT - 49., 808., "LINUX AMD64", BOLD, 8.25, MUTED)?;
        self.right(RIGHT, 809., &format!("{num:02} / 10"), BOLD, 9.15, VIOLET)
    }
}

//! Guide A4, contenu éditable, texte Unicode sélectionnable et signets.
use super::*;
use pdf_writer::{
    Content, Finish, Name, Pdf, Rect, Ref, Str, TextStr,
    types::{ActionType, AnnotationType},
};
use serde::Deserialize;
use std::{fs, path::Path};
mod fonts;
mod layout;
use fonts::*;
const DOC: &str = include_str!("../../docs/deployment/services/guide.json");
const BAD: &str = "Structure du guide incorrecte.";
const WIDTH: f32 = 595.28;
const HEIGHT: f32 = 841.89;
const LEFT: f32 = 42.;
const RIGHT: f32 = WIDTH - LEFT;
const W: f32 = RIGHT - LEFT;

#[derive(Deserialize)]
struct Page {
    title: String,
    section: String,
    lead: String,
    blocks: Vec<Block>,
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Block {
    Diagram,
    Toc,
    H2 {
        title: String,
    },
    Text {
        text: String,
        size: Option<f32>,
    },
    Notice {
        title: String,
        text: String,
        #[serde(default)]
        ok: bool,
    },
    Code {
        text: String,
    },
    Point {
        n: u32,
        title: String,
        text: String,
    },
    Table {
        cols: Vec<f32>,
        rows: Vec<Vec<String>>,
        s: Option<f32>,
        pad: Option<f32>,
    },
    Link {
        text: String,
        url: String,
    },
}
enum Link {
    Page(usize),
    Url(String),
}
struct Canvas<'a, 'b> {
    c: Content,
    fonts: &'a mut [Font<'b>],
    y: f32,
    links: Vec<(Rect, Link)>,
}
fn guide(dir: &Path) -> Result<Vec<u8>> {
    let pages: Vec<Page> = serde_json::from_str(DOC).map_err(|_| BAD)?;
    if pages.len() != 10 {
        return Err(BAD);
    }
    let mut ids = Ref::new(1);
    let (catalog, tree, outline) = (ids.bump(), ids.bump(), ids.bump());
    let pages_id = pages.iter().map(|_| ids.bump()).collect::<Vec<_>>();
    let bookmarks = pages.iter().map(|_| ids.bump()).collect::<Vec<_>>();
    let mut pdf = Pdf::new();
    pdf.document_info(ids.bump())
        .title(TextStr("Tempo | Déploiement et exploitation par services"))
        .author(TextStr("Tempo"))
        .subject(TextStr("Guide de déploiement pour Kubernetes, Docker Compose et Proxmox VE"));
    pdf.catalog(catalog).pages(tree).outlines(outline);
    pdf.pages(tree).kids(pages_id.iter().copied()).count(pages.len() as i32);
    pdf.outline(outline).first(bookmarks[0]).last(bookmarks[pages.len() - 1]).count(pages.len() as i32);
    let files = NAMES
        .iter()
        .map(|n| fs::read(dir.join(format!("{n}.ttf"))).map_err(|_| "Fichier TTF du guide absent."))
        .collect::<Result<Vec<_>>>()?;
    let mut fonts = files.iter().enumerate().map(|(i, f)| Font::new(f, ids.bump(), i)).collect::<Result<Vec<_>>>()?;
    for (i, p) in pages.iter().enumerate() {
        let mut canvas = Canvas { c: Content::new(), fonts: &mut fonts, y: 112., links: vec![] };
        canvas.render(i + 1, p)?;
        let content = ids.bump();
        pdf.stream(content, &canvas.c.finish());
        let mut annotations = vec![];
        for (area, target) in canvas.links {
            let id = ids.bump();
            annotations.push(id);
            let mut a = pdf.annotation(id);
            a.subtype(AnnotationType::Link).rect(area).border(0., 0., 0., None);
            match target {
                Link::Url(url) => {
                    if !url.starts_with("https://") {
                        return Err(BAD);
                    }
                    a.action().action_type(ActionType::Uri).uri(Str(url.as_bytes()));
                }
                Link::Page(n) => a.action().action_type(ActionType::GoTo).destination().page(pages_id[n - 1]).fit(),
            }
        }
        let mut page = pdf.page(pages_id[i]);
        page.parent(tree).media_box(Rect::new(0., 0., WIDTH, HEIGHT)).contents(content).annotations(annotations);
        {
            let mut resources = page.resources();
            let mut map = resources.fonts();
            for f in &fonts {
                map.pair(f.key, f.id);
            }
        }
        page.finish();
        let mut mark = pdf.outline_item(bookmarks[i]);
        mark.parent(outline).title(TextStr(&p.title));
        if i > 0 {
            mark.prev(bookmarks[i - 1]);
        }
        if i + 1 < pages.len() {
            mark.next(bookmarks[i + 1]);
        }
        mark.dest().page(pages_id[i]).fit();
    }
    for f in &fonts {
        f.embed(&mut pdf, &mut ids)?
    }
    Ok(pdf.finish())
}
pub(super) fn write(args: &[String]) -> Result<()> {
    let opts = site::pairs(args, &["--polices", "--sortie"])?;
    let dir = Path::new(opts.get("--polices").copied().unwrap_or("/System/Library/Fonts/Supplemental"));
    let dest =
        Path::new(opts.get("--sortie").copied().unwrap_or("docs/deployment/services/Tempo-guide-administration.pdf"));
    let bytes = guide(dir)?;
    let err = "Écriture du PDF impossible.";
    if dest.is_symlink() || dest.extension().is_none_or(|f| f != "pdf") {
        return Err(err);
    }
    let tmp = dest.with_file_name(format!(".guide-{}.tmp", uuid::Uuid::new_v4().simple()));
    use std::io::Write;
    let mut f = fs::File::create_new(&tmp).map_err(|_| err)?;
    if f.write_all(&bytes).and_then(|_| f.sync_all()).and_then(|_| fs::rename(&tmp, dest)).is_err() {
        let _ = fs::remove_file(tmp);
        return Err(err);
    }
    println!("{} · 10 pages", dest.display());
    Ok(())
}
#[cfg(test)]
mod tests {
    #[test]
    fn ten_sections_complete_and_free_of_old_commands() {
        let pages: Vec<super::Page> = serde_json::from_str(super::DOC).unwrap();
        assert_eq!(pages.len(), 10);
        assert!(super::DOC.contains("neuf CronJobs actifs") && super::DOC.contains("tempo-recharge suspendu"));
        assert!(super::DOC.contains("TEMPO_SCHEDULER_RECHARGE_ENABLED vaut 0"));
        assert!(pages.iter().all(|p| !p.title.is_empty() && p.blocks.len() >= 7));
        assert!(![".py", "python3", "NEXT_SERVER_ACTIONS", "site/outils"].into_iter().any(|k| super::DOC.contains(k)));
    }
}

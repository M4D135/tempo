//! Centre de documentation réservé aux personnes ayant accès à l'administration.
use super::*;
use axum::extract::{Path, Query};
use maud::{Markup, html};
use regex::Regex;
use serde::Deserialize;
use std::sync::LazyLock;

const INDEX: &str = include_str!("../../docs/centre/sommaire.json");
fn source(slug: &str) -> Option<&'static str> {
    macro_rules! lookup{($($id:literal),*)=>{match slug{$($id=>Some(include_str!(concat!("../../docs/centre/",$id,".json")))),*,_=>None}}}
    lookup!(
        "readme",
        "guide-utilisateurs",
        "guide-administration",
        "guide-developpement",
        "architecture",
        "business-rules",
        "security",
        "maintenance",
        "deployment"
    )
}
fn image(name: &str) -> Option<&'static [u8]> {
    macro_rules! lookup{($($file:literal),*)=>{match name{$($file=>Some(&include_bytes!(concat!("../../public/screenshots/",$file))[..])),*,_=>None}}}
    lookup!(
        "documentation-accueil.png",
        "documentation-calendrier-annee-equipe.png",
        "documentation-calendrier-mois.png",
        "documentation-pilotage.png"
    )
}

#[derive(Deserialize)]
struct Entry {
    slug: String,
    label: String,
    summary: String,
}
#[derive(Deserialize)]
struct Doc {
    #[serde(flatten)]
    info: Entry,
    audience: String,
    sections: Vec<Section>,
}
#[derive(Deserialize)]
struct Section {
    id: String,
    title: String,
    blocks: Vec<Block>,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Block {
    P {
        text: String,
    },
    List {
        #[serde(default)]
        ordered: bool,
        items: Vec<String>,
    },
    Table {
        headers: Vec<String>,
        rows: Vec<Vec<String>>,
    },
    Code {
        code: String,
        lang: Option<String>,
    },
    Image {
        alt: String,
        src: String,
        caption: Option<String>,
    },
    Callout {
        tone: String,
        title: Option<String>,
        text: String,
    },
}

pub(super) fn inline(s: &str) -> Markup {
    static INLINE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?://[^)\s]+)\)").expect("motif constant")
    });
    let mut out = String::new();
    let mut offset = 0;
    for m in INLINE.captures_iter(s) {
        let Some(span) = m.get(0) else { continue };
        out.push_str(
            &html! {
                (&s[offset..span.start()])
                @if let Some(code)=m.get(1){code{(code.as_str())}}
                @else if let Some(bold)=m.get(2){strong{(bold.as_str())}}
                @else{a href=(&m[4]) rel="noopener noreferrer" target="_blank"{(&m[3])}}
            }
            .into_string(),
        );
        offset = span.end();
    }
    out.push_str(&html! {(&s[offset..])}.into_string());
    maud::PreEscaped(out)
}
fn block(b: &Block) -> Markup {
    match b {
        Block::P { text } => html! {p{(inline(text))}},
        Block::List { ordered, items } => {
            let lines = html! {@for i in items{li{(inline(i))}}};
            html! {@if *ordered{ol{(lines)}}@else{ul{(lines)}}}
        }
        Block::Table { headers, rows } => html! {div.scroll{table{
            thead{tr{@for h in headers{th scope="col"{(inline(h))}}}}
            tbody{@for row in rows{tr{@for cell in row{td{(inline(cell))}}}}}
        }}},
        Block::Code { code, lang } => html! {pre{code data-lang=[lang.as_deref()]{(code)}}},
        Block::Image { src, alt, caption } => html! {
            @if src.strip_prefix("/screenshots/").and_then(image).is_some(){
                figure{img loading="lazy" src=(src) alt=(alt); @if let Some(c)=caption{figcaption{(inline(c))}}}
            }
        },
        Block::Callout { tone, title, text } => {
            html! {aside class=(tone){@if let Some(t)=title{strong{(inline(t))}}p{(inline(text))}}}
        }
    }
}

async fn check(c: &Config, u: &User) -> Result<()> {
    if !admin::allowed(&acl::permissions(c, u).await?) {
        return Err(Problem::denied("Accès refusé — permission insuffisante."));
    }
    Ok(())
}
fn missing() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({"error":"Document not found"}))).into_response()
}
fn json_file(data: &'static str) -> Response {
    ([(header::CONTENT_TYPE, "application/json")], data).into_response()
}

pub(super) async fn index(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    check(&app.config, &User::require(u)?).await?;
    Ok(json_file(INDEX))
}
pub(super) async fn api(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(slug): Path<String>,
) -> Result<Response> {
    check(&app.config, &User::require(u)?).await?;
    Ok(source(&slug).map_or_else(missing, json_file))
}
pub(super) async fn screenshot(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(file): Path<String>,
) -> Result<Response> {
    if app.config.public_landing
        && let Some(data) = landing::image(&file)
    {
        return Ok(([(header::CONTENT_TYPE, "image/jpeg")], data).into_response());
    }
    check(&app.config, &User::require(u)?).await?;
    Ok(match image(&file) {
        Some(bytes) => ([(header::CONTENT_TYPE, "image/png")], bytes).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    })
}

#[derive(Deserialize)]
pub(super) struct Selection {
    doc: Option<String>,
}
pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Selection>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    check(&app.config, &u).await?;
    let slug = q.doc.as_deref().unwrap_or("readme");
    let Some(data) = source(slug) else { return Ok(missing()) };
    let entries: Vec<Entry> = serde_json::from_str(INDEX).map_err(|_| Problem::internal())?;
    let doc: Doc = serde_json::from_str(data).map_err(|_| Problem::internal())?;
    Ok(pages::layout(
        "Documentation",
        html! {
            (crate::web::pages::back_to_admin())
            h1{"Documentation"}
            div.docs-tools{
                p title=(&doc.audience){(&doc.info.label)}
                button.secondary id="print-page" type="button" aria-label="Imprimer le document" hidden{
                    (icons::icon("Printer")) span{"Imprimer le document"}
                }
            }
            form.docs-picker action="/admin/documentation" method="get" hidden{
                select name="doc" id="guide-select" aria-label="Document"{
                    @for entry in &entries{
                        option value=(&entry.slug) selected[entry.slug==doc.info.slug]{(&entry.label)}
                    }
                }
            }
            div.docs{
                aside{
                    h2{"Documents"}
                    @for entry in &entries{
                        a href=(format!("/admin/documentation?doc={}",entry.slug)) aria-current=[(entry.slug==doc.info.slug).then_some("page")] title=(entry.summary){
                            (icons::icon("BookOpen"))(&entry.label)
                        }
                    }
                    h2{"Dans ce document"}
                    ol{@for (i,s) in doc.sections.iter().enumerate(){
                        li{a href=(format!("#{}",s.id)){span aria-hidden="true"{(i+1)"."}" "(s.title)}}
                    }}
                }
                div.doc-body aria-label=(&doc.info.label) role="region"{
                    @for (i,s) in doc.sections.iter().enumerate(){
                        section id=(s.id){
                            h2{span aria-hidden="true"{(i+1)"."}(&s.title)}
                            @for b in &s.blocks{(block(b))}
                        }
                    }
                }
            }
        },
        true,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn all_sections_and_screenshots() {
        let entries: Vec<Entry> = serde_json::from_str(INDEX).unwrap();
        assert_eq!(entries.len(), 9);
        let mut sections = 0;
        for entry in entries {
            let doc: Doc = serde_json::from_str(source(&entry.slug).unwrap()).unwrap();
            assert_eq!(doc.info.slug, entry.slug);
            assert_eq!(doc.info.label, entry.label);
            assert_eq!(doc.info.summary, entry.summary);
            let mut ids = std::collections::BTreeSet::new();
            for s in doc.sections {
                assert!(!s.id.is_empty() && ids.insert(s.id.clone()));
                assert!(!s.blocks.is_empty());
                sections += 1;
                for b in s.blocks {
                    assert!(!block(&b).into_string().is_empty());
                }
            }
        }
        assert_eq!(sections, 103);
        assert!(source("../maintenance").is_none());
        assert!(image("../documentation-pilotage.png").is_none());
    }
    #[test]
    fn literal_code_and_external_links() {
        let out = inline("**a** `<script>` [ok](https://example.invalid) [non](javascript:alert(1))").into_string();
        assert!(out.contains("<strong>a</strong>"));
        assert!(!out.contains("<script>"));
        assert!(out.contains("href=\"https://example.invalid\""));
        assert!(!out.contains("href=\"javascript:"));
    }
}

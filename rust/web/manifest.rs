use super::*;
use resvg::{tiny_skia, usvg};
use std::sync::LazyLock;
const LOGO: &str = include_str!("../../public/icon.svg");
const DARK: &str = "#0e0f14";
pub(super) async fn manifest() -> Response {
    let icons=[("192",192,"any"),("512",512,"any"),("maskable",512,"maskable")].map(|(id,size,purpose)|
        json!({"src":format!("/icon/{id}"),"sizes":format!("{size}x{size}"),"type":"image/png","purpose":purpose}));
    let data = json!({"name":"Tempo","short_name":"Tempo","id":"/","scope":"/","lang":"fr","dir":"ltr",
        "start_url":"/accueil","display":"standalone","theme_color":DARK,"background_color":DARK,
        "description":"Planning, pointage et continuité d’équipe. Horaires de bureau, cycles, congés et relève avec des fonctions configurables.",
        "icons":icons});
    ([(header::CONTENT_TYPE, "application/manifest+json")], data.to_string()).into_response()
}
fn render(size: u32, scale: f32) -> tiny_skia::Pixmap {
    let mut image = tiny_skia::Pixmap::new(size, size).unwrap();
    let mut svg = LOGO.to_string();
    if scale < 1. {
        let inset = 24. * (1. - scale);
        svg=svg.replace("</defs>",&format!(r#"</defs><rect width="48" height="48" fill="url(#g)"/><g transform="translate({inset} {inset}) scale({scale})">"#))
            .replace("</svg>","</g></svg>");
    }
    let tree =
        usvg::Tree::from_str(&svg, &usvg::Options::default(), &usvg::Resolvers::default()).expect("Icône intégrée");
    let ratio = size as f32 / tree.size().width();
    resvg::render(&tree, tiny_skia::Transform::from_scale(ratio, ratio), &mut image.as_mut());
    image
}
fn response(name: &str) -> Response {
    macro_rules! icon {
        ($size:expr,$scale:expr) => {{
            static BYTES: LazyLock<Vec<u8>> = LazyLock::new(|| render($size, $scale).encode_png().unwrap());
            ([(header::CONTENT_TYPE, "image/png")], BYTES.as_slice()).into_response()
        }};
    }
    match name {
        "192" => icon!(192, 1.),
        "512" => icon!(512, 1.),
        "maskable" => icon!(512, 0.72),
        "apple" => icon!(180, 0.86),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}
pub(super) async fn apple() -> Response {
    response("apple")
}
pub(super) async fn icon(axum::extract::Path(id): axum::extract::Path<String>) -> Response {
    if id == "apple" {
        return StatusCode::NOT_FOUND.into_response();
    }
    response(&id)
}
#[test]
fn artwork_is_transparent_only_for_standard_icons() {
    for (size, scale) in [(192, 1.), (512, 1.), (512, 0.72), (180, 0.86)] {
        let image = render(size, scale);
        let png = image.encode_png().unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(png[16..20], size.to_be_bytes());
        assert_eq!(png[20..24], size.to_be_bytes());
        assert_eq!(image.pixel(0, 0).unwrap().alpha(), if scale < 1. { 255 } else { 0 });
        assert_eq!(image.pixel(size / 2, size / 2).unwrap().alpha(), 255);
    }
    assert_eq!(response("unknown").status(), StatusCode::NOT_FOUND);
}

use super::*;
use axum::{Form, response::Redirect};
use maud::{Markup, html};
const COLORS: &[(&str, &str)] = &[
    ("tempo", "Tempo"),
    ("ocean", "Océan"),
    ("foret", "Forêt"),
    ("couchant", "Couchant"),
    ("lavande", "Lavande"),
    ("sable", "Sable"),
    ("menthe", "Menthe"),
    ("grenat", "Grenat"),
    ("ardoise", "Ardoise"),
    ("aube", "Aube"),
    ("minuit", "Minuit"),
    ("automne", "Automne"),
    ("bordeaux", "Bordeaux"),
    ("emeraude", "Émeraude"),
    ("or", "Or"),
    ("corail", "Corail"),
    ("indigo", "Indigo"),
    ("turquoise", "Turquoise"),
    ("rose", "Rose"),
    ("ambre", "Ambre"),
    ("caramel", "Caramel"),
    ("glace", "Glace"),
    ("safran", "Safran"),
    ("sapin", "Sapin"),
    ("cerise", "Cerise"),
    ("perle", "Perle"),
    ("cuivre", "Cuivre"),
    ("violet", "Violet"),
    ("pistache", "Pistache"),
    ("lagon", "Lagon"),
    ("brique", "Brique"),
    ("vanille", "Vanille"),
    ("graphite", "Graphite"),
    ("citron", "Citron"),
    ("myrte", "Myrte"),
];
const FONTS: &[(&str, &str)] = &[
    ("geiste", "Tempo"),
    ("ronde", "Ronde"),
    ("serif", "Classique"),
    ("mono", "Mono"),
    ("sora", "Sora"),
    ("grotesque", "Grotesque"),
    ("lora", "Lora"),
    ("jetbrains", "JetBrains"),
];
pub(super) async fn font(axum::extract::Path(file): axum::extract::Path<String>) -> Response {
    macro_rules! fonts{($($name:literal),*)=>{match file.as_str(){$(
       concat!($name,".woff2") => ([(header::CONTENT_TYPE,"font/woff2")],&include_bytes!(concat!("../../public/fonts/",$name,".woff2"))[..]).into_response(),
       concat!($name,".txt") => include_str!(concat!("../../public/fonts/",$name,".txt")).into_response(),
    )* _=>StatusCode::NOT_FOUND.into_response()}}}
    fonts!("geist", "nunito", "source-serif-4", "geist-mono", "sora", "space-grotesk", "lora", "jetbrains-mono", "doto")
}
#[derive(Clone, Copy)]
pub(super) struct Style {
    pub color: &'static str,
    pub font: &'static str,
}
fn saved(h: &HeaderMap, key: &str, list: &'static [(&'static str, &'static str)]) -> &'static str {
    let value = calendarpage::pref(h, key);
    list.iter().find(|p| Some(p.0) == value.as_deref()).unwrap_or(&list[0]).0
}
impl Style {
    pub(super) fn font_file(self) -> &'static str {
        match self.font {
            "ronde" => "nunito",
            "serif" => "source-serif-4",
            "mono" => "geist-mono",
            "grotesque" => "space-grotesk",
            "jetbrains" => "jetbrains-mono",
            "sora" | "lora" => self.font,
            _ => "geist",
        }
    }

    pub(super) fn from(h: &HeaderMap) -> Self {
        Self { color: saved(h, "theme", COLORS), font: saved(h, "police", FONTS) }
    }
}
tokio::task_local! {pub(super) static STYLE:Style;}
pub(super) fn current() -> Style {
    STYLE.try_with(|v| *v).unwrap_or(Style { color: "tempo", font: "geiste" })
}
fn font_description(key: &str) -> &'static str {
    match key {
        "geiste" => "Géométrique, équilibrée (défaut)",
        "ronde" => "Douce et chaleureuse",
        "serif" => "Avec empattements, élégante",
        "mono" => "Chasse fixe, esprit terminal",
        "sora" => "Moderne, légèrement condensée",
        "grotesque" => "Sans-serif technique, caractère affirmé",
        "lora" => "Serif contemporaine, lisible",
        "jetbrains" => "Mono lisible, pensée pour l’interface",
        _ => "",
    }
}

pub(super) fn picker() -> Markup {
    let style = current();
    html! {
        section id="apparence"{
            div.profile-heading{(super::icons::icon("SwatchBook"))
                div{h2{"Thème et police"}p{"Votre interface, à votre goût — claire ou sombre au même endroit."}}}
            @for (id,title,items,selected) in [("theme","Couleurs",COLORS,style.color),("police","Police",FONTS,style.font)]{
                h3{(title)}
                @if id=="theme"{p{(COLORS.len())" ambiances, chacune en clair et en sombre — le bouton lune/soleil de la barre supérieure bascule entre les deux (sombre par défaut)."}}
                @else{p{"La police s’applique à toute l’interface. Le bandeau LED conserve sa police d’affichage."}}
                form.palettes method="post" action="/profil/apparence"{
                    @if id=="theme"{input type="hidden" name="police" value=(style.font);}
                    @else{input type="hidden" name="theme" value=(style.color);}
                    @for (key,label) in items{
                        button.secondary name=(id) value=(key) aria-pressed=(*key==selected){
                            @if id=="theme"{
                                span.theme-label{span.swatch data-theme=(key) aria-hidden="true"{i{}i{}}span{(label)}}
                                span.swatch.theme-bars data-theme=(key) aria-hidden="true"{i{}i{}i{}}
                                @if *key==selected{small{"Actif"}}
                            }@else{
                                span.swatch data-font=(key) aria-hidden="true"{"Aa"}
                                span{(label)}
                                span.font-description{(font_description(key))}
                            }
                        }
                    }
                }
            }
            p.preference-note{"Vos choix sont mémorisés sur ce navigateur. Les couleurs gardent leur sens dans tous les thèmes. Le vert indique un succès, l’ambre une alerte et le corail une absence."}
        }
    }
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(form): Form<fields::Fields>,
) -> Result<Response> {
    User::require(u)?;
    let mut res = Redirect::to("/profil#apparence").into_response();
    for (name, items) in [("theme", COLORS), ("police", FONTS)] {
        let value = form.get(name);
        if !items.iter().any(|e| e.0 == value) {
            return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "appearance", "Apparence inconnue."));
        }
        calendarpage::cookie(&mut res, &app.config, name, value)?;
    }
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn luminance(hex: &str) -> f64 {
        let channel = |i: usize| {
            let x = f64::from(u8::from_str_radix(&hex[i..i + 2], 16).unwrap()) / 255.;
            if x <= 0.04045 { x / 12.92 } else { ((x + 0.055) / 1.055).powf(2.4) }
        };
        0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
    }
    #[test]
    fn contrast_for_all_seventy_variants() {
        let css = include_str!("appearance.css");
        assert_eq!(COLORS.len(), 35);
        for (theme, _) in COLORS {
            let colors = css.split_once(&format!("html[data-theme={theme}]{{")).unwrap().1.split_once('}').unwrap().0;
            for mode in 0..2 {
                let l = |key: &str| {
                    let pair = colors.split_once(&format!("--{key}:light-dark(")).unwrap().1.split_once(')').unwrap().0;
                    luminance(pair.split(',').nth(mode).unwrap())
                };
                for (fg, bg) in [
                    ("button", "on-button"),
                    ("accent", "soft"),
                    ("accent", "bg"),
                    ("danger", "on-danger"),
                    ("coral", "on-coral"),
                    ("warning", "warning-soft"),
                ]
                .into_iter()
                .chain(["ink", "muted", "faint"].into_iter().flat_map(|x| ["paper", "bg", "sunken"].map(|y| (x, y))))
                {
                    let (a, b) = (l(fg), l(bg));
                    assert!((a.max(b) + 0.05) / (a.min(b) + 0.05) >= 4.5, "{theme} mode {mode} · {fg} / {bg}");
                }
            }
        }
    }
    #[test]
    fn font_choices_include_their_preview_and_description() {
        let html = picker().into_string();
        assert_eq!(html.matches("class=\"font-description\"").count(), FONTS.len());
        for &(key, _) in FONTS {
            let description = font_description(key);
            assert!(!description.is_empty() && html.contains(description));
            assert!(html.contains(&format!("data-font=\"{key}\"")));
        }
    }

    #[test]
    fn preloaded_fonts_follow_the_selected_typeface() {
        let css = include_str!("appearance.css");
        for &(font, _) in FONTS {
            let file = Style { color: "tempo", font }.font_file();
            assert!(css.contains(&format!("html[data-font={font}]{{font-family:'{file}'")));
            assert!(css.contains(&format!("src:url('/fonts/{file}.woff2')")));
        }
    }

    #[test]
    fn stored_appearance_is_limited_to_known_values() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, "tempo:pref:theme=ocean; tempo:pref:police=mono".parse().unwrap());
        assert_eq!(Style::from(&h).font, "mono");
        assert_eq!(Style::from(&h).color, "ocean");
        h.insert(header::COOKIE, "tempo:pref:theme=untrusted; tempo:pref:police=foo".parse().unwrap());
        assert_eq!(Style::from(&h).font, "geiste");
        assert_eq!(Style::from(&h).color, "tempo");
    }
}

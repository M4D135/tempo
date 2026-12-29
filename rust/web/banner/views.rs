use super::*;
use sha2::{Digest, Sha256};
pub(super) fn empty(team: &str) -> Panel {
    Panel {
        team_id: team.into(),
        enabled: true,
        label: None,
        mode: DailyMessageMode::DailyRandom,
        filter_themes: vec![],
        filter_tones: vec![],
        filter_origins: vec![],
        filter_cultures: vec![],
        filter_countries: vec![],
        manual_message_id: None,
        appearance: DailyMessageAppearance::default(),
    }
}
pub(super) fn class(t: &Team, a: &DailyMessageAppearance) -> String {
    let key = format!("{}:{}:{}", t.id, t.color, json!(a));
    format!("led-{:x}", Sha256::digest(key))
}
pub(super) fn style(t: &Team, a: &DailyMessageAppearance) -> String {
    let bg = a.bg_color.as_deref().unwrap_or("#101624");
    let ink = a.text_color.clone().or_else(|| normalize_hex_color(Some(&t.color)).ok().flatten());
    let ink = crate::banner_ink::readable(bg, ink.as_deref());
    let height = match a.height {
        DailyMessageBannerHeight::Normal => 16,
        DailyMessageBannerHeight::Compact => 8,
        DailyMessageBannerHeight::Large => 30,
    };
    let font = LED_FONT_FAMILY_STACKS.iter().find(|f| json!(a.font_family) == f.0).map(|p| p.1).unwrap_or("inherit");
    format!(
        ".daily.{}{{background:{bg};color:{ink};padding:{height}px 1.5rem;font-family:{font};font-size:{}%;border-radius:1rem;margin-block:1rem}}\n",
        class(t, a),
        a.font_scale
    )
}
fn input(label: &str, name: &str, v: Option<&str>) -> Markup {
    let limit = match name {
        "theme" | "tone" => 80,
        "source" => 240,
        "author" => 120,
        _ => 100,
    };
    html! {label{(label)input name=(name) value=(v.unwrap_or_default()) required[matches!(name,"theme"|"tone")] maxlength=(limit);}}
}
fn item(d: &Library, m: Option<&Entry>) -> Markup {
    html! {form.form method="post" action=(PATH){
        @if let Some(m)=m{input type="hidden" name="id" value=(&m.id);}
        label{"Portée" select name="teamId"{
            @if d.all{option value=""{"Catalogue commun"}}
            @for t in &d.teams{option value=(&t.id) selected[m.and_then(|m|m.team_id.as_ref())==Some(&t.id)]{(&t.name)}}
        }}
        label{"Message" textarea name="text" required maxlength="500"{(m.map_or("",|m|&m.text))}}
        (input("Thème","theme",m.map(|m|m.theme.as_str())))
        (input("Ton","tone",m.map(|m|m.tone.as_str())))
        (input("Origine","origin",m.and_then(|m|m.origin.as_deref())))
        (input("Culture","culture",m.and_then(|m|m.culture.as_deref())))
        (input("Pays","country",m.and_then(|m|m.country.as_deref())))
        (input("Auteur","author",m.and_then(|m|m.author.as_deref())))
        (input("Source","source",m.and_then(|m|m.source.as_deref())))
        label{input type="checkbox" name="active" checked[m.is_none_or(|m|m.active)];"Actif"}
        @if m.is_some(){button name="action" value="update"{"Enregistrer les modifications"}
        }
        @else{button name="action" value="create"{"Ajouter au catalogue"}}
    }}
}
fn color_control(label: &str, name: &str, value: Option<&str>, fallback: &str) -> Markup {
    html! {
        div.banner-ink data-default=(fallback) {
            span{(label)" " em{"(facultatif)"}}
            div{
                input type="color" aria-label={"Choisir la couleur · "(label)} value=(value.unwrap_or(fallback)) hidden;
                input name=(name) value=(value.unwrap_or_default()) aria-label={(label)" en hexadécimal"} placeholder=(fallback) maxlength="7";
                button.secondary type="button" aria-label={"Rétablir la couleur · "(label)} hidden {"Défaut"}
            }
        }
    }
}
fn form(d: &Library, t: Option<&Team>) -> Markup {
    let team = t.map(|t| t.id.as_str());
    let current = match team {
        Some(id) => d.panels.get(id),
        None => d.shared.as_ref(),
    };
    let fallback = empty(team.unwrap_or("__shared__"));
    let p = current.unwrap_or(&fallback);
    let a = &p.appearance;
    let available = d
        .messages
        .iter()
        .filter(|m| m.active && (m.team_id.is_none() || m.team_id.as_deref() == team))
        .collect::<Vec<_>>();
    let preview_message = if team.is_none() {
        "Aperçu en direct du bandeau partagé — celui de toutes les équipes."
    } else {
        "Aperçu en direct du bandeau de l’équipe — réglez les couleurs, la police et la hauteur."
    };
    let preview_team = t.map_or("Toutes les équipes", |team| team.name.as_str());
    let preview_initial: String =
        preview_team.split_whitespace().take(2).filter_map(|s| s.chars().next()).flat_map(char::to_uppercase).collect();
    let preview_team_color = t.map_or("#5B5BD6", |team| team.color.as_str());
    let preview_title = p.label.as_deref().unwrap_or_default().trim();
    html! {
        form.form method="post" action=(PATH){
            @if let Some(id)=team{input type="hidden" name="teamId" value=(id);}
            label.banner-title{"Titre " em{"(facultatif)"} input maxlength="80" name="label" placeholder="Message du jour" value=(p.label.as_deref().unwrap_or_default());
                small{"Vide, le panneau affiche seulement le message, sans séparateur."}
            }
            label{"Sélection" select name="mode"{
                option value="DAILY_RANDOM"{"Tirage quotidien"}
                option value="MANUAL" selected[p.mode==DailyMessageMode::Manual]{"Choix manuel"}
            }}
            label{"Affichage" span{input type="checkbox" name="enabled" checked[p.enabled];"Afficher"}}
            @if team.is_some(){p.selection-count role="status"{(available.len())" messages disponibles"}}
            details.draw-filter{summary{"Filtres du tirage " span.draw-total{}}p.draw-help{"Séparez les valeurs par des virgules ou des retours à la ligne."}
                @for (label,k,values) in [("Thèmes","filterThemes",&p.filter_themes),("Tons","filterTones",&p.filter_tones),("Origines","filterOrigins",&p.filter_origins),("Cultures","filterCultures",&p.filter_cultures),("Pays","filterCountries",&p.filter_countries)]{
                    div.draw-values data-selected=(json!(values)){
                        label{(label)textarea name=(k){(values.join("\n"))}}
                    }
                }}
            fieldset.appearance{legend{"Apparence du bandeau"}
                div.banner-colors{
                (color_control("Fond","bgColor",a.bg_color.as_deref(),"#05080b"))
                (color_control("Texte","textColor",a.text_color.as_deref(),"#ffffff"))
                label{"Police" select name="fontFamily"{@for (k,label) in LED_FONT_FAMILY_LABELS{option value=(k) selected[json!(a.font_family)==k]{(label)}}}}
                label{"Hauteur" select name="height"{@for (k,label) in LED_BANNER_HEIGHT_LABELS{option value=(k) selected[json!(a.height)==k]{(label)}}}}
                }
                label.banner-scale{"Corps du texte" output{(a.font_scale)" %"}
                    input type="number" min="70" max="160" name="fontScale" value=(a.font_scale) step=(if a.font_scale%5==0{5}else{1});
                    small{"Entre 70 et 160 %. Une paire texte/fond illisible est automatiquement remplacée par l’encre calculée."}
                }
                div.banner-preview aria-label="Aperçu en direct du bandeau" data-team-color=(preview_team_color) hidden {
                    span.banner-preview__identity title=(preview_team) aria-label=(preview_team) {
                        span.banner-preview__avatar aria-hidden="true"{(preview_initial)}
                    }
                    div.banner-preview__viewport tabindex="0" title="Survolez ou sélectionnez le panneau pour mettre le défilement en pause." {
                        span.sr-only{}
                        span.banner-preview__track aria-hidden="true" {
                            span.banner-preview__title{(preview_title)}
                            span.banner-preview__separator hidden[preview_title.is_empty()]{"◆"}
                            span.banner-preview__text{(preview_message)}
                        }
                    }
                }
            }
            div.manual-choice{
            label{"Message manuel" select name="manualMessageId"{
                option value=""{"Choisir dans le catalogue…"}
                @for m in &available{
                    option value=(&m.id) data-tags=(json!([m.theme,m.tone,m.origin,m.culture,m.country])) selected[p.manual_message_id.as_ref()==Some(&m.id)]{(&m.text)}
                }
            }}
                button.secondary type="button" data-surprise="" hidden{"Une idée au hasard"}
                p.meta role="alert" hidden{"Aucun message ne correspond aux filtres."}
            }
            @if team.is_some(){button name="action" value="config"{"Enregistrer ce bandeau"}}
            @else{@if !d.enabled{p{"Activez le module pour enregistrer un bandeau commun."}}
                button name="action" value="shared" disabled[!d.enabled]{"Remplacer les réglages de toutes les équipes actives"}}
        }
        @if let Some(id)=team && current.is_some() && d.enabled && d.all{
            (action("copy",id,"Copier ce bandeau dans les autres équipes"))
        }
    }
}
fn action(k: &str, id: &str, label: &str) -> Markup {
    html! {details.banner-confirm{
        summary{(label)}
        p.meta{"Cette action remplace le réglage de chaque bandeau concerné."}
        form method="post" action=(PATH){input type="hidden" name="id" value=(id);button name="action" value=(k){"Confirmer"}}
    }}
}
fn catalog_card(d: &Library, m: &Entry) -> Markup {
    let team = m.team_id.as_deref().and_then(|id| d.team(id).ok());
    let fields = json!([m.text, m.theme, m.tone, m.origin, m.culture, m.country, m.author]);
    html! {
        div.catalog-card role="article" data-owner=(m.team_id.as_deref().unwrap_or("shared")) data-fields=(fields){
            div.catalog-copy{
                span.catalog-icon aria-hidden="true"{(icons::icon(if m.country.is_some(){"Globe"}else{"BookOpenText"}))}
                div{
                    p{"« "(&m.text)" »"}
                    div.catalog-tags{
                        span{(&m.theme)}span{(&m.tone)}
                        @if let Some(country)=&m.country{span{(country)}}
                        @if !m.active{span.inactive{"Inactif"}}
                    }
                    p.meta{(team.map_or("Catalogue commun",|t|t.name.as_str())) @if let Some(author)=&m.author{" · "(author)}}
                }
            }
            @if d.all || team.is_some(){
                div.catalog-actions{
                    details{summary{(icons::icon("Pencil"))"Modifier"}(item(d,Some(m)))}
                    details{summary{(icons::icon("Trash2"))"Supprimer"}
                        p{"Les équipes qui l’affichent repasseront au tirage quotidien."}
                        form method="post" action=(PATH){
                            input type="hidden" name="id" value=(&m.id);
                            button name="action" value="delete"{"Confirmer la suppression"}
                        }
                    }
                }
            }
            @if m.team_id.is_none() && m.active && d.enabled && d.teams.iter().any(|t|t.enabled){
                (action("broadcast",&m.id,"Afficher ce message sur tous mes bandeaux actifs"))
            }
        }
    }
}

fn catalog(d: &Library) -> Markup {
    html! {
        section id="daily-catalog" aria-labelledby="daily-message-catalog-title"{
            div.catalog-heading{
                div{
                    h2 id="daily-message-catalog-title"{"Catalogue"}
                    p role="status"{span id="catalog-count"{(d.messages.len())}" sur "(d.messages.len())" messages"}
                    p.meta{"Recherchez, classez et modifiez les contenus proposés dans les bandeaux."}
                }
            }
            @if d.all || !d.teams.is_empty(){details.catalog-add{summary{(icons::icon("Plus"))"Ajouter"}(item(d,None))}}
            div.catalog-filters hidden{
                label{(icons::icon("Search"))input type="search" aria-label="Rechercher" placeholder="Rechercher un texte, une culture…";}
                select aria-label="Filtrer par portée"{
                    option value=""{"Toutes les portées"}
                    option value="shared"{"Catalogue commun"}
                    @for team in &d.teams{option value=(&team.id){(&team.name)}}
                }
                @for (label,all) in [("thème","Tous les thèmes"),("ton","Tous les tons"),("pays","Tous les pays")]{
                    select aria-label={"Filtrer par "(label)}{option value=""{(all)}}
                }
            }
            div.catalog-grid{@for message in &d.messages{(catalog_card(d,message))}}
            div.catalog-empty hidden[!d.messages.is_empty()]{
                p{"Aucun message ne correspond aux filtres."}
                p.meta{"Élargissez la recherche ou ajoutez un contenu."}
            }
        }
    }
}

pub(super) fn management(d: &Library) -> Markup {
    html! {
        (crate::web::pages::back_to_admin())h1{"Messages du jour"}
        p{"Un panneau par équipe, avec titre facultatif, alimenté par un catalogue commun ou par vos propres contenus. Le tirage quotidien reste stable toute la journée."}
        @if d.all{
            section.banner-switch.enabled[d.enabled]{
                form method="post" action=(PATH){
                    input type="hidden" name="version" value=(d.version);
                    @if !d.enabled{input type="hidden" name="enabled" value="1";}
                    div.banner-icon{(icons::icon(if d.enabled{"Power"}else{"PowerOff"}))}
                    div{
                        h2{"Module Message du jour" span{(if d.enabled{"Activé"}else{"Désactivé"})}}
                        @if d.enabled{p{"Les équipes actives peuvent afficher leur bandeau sur le tableau de bord."}}
                        @else{p{"Aucun bandeau ni emplacement réservé n’apparaît sur les dashboards. Le catalogue et les réglages restent conservés."}}
                    }
                    button name="action" value="toggle"{
                        (icons::icon(if d.enabled{"PowerOff"}else{"Power"}))
                        (if d.enabled{"Désactiver"}else{"Activer"})
                    }
                }
            }
        } @else if !d.enabled{p{"Les messages du jour sont désactivés pour l’organisation."}}
        h2.banner-heading{(icons::icon("RadioTower"))"Bandeaux des équipes"}
        p{"Réglez une équipe en détail ou affectez le même message à toutes."}
        @if d.all || !d.teams.is_empty(){
            label hidden for="banner-scope"{"Portée"}
            select hidden id="banner-scope" aria-controls="banner-panels"{
                @if d.all{option value=""{"Toutes les équipes ("(d.teams.len())")"}}
                @for t in &d.teams{option value=(&t.id){(&t.name) @if !t.enabled{" · module désactivé"}}}
            }
        }
        div.banner-panels id="banner-panels"{
            @if d.all{
                details open name="banner-scope" data-team=""{
                    summary{"Bandeau partagé — toutes les équipes"}
                    p{"Une seule configuration pour tout le monde : l’enregistrement applique ces réglages à chaque équipe et remplace leurs personnalisations. Un message manuel ne peut être qu’un message commun."}
                    fieldset.shared-banner{
                        legend{
                            span{"Toutes les équipes" small.selection-count{(d.messages.iter().filter(|m|m.active && m.team_id.is_none()).count())" messages communs"}}
                            @let visible=d.shared.as_ref().is_none_or(|p|p.enabled);
                            span.banner-state.visible[visible]{(if visible{"Visible"}else{"Masqué"})}
                        }
                        (form(d,None))
                    }
                }
            }
            @for t in &d.teams{details name="banner-scope" data-team=(&t.id){summary{(&t.name) @if !t.enabled{" · module désactivé"}}(form(d,Some(t)))}}
        }
        (catalog(d))
    }
}

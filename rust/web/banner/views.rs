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
fn luminance(color: &str) -> f64 {
    let v = u32::from_str_radix(color.trim_start_matches('#'), 16).unwrap_or(0);
    let channel = |n: u32| {
        let x = f64::from((v >> n) & 255) / 255.;
        if x <= 0.04045 { x / 12.92 } else { ((x + 0.055) / 1.055).powf(2.4) }
    };
    channel(16) * 0.2126 + channel(8) * 0.7152 + channel(0) * 0.0722
}
pub(super) fn style(t: &Team, a: &DailyMessageAppearance) -> String {
    let bg = a.bg_color.as_deref().unwrap_or("#101624");
    let ink = a.text_color.clone().or_else(|| normalize_hex_color(Some(&t.color)).ok().flatten());
    let l = luminance(bg) + 0.05;
    let ink = ink
        .as_deref()
        .filter(|s| {
            let v = luminance(s) + 0.05;
            v.max(l) / v.min(l) >= 7.
        })
        .unwrap_or(if l * l > 0.0525 { "#000000" } else { "#ffffff" });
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
    html! {label{(label)input name=(name) value=(v.unwrap_or_default());}}
}
fn item(d: &Library, m: Option<&Entry>) -> Markup {
    html! {form.form method="post" action=(PATH){
        @if let Some(m)=m{input type="hidden" name="id" value=(&m.id);}
        label{"Destinataires" select name="teamId"{
            @if d.all{option value=""{"Toutes les équipes"}}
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
            details{summary{"Supprimer ce message"}p{"Les équipes qui l’affichent repasseront au tirage quotidien."}button name="action" value="delete" formnovalidate{"Confirmer la suppression"}}}
        @else{button name="action" value="create"{"Ajouter au catalogue"}}
    }}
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
    html! {
        form.form method="post" action=(PATH){
            @if let Some(id)=team{input type="hidden" name="teamId" value=(id);}
            label{input type="checkbox" name="enabled" checked[p.enabled];"Afficher le bandeau"}
            (input("Titre","label",p.label.as_deref()))
            label{"Sélection" select name="mode"{
                option value="DAILY_RANDOM"{"Tirage quotidien"}
                option value="MANUAL" selected[p.mode==DailyMessageMode::Manual]{"Message fixe"}
            }}
            label{"Message fixe" select name="manualMessageId"{
                option value=""{"Choisir"}
                @for m in &d.messages{@if m.active && (m.team_id.is_none() || m.team_id.as_deref()==team){
                    option value=(&m.id) selected[p.manual_message_id.as_ref()==Some(&m.id)]{(&m.text)}
                }}
            }}
            details{summary{"Filtres du tirage"}p{"Séparez les valeurs par des virgules ou des retours à la ligne."}
                @for (label,k,values) in [("Thèmes","filterThemes",&p.filter_themes),("Tons","filterTones",&p.filter_tones),("Origines","filterOrigins",&p.filter_origins),("Cultures","filterCultures",&p.filter_cultures),("Pays","filterCountries",&p.filter_countries)]{
                    label{(label)textarea name=(k){(values.join("\n"))}}
                }}
            details{summary{"Apparence"}
                (input("Fond (#rrvvbb)","bgColor",a.bg_color.as_deref()))
                (input("Texte (#rrvvbb)","textColor",a.text_color.as_deref()))
                label{"Police" select name="fontFamily"{@for (k,label) in LED_FONT_FAMILY_LABELS{option value=(k) selected[json!(a.font_family)==k]{(label)}}}}
                label{"Taille en %" input type="number" min="70" max="160" name="fontScale" value=(a.font_scale);}
                label{"Hauteur" select name="height"{@for (k,label) in LED_BANNER_HEIGHT_LABELS{option value=(k) selected[json!(a.height)==k]{(label)}}}}
            }
            @if team.is_some(){button name="action" value="config"{"Enregistrer ce bandeau"}}
            @else{button name="action" value="shared"{"Remplacer les réglages de toutes les équipes actives"}}
        }
        @if let Some(id)=team && current.is_some() && d.enabled && d.all{
            (action("copy",id,"Copier ce bandeau dans les autres équipes"))
        }
    }
}
fn action(k: &str, id: &str, label: &str) -> Markup {
    html! {form method="post" action=(PATH){input type="hidden" name="id" value=(id);button name="action" value=(k){(label)}}}
}
pub(super) fn management(d: &Library) -> Markup {
    html! {
        (crate::web::pages::back_to_admin())h1{"Messages du jour"}
        p{"Un panneau par équipe, avec titre facultatif, alimenté par un catalogue commun ou par vos propres contenus. Le tirage quotidien reste stable toute la journée."}
        @if d.all{
            section.banner-switch{
                form method="post" action=(PATH){
                    input type="hidden" name="version" value=(d.version);
                    @if !d.enabled{input type="hidden" name="enabled" value="1";}
                    div.banner-icon{(icons::icon(if d.enabled{"Power"}else{"PowerOff"}))}
                    div{
                        h2{"Module Message du jour " span{(if d.enabled{"Activé"}else{"Désactivé"})}}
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
                    p{"Une seule configuration pour tout le monde. L’enregistrement applique ces réglages à chaque équipe active."}
                    @if d.enabled{(form(d,None))}
                    @else{p{"Activez le module pour enregistrer un bandeau commun."}}
                }
            }
            @for t in &d.teams{details name="banner-scope" data-team=(&t.id){summary{(&t.name) @if !t.enabled{" · module désactivé"}}(form(d,Some(t)))}}
        }
        h2{"Catalogue"}
        @if d.all || !d.teams.is_empty(){details{summary{"Nouveau message"}(item(d,None))}}
        @for m in &d.messages{details{
            summary{@if !m.active{"Inactif · "}(&m.theme)" · "(&m.text)}
            @if d.all || m.team_id.is_some(){(item(d,Some(m)))}
            @if m.team_id.is_none() && m.active && d.enabled && d.teams.iter().any(|t|t.enabled){
                (action("broadcast",&m.id,"Afficher ce message sur tous mes bandeaux actifs"))
            }
        }}
    }
}

//! Catalogue décoratif. Le choix du décor n'a aucun effet sur le calcul des congés.
use super::{DomainError, daily::normalize_hex_color, holidays};
use chrono::{Datelike, NaiveDate};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::LazyLock;

#[derive(Deserialize)]
pub struct Moment {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub motif: String,
    pub glyphs: Vec<String>,
    pub palette: Palette,
    pub motion: Motion,
    pub intensity: f64,
    pub particles: bool,
}
#[derive(Deserialize)]
pub struct Palette {
    pub accent: String,
    pub wash: [String; 2],
    pub hairline: String,
}
#[derive(Deserialize)]
pub struct Motion {
    pub direction: String,
    pub duration: [f64; 2],
    pub sway: f64,
    pub spin: f64,
}
pub static CATALOG: LazyLock<Vec<Moment>> =
    LazyLock::new(|| serde_json::from_str(include_str!("ambiances.json")).expect("catalogue des ambiances"));
static GLYPH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\p{Extended_Pictographic}[\x{fe0f}\x{1f3fb}-\x{1f3ff}]*(?:\x{200d}\p{Extended_Pictographic}[\x{fe0f}\x{1f3fb}-\x{1f3ff}]*)*|[\x{1f1e6}-\x{1f1ff}]{2}").expect("emoji")
});
fn single(s: &str) -> bool {
    GLYPH.find(s).is_some_and(|m| m.as_str() == s)
}
pub fn glyphs(text: &str) -> Vec<&str> {
    GLYPH.find_iter(text).take(4).map(|m| m.as_str()).collect()
}
fn color(v: &Value) -> Result<Option<String>, DomainError> {
    if v.is_null() {
        return Ok(None);
    }
    let s = v.as_str().ok_or_else(|| DomainError::new("invalid_color", "Couleur invalide."))?;
    normalize_hex_color(Some(s))
}
pub fn normalize(v: &Value) -> Result<Value, DomainError> {
    let emoji = v["birthdayEmoji"].as_str().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("🎂");
    if emoji.chars().count() > 12 || !single(emoji) {
        return Err(DomainError::new("invalid_emoji", "Choisissez un seul emoji, sans texte."));
    }
    let mut ambience = json!({});
    for moment in CATALOG.iter() {
        let item = &v["ambience"][&moment.id];
        if !item.is_object() {
            continue;
        }
        let mut entry = json!({"enabled":item["enabled"]!=false});
        if let Some(raw) = item["glyphs"].as_array() {
            let valid = raw.iter().filter_map(Value::as_str).filter(|s| single(s)).take(4).collect::<Vec<_>>();
            if !valid.is_empty() {
                entry["glyphs"] = json!(valid);
            }
        }
        let Ok(accent) = color(&item["accent"]) else { continue };
        if let Some(value) = accent {
            entry["accent"] = json!(value)
        }
        ambience[&moment.id] = entry;
    }
    Ok(
        json!({"birthdayEmoji":emoji,"birthdayColor":color(&v["birthdayColor"])?,"birthdaySelfCard":v["birthdaySelfCard"]!=false,
        "birthdayTeamAlert":v["birthdayTeamAlert"]!=false,"seasonsEnabled":v["seasonsEnabled"]!=false,
        "seasonDensity":if v["seasonDensity"]=="subtle"{"subtle"}else{"normal"},"ambience":ambience}),
    )
}
pub fn settings(v: &Value) -> Value {
    normalize(v).unwrap_or_else(|_| normalize(&Value::Null).expect("paramètres par défaut"))
}
fn season(day: u32) -> &'static str {
    match day {
        320..=620 => "spring",
        621..=922 => "summer",
        923..=1220 => "autumn",
        _ => "winter",
    }
}
fn base(date: NaiveDate, holiday: Option<&str>, school: Option<&str>) -> &'static str {
    if let Some(name) = holiday.filter(|s| !s.is_empty()) {
        return match name {
            "1er janvier" => "new-year",
            "Lundi de Pâques" => "easter",
            "1er mai" => "may-day",
            "Ascension" => "ascension",
            "Lundi de Pentecôte" => "pentecost",
            "14 juillet" => "national",
            "Jour de Noël" | "2ème jour de Noël" => "christmas",
            "8 mai" => "victory",
            "Vendredi saint" | "11 novembre" => "armistice",
            "Assomption" => "assumption",
            "Toussaint" => "toussaint",
            _ => "holiday-generic",
        };
    }
    let day = date.month() * 100 + date.day();
    match day {
        1231 | 101..=103 => "new-year",
        106 => "epiphany",
        214 => "valentine",
        621 => "music",
        826..=905 => "back-to-school",
        1029..=1031 => "halloween",
        1220..=1230 => "christmas",
        713..=715 => "national",
        _ if (2000..=2100).contains(&date.year()) && (date - holidays::easter(date.year())).num_days().abs() <= 2 => {
            "easter"
        }
        _ => {
            let name = school.unwrap_or_default().to_lowercase();
            for (fragment, k) in [
                ("été", "summer"),
                ("grandes vacances", "summer"),
                ("ete", "summer"),
                ("toussaint", "autumn"),
                ("noël", "christmas"),
                ("noel", "christmas"),
                ("hiver", "winter"),
                ("printemps", "spring"),
            ] {
                if name.contains(fragment) {
                    return match k {
                        "summer" => "school-summer",
                        "autumn" => "school-autumn",
                        "winter" => "school-winter",
                        "spring" => "school-spring",
                        _ => "school-christmas",
                    };
                }
            }
            season(day)
        }
    }
}
pub fn resolve(
    date: NaiveDate,
    holiday: Option<&str>,
    school: Option<&str>,
    overrides: &Value,
) -> Option<&'static Moment> {
    let mut id = base(date, holiday, school);
    if overrides[id]["enabled"] == false {
        id = season(date.month() * 100 + date.day());
    }
    CATALOG.iter().find(|m| m.id == id && overrides[id]["enabled"] != false)
}
pub fn today(date: NaiveDate, school: Option<&str>, overrides: &Value) -> Option<&'static Moment> {
    let days = holidays::catalogue(holidays::Years { start_year: date.year(), end_year: date.year() }, "metropole")
        .unwrap_or_default();
    resolve(date, days.iter().find(|h| h.date == date).map(|h| h.name.as_str()), school, overrides)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn priority_and_fallback() {
        assert_eq!(CATALOG.len(), 26);
        for (date, id) in [
            ("2026-04-04", "easter"),
            ("2026-07-14", "national"),
            ("2026-08-29", "back-to-school"),
            ("2026-11-11", "armistice"),
            ("2026-07-24", "school-summer"),
        ] {
            assert_eq!(today(date.parse().unwrap(), Some("Vacances d’été"), &Value::Null).unwrap().id, id)
        }
        let d = "2026-11-11".parse().unwrap();
        assert_eq!(today(d, None, &json!({"armistice":{"enabled":false}})).unwrap().id, "autumn");
        assert!(today(d, None, &json!({"armistice":{"enabled":false},"autumn":{"enabled":false}})).is_none());
    }
    #[test]
    fn emoji_validation() {
        assert!(normalize(&json!({"birthdayEmoji":"🎉🎉"})).is_err());
        let v = settings(
            &json!({"birthdayEmoji":"👨‍👨‍👧‍👦","birthdayColor":"#FeD","ambience":{"missing":{},"summer":{"glyphs":["🇫🇷","abc"]},"winter":{"accent":"red"}}}),
        );
        assert_eq!(v["birthdayColor"], "#ffeedd");
        assert_eq!(v["ambience"], json!({"summer":{"enabled":true,"glyphs":["🇫🇷"]}}));
        assert_eq!(glyphs("🎂abc🇫🇷⭐⛄🌳"), ["🎂", "🇫🇷", "⭐", "⛄"]);
    }
}

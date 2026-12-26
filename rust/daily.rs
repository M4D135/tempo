use crate::DomainError;
use crate::people::is_valid_iso_date;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DailyMessageMode {
    DailyRandom,
    Manual,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DailyMessageFontFamily {
    System,
    Serif,
    Mono,
    Rounded,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DailyMessageBannerHeight {
    Compact,
    Normal,
    Large,
}

pub const LED_FONT_FAMILIES: [DailyMessageFontFamily; 4] = [
    DailyMessageFontFamily::System,
    DailyMessageFontFamily::Serif,
    DailyMessageFontFamily::Mono,
    DailyMessageFontFamily::Rounded,
];

pub const LED_FONT_FAMILY_LABELS: [(&str, &str); 4] = [
    ("SYSTEM", "Police de l’application"),
    ("SERIF", "Avec empattements (serif)"),
    ("MONO", "Monospace"),
    ("ROUNDED", "Arrondie"),
];

pub const LED_FONT_FAMILY_STACKS: [(&str, &str); 4] = [
    ("SYSTEM", "inherit"),
    ("SERIF", "Georgia, \"Times New Roman\", serif"),
    ("MONO", "ui-monospace, \"SF Mono\", Menlo, Consolas, monospace"),
    ("ROUNDED", "\"Comic Sans MS\", \"Segoe UI Rounded\", ui-rounded, sans-serif"),
];

pub const LED_BANNER_HEIGHTS: [DailyMessageBannerHeight; 3] =
    [DailyMessageBannerHeight::Compact, DailyMessageBannerHeight::Normal, DailyMessageBannerHeight::Large];

pub const LED_BANNER_HEIGHT_LABELS: [(&str, &str); 3] =
    [("COMPACT", "Compacte"), ("NORMAL", "Normale"), ("LARGE", "Haute")];

pub const LED_MIN_FONT_SCALE: i64 = 70;
pub const LED_MAX_FONT_SCALE: i64 = 160;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyMessageAppearance {
    pub bg_color: Option<String>,
    pub text_color: Option<String>,
    pub font_family: DailyMessageFontFamily,
    pub font_scale: i64,
    pub height: DailyMessageBannerHeight,
}

impl Default for DailyMessageAppearance {
    fn default() -> Self {
        Self {
            bg_color: None,
            text_color: None,
            font_family: DailyMessageFontFamily::System,
            font_scale: 100,
            height: DailyMessageBannerHeight::Normal,
        }
    }
}

pub const DEFAULT_LED_APPEARANCE: DailyMessageAppearance = DailyMessageAppearance {
    bg_color: None,
    text_color: None,
    font_family: DailyMessageFontFamily::System,
    font_scale: 100,
    height: DailyMessageBannerHeight::Normal,
};

pub fn normalize_hex_color(value: Option<&str>) -> Result<Option<String>, DomainError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() == 4 && bytes[0] == b'#' {
        let mut expanded = String::with_capacity(7);
        expanded.push('#');
        for ch in trimmed[1..].chars() {
            expanded.push(ch);
            expanded.push(ch);
        }
        if expanded.bytes().skip(1).all(|b| b.is_ascii_hexdigit()) {
            return Ok(Some(expanded.to_lowercase()));
        }
        return Err(DomainError::new(
            "invalid_color",
            format!("Couleur invalide (« {trimmed} ») : format attendu #rrvvbb."),
        ));
    }
    if bytes.len() == 7 && bytes[0] == b'#' && trimmed.bytes().skip(1).all(|b| b.is_ascii_hexdigit()) {
        return Ok(Some(trimmed.to_lowercase()));
    }
    Err(DomainError::new("invalid_color", format!("Couleur invalide (« {trimmed} ») : format attendu #rrvvbb.")))
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyMessageAppearanceInput {
    #[serde(default)]
    pub bg_color: Option<String>,
    #[serde(default)]
    pub text_color: Option<String>,
    #[serde(default)]
    pub font_family: Option<DailyMessageFontFamily>,
    #[serde(default)]
    pub font_scale: Option<i64>,
    #[serde(default)]
    pub height: Option<DailyMessageBannerHeight>,
}

impl From<&DailyMessageAppearance> for DailyMessageAppearanceInput {
    fn from(value: &DailyMessageAppearance) -> Self {
        Self {
            bg_color: value.bg_color.clone(),
            text_color: value.text_color.clone(),
            font_family: Some(value.font_family),
            font_scale: Some(value.font_scale),
            height: Some(value.height),
        }
    }
}

pub fn normalize_daily_message_appearance(
    input: Option<&DailyMessageAppearanceInput>,
) -> Result<DailyMessageAppearance, DomainError> {
    let Some(input) = input else {
        return Ok(DEFAULT_LED_APPEARANCE.clone());
    };
    let font_family = input.font_family.unwrap_or(DailyMessageFontFamily::System);
    let height = input.height.unwrap_or(DailyMessageBannerHeight::Normal);
    let font_scale = input.font_scale.unwrap_or(100);
    if !(LED_MIN_FONT_SCALE..=LED_MAX_FONT_SCALE).contains(&font_scale) {
        return Err(DomainError::new(
            "invalid_font_scale",
            format!("Le corps de police doit rester entre {LED_MIN_FONT_SCALE} et {LED_MAX_FONT_SCALE} %."),
        ));
    }
    Ok(DailyMessageAppearance {
        bg_color: normalize_hex_color(input.bg_color.as_deref())?,
        text_color: normalize_hex_color(input.text_color.as_deref())?,
        font_family,
        font_scale,
        height,
    })
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyMessageInput {
    #[serde(default)]
    pub team_id: Option<String>,
    pub text: String,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub culture: Option<String>,
    #[serde(default)]
    pub country: Option<String>,
    pub theme: String,
    pub tone: String,
    #[serde(default)]
    pub active: Option<bool>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyMessageConfigInput {
    pub team_id: String,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub label: Option<String>,
    pub mode: DailyMessageMode,
    #[serde(default)]
    pub filter_themes: Vec<String>,
    #[serde(default)]
    pub filter_tones: Vec<String>,
    #[serde(default)]
    pub filter_origins: Vec<String>,
    #[serde(default)]
    pub filter_cultures: Vec<String>,
    #[serde(default)]
    pub filter_countries: Vec<String>,
    #[serde(default)]
    pub manual_message_id: Option<String>,
    #[serde(default)]
    pub appearance: Option<DailyMessageAppearanceInput>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyMessage {
    pub team_id: Option<String>,
    pub text: String,
    pub origin: Option<String>,
    pub culture: Option<String>,
    pub country: Option<String>,
    pub theme: String,
    pub tone: String,
    pub active: bool,
    pub author: Option<String>,
    pub source: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyMessageCandidate {
    pub id: String,
    pub team_id: Option<String>,
    pub text: String,
    pub origin: Option<String>,
    pub culture: Option<String>,
    pub country: Option<String>,
    pub theme: String,
    pub tone: String,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyMessageSelectionConfig {
    pub team_id: String,
    pub enabled: bool,
    pub mode: DailyMessageMode,
    #[serde(default)]
    pub filter_themes: Vec<String>,
    #[serde(default)]
    pub filter_tones: Vec<String>,
    #[serde(default)]
    pub filter_origins: Vec<String>,
    #[serde(default)]
    pub filter_cultures: Vec<String>,
    #[serde(default)]
    pub filter_countries: Vec<String>,
    pub manual_message_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyMessageNormalizedConfig {
    pub team_id: String,
    pub enabled: bool,
    pub label: Option<String>,
    pub mode: DailyMessageMode,
    pub filter_themes: Vec<String>,
    pub filter_tones: Vec<String>,
    pub filter_origins: Vec<String>,
    pub filter_cultures: Vec<String>,
    pub filter_countries: Vec<String>,
    pub manual_message_id: Option<String>,
    pub appearance: DailyMessageAppearance,
}

fn required_text(value: &str, label: &str, max: usize) -> Result<String, DomainError> {
    let normalized = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() {
        return Err(DomainError::new("required_field", format!("{label} est requis.")));
    }
    if normalized.encode_utf16().count() > max {
        return Err(DomainError::new("field_too_long", format!("{label} ne peut pas dépasser {max} caractères.")));
    }
    Ok(normalized)
}

fn optional_text(value: Option<&str>, label: &str, max: usize) -> Result<Option<String>, DomainError> {
    match value {
        None => Ok(None),
        Some(value) if value.trim().is_empty() => Ok(None),
        Some(value) => Ok(Some(required_text(value, label, max)?)),
    }
}

fn identifier(value: &str, label: &str) -> Result<String, DomainError> {
    required_text(value, label, 191)
}

fn filter_values(values: &[String], label: &str) -> Result<Vec<String>, DomainError> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for value in values {
        let normalized = required_text(value, label, 80)?;
        let key = normalized.to_lowercase();
        if seen.insert(key) {
            out.push(normalized);
        }
    }
    if out.len() > 30 {
        return Err(DomainError::new("too_many_filters", format!("{label} ne peut pas contenir plus de 30 valeurs.")));
    }
    Ok(out)
}

pub fn normalize_daily_message_input(input: &DailyMessageInput) -> Result<DailyMessage, DomainError> {
    Ok(DailyMessage {
        team_id: optional_text(input.team_id.as_deref(), "Équipe", 191)?,
        text: required_text(&input.text, "Le message", 500)?,
        origin: optional_text(input.origin.as_deref(), "L’origine", 100)?,
        culture: optional_text(input.culture.as_deref(), "La culture", 100)?,
        country: optional_text(input.country.as_deref(), "Le pays", 100)?,
        theme: required_text(&input.theme, "Le thème", 80)?,
        tone: required_text(&input.tone, "Le ton", 80)?,
        active: input.active.unwrap_or(true),
        author: optional_text(input.author.as_deref(), "L’auteur", 120)?,
        source: optional_text(input.source.as_deref(), "La source", 240)?,
    })
}

pub fn normalize_daily_message_config_input(
    input: &DailyMessageConfigInput,
) -> Result<DailyMessageNormalizedConfig, DomainError> {
    let manual_message_id = optional_text(input.manual_message_id.as_deref(), "Message choisi", 191)?;
    if input.mode == DailyMessageMode::Manual && manual_message_id.is_none() {
        return Err(DomainError::new("manual_message_required", "Choisissez le message à afficher en mode manuel."));
    }
    Ok(DailyMessageNormalizedConfig {
        team_id: identifier(&input.team_id, "Équipe")?,
        enabled: input.enabled.unwrap_or(true),
        label: optional_text(input.label.as_deref(), "Le titre du panneau", 80)?,
        mode: input.mode,
        filter_themes: filter_values(&input.filter_themes, "Les thèmes")?,
        filter_tones: filter_values(&input.filter_tones, "Les tons")?,
        filter_origins: filter_values(&input.filter_origins, "Les origines")?,
        filter_cultures: filter_values(&input.filter_cultures, "Les cultures")?,
        filter_countries: filter_values(&input.filter_countries, "Les pays")?,
        manual_message_id: if input.mode == DailyMessageMode::Manual { manual_message_id } else { None },
        appearance: normalize_daily_message_appearance(input.appearance.as_ref())?,
    })
}

fn canonical(value: Option<&str>) -> String {
    value.unwrap_or("").trim().to_lowercase()
}

fn accepts_filter(value: Option<&str>, filters: &[String]) -> bool {
    if filters.is_empty() {
        return true;
    }
    let expected = canonical(value);
    filters.iter().any(|filter| canonical(Some(filter)) == expected)
}

pub fn filter_daily_message_candidates(
    candidates: &[DailyMessageCandidate],
    config: &DailyMessageSelectionConfig,
) -> Vec<DailyMessageCandidate> {
    if !config.enabled {
        return Vec::new();
    }
    candidates
        .iter()
        .filter(|message| {
            message.active
                && (message.team_id.is_none() || message.team_id.as_deref() == Some(config.team_id.as_str()))
                && accepts_filter(Some(&message.theme), &config.filter_themes)
                && accepts_filter(Some(&message.tone), &config.filter_tones)
                && accepts_filter(message.origin.as_deref(), &config.filter_origins)
                && accepts_filter(message.culture.as_deref(), &config.filter_cultures)
                && accepts_filter(message.country.as_deref(), &config.filter_countries)
        })
        .cloned()
        .collect()
}

pub fn stable_daily_message_hash(value: &str) -> u32 {
    let mut hash: u32 = 0x811c9dc5;
    for byte in value.encode_utf16() {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x01000193);
    }
    hash
}

pub fn select_daily_message(
    candidates: &[DailyMessageCandidate],
    config: &DailyMessageSelectionConfig,
    civil_date: &str,
) -> Result<Option<DailyMessageCandidate>, DomainError> {
    if !is_valid_iso_date(civil_date) {
        return Err(DomainError::new("invalid_civil_date", "La date civile du message du jour est invalide."));
    }
    if !config.enabled {
        return Ok(None);
    }
    if config.mode == DailyMessageMode::Manual {
        return Ok(candidates
            .iter()
            .find(|message| {
                Some(message.id.as_str()) == config.manual_message_id.as_deref()
                    && message.active
                    && (message.team_id.is_none() || message.team_id.as_deref() == Some(config.team_id.as_str()))
            })
            .cloned());
    }
    let eligible = filter_daily_message_candidates(candidates, config);
    if eligible.is_empty() {
        return Ok(None);
    }
    let mut ordered = eligible;
    ordered.sort_by(|left, right| left.id.cmp(&right.id));
    let mut key = String::new();
    key.push_str(&config.team_id);
    key.push('\u{1f}');
    key.push_str(civil_date);
    let index = (stable_daily_message_hash(&key) % ordered.len() as u32) as usize;
    Ok(ordered.into_iter().nth(index))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidates() -> Vec<DailyMessageCandidate> {
        vec![
            DailyMessageCandidate {
                id: "global-safe".into(),
                team_id: None,
                text: "Commun".into(),
                origin: Some("Proverbe".into()),
                culture: Some("Francophone".into()),
                country: Some("France".into()),
                theme: "Équipe".into(),
                tone: "Sagesse".into(),
                active: true,
                author: None,
                source: None,
            },
            DailyMessageCandidate {
                id: "team-a-humor".into(),
                team_id: Some("team-a".into()),
                text: "Réservé A".into(),
                origin: Some("Original".into()),
                culture: Some("Bureau".into()),
                country: None,
                theme: "Équipe".into(),
                tone: "Humour adulte".into(),
                active: true,
                author: None,
                source: None,
            },
            DailyMessageCandidate {
                id: "team-b-safe".into(),
                team_id: Some("team-b".into()),
                text: "Réservé B".into(),
                origin: Some("Original".into()),
                culture: Some("Bureau".into()),
                country: None,
                theme: "Équipe".into(),
                tone: "Humour".into(),
                active: true,
                author: None,
                source: None,
            },
        ]
    }

    fn base_config() -> DailyMessageSelectionConfig {
        DailyMessageSelectionConfig {
            team_id: "team-a".into(),
            enabled: true,
            mode: DailyMessageMode::DailyRandom,
            filter_themes: vec![],
            filter_tones: vec![],
            filter_origins: vec![],
            filter_cultures: vec![],
            filter_countries: vec![],
            manual_message_id: None,
        }
    }

    #[test]
    fn normalise_message_input() {
        let normalized = normalize_daily_message_input(&DailyMessageInput {
            team_id: Some(" team-a ".into()),
            text: "  Un   texte original. ".into(),
            origin: None,
            culture: Some(" Camerounaise ".into()),
            country: None,
            theme: "  Bonne humeur ".into(),
            tone: " Décalé ".into(),
            active: None,
            author: None,
            source: None,
        })
        .unwrap();
        assert_eq!(normalized.team_id.as_deref(), Some("team-a"));
        assert_eq!(normalized.text, "Un texte original.");
        assert_eq!(normalized.theme, "Bonne humeur");
        assert_eq!(normalized.tone, "Décalé");
        assert_eq!(normalized.culture.as_deref(), Some("Camerounaise"));
        assert!(normalized.active);
    }

    #[test]
    fn manual_required_and_daily_neutralises() {
        let err = normalize_daily_message_config_input(&DailyMessageConfigInput {
            team_id: "team-a".into(),
            enabled: None,
            label: Some("Message du jour".into()),
            mode: DailyMessageMode::Manual,
            filter_themes: vec![],
            filter_tones: vec![],
            filter_origins: vec![],
            filter_cultures: vec![],
            filter_countries: vec![],
            manual_message_id: None,
            appearance: None,
        })
        .unwrap_err();
        assert_eq!(err.code, "manual_message_required");

        let daily = normalize_daily_message_config_input(&DailyMessageConfigInput {
            team_id: "team-a".into(),
            enabled: None,
            label: Some("Message du jour".into()),
            mode: DailyMessageMode::DailyRandom,
            filter_themes: vec![],
            filter_tones: vec![],
            filter_origins: vec![],
            filter_cultures: vec![],
            filter_countries: vec![],
            manual_message_id: Some("old-choice".into()),
            appearance: None,
        })
        .unwrap();
        assert_eq!(daily.manual_message_id, None);
    }

    #[test]
    fn label_normalisation() {
        let mut input = DailyMessageConfigInput {
            team_id: "team-a".into(),
            enabled: None,
            label: None,
            mode: DailyMessageMode::DailyRandom,
            filter_themes: vec![],
            filter_tones: vec![],
            filter_origins: vec![],
            filter_cultures: vec![],
            filter_countries: vec![],
            manual_message_id: None,
            appearance: None,
        };
        assert_eq!(normalize_daily_message_config_input(&input).unwrap().label, None);
        input.label = Some("   ".into());
        assert_eq!(normalize_daily_message_config_input(&input).unwrap().label, None);
        input.label = Some("  Le mot du matin  ".into());
        assert_eq!(normalize_daily_message_config_input(&input).unwrap().label.as_deref(), Some("Le mot du matin"));
    }

    #[test]
    fn filters_case_insensitive() {
        let mut cfg = base_config();
        cfg.filter_tones = vec!["humour ADULTE".into()];
        cfg.filter_cultures = vec!["bureau".into()];
        let ids: Vec<String> =
            filter_daily_message_candidates(&candidates(), &cfg).iter().map(|c| c.id.clone()).collect();
        assert_eq!(ids, ["team-a-humor"]);
    }

    #[test]
    fn deterministic_regardless_order() {
        let first = select_daily_message(&candidates(), &base_config(), "2026-07-30").unwrap().unwrap().id;
        let mut reversed = candidates();
        reversed.reverse();
        let second = select_daily_message(&reversed, &base_config(), "2026-07-30").unwrap().unwrap().id;
        assert_eq!(second, first);
    }

    #[test]
    fn manual_scope_and_disabled() {
        let mut cfg = base_config();
        cfg.mode = DailyMessageMode::Manual;
        cfg.manual_message_id = Some("team-b-safe".into());
        assert!(select_daily_message(&candidates(), &cfg, "2026-07-30").unwrap().is_none());

        let mut cfg = base_config();
        cfg.mode = DailyMessageMode::Manual;
        cfg.filter_tones = vec!["Un filtre réservé au tirage".into()];
        cfg.manual_message_id = Some("team-a-humor".into());
        assert_eq!(select_daily_message(&candidates(), &cfg, "2026-07-30").unwrap().unwrap().id, "team-a-humor");

        let mut cfg = base_config();
        cfg.enabled = false;
        cfg.mode = DailyMessageMode::Manual;
        cfg.manual_message_id = Some("global-safe".into());
        assert!(select_daily_message(&candidates(), &cfg, "2026-07-30").unwrap().is_none());
    }

    #[test]
    fn invalid_civil_date() {
        let err = select_daily_message(&candidates(), &base_config(), "30/07/2026").unwrap_err();
        assert_eq!(err.code, "invalid_civil_date");
    }

    #[test]
    fn appearance_defaults_bounds_and_colors() {
        assert_eq!(normalize_hex_color(Some(" #aBc ")).unwrap().as_deref(), Some("#aabbcc"));
        assert_eq!(normalize_hex_color(Some(" #12AB34 ")).unwrap().as_deref(), Some("#12ab34"));
        assert_eq!(normalize_hex_color(Some("")).unwrap(), None);
        assert_eq!(normalize_daily_message_appearance(None).unwrap(), DEFAULT_LED_APPEARANCE.clone());
        let err = normalize_hex_color(Some("#12")).unwrap_err();
        assert_eq!(err.code, "invalid_color");
        let err = normalize_daily_message_appearance(Some(&DailyMessageAppearanceInput {
            bg_color: None,
            text_color: None,
            font_family: None,
            font_scale: Some(69),
            height: None,
        }))
        .unwrap_err();
        assert_eq!(err.code, "invalid_font_scale");
    }

    #[test]
    fn required_and_too_long_and_filters_limits() {
        let err = normalize_daily_message_input(&DailyMessageInput {
            team_id: None,
            text: " ".into(),
            origin: None,
            culture: None,
            country: None,
            theme: "x".into(),
            tone: "x".into(),
            active: None,
            author: None,
            source: None,
        })
        .unwrap_err();
        assert_eq!(err.code, "required_field");

        let err = normalize_daily_message_input(&DailyMessageInput {
            team_id: None,
            text: "x".repeat(501),
            origin: None,
            culture: None,
            country: None,
            theme: "x".into(),
            tone: "x".into(),
            active: None,
            author: None,
            source: None,
        })
        .unwrap_err();
        assert_eq!(err.code, "field_too_long");

        let mut input = DailyMessageConfigInput {
            team_id: "team-a".into(),
            enabled: None,
            label: None,
            mode: DailyMessageMode::DailyRandom,
            filter_themes: (0..31).map(|i| i.to_string()).collect(),
            filter_tones: vec![],
            filter_origins: vec![],
            filter_cultures: vec![],
            filter_countries: vec![],
            manual_message_id: None,
            appearance: None,
        };
        assert_eq!(normalize_daily_message_config_input(&input).unwrap_err().code, "too_many_filters");
        input.filter_themes = vec!["Équipe".into(), "équipe".into(), " Équipe ".into()];
        assert_eq!(normalize_daily_message_config_input(&input).unwrap().filter_themes, ["Équipe"]);
    }
}

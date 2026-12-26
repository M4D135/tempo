use crate::DomainError;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const FAMILY_LEAVE_VERIFIED_ON: &str = "2026-10-03";
pub const FAMILY_LEAVE_SOURCES: [&str; 3] = [
    "https://code.travail.gouv.fr/code-du-travail/l3142-4",
    "https://code.travail.gouv.fr/code-du-travail/l3142-1-1",
    "https://www.service-public.gouv.fr/particuliers/vosdroits/F34158",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FamilyLeaveEntry {
    pub code: &'static str,
    pub label: &'static str,
    pub max_days: u32,
    pub description: &'static str,
}

pub const FAMILY_LEAVE_CATALOG: &[FamilyLeaveEntry] = &[
    FamilyLeaveEntry {
        code: "FAM-MAR",
        label: "Mariage ou PACS (le salarié)",
        max_days: 4,
        description: "Mariage ou PACS du salarié — 4 jours, jour de l’événement inclus (L3142-4, 1°).",
    },
    FamilyLeaveEntry {
        code: "FAM-ENF-MAR",
        label: "Mariage d’un enfant",
        max_days: 1,
        description: "Mariage d’un enfant du salarié — 1 jour (L3142-4, 2°).",
    },
    FamilyLeaveEntry {
        code: "FAM-NAISS",
        label: "Naissance ou adoption",
        max_days: 3,
        description: "Naissance ou arrivée d’un enfant placé en vue de son adoption — 3 jours (L3142-4, 3° et 3° bis).",
    },
    FamilyLeaveEntry {
        code: "FAM-DEUIL-ENF",
        label: "Décès d’un enfant",
        max_days: 14,
        description: "Décès d’un enfant — 12 jours, 14 jours lorsque l’enfant a moins de 25 ans (L3142-4, 4°). S’ajoute au congé de deuil.",
    },
    FamilyLeaveEntry {
        code: "FAM-DEUIL-CONGE",
        label: "Congé de deuil (enfant de moins de 25 ans)",
        max_days: 8,
        description: "Décès d’un enfant de moins de 25 ans ou d’une personne de moins de 25 ans à charge effective et permanente — 8 jours, à prendre dans l’année suivant le décès, fractionnables (L3142-1-1).",
    },
    FamilyLeaveEntry {
        code: "FAM-DEUIL-CONJ",
        label: "Décès du conjoint, concubin ou partenaire",
        max_days: 3,
        description: "Décès du conjoint, du concubin ou du partenaire de PACS — 3 jours (L3142-4, 5°).",
    },
    FamilyLeaveEntry {
        code: "FAM-DEUIL-PAR",
        label: "Décès du père ou de la mère",
        max_days: 3,
        description: "Décès du père, de la mère — 3 jours (L3142-4, 5°).",
    },
    FamilyLeaveEntry {
        code: "FAM-DEUIL-BPAR",
        label: "Décès du beau-père ou de la belle-mère",
        max_days: 3,
        description: "Décès du beau-père, de la belle-mère — 3 jours (L3142-4, 5°).",
    },
    FamilyLeaveEntry {
        code: "FAM-DEUIL-FRAT",
        label: "Décès d’un frère ou d’une sœur",
        max_days: 3,
        description: "Décès d’un frère ou d’une sœur — 3 jours (L3142-4, 5°).",
    },
    FamilyLeaveEntry {
        code: "FAM-HAND",
        label: "Annonce handicap / pathologie / cancer (enfant)",
        max_days: 10,
        description: "Annonce de la survenue d’un handicap, d’une pathologie chronique nécessitant un apprentissage thérapeutique ou d’un cancer chez un enfant — 10 jours (L3142-4, 6°).",
    },
];

pub fn family_leave_catalog() -> Vec<FamilyLeaveEntry> {
    FAMILY_LEAVE_CATALOG.to_vec()
}
pub fn family_leave_by_code(code: &str) -> Option<&'static FamilyLeaveEntry> {
    FAMILY_LEAVE_CATALOG.iter().find(|e| e.code == code)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LegalTextKind {
    Privacy,
    Accessibility,
}
impl LegalTextKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Privacy => "privacy",
            Self::Accessibility => "accessibility",
        }
    }
    pub fn all() -> [Self; 2] {
        [Self::Privacy, Self::Accessibility]
    }
}
pub fn is_legal_text_kind(value: &str) -> bool {
    LegalTextKind::all().iter().any(|k| k.as_str() == value)
}
pub fn parse_legal_text_kind(value: &str) -> Option<LegalTextKind> {
    LegalTextKind::all().into_iter().find(|k| k.as_str() == value)
}
pub const LEGAL_TEXTS_SETTINGS_KEY: &str = "legalTexts";
pub const LEGAL_TEXT_MAX_LENGTH: usize = 20_000;
pub const WORKSPACE_CODE_MAX_LENGTH: usize = 200;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegalTextPage {
    pub path: String,
    pub title: String,
    pub link_label: String,
}
pub fn legal_text_page(kind: LegalTextKind) -> LegalTextPage {
    match kind {
        LegalTextKind::Privacy => LegalTextPage {
            path: "/confidentialite".into(),
            title: "Vos données personnelles".into(),
            link_label: "Données personnelles".into(),
        },
        LegalTextKind::Accessibility => LegalTextPage {
            path: "/accessibilite".into(),
            title: "Déclaration d’accessibilité".into(),
            link_label: "Accessibilité".into(),
        },
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegalText {
    pub body: String,
    pub updated_at: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LegalTexts {
    pub privacy: Option<LegalText>,
    pub accessibility: Option<LegalText>,
}
impl LegalTexts {
    pub fn get(&self, k: LegalTextKind) -> &Option<LegalText> {
        match k {
            LegalTextKind::Privacy => &self.privacy,
            LegalTextKind::Accessibility => &self.accessibility,
        }
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegalTextLink {
    pub kind: LegalTextKind,
    pub href: String,
    pub label: String,
    pub updated_at: String,
}

fn too_long() -> DomainError {
    DomainError::new(
        "legal_text_too_long",
        format!(
            "Le texte dépasse {} caractères : raccourcissez-le, par exemple en renvoyant vers un document de l’organisation.",
            format_fr(LEGAL_TEXT_MAX_LENGTH)
        ),
    )
}
fn format_fr(n: usize) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(' ');
        }
        out.push(c);
    }
    out
}
fn is_control(c: char) -> bool {
    ('\u{0}'..='\u{8}').contains(&c)
        || c == '\u{B}'
        || c == '\u{C}'
        || ('\u{E}'..='\u{1F}').contains(&c)
        || c == '\u{7F}'
}

pub fn normalize_legal_text_body(raw: &str) -> Result<Option<String>, DomainError> {
    if raw.chars().count() > LEGAL_TEXT_MAX_LENGTH * 2 {
        return Err(too_long());
    }
    let unified = raw.replace("\r\n", "\n").replace('\r', "\n");
    let filtered: String = unified.chars().filter(|&c| !is_control(c)).collect();
    let mut text = String::new();
    for line in filtered.split('\n') {
        let trimmed = line.trim_end_matches([' ', '\t']);
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(trimmed);
    }
    let mut collapsed = String::new();
    let mut blanks = 0usize;
    for ch in text.chars() {
        if ch == '\n' {
            blanks += 1;
            if blanks <= 2 {
                collapsed.push(ch);
            }
        } else {
            blanks = 0;
            collapsed.push(ch);
        }
    }
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > LEGAL_TEXT_MAX_LENGTH {
        return Err(too_long());
    }
    Ok(Some(trimmed.to_string()))
}

fn parse_instant(s: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(s).is_ok()
        || chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.fZ").is_ok()
        || chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f%z").is_ok()
}
fn legal_text_or_null(v: &serde_json::Value) -> Option<LegalText> {
    let o = v.as_object()?;
    let body = o.get("body")?.as_str()?;
    let updated = o.get("updatedAt")?.as_str()?;
    if body.trim().is_empty() || body.chars().count() > LEGAL_TEXT_MAX_LENGTH || !parse_instant(updated) {
        return None;
    }
    Some(LegalText { body: body.into(), updated_at: updated.into() })
}
pub fn read_legal_texts(settings: &serde_json::Value) -> LegalTexts {
    let stored = settings.as_object().and_then(|o| o.get(LEGAL_TEXTS_SETTINGS_KEY)).and_then(|v| v.as_object());
    let get = |k: &str| stored.and_then(|o| o.get(k)).and_then(legal_text_or_null);
    LegalTexts { privacy: get("privacy"), accessibility: get("accessibility") }
}
pub fn legal_texts_with(
    settings: &serde_json::Value,
    kind: LegalTextKind,
    text: Option<LegalText>,
) -> BTreeMap<&'static str, LegalText> {
    let cur = read_legal_texts(settings);
    let mut out = BTreeMap::new();
    for k in LegalTextKind::all() {
        let v = if k == kind { text.clone() } else { cur.get(k).clone() };
        if let Some(t) = v {
            out.insert(k.as_str(), t);
        }
    }
    out
}
pub fn legal_text_href(kind: LegalTextKind, slug: &str) -> String {
    format!(
        "{}?espace={}",
        legal_text_page(kind).path,
        url::form_urlencoded::byte_serialize(slug.as_bytes()).collect::<String>().replace('+', "%20")
    )
}
pub fn legal_text_links(slug: &str, texts: &LegalTexts) -> Vec<LegalTextLink> {
    LegalTextKind::all()
        .into_iter()
        .filter_map(|k| {
            texts.get(k).clone().map(|t| LegalTextLink {
                kind: k,
                href: legal_text_href(k, slug),
                label: legal_text_page(k).link_label,
                updated_at: t.updated_at,
            })
        })
        .collect()
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceCodeResult {
    Ok { slug: Option<String> },
    Invalid,
}
pub fn normalize_workspace_code(value: Option<&str>) -> WorkspaceCodeResult {
    let Some(v) = value else {
        return WorkspaceCodeResult::Ok { slug: None };
    };
    let slug = v.trim().to_lowercase();
    if slug.is_empty() {
        return WorkspaceCodeResult::Ok { slug: None };
    }
    if slug.chars().count() > WORKSPACE_CODE_MAX_LENGTH {
        WorkspaceCodeResult::Invalid
    } else {
        WorkspaceCodeResult::Ok { slug: Some(slug) }
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum LegalTextBlock {
    Heading { text: String },
    Paragraph { lines: Vec<String> },
    List { items: Vec<String> },
}
pub fn parse_legal_text_blocks(body: &str) -> Vec<LegalTextBlock> {
    let mut blocks = Vec::new();
    let mut para: Vec<String> = Vec::new();
    let mut list: Vec<String> = Vec::new();
    let flush = |blocks: &mut Vec<LegalTextBlock>, para: &mut Vec<String>, list: &mut Vec<String>| {
        if !para.is_empty() {
            blocks.push(LegalTextBlock::Paragraph { lines: std::mem::take(para) });
        }
        if !list.is_empty() {
            blocks.push(LegalTextBlock::List { items: std::mem::take(list) });
        }
    };
    for raw in body.split('\n') {
        let line = raw.trim();
        if line.is_empty() {
            flush(&mut blocks, &mut para, &mut list);
            continue;
        }
        let hashes: usize = line.bytes().take_while(|b| *b == b'#').count();
        if (1..=3).contains(&hashes) && line[hashes..].starts_with(char::from(0x20))
            || (1..=3).contains(&hashes) && line[hashes..].starts_with('\t')
        {
            flush(&mut blocks, &mut para, &mut list);
            blocks.push(LegalTextBlock::Heading { text: line[hashes..].trim().to_string() });
            continue;
        }
        let first = line.chars().next().unwrap_or('\0');
        if matches!(first, '-' | '*' | '•') && line[first.len_utf8()..].starts_with([' ', '\t']) {
            if !para.is_empty() {
                flush(&mut blocks, &mut para, &mut list);
            }
            list.push(line[first.len_utf8()..].trim().to_string());
            continue;
        }
        if !list.is_empty() {
            flush(&mut blocks, &mut para, &mut list);
        }
        para.push(line.to_string());
    }
    flush(&mut blocks, &mut para, &mut list);
    blocks
}

#[cfg(test)]
mod tests {
    use super::*;
    fn t(body: &str) -> LegalText {
        LegalText { body: body.into(), updated_at: "2026-10-04T08:00:00.000Z".into() }
    }
    #[test]
    fn catalog_frozen() {
        let m: BTreeMap<_, _> = FAMILY_LEAVE_CATALOG.iter().map(|e| (e.code, e.max_days)).collect();
        assert_eq!(m["FAM-MAR"], 4);
        assert_eq!(m["FAM-ENF-MAR"], 1);
        assert_eq!(m["FAM-NAISS"], 3);
        assert_eq!(m["FAM-DEUIL-ENF"], 14);
        assert_eq!(m["FAM-DEUIL-CONGE"], 8);
        assert_eq!(m["FAM-DEUIL-CONJ"], 3);
        assert_eq!(m["FAM-DEUIL-PAR"], 3);
        assert_eq!(m["FAM-DEUIL-BPAR"], 3);
        assert_eq!(m["FAM-DEUIL-FRAT"], 3);
        assert_eq!(m["FAM-HAND"], 10);
        assert_eq!(FAMILY_LEAVE_VERIFIED_ON, "2026-10-03");
        assert!(
            FAMILY_LEAVE_CATALOG
                .iter()
                .find(|e| e.code == "FAM-DEUIL-ENF")
                .unwrap()
                .description
                .contains("12 jours, 14 jours lorsque l’enfant a moins de 25 ans")
        );
    }
    #[test]
    fn normalize() {
        assert_eq!(
            normalize_legal_text_body("  ## Titre\r\n\r\n\r\n\r\nLigne\u{7} un   \r\n\tdeux\u{0} \n").unwrap(),
            Some("## Titre\n\nLigne un\n\tdeux".into())
        );
        assert_eq!(normalize_legal_text_body(" \n\r\n\t ").unwrap(), None);
        assert!(
            normalize_legal_text_body(&"a".repeat(LEGAL_TEXT_MAX_LENGTH)).unwrap().unwrap().len()
                == LEGAL_TEXT_MAX_LENGTH
        );
        assert_eq!(
            normalize_legal_text_body(&"a".repeat(LEGAL_TEXT_MAX_LENGTH + 1)).unwrap_err().code,
            "legal_text_too_long"
        );
    }
    #[test]
    fn read_defensive() {
        assert_eq!(read_legal_texts(&serde_json::json!({})), LegalTexts::default());
        assert_eq!(
            read_legal_texts(
                &serde_json::json!({"legalTexts":{"privacy":{"body":"   ","updatedAt":"2026-10-04T08:00:00.000Z"},"accessibility":{"body":"Texte","updatedAt":"pas une date"}}} )
            ),
            LegalTexts::default()
        );
    }
    #[test]
    fn replace_one() {
        let s = serde_json::json!({"legalTexts":{"privacy":t("Information"),"accessibility":t("Déclaration")}});
        assert_eq!(legal_texts_with(&s, LegalTextKind::Accessibility, None)["privacy"], t("Information"));
    }
    #[test]
    fn links_and_workspace() {
        assert_eq!(legal_text_href(LegalTextKind::Privacy, "service-sauge"), "/confidentialite?espace=service-sauge");
        assert_eq!(legal_text_href(LegalTextKind::Accessibility, "a&b"), "/accessibilite?espace=a%26b");
        assert_eq!(
            normalize_workspace_code(Some(" Service-Sauge ")),
            WorkspaceCodeResult::Ok { slug: Some("service-sauge".into()) }
        );
        assert_eq!(normalize_workspace_code(Some(&"x".repeat(201))), WorkspaceCodeResult::Invalid);
    }
    #[test]
    fn blocks() {
        assert_eq!(
            parse_legal_text_blocks(
                "## Responsable\nService RH\n\nDonnées :\n- identité\n* horaires\n• absences\nSuite\n\n### Droits"
            ),
            vec![
                LegalTextBlock::Heading { text: "Responsable".into() },
                LegalTextBlock::Paragraph { lines: vec!["Service RH".into()] },
                LegalTextBlock::Paragraph { lines: vec!["Données :".into()] },
                LegalTextBlock::List { items: vec!["identité".into(), "horaires".into(), "absences".into()] },
                LegalTextBlock::Paragraph { lines: vec!["Suite".into()] },
                LegalTextBlock::Heading { text: "Droits".into() }
            ]
        );
        assert_eq!(
            parse_legal_text_blocks("<script>alert(1)</script>\n#### pas un titre"),
            vec![LegalTextBlock::Paragraph {
                lines: vec!["<script>alert(1)</script>".into(), "#### pas un titre".into()]
            }]
        );
    }
}

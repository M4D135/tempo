use crate::DomainError;
use crate::school::is_school_holiday_zone;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;
use subtle::ConstantTimeEq;

pub const FIRST_RUN_SETUP_ID: &str = "instance";
pub const SETUP_CODE_ALPHABET: &str = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
pub const SETUP_CODE_LENGTH: usize = 8;
pub const SETUP_CODE_LEGACY_LENGTH: usize = 16;
pub const SETUP_CODE_INPUT_MAX: usize = 64;
pub const SETUP_PASSWORD_MIN: usize = 10;
pub const SETUP_PASSWORD_MAX: usize = 200;

// L’ancien installateur Linux encodait les mêmes 32 octets en hexadécimal.
pub(crate) fn sso_key(raw: &str) -> Option<[u8; 32]> {
    use base64::{
        Engine,
        engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
    };
    let v = raw.trim();
    if v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()) {
        let mut bytes = [0; 32];
        for (i, b) in bytes.iter_mut().enumerate() {
            *b = u8::from_str_radix(&v[2 * i..2 * i + 2], 16).ok()?
        }
        Some(bytes)
    } else {
        STANDARD.decode(v).or_else(|_| STANDARD_NO_PAD.decode(v)).ok()?.try_into().ok()
    }
}
pub fn normalize_setup_code(raw: &str) -> String {
    raw.to_uppercase().chars().filter(char::is_ascii_alphanumeric).collect()
}

pub fn is_well_formed_setup_code(raw: &str) -> bool {
    if raw.encode_utf16().count() > SETUP_CODE_INPUT_MAX {
        return false;
    }
    let normalized = normalize_setup_code(raw);
    (normalized.len() == SETUP_CODE_LENGTH || normalized.len() == SETUP_CODE_LEGACY_LENGTH)
        && normalized.chars().all(|c| SETUP_CODE_ALPHABET.contains(c))
}

pub fn format_setup_code(raw: &str) -> String {
    let normalized = normalize_setup_code(raw);
    normalized
        .as_bytes()
        .chunks(4)
        .map(|chunk| String::from_utf8_lossy(chunk).into_owned())
        .collect::<Vec<_>>()
        .join("-")
}

pub fn hash_setup_code(raw: &str) -> String {
    let digest = Sha256::digest(normalize_setup_code(raw).as_bytes());
    format!("{digest:x}")
}

pub fn generate_setup_code() -> String {
    let mut rng = rand::rng();
    let code: String = (0..SETUP_CODE_LENGTH)
        .map(|_| SETUP_CODE_ALPHABET.as_bytes()[rng.random_range(0..SETUP_CODE_ALPHABET.len())] as char)
        .collect();
    format_setup_code(&code)
}

pub fn is_setup_code_hash(value: &str) -> bool {
    value.len() == 64 && value.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

pub fn is_setup_organization_slug(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 3
        && bytes.len() <= 64
        && bytes.first().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.last().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

pub fn setup_code_matches(raw: &str, expected_hash: &str) -> bool {
    if !is_well_formed_setup_code(raw) || !is_setup_code_hash(expected_hash) {
        return false;
    }
    let actual = Sha256::digest(normalize_setup_code(raw).as_bytes());
    let expected_bytes: Vec<u8> = (0..expected_hash.len())
        .step_by(2)
        .filter_map(|i| u8::from_str_radix(&expected_hash[i..i + 2], 16).ok())
        .collect();
    if expected_bytes.len() != actual.len() {
        return false;
    }
    actual.as_slice().ct_eq(&expected_bytes).into()
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FirstRunSetupInput {
    pub code: String,
    pub organization_name: String,
    pub school_holidays_zone: String,
    pub first_name: String,
    pub last_name: String,
    pub email: String,
    pub password: String,
    pub password_confirmation: String,
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FirstRunSetupParsed {
    pub code: String,
    pub organization_name: String,
    pub school_holidays_zone: String,
    pub first_name: String,
    pub last_name: String,
    pub email: String,
    pub password: String,
    pub password_confirmation: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirstRunSetupError {
    pub field: &'static str,
    pub message: String,
}

impl fmt::Debug for FirstRunSetupInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FirstRunSetupInput")
            .field("code", &"<redacted>")
            .field("organizationName", &self.organization_name)
            .field("schoolHolidaysZone", &self.school_holidays_zone)
            .field("firstName", &self.first_name)
            .field("lastName", &self.last_name)
            .field("email", &self.email)
            .field("password", &"<redacted>")
            .field("passwordConfirmation", &"<redacted>")
            .finish()
    }
}

impl fmt::Debug for FirstRunSetupParsed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FirstRunSetupParsed")
            .field("code", &"<redacted>")
            .field("organizationName", &self.organization_name)
            .field("schoolHolidaysZone", &self.school_holidays_zone)
            .field("firstName", &self.first_name)
            .field("lastName", &self.last_name)
            .field("email", &self.email)
            .field("password", &"<redacted>")
            .field("passwordConfirmation", &"<redacted>")
            .finish()
    }
}

fn single_line(
    label: &'static str,
    field: &'static str,
    value: &str,
    max: usize,
    min: usize,
) -> Result<String, FirstRunSetupError> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.encode_utf16().count() < min {
        return Err(FirstRunSetupError {
            field,
            message: if !trimmed.is_empty() && min > 1 {
                format!("{label} trop court ({min} caractères au moins).")
            } else {
                format!("{label} requis.")
            },
        });
    }
    if trimmed.encode_utf16().count() > max {
        return Err(FirstRunSetupError { field, message: format!("{label} trop long ({max} caractères au plus).") });
    }
    if trimmed.chars().any(|c| (c as u32) <= 0x1f || (c as u32) == 0x7f) {
        return Err(FirstRunSetupError { field, message: format!("{label} : caractères non autorisés.") });
    }
    Ok(trimmed.to_string())
}

pub(crate) fn valid_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    let Some((_, suffix)) = domain.rsplit_once('.') else {
        return false;
    };
    !local.starts_with('.')
        && !local.contains("..")
        && local.bytes().all(|b| b.is_ascii_alphanumeric() || b"._%+-'".contains(&b))
        && local.as_bytes().last().is_some_and(|b| b.is_ascii_alphanumeric() || b"_%+-".contains(b))
        && suffix.len() >= 2
        && suffix.bytes().all(|b| b.is_ascii_alphabetic())
        && domain.split('.').all(|label| {
            label.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

pub fn parse_first_run_setup(input: &FirstRunSetupInput) -> Result<FirstRunSetupParsed, FirstRunSetupError> {
    if input.code.encode_utf16().count() > SETUP_CODE_INPUT_MAX {
        return Err(FirstRunSetupError { field: "code", message: "Code d’installation invalide.".to_string() });
    }
    let organization_name = single_line("Nom de l’organisation", "organizationName", &input.organization_name, 120, 2)?;
    if input.school_holidays_zone.encode_utf16().count() > 16 {
        return Err(FirstRunSetupError {
            field: "schoolHolidaysZone",
            message: "Zone de vacances scolaires inconnue.".to_string(),
        });
    }
    if !input.school_holidays_zone.is_empty() && !is_school_holiday_zone(&input.school_holidays_zone) {
        return Err(FirstRunSetupError {
            field: "schoolHolidaysZone",
            message: "Zone de vacances scolaires inconnue.".to_string(),
        });
    }
    let first_name = single_line("Prénom", "firstName", &input.first_name, 80, 1)?;
    let last_name = single_line("Nom", "lastName", &input.last_name, 80, 1)?;
    let email = input.email.trim().to_lowercase();
    if email.encode_utf16().count() > 200 {
        return Err(FirstRunSetupError { field: "email", message: "Adresse email trop longue.".to_string() });
    }
    if !valid_email(&email) {
        return Err(FirstRunSetupError { field: "email", message: "Adresse email invalide.".to_string() });
    }
    if input.password.encode_utf16().count() < SETUP_PASSWORD_MIN {
        return Err(FirstRunSetupError {
            field: "password",
            message: format!("Le mot de passe doit contenir au moins {SETUP_PASSWORD_MIN} caractères."),
        });
    }
    if input.password.encode_utf16().count() > SETUP_PASSWORD_MAX {
        return Err(FirstRunSetupError { field: "password", message: "Mot de passe trop long.".to_string() });
    }
    if input.password_confirmation.encode_utf16().count() > SETUP_PASSWORD_MAX {
        return Err(FirstRunSetupError {
            field: "passwordConfirmation",
            message: "Mot de passe trop long.".to_string(),
        });
    }
    if input.password != input.password_confirmation {
        return Err(FirstRunSetupError {
            field: "passwordConfirmation",
            message: "Les deux mots de passe ne sont pas identiques.".to_string(),
        });
    }
    Ok(FirstRunSetupParsed {
        code: input.code.clone(),
        organization_name,
        school_holidays_zone: input.school_holidays_zone.clone(),
        first_name,
        last_name,
        email,
        password: input.password.clone(),
        password_confirmation: input.password_confirmation.clone(),
    })
}

pub fn validate_first_run_setup(input: &FirstRunSetupInput) -> Result<(), DomainError> {
    parse_first_run_setup(input).map(|_| ()).map_err(|error| DomainError::new("invalid_first_run_setup", error.message))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid() -> FirstRunSetupInput {
        FirstRunSetupInput {
            code: "ABCD-EFGH".to_string(),
            organization_name: "  Atelier Dupont  ".to_string(),
            school_holidays_zone: "B".to_string(),
            first_name: " Camille ".to_string(),
            last_name: "Martin".to_string(),
            email: "  Camille.Martin@Atelier.FR ".to_string(),
            password: "un-mot-de-passe-solide".to_string(),
            password_confirmation: "un-mot-de-passe-solide".to_string(),
        }
    }

    #[test]
    fn normalisation_et_format() {
        assert_eq!(normalize_setup_code("abcd efgh-jkmn_pqrs"), "ABCDEFGHJKMNPQRS");
        assert_eq!(format_setup_code("abcdefgh"), "ABCD-EFGH");
        assert_eq!(format_setup_code("abcdefghjkmnpqrs"), "ABCD-EFGH-JKMN-PQRS");
        assert_eq!(hash_setup_code("abcd efgh"), hash_setup_code("ABCD-EFGH"));
        assert_eq!(hash_setup_code("ABCD-EFGH").len(), 64);
    }

    #[test]
    fn forme() {
        assert!(is_well_formed_setup_code("ABCD-EFGH"));
        assert!(is_well_formed_setup_code("ABCD-EFGH-JKMN-PQRS"));
        for wrong in ["ABCD-EFG", "ABCD-EFGH-J", "ABCD-EFGH-JKMN", "ABCD-EFGH-JKMN-PQR", "ABCD-EFGH-JKMN-PQRST"] {
            assert!(!is_well_formed_setup_code(wrong), "{wrong}");
        }
        for ambiguous in ["0", "O", "1", "I", "L"] {
            assert!(!is_well_formed_setup_code(&format!("{ambiguous}BCD-EFGH")), "{ambiguous}");
        }
        assert!(!is_well_formed_setup_code(&format!("ABCD-EFGH{}", " ".repeat(80))));
        assert_eq!(SETUP_CODE_ALPHABET.len(), 31);
        assert_eq!((SETUP_CODE_LENGTH, SETUP_CODE_LEGACY_LENGTH), (8, 16));
    }

    #[test]
    fn generation() {
        let codes: Vec<String> = (0..50).map(|_| generate_setup_code()).collect();
        let unique: std::collections::HashSet<&String> = codes.iter().collect();
        assert_eq!(unique.len(), 50);
        for code in &codes {
            assert!(is_well_formed_setup_code(code));
            let parts: Vec<&str> = code.split('-').collect();
            assert_eq!(parts.len(), 2);
            assert!(parts.iter().all(|part| part.len() == 4 && part.chars().all(|c| SETUP_CODE_ALPHABET.contains(c))));
        }
    }

    #[test]
    fn empreinte() {
        let hash = hash_setup_code("ABCD-EFGH");
        assert_eq!(hash.len(), 64);
        assert!(is_setup_code_hash(&hash));
        assert!(setup_code_matches("ABCD-EFGH", &hash));
        assert!(setup_code_matches("abcd efgh", &hash));
        assert!(!setup_code_matches("ABCD-EFGJ", &hash));
        assert!(!setup_code_matches("ABCD-EFGH-JKMN-PQRS", &hash));
        assert!(setup_code_matches("ABCD-EFGH-JKMN-PQRS", &hash_setup_code("ABCD-EFGH-JKMN-PQRS")));
        assert!(!setup_code_matches("", &hash));
        assert!(!setup_code_matches("ABCD-EFGH", ""));
        assert!(!setup_code_matches("ABCD-EFGH", &hash.to_uppercase()));
        assert!(!is_setup_code_hash(&format!("{hash}0")));
    }

    #[test]
    fn slug() {
        assert!(is_setup_organization_slug("tempo"));
        assert!(is_setup_organization_slug("atelier-dupont-2"));
        for refused in ["ab", "-tempo", "tempo-", "Tempo", "tempo lan"] {
            assert!(!is_setup_organization_slug(refused), "{refused}");
        }
        assert!(!is_setup_organization_slug(&"a".repeat(65)));
    }

    #[test]
    fn saisie_normalisee() {
        let parsed = parse_first_run_setup(&valid()).unwrap();
        assert_eq!(parsed.organization_name, "Atelier Dupont");
        assert_eq!(parsed.first_name, "Camille");
        assert_eq!(parsed.email, "camille.martin@atelier.fr");
        let mut spaced = valid();
        spaced.password = "  Passe Phrase  ".to_string();
        spaced.password_confirmation = "  Passe Phrase  ".to_string();
        assert_eq!(parse_first_run_setup(&spaced).unwrap().password, "  Passe Phrase  ");
        let mut disabled = valid();
        disabled.school_holidays_zone = String::new();
        assert_eq!(parse_first_run_setup(&disabled).unwrap().school_holidays_zone, "");
        let mut unknown = valid();
        unknown.school_holidays_zone = "Z".to_string();
        assert!(parse_first_run_setup(&unknown).is_err());
    }

    #[test]
    fn refus() {
        let mut short = valid();
        short.password = "court".to_string();
        short.password_confirmation = "court".to_string();
        assert!(parse_first_run_setup(&short).unwrap_err().message.contains("au moins 10 caractères"));
        let mut mismatch = valid();
        mismatch.password_confirmation = "un-autre-mot-de-passe".to_string();
        assert!(parse_first_run_setup(&mismatch).unwrap_err().message.contains("identiques"));
        let mut bad_email = valid();
        bad_email.email = "camille".to_string();
        assert!(parse_first_run_setup(&bad_email).unwrap_err().message.contains("Adresse email invalide"));
        let mut empty_org = valid();
        empty_org.organization_name = "   ".to_string();
        assert!(parse_first_run_setup(&empty_org).is_err());
        let mut empty_first = valid();
        empty_first.first_name = String::new();
        assert!(parse_first_run_setup(&empty_first).unwrap_err().message.contains("Prénom requis"));
        let mut control = valid();
        control.last_name = "Mar\u{7}tin".to_string();
        assert!(parse_first_run_setup(&control).unwrap_err().message.contains("caractères non autorisés"));
        let mut long_password = valid();
        long_password.password = "x".repeat(201);
        long_password.password_confirmation = "x".repeat(201);
        assert!(parse_first_run_setup(&long_password).is_err());
        let mut long_org = valid();
        long_org.organization_name = "x".repeat(121);
        assert!(parse_first_run_setup(&long_org).is_err());
        let mut long_code = valid();
        long_code.code = "A".repeat(65);
        assert!(parse_first_run_setup(&long_code).is_err());
    }

    #[test]
    fn debug_ne_fuite_pas() {
        let debug = format!("{:?}", valid());
        assert!(debug.contains("<redacted>"));
        assert!(!debug.contains("un-mot-de-passe-solide"));
        assert!(!debug.contains("ABCD-EFGH"));
    }
}

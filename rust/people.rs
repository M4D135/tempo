use crate::DomainError;
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};

pub const EMAIL_MAX_LENGTH: usize = 320;
pub const HANDLE_MAX_LENGTH: usize = 64;
pub const MAX_AVATAR_EDGE: u32 = 4096;
pub const MAX_AVATAR_PIXELS: u64 = 16_777_216;
pub const MAX_AVATAR_FRAMES: u32 = 240;
pub const MAX_AVATAR_DECODED_PIXELS: u64 = 120_000_000;

pub fn is_valid_iso_date(s: &str) -> bool {
    parse_iso_date(s).is_some()
}

pub fn parse_iso_date(s: &str) -> Option<NaiveDate> {
    let b = s.as_bytes();
    if b.len() != 10
        || b[4] != b'-'
        || b[7] != b'-'
        || !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
    {
        return None;
    }
    NaiveDate::parse_from_str(s, "%Y-%m-%d")
        .ok()
        .filter(|_| s.len() == 10 && s.as_bytes().get(4) == Some(&b'-') && s.as_bytes().get(7) == Some(&b'-'))
}

pub fn assert_iso_date(s: &str) -> Result<String, DomainError> {
    if is_valid_iso_date(s) {
        Ok(s.to_owned())
    } else {
        Err(DomainError::new("invalid_date", format!("Date civile invalide : {s}")))
    }
}

pub fn birth_date_validation_error(value: &str, today: &str) -> Option<&'static str> {
    if value.is_empty() {
        return None;
    }
    if !is_valid_iso_date(value) {
        return Some("Saisissez une date de naissance valide.");
    }
    if value > today {
        return Some("La date de naissance ne peut pas être dans le futur.");
    }
    None
}

pub fn birthday_date_for_year(birth_date: &str, year: i32) -> Result<NaiveDate, DomainError> {
    if !is_valid_iso_date(birth_date) {
        return Err(DomainError::new("invalid_birth_date", "Date de naissance invalide."));
    }
    if !(1..=9999).contains(&year) {
        return Err(DomainError::new("invalid_year", "Année invalide."));
    }
    let month: u32 = birth_date[5..7].parse().map_err(|_| DomainError::new("invalid_year", "Année invalide."))?;
    let day: u32 = birth_date[8..10].parse().map_err(|_| DomainError::new("invalid_year", "Année invalide."))?;
    if let Some(d) = NaiveDate::from_ymd_opt(year, month, day) {
        return Ok(d);
    }
    if month == 2
        && day == 29
        && let Some(d) = NaiveDate::from_ymd_opt(year, 2, 28)
    {
        return Ok(d);
    }
    Err(DomainError::new("invalid_birthday", "Date anniversaire invalide."))
}

pub fn birthday_date_for_month(birth_date: &str, month: &str) -> Result<Option<NaiveDate>, DomainError> {
    let b = month.as_bytes();
    if b.len() != 7 || b[4] != b'-' || !b.iter().enumerate().all(|(i, c)| i == 4 || c.is_ascii_digit()) {
        return Err(DomainError::new("invalid_month", "Mois invalide."));
    }
    let year: i32 = month[0..4].parse().map_err(|_| DomainError::new("invalid_month", "Mois invalide."))?;
    let occurrence = birthday_date_for_year(birth_date, year)?;
    if format!("{:04}-{:02}", occurrence.year(), occurrence.month()) == month { Ok(Some(occurrence)) } else { Ok(None) }
}

pub fn person_display_name(first_name: &str, last_name: Option<&str>) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let first = first_name.trim();
    if !first.is_empty() {
        parts.push(first);
    }
    if let Some(last) = last_name.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(last);
    }
    parts.join(" ")
}

pub fn is_email_like(value: &str) -> bool {
    if value.encode_utf16().count() > EMAIL_MAX_LENGTH || value.chars().any(char::is_whitespace) {
        return false;
    }
    let mut parts = value.splitn(2, '@');
    let local = parts.next().unwrap_or("");
    let rest = match parts.next() {
        Some(r) => r,
        None => return false,
    };
    if local.is_empty() || rest.is_empty() || rest.contains('@') {
        return false;
    }
    rest.char_indices().any(|(i, c)| c == '.' && i > 0 && i + 1 < rest.len())
}

pub fn is_login_handle(value: &str) -> bool {
    if value.is_empty() || value.chars().count() > HANDLE_MAX_LENGTH {
        return false;
    }
    let bytes = value.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    if !bytes[bytes.len() - 1].is_ascii_lowercase() && !bytes[bytes.len() - 1].is_ascii_digit() {
        return false;
    }
    value.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

pub fn is_acceptable_login(value: &str) -> bool {
    is_email_like(value) || is_login_handle(value)
}

pub fn normalize_login(raw: &str) -> String {
    raw.trim().to_lowercase()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarFraming {
    pub zoom: f64,
    pub offset_x: i32,
    pub offset_y: i32,
}

impl Default for AvatarFraming {
    fn default() -> Self {
        Self { zoom: 1.0, offset_x: 0, offset_y: 0 }
    }
}

pub const DEFAULT_AVATAR_FRAMING: AvatarFraming = AvatarFraming { zoom: 1.0, offset_x: 0, offset_y: 0 };

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AvatarImageExtension {
    #[serde(rename = ".png")]
    Png,
    #[serde(rename = ".jpg")]
    Jpg,
    #[serde(rename = ".webp")]
    Webp,
    #[serde(rename = ".gif")]
    Gif,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarImageMetadata {
    pub width: u32,
    pub height: u32,
    pub frames: u32,
    pub decoded_pixels: u64,
}

pub fn normalize_avatar_framing(input: AvatarFraming) -> Result<AvatarFraming, DomainError> {
    if !input.zoom.is_finite() || input.zoom < 0.7 || input.zoom > 2.5 {
        return Err(DomainError::new("invalid_avatar_framing", "Le zoom doit être compris entre 70 % et 250 %."));
    }
    if !(-100..=100).contains(&input.offset_x) {
        return Err(DomainError::new("invalid_avatar_framing", "Le déplacement horizontal est invalide."));
    }
    if !(-100..=100).contains(&input.offset_y) {
        return Err(DomainError::new("invalid_avatar_framing", "Le déplacement vertical est invalide."));
    }
    Ok(AvatarFraming { zoom: (input.zoom * 100.0).round() / 100.0, offset_x: input.offset_x, offset_y: input.offset_y })
}

pub fn normalize_avatar_emoji(value: &str) -> Result<String, DomainError> {
    let emoji = value.trim();
    use std::sync::LazyLock;
    use unicode_segmentation::UnicodeSegmentation;
    static EMOJI: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"[\p{Emoji}\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Presentation}]")
            .expect("Unicode emoji properties")
    });
    if emoji.encode_utf16().count() > 32 || emoji.graphemes(true).count() != 1 || !EMOJI.is_match(emoji) {
        return Err(DomainError::new("invalid_avatar_emoji", "Choisissez ou collez un seul emoji."));
    }
    Ok(emoji.to_owned())
}

pub fn sniff_avatar_image(bytes: &[u8]) -> Option<AvatarImageExtension> {
    if bytes.len() > 8 && bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4e && bytes[3] == 0x47 {
        return Some(AvatarImageExtension::Png);
    }
    if bytes.len() > 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return Some(AvatarImageExtension::Jpg);
    }
    if bytes.len() > 12
        && bytes[0] == 0x52
        && bytes[1] == 0x49
        && bytes[2] == 0x46
        && bytes[3] == 0x46
        && bytes[8] == 0x57
        && bytes[9] == 0x45
        && bytes[10] == 0x42
        && bytes[11] == 0x50
    {
        return Some(AvatarImageExtension::Webp);
    }
    if bytes.len() > 6
        && bytes[0] == 0x47
        && bytes[1] == 0x49
        && bytes[2] == 0x46
        && bytes[3] == 0x38
        && (bytes[4] == 0x37 || bytes[4] == 0x39)
        && bytes[5] == 0x61
    {
        return Some(AvatarImageExtension::Gif);
    }
    None
}

fn u16_be(b: &[u8], o: usize) -> Option<u32> {
    Some(u16::from_be_bytes(b.get(o..o + 2)?.try_into().ok()?) as u32)
}
fn u16_le(b: &[u8], o: usize) -> Option<u32> {
    Some(u16::from_le_bytes(b.get(o..o + 2)?.try_into().ok()?) as u32)
}
fn u24_le(b: &[u8], o: usize) -> Option<u32> {
    Some(*b.get(o)? as u32 | ((*b.get(o + 1)? as u32) << 8) | ((*b.get(o + 2)? as u32) << 16))
}
fn u32_be(b: &[u8], o: usize) -> Option<u32> {
    Some(
        (*b.get(o)? as u32) << 24
            | (*b.get(o + 1)? as u32) << 16
            | (*b.get(o + 2)? as u32) << 8
            | *b.get(o + 3)? as u32,
    )
}
fn u32_le(b: &[u8], o: usize) -> Option<u32> {
    Some(
        *b.get(o)? as u32
            | (*b.get(o + 1)? as u32) << 8
            | (*b.get(o + 2)? as u32) << 16
            | (*b.get(o + 3)? as u32) << 24,
    )
}
fn ascii(b: &[u8], o: usize, len: usize) -> Option<String> {
    let s = b.get(o..o + len)?;
    if s.iter().all(|c| c.is_ascii()) { Some(String::from_utf8_lossy(s).into_owned()) } else { None }
}

fn png_metadata(bytes: &[u8]) -> Result<AvatarImageMetadata, DomainError> {
    if bytes.len() < 24 || ascii(bytes, 12, 4).as_deref() != Some("IHDR") {
        return Err(DomainError::new("invalid_avatar_image", "Le fichier PNG est incomplet."));
    }
    let width =
        u32_be(bytes, 16).ok_or_else(|| DomainError::new("invalid_avatar_image", "Le fichier PNG est incomplet."))?;
    let height =
        u32_be(bytes, 20).ok_or_else(|| DomainError::new("invalid_avatar_image", "Le fichier PNG est incomplet."))?;
    let mut declared: Option<u32> = None;
    let mut actual = 0u32;
    let mut decoded = 0u64;
    let mut offset = 8usize;
    while offset + 12 <= bytes.len() {
        let Some(length) = u32_be(bytes, offset) else { break };
        let length = length as usize;
        if length > bytes.len() - offset - 12 {
            break;
        }
        let typ = ascii(bytes, offset + 4, 4).unwrap_or_default();
        if typ == "acTL" && length >= 8 {
            declared = u32_be(bytes, offset + 8);
        } else if typ == "fcTL" && length >= 26 {
            let fw = u32_be(bytes, offset + 12).unwrap_or(0);
            let fh = u32_be(bytes, offset + 16).unwrap_or(0);
            let fx = u32_be(bytes, offset + 20).unwrap_or(0);
            let fy = u32_be(bytes, offset + 24).unwrap_or(0);
            if fw < 1
                || fh < 1
                || fx.checked_add(fw).is_none_or(|v| v > width)
                || fy.checked_add(fh).is_none_or(|v| v > height)
            {
                return Err(DomainError::new(
                    "invalid_avatar_image",
                    "Une image de l’animation PNG dépasse son canevas.",
                ));
            }
            actual += 1;
            decoded += fw as u64 * fh as u64;
        }
        offset += 12 + length;
    }
    if let Some(d) = declared {
        if d < 1 || actual != d {
            return Err(DomainError::new(
                "invalid_avatar_image",
                "Le nombre d’images de l’animation PNG est incohérent.",
            ));
        }
        return Ok(AvatarImageMetadata { width, height, frames: actual, decoded_pixels: decoded });
    }
    Ok(AvatarImageMetadata { width, height, frames: 1, decoded_pixels: width as u64 * height as u64 })
}

fn jpeg_metadata(bytes: &[u8]) -> Result<AvatarImageMetadata, DomainError> {
    let mut offset = 2usize;
    while offset + 9 < bytes.len() {
        if bytes.get(offset) != Some(&0xff) {
            offset += 1;
            continue;
        }
        let Some(marker) = bytes.get(offset + 1).copied() else { break };
        offset += 2;
        if marker == 0xd8 || marker == 0xd9 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        let Some(length) = u16_be(bytes, offset) else { break };
        if length < 2 || offset + length as usize > bytes.len() {
            break;
        }
        let is_sof = (0xc0..=0xcf).contains(&marker) && ![0xc4, 0xc8, 0xcc].contains(&marker);
        if is_sof && length >= 7 {
            let h = u16_be(bytes, offset + 3).unwrap_or(0);
            let w = u16_be(bytes, offset + 5).unwrap_or(0);
            return Ok(AvatarImageMetadata { width: w, height: h, frames: 1, decoded_pixels: w as u64 * h as u64 });
        }
        offset += length as usize;
    }
    Err(DomainError::new("invalid_avatar_image", "Les dimensions du fichier JPEG sont illisibles."))
}

fn skip_gif_sub_blocks(bytes: &[u8], mut offset: usize) -> Result<usize, DomainError> {
    while offset < bytes.len() {
        let Some(len) = bytes.get(offset).copied() else { break };
        offset += 1;
        if len == 0 {
            return Ok(offset);
        }
        if offset + len as usize > bytes.len() {
            return Err(DomainError::new("invalid_avatar_image", "Le fichier GIF est incomplet."));
        }
        offset += len as usize;
    }
    Err(DomainError::new("invalid_avatar_image", "Le fichier GIF est incomplet."))
}

fn gif_metadata(bytes: &[u8]) -> Result<AvatarImageMetadata, DomainError> {
    if bytes.len() < 13 {
        return Err(DomainError::new("invalid_avatar_image", "Le fichier GIF est incomplet."));
    }
    let width = u16_le(bytes, 6).unwrap_or(0);
    let height = u16_le(bytes, 8).unwrap_or(0);
    let global_table = if bytes[10] & 0x80 != 0 { 3 * 2usize.pow(((bytes[10] & 0x07) + 1) as u32) } else { 0 };
    let mut offset = 13 + global_table;
    let mut frames = 0u32;
    let mut decoded = 0u64;
    while offset < bytes.len() {
        let Some(block) = bytes.get(offset).copied() else { break };
        offset += 1;
        if block == 0x3b {
            break;
        }
        if block == 0x21 {
            if offset >= bytes.len() {
                return Err(DomainError::new("invalid_avatar_image", "Le fichier GIF est incomplet."));
            }
            offset += 1;
            offset = skip_gif_sub_blocks(bytes, offset)?;
            continue;
        }
        if block != 0x2c || offset + 9 > bytes.len() {
            return Err(DomainError::new("invalid_avatar_image", "La structure du fichier GIF est invalide."));
        }
        let fx = u16_le(bytes, offset).unwrap_or(0);
        let fy = u16_le(bytes, offset + 2).unwrap_or(0);
        let fw = u16_le(bytes, offset + 4).unwrap_or(0);
        let fh = u16_le(bytes, offset + 6).unwrap_or(0);
        if fw < 1
            || fh < 1
            || fx.checked_add(fw).is_none_or(|v| v > width)
            || fy.checked_add(fh).is_none_or(|v| v > height)
        {
            return Err(DomainError::new("invalid_avatar_image", "Une image du GIF dépasse son canevas."));
        }
        frames += 1;
        decoded += fw as u64 * fh as u64;
        let flags = bytes[offset + 8];
        offset += 9;
        if flags & 0x80 != 0 {
            offset += 3 * 2usize.pow(((flags & 0x07) + 1) as u32);
        }
        if offset >= bytes.len() {
            return Err(DomainError::new("invalid_avatar_image", "Le fichier GIF est incomplet."));
        }
        offset += 1;
        offset = skip_gif_sub_blocks(bytes, offset)?;
    }
    if frames == 0 {
        return Err(DomainError::new("invalid_avatar_image", "Le GIF ne contient aucune image."));
    }
    Ok(AvatarImageMetadata { width, height, frames, decoded_pixels: decoded })
}

fn webp_metadata(bytes: &[u8]) -> Result<AvatarImageMetadata, DomainError> {
    if bytes.len() < 30 {
        return Err(DomainError::new("invalid_avatar_image", "Le fichier WebP est incomplet."));
    }
    let mut width = 0u32;
    let mut height = 0u32;
    let mut frames = 0u32;
    let mut decoded = 0u64;
    let mut rects: Vec<(u32, u32, u32, u32)> = Vec::new();
    let mut offset = 12usize;
    while offset + 8 <= bytes.len() {
        let typ = ascii(bytes, offset, 4).unwrap_or_default();
        let Some(length) = u32_le(bytes, offset + 4) else { break };
        let data_offset = offset + 8;
        if length as usize > bytes.len() - data_offset {
            break;
        }
        if typ == "VP8X" && length >= 10 {
            width = u24_le(bytes, data_offset + 4).map(|v| v + 1).unwrap_or(0);
            height = u24_le(bytes, data_offset + 7).map(|v| v + 1).unwrap_or(0);
        } else if typ == "VP8 " && width == 0 && length >= 10 {
            width = u16_le(bytes, data_offset + 6).map(|v| v & 0x3fff).unwrap_or(0);
            height = u16_le(bytes, data_offset + 8).map(|v| v & 0x3fff).unwrap_or(0);
        } else if typ == "VP8L" && width == 0 && length >= 5 && bytes.get(data_offset) == Some(&0x2f) {
            let b1 = *bytes.get(data_offset + 1).unwrap_or(&0);
            let b2 = *bytes.get(data_offset + 2).unwrap_or(&0);
            let b3 = *bytes.get(data_offset + 3).unwrap_or(&0);
            let b4 = *bytes.get(data_offset + 4).unwrap_or(&0);
            width = 1 + b1 as u32 + (((b2 & 0x3f) as u32) << 8);
            height = 1 + ((b2 >> 6) as u32) + ((b3 as u32) << 2) + (((b4 & 0x0f) as u32) << 10);
        } else if typ == "ANMF" {
            if length < 16 {
                return Err(DomainError::new("invalid_avatar_image", "Une image de l’animation WebP est incomplète."));
            }
            rects.push((
                u24_le(bytes, data_offset).map(|v| v * 2).unwrap_or(0),
                u24_le(bytes, data_offset + 3).map(|v| v * 2).unwrap_or(0),
                u24_le(bytes, data_offset + 6).map(|v| v + 1).unwrap_or(0),
                u24_le(bytes, data_offset + 9).map(|v| v + 1).unwrap_or(0),
            ));
            frames += 1;
        }
        offset = data_offset + length as usize + (length as usize % 2);
    }
    if width == 0 || height == 0 {
        return Err(DomainError::new("invalid_avatar_image", "Les dimensions du fichier WebP sont illisibles."));
    }
    for &(x, y, w, h) in &rects {
        if w < 1 || h < 1 || x.checked_add(w).is_none_or(|v| v > width) || y.checked_add(h).is_none_or(|v| v > height) {
            return Err(DomainError::new("invalid_avatar_image", "Une image de l’animation WebP dépasse son canevas."));
        }
        decoded += w as u64 * h as u64;
    }
    Ok(AvatarImageMetadata {
        width,
        height,
        frames: frames.max(1),
        decoded_pixels: if frames > 0 { decoded } else { width as u64 * height as u64 },
    })
}

pub fn validate_avatar_image_metadata(
    bytes: &[u8],
    extension: AvatarImageExtension,
) -> Result<AvatarImageMetadata, DomainError> {
    let metadata = match extension {
        AvatarImageExtension::Png => png_metadata(bytes)?,
        AvatarImageExtension::Jpg => jpeg_metadata(bytes)?,
        AvatarImageExtension::Gif => gif_metadata(bytes)?,
        AvatarImageExtension::Webp => webp_metadata(bytes)?,
    };
    let pixels = metadata.width as u64 * metadata.height as u64;
    if metadata.width < 1
        || metadata.height < 1
        || metadata.width > MAX_AVATAR_EDGE
        || metadata.height > MAX_AVATAR_EDGE
        || pixels > MAX_AVATAR_PIXELS
    {
        return Err(DomainError::new(
            "invalid_avatar_image",
            "L’image est trop grande (4 096 px par côté et 16 mégapixels maximum).",
        ));
    }
    if metadata.frames < 1 || metadata.frames > MAX_AVATAR_FRAMES || metadata.decoded_pixels > MAX_AVATAR_DECODED_PIXELS
    {
        return Err(DomainError::new("invalid_avatar_image", "L’animation est trop longue ou trop lourde à afficher."));
    }
    Ok(metadata)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    #[test]
    fn birthdays() {
        assert_eq!(birth_date_validation_error("1992-07-14", "2026-07-28"), None);
        assert_eq!(birth_date_validation_error("", "2026-07-28"), None);
        assert!(birth_date_validation_error("2026-02-30", "2026-07-28").is_some());
        assert!(birth_date_validation_error("2026-08-01", "2026-07-28").is_some());
        assert_eq!(birthday_date_for_year("1989-07-14", 2026).unwrap(), d("2026-07-14"));
        assert_eq!(birthday_date_for_month("1989-07-14", "2026-07").unwrap(), Some(d("2026-07-14")));
        assert_eq!(birthday_date_for_month("1989-07-14", "2026-08").unwrap(), None);
        assert_eq!(birthday_date_for_year("1992-02-29", 2028).unwrap(), d("2028-02-29"));
        assert_eq!(birthday_date_for_year("1992-02-29", 2027).unwrap(), d("2027-02-28"));
        assert!(birthday_date_for_year("bad", 2026).is_err());
        assert!(birthday_date_for_year("1990-01-01", 0).is_err());
        assert!(birthday_date_for_month("1990-01-01", "2026-13").is_ok());
    }

    #[test]
    fn names() {
        assert_eq!(person_display_name("Marion", Some("")), "Marion");
        assert_eq!(person_display_name("  Marion  ", Some("   ")), "Marion");
        assert_eq!(person_display_name("Stéphane", Some("Martin")), "Stéphane Martin");
        assert_eq!(person_display_name("Stéphane", None), "Stéphane");
    }

    #[test]
    fn logins() {
        for v in ["jean.dupont@corp.fr", "a@b.co", "prenom.nom+tempo@sub.domain.fr"] {
            assert!(is_email_like(v), "{v}");
            assert!(is_acceptable_login(v), "{v}");
        }
        for v in ["admin", "admin-dev", "admin_dev", "admin2", "a1"] {
            assert!(is_login_handle(v), "{v}");
        }
        for v in [
            "",
            "   ",
            "admin ",
            "ad min",
            "root/x",
            "-admin",
            "admin-",
            ".admin",
            "admin.",
            "ADMIN@",
            "jean@",
            "@corp.fr",
            "jean dupont@corp.fr",
            "jean@corp",
            "jean\n@corp.fr",
            &"a".repeat(400),
            &"admin".repeat(20),
            &"a".repeat(300),
        ] {
            assert!(!is_acceptable_login(v), "{v:?}");
        }
        assert!(!is_login_handle("jean@corp.fr"));
        assert_eq!(normalize_login("  Admin@Tempo.Local "), "admin@tempo.local");
        assert_eq!(normalize_login("  ADMIN "), "admin");
        assert_eq!(normalize_login("\tJean.Dupont@Corp.FR\n"), "jean.dupont@corp.fr");
    }

    #[test]
    fn framing() {
        assert_eq!(
            normalize_avatar_framing(AvatarFraming { zoom: 1.337, offset_x: -18, offset_y: 24 }).unwrap(),
            AvatarFraming { zoom: 1.34, offset_x: -18, offset_y: 24 }
        );
        for input in [
            AvatarFraming { zoom: 0.69, offset_x: 0, offset_y: 0 },
            AvatarFraming { zoom: 2.51, offset_x: 0, offset_y: 0 },
            AvatarFraming { zoom: 1.0, offset_x: 101, offset_y: 0 },
            AvatarFraming { zoom: 1.0, offset_x: 0, offset_y: -101 },
        ] {
            assert!(normalize_avatar_framing(input).is_err());
        }
        assert!(normalize_avatar_framing(AvatarFraming { zoom: 1.0, offset_x: 0, offset_y: 0 }).is_ok());
    }

    #[test]
    fn emoji() {
        for e in ["🧑🏽‍🚀", "👨‍👩‍👧‍👦", "🇯🇵", "1️⃣", "🙂"] {
            assert_eq!(normalize_avatar_emoji(e).unwrap(), e);
        }
        for v in ["A", "🙂🙂", "", "bonjour"] {
            assert!(normalize_avatar_emoji(v).is_err());
        }
    }

    #[test]
    fn sniff_and_metadata() {
        assert_eq!(sniff_avatar_image(&[0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01]), Some(AvatarImageExtension::Gif));
        assert_eq!(sniff_avatar_image(b"<script>alert(1)</script>"), None);
        let gif: &[u8] = &[
            0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x00, 0x20, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
            0x20, 0x00, 0x20, 0x00, 0x00, 0x02, 0x01, 0x00, 0x00, 0x3b,
        ];
        assert_eq!(
            validate_avatar_image_metadata(gif, AvatarImageExtension::Gif).unwrap(),
            AvatarImageMetadata { width: 32, height: 32, frames: 1, decoded_pixels: 1024 }
        );
        let mut bad_gif = gif.to_vec();
        bad_gif[18] = 0xff;
        bad_gif[19] = 0xff;
        bad_gif[20] = 0xff;
        bad_gif[21] = 0xff;
        assert!(
            validate_avatar_image_metadata(&bad_gif, AvatarImageExtension::Gif)
                .unwrap_err()
                .message
                .contains("dépasse son canevas")
        );
        let mut png = vec![0u8; 33];
        png[..8].copy_from_slice(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        png[8..12].copy_from_slice(&[0x00, 0x00, 0x00, 0x0d]);
        png[12..16].copy_from_slice(b"IHDR");
        png[16..20].copy_from_slice(&[0x00, 0x00, 0x13, 0x88]);
        png[20..24].copy_from_slice(&[0x00, 0x00, 0x00, 0x20]);
        assert!(
            validate_avatar_image_metadata(&png, AvatarImageExtension::Png).unwrap_err().message.contains("4 096 px")
        );
    }

    #[test]
    fn iso_dates() {
        assert!(is_valid_iso_date("2026-02-28"));
        assert!(!is_valid_iso_date("2026-02-30"));
        assert!(!is_valid_iso_date("2026-2-28"));
        assert!(assert_iso_date("2026-01-01").is_ok());
        assert!(assert_iso_date("x").is_err());
    }
}

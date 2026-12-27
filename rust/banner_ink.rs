fn luminance(color: &str) -> f64 {
    let v = u32::from_str_radix(color.trim_start_matches('#'), 16).unwrap_or(0);
    let channel = |n: u32| {
        let x = f64::from((v >> n) & 255) / 255.;
        if x <= 0.04045 { x / 12.92 } else { ((x + 0.055) / 1.055).powf(2.4) }
    };
    channel(16) * 0.2126 + channel(8) * 0.7152 + channel(0) * 0.0722
}

/// Garde l’encre choisie si le contraste est suffisant, sinon retient le noir ou le blanc.
pub(crate) fn readable(bg: &str, ink: Option<&str>) -> String {
    let l = luminance(bg) + 0.05;
    ink.filter(|s| {
        let v = luminance(s) + 0.05;
        v.max(l) / v.min(l) >= 7.
    })
    .unwrap_or(if l * l > 0.0525 { "#000000" } else { "#ffffff" })
    .to_owned()
}

#[cfg(any(test, target_arch = "wasm32"))]
pub(crate) mod preview {
    use super::{luminance, readable};
    // Les champs personnalisés sont validés au format #RRGGBB par l’éditeur.
    fn parse_hex_rgb(value: &str) -> [u8; 3] {
        let Some(hex) = value.strip_prefix('#').filter(|v| v.len() == 6 && v.bytes().all(|c| c.is_ascii_hexdigit()))
        else {
            return [84, 87, 214];
        };
        [0, 2, 4].map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap_or_default())
    }

    fn rgb_to_hex([r, g, b]: [u8; 3]) -> String {
        format!("#{r:02x}{g:02x}{b:02x}")
    }

    fn contrast(a: &str, b: &str) -> f64 {
        let (a, b) = (luminance(a) + 0.05, luminance(b) + 0.05);
        a.max(b) / a.min(b)
    }
    fn mix_with_white(rgb: [u8; 3], amount: f64) -> [u8; 3] {
        let mut out = [0u8; 3];
        for i in 0..3 {
            out[i] = (f64::from(rgb[i]) + (255.0 - f64::from(rgb[i])) * amount).round().clamp(0.0, 255.0) as u8;
        }
        out
    }

    fn mix_with_black(rgb: [u8; 3], amount: f64) -> [u8; 3] {
        let mut out = [0u8; 3];
        for i in 0..3 {
            out[i] = (f64::from(rgb[i]) * (1.0 - amount)).round().clamp(0.0, 255.0) as u8;
        }
        out
    }

    pub(crate) fn preview_colors(team: &str, bg: Option<&str>, text: Option<&str>) -> (String, Option<String>) {
        let source = parse_hex_rgb(team);
        let dark = "#05080b";
        let candidate =
            text.filter(|ink| contrast(ink, bg.unwrap_or(dark)) >= 4.5).map(str::to_owned).unwrap_or_else(|| {
                (0..=20)
                    .map(|step| rgb_to_hex(mix_with_white(source, 0.18 + f64::from(step) * 0.04)))
                    .find(|ink| contrast(ink, dark) >= 7.)
                    .unwrap_or_else(|| "#ffffff".into())
            });
        let bottom = bg.map(|value| rgb_to_hex(mix_with_black(parse_hex_rgb(value), 0.45)));
        if let Some(top) = bg
            && contrast(top, &candidate) < 4.5
        {
            return (readable(top, None), bottom);
        }
        (candidate, bottom)
    }

    #[cfg(test)]
    mod preview_colors_tests {
        use super::*;
        #[test]
        fn shared_default_and_unreadable_custom_ink() {
            assert_eq!(preview_colors("#5B5BD6", None, None), ("#9393e4".to_owned(), None));
            assert_eq!(preview_colors("#5B5BD6", None, Some("#05080b")).0, "#9393e4");
            assert_eq!(preview_colors("équipe", None, None), preview_colors("#5457d6", None, None));
        }
        #[test]
        fn user_colors_and_gradient_rounding() {
            assert_eq!(
                preview_colors("#5B5BD6", Some("#111111"), Some("#ffdd55")),
                ("#ffdd55".to_owned(), Some("#090909".to_owned()))
            );
            assert_eq!(
                preview_colors("#5B5BD6", Some("#ffffff"), None),
                ("#000000".to_owned(), Some("#8c8c8c".to_owned()))
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn text_remains_readable_on_custom_backgrounds() {
        assert_eq!(readable("#ffffff", Some("#eeeeee")), "#000000");
        assert_eq!(readable("#222222", Some("#333333")), "#ffffff");
        assert_eq!(readable("#111111", Some("#ffdd55")), "#ffdd55");
    }
}

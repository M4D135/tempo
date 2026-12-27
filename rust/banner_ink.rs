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

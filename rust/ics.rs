//! Format iCalendar partagé par le téléchargement et le flux d’abonnement.
use crate::duration::Part as DayPart;
use chrono::{DateTime, NaiveDate, Utc};
fn ics_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            ';' => out.push_str("\\;"),
            ',' => out.push_str("\\,"),
            '\n' => out.push_str("\\n"),
            '\r' => {}
            c if (c as u32) < 0x20 => {}
            c => out.push(c),
        }
    }
    out
}
fn fold_line(line: &str) -> String {
    let bytes = line.as_bytes();
    if bytes.len() <= 75 {
        return line.to_string();
    }
    let mut parts = Vec::new();
    let mut start = 0usize;
    while start < bytes.len() {
        let mut end = (start + if start == 0 { 75 } else { 74 }).min(bytes.len());
        while end > start && end < bytes.len() && (bytes[end] & 0xc0) == 0x80 {
            end -= 1;
        }
        parts.push(String::from_utf8_lossy(&bytes[start..end]).into_owned());
        start = end;
    }
    parts.join("\r\n ")
}
pub struct IcsEvent {
    pub uid: String,
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub summary: String,
    pub start_part: DayPart,
    pub end_part: DayPart,
}
pub fn build_ics_calendar(events: &[IcsEvent], calendar_name: &str, now: DateTime<Utc>) -> String {
    let stamp = now.format("%Y%m%dT%H%M%SZ").to_string();
    let mut lines: Vec<String> = vec![
        "BEGIN:VCALENDAR".into(),
        "VERSION:2.0".into(),
        "PRODID:-//Tempo//Calendrier des absences//FR".into(),
        "CALSCALE:GREGORIAN".into(),
        format!("X-WR-CALNAME:{}", ics_escape(calendar_name)),
        "X-WR-TIMEZONE:Europe/Paris".into(),
    ];
    for ev in events {
        let single_half = ev.start_date == ev.end_date && ev.start_part != DayPart::Full;
        let partial_edge =
            ev.start_date != ev.end_date && (ev.start_part == DayPart::Afternoon || ev.end_part == DayPart::Morning);
        let compact_start = ev.start_date.format("%Y%m%d").to_string();
        let mut date_lines: Vec<String> = Vec::new();
        if single_half {
            if ev.start_part == DayPart::Morning {
                date_lines.push(format!("DTSTART;TZID=Europe/Paris:{compact_start}T080000"));
                date_lines.push(format!("DTEND;TZID=Europe/Paris:{compact_start}T120000"));
            } else {
                date_lines.push(format!("DTSTART;TZID=Europe/Paris:{compact_start}T130000"));
                date_lines.push(format!("DTEND;TZID=Europe/Paris:{compact_start}T170000"));
            }
        } else if partial_edge {
            let start_time = if ev.start_part == DayPart::Afternoon { "130000" } else { "000000" };
            let (end_date, end_time) = if ev.end_part == DayPart::Morning {
                (ev.end_date, "120000")
            } else {
                (ev.end_date.checked_add_signed(chrono::Duration::days(1)).unwrap_or(ev.end_date), "000000")
            };
            date_lines.push(format!("DTSTART;TZID=Europe/Paris:{compact_start}T{start_time}"));
            date_lines.push(format!("DTEND;TZID=Europe/Paris:{}T{end_time}", end_date.format("%Y%m%d")));
        } else {
            let compact_end = ev
                .end_date
                .checked_add_signed(chrono::Duration::days(1))
                .unwrap_or(ev.end_date)
                .format("%Y%m%d")
                .to_string();
            date_lines.push(format!("DTSTART;VALUE=DATE:{compact_start}"));
            date_lines.push(format!("DTEND;VALUE=DATE:{compact_end}"));
        }
        lines.push("BEGIN:VEVENT".into());
        lines.push(format!("UID:{}", ics_escape(&ev.uid)));
        lines.push(format!("DTSTAMP:{stamp}"));
        lines.extend(date_lines);
        lines.push(format!("SUMMARY:{}", ics_escape(&ev.summary)));
        lines.push("TRANSP:TRANSPARENT".into());
        lines.push("END:VEVENT".into());
    }
    lines.push("END:VCALENDAR".into());
    lines.iter().map(|l| fold_line(l)).collect::<Vec<_>>().join("\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn utf8_folding_and_escape() {
        let title = format!("Équipe,{};\r\nBEGIN:VEVENT\\", "🧭".repeat(74));
        let line = ics_escape(&title);
        assert_eq!(line, format!("Équipe\\,{}\\;\\nBEGIN:VEVENT\\\\", "🧭".repeat(74)));
        let folded = fold_line(&line);
        assert!(folded.split("\r\n").all(|l| l.len() <= 75));
        assert_eq!(folded.replace("\r\n ", ""), line);
    }
    #[test]
    fn partial_and_exclusive_dates() {
        let mut e = IcsEvent {
            uid: "a".into(),
            summary: "Texte".into(),
            start_date: "2030-12-30".parse().unwrap(),
            end_date: "2030-12-31".parse().unwrap(),
            start_part: DayPart::Afternoon,
            end_part: DayPart::Full,
        };
        let render = |e: &IcsEvent| build_ics_calendar(std::slice::from_ref(e), "Tempo", chrono::DateTime::UNIX_EPOCH);
        assert!(
            render(&e).contains("DTSTART;TZID=Europe/Paris:20301230T130000\r\nDTEND;TZID=Europe/Paris:20310101T000000")
        );
        e.start_part = DayPart::Full;
        assert!(render(&e).contains("DTEND;VALUE=DATE:20310101"));
        e.start_date = e.end_date;
        e.start_part = DayPart::Morning;
        assert!(render(&e).contains("DTEND;TZID=Europe/Paris:20301231T120000"));
    }
}

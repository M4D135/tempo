use crate::DomainError;
use chrono::{DateTime, LocalResult, NaiveDate, NaiveDateTime, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CivilTimeAdjustment {
    FirstOccurrence,
    AfterGap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedTime {
    pub instant: i64,
    pub adjustment: Option<CivilTimeAdjustment>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CivilTimeTransition {
    pub date: NaiveDate,
    pub kind: TransitionKind,
    pub range_start_minute: i32,
    pub range_end_minute: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransitionKind {
    Repeated,
    Skipped,
}

fn parse_tz(time_zone: &str) -> Result<Tz, DomainError> {
    time_zone.parse::<Tz>().map_err(|_| {
        DomainError::new("invalid_shift_timezone", "Choisissez un fuseau horaire valide pour cette équipe.")
    })
}

fn validate_minute(minute: i32, max: i32) -> Result<(), DomainError> {
    if !(0..=max).contains(&minute) {
        return Err(DomainError::new(
            "invalid_shift_minute",
            "L’horaire doit appartenir au jour du service ou au lendemain.",
        ));
    }
    Ok(())
}

fn bad_date() -> DomainError {
    DomainError::new("invalid_shift_date", "La date du service est invalide.")
}
fn local(date: NaiveDate, minute: i32) -> Result<NaiveDateTime, DomainError> {
    validate_minute(minute, 2879)?;
    date.and_hms_opt(0, 0, 0)
        .and_then(|d| d.checked_add_signed(chrono::Duration::minutes(minute.into())))
        .ok_or_else(bad_date)
}

fn convert(date: NaiveDate, minute: i32, time_zone: &str, strict: bool) -> Result<ResolvedTime, DomainError> {
    let civil = local(date, minute)?;
    let tz = parse_tz(time_zone)?;
    let mapped = tz.from_local_datetime(&civil);
    let (at, adjustment) = match mapped {
        LocalResult::Single(d) => (d, None),
        LocalResult::Ambiguous(a, b) if !strict => (a.min(b), Some(CivilTimeAdjustment::FirstOccurrence)),
        LocalResult::None if !strict => (
            chrono_tz::GapInfo::new(&civil, &tz).and_then(|gap| gap.end).ok_or_else(bad_date)?,
            Some(CivilTimeAdjustment::AfterGap),
        ),
        _ => {
            let (code, detail) = if matches!(mapped, LocalResult::None) {
                ("nonexistent_shift_time", "n’existe pas")
            } else {
                ("ambiguous_shift_time", "se produit deux fois")
            };
            return Err(DomainError::new(
                code,
                format!(
                    "L’horaire {} du {} {detail} dans le fuseau {time_zone}. Choisissez un autre horaire pour ce changement d’heure.",
                    civil.format("%H:%M"),
                    civil.date()
                ),
            ));
        }
    };
    Ok(ResolvedTime { instant: at.timestamp_millis(), adjustment })
}

pub fn civil_time_to_instant(date: NaiveDate, minute: i32, time_zone: &str) -> Result<i64, DomainError> {
    Ok(convert(date, minute, time_zone, true)?.instant)
}
pub fn resolve_civil_time(date: NaiveDate, minute: i32, time_zone: &str) -> Result<ResolvedTime, DomainError> {
    convert(date, minute, time_zone, false)
}
pub fn civil_minute_of(instant: i64, time_zone: &str) -> Result<i32, DomainError> {
    let d = DateTime::<Utc>::from_timestamp_millis(instant).ok_or_else(bad_date)?.with_timezone(&parse_tz(time_zone)?);
    Ok((d.hour() * 60 + d.minute()) as i32)
}
pub fn format_shift_instant(instant: i64, time_zone: &str) -> Result<String, DomainError> {
    let m = civil_minute_of(instant, time_zone)?;
    Ok(format!("{:02}:{:02}", m / 60, m % 60))
}

/// Les intervalles sont demi-ouverts. Les transitions ne font pas toujours une heure.
pub fn civil_time_transitions_affecting(
    minute: i32,
    time_zone: &str,
    from: NaiveDate,
    months: i32,
) -> Result<Vec<CivilTimeTransition>, DomainError> {
    if !(0..1440).contains(&minute) {
        return Err(DomainError::new("invalid_shift_minute", "L’horaire doit appartenir au jour du service."));
    }
    if months <= 0 {
        return Ok(vec![]);
    }
    let end = from.checked_add_months(chrono::Months::new(months as u32)).ok_or_else(bad_date)?;
    let tz = parse_tz(time_zone)?;
    let mut out = vec![];
    for date in from.iter_days().take_while(|d| *d < end) {
        let kind_at = |m| -> Result<Option<TransitionKind>, DomainError> {
            Ok(match tz.from_local_datetime(&local(date, m)?) {
                LocalResult::Single(_) => None,
                LocalResult::Ambiguous(..) => Some(TransitionKind::Repeated),
                LocalResult::None => Some(TransitionKind::Skipped),
            })
        };
        if let Some(kind) = kind_at(minute)? {
            let (mut a, mut b) = (minute, minute + 1);
            while a > 0 && kind_at(a - 1)? == Some(kind) {
                a -= 1;
            }
            while b < 1440 && kind_at(b)? == Some(kind) {
                b += 1;
            }
            out.push(CivilTimeTransition { date, kind, range_start_minute: a, range_end_minute: b });
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).unwrap()
    }
    fn ms(iso: &str) -> i64 {
        NaiveDateTime::parse_from_str(iso, "%Y-%m-%dT%H:%M:%S%.fZ").unwrap().and_utc().timestamp_millis()
    }

    #[test]
    fn office_hours() {
        assert_eq!(civil_time_to_instant(d(2026, 9, 7), 540, "Europe/Paris").unwrap(), ms("2026-09-07T07:00:00.000Z"));
        assert_eq!(civil_time_to_instant(d(2026, 12, 7), 540, "Europe/Paris").unwrap(), ms("2026-12-07T08:00:00.000Z"));
    }

    #[test]
    fn overnight_next_day() {
        assert_eq!(
            civil_time_to_instant(d(2026, 9, 7), 1440 + 360, "Europe/Paris").unwrap(),
            ms("2026-09-08T04:00:00.000Z")
        );
    }

    #[test]
    fn dst_night_durations() {
        let s = civil_time_to_instant(d(2026, 3, 28), 22 * 60, "Europe/Paris").unwrap();
        let e = civil_time_to_instant(d(2026, 3, 28), 1440 + 360, "Europe/Paris").unwrap();
        assert_eq!((e - s) / 3_600_000, 7);
        let s = civil_time_to_instant(d(2026, 10, 24), 22 * 60, "Europe/Paris").unwrap();
        let e = civil_time_to_instant(d(2026, 10, 24), 1440 + 360, "Europe/Paris").unwrap();
        assert_eq!((e - s) / 3_600_000, 9);
    }

    #[test]
    fn strict_gap_and_ambiguous() {
        assert_eq!(
            civil_time_to_instant(d(2026, 3, 29), 150, "Europe/Paris").unwrap_err().code,
            "nonexistent_shift_time"
        );
        assert_eq!(
            civil_time_to_instant(d(2026, 10, 25), 150, "Europe/Paris").unwrap_err().code,
            "ambiguous_shift_time"
        );
        assert_eq!(
            civil_time_to_instant(d(2011, 12, 30), 540, "Pacific/Apia").unwrap_err().code,
            "nonexistent_shift_time"
        );
    }

    #[test]
    fn kathmandu_and_validation() {
        assert_eq!(
            civil_time_to_instant(d(2026, 9, 7), 540, "Asia/Kathmandu").unwrap(),
            ms("2026-09-07T03:15:00.000Z")
        );
        assert!(civil_time_to_instant(d(2026, 9, 7), -1, "UTC").is_err());
        assert!(civil_time_to_instant(d(2026, 9, 7), 2880, "UTC").is_err());
        assert_eq!(civil_time_to_instant(d(2026, 9, 7), 540, "Mars/Paris").unwrap_err().code, "invalid_shift_timezone");
    }

    #[test]
    fn resolve_first_occurrence_and_after_gap() {
        let r = resolve_civil_time(d(2026, 10, 25), 150, "Europe/Paris").unwrap();
        assert_eq!(r.instant, ms("2026-10-25T00:30:00.000Z"));
        assert_eq!(r.adjustment, Some(CivilTimeAdjustment::FirstOccurrence));
        let r = resolve_civil_time(d(2027, 3, 28), 150, "Europe/Paris").unwrap();
        assert_eq!(r.instant, ms("2027-03-28T01:00:00.000Z"));
        assert_eq!(r.adjustment, Some(CivilTimeAdjustment::AfterGap));
        let r = resolve_civil_time(d(2026, 10, 25), 150, "Asia/Tokyo").unwrap();
        assert_eq!(r.adjustment, None);
    }

    #[test]
    fn lord_howe_half_hour_gap() {
        let r = resolve_civil_time(d(2026, 10, 4), 135, "Australia/Lord_Howe").unwrap();
        assert_eq!(r.instant, ms("2026-10-03T15:30:00.000Z"));
        assert_eq!(r.adjustment, Some(CivilTimeAdjustment::AfterGap));
    }

    #[test]
    fn minute_of_and_format() {
        assert_eq!(civil_minute_of(ms("2026-09-07T07:00:00.000Z"), "Europe/Paris").unwrap(), 540);
        assert_eq!(format_shift_instant(ms("2026-09-07T07:00:00.000Z"), "Europe/Paris").unwrap(), "09:00");
    }

    #[test]
    fn transitions_affecting() {
        let v = civil_time_transitions_affecting(150, "Europe/Paris", d(2026, 10, 1), 24).unwrap();
        assert!(v.contains(&CivilTimeTransition {
            date: d(2026, 10, 25),
            kind: TransitionKind::Repeated,
            range_start_minute: 120,
            range_end_minute: 180,
        }));
        assert!(v.contains(&CivilTimeTransition {
            date: d(2027, 3, 28),
            kind: TransitionKind::Skipped,
            range_start_minute: 120,
            range_end_minute: 180,
        }));
        assert!(civil_time_transitions_affecting(180, "Europe/Paris", d(2026, 10, 1), 24).unwrap().is_empty());
    }
}

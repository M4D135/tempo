use crate::DomainError;
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RechargeCadence {
    Once,
    Monthly,
    Yearly,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RechargeScope {
    AllActive,
    Team,
    Users,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RechargeRunStatus {
    Running,
    Posted,
    Completed,
    Partial,
    Failed,
    Skipped,
    Deferred,
}

impl RechargeRunStatus {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "RUNNING" => Some(Self::Running),
            "POSTED" => Some(Self::Posted),
            "COMPLETED" => Some(Self::Completed),
            "PARTIAL" => Some(Self::Partial),
            "FAILED" => Some(Self::Failed),
            "SKIPPED" => Some(Self::Skipped),
            "DEFERRED" => Some(Self::Deferred),
            _ => None,
        }
    }
}

pub const RECHARGE_REPLAYABLE_RUN_STATUSES: &[RechargeRunStatus] =
    &[RechargeRunStatus::Partial, RechargeRunStatus::Failed, RechargeRunStatus::Deferred, RechargeRunStatus::Running];

pub const RECHARGE_TERMINAL_RUN_STATUSES: &[RechargeRunStatus] =
    &[RechargeRunStatus::Posted, RechargeRunStatus::Completed, RechargeRunStatus::Skipped];

pub fn is_recharge_run_terminal(status: &str) -> bool {
    RECHARGE_TERMINAL_RUN_STATUSES.iter().any(|s| s.name() == status)
}

pub fn is_recharge_run_replayable(status: &str) -> bool {
    RECHARGE_REPLAYABLE_RUN_STATUSES.iter().any(|s| s.name() == status)
}

impl RechargeRunStatus {
    pub fn name(self) -> &'static str {
        match self {
            Self::Running => "RUNNING",
            Self::Posted => "POSTED",
            Self::Completed => "COMPLETED",
            Self::Partial => "PARTIAL",
            Self::Failed => "FAILED",
            Self::Skipped => "SKIPPED",
            Self::Deferred => "DEFERRED",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RechargeSpec {
    pub cadence: RechargeCadence,
    pub first_date: NaiveDate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_date: Option<NaiveDate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub day_of_month: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub month_of_year: Option<u32>,
}

fn is_leap(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

pub fn days_in_month(year: i32, month: u32) -> Result<u32, DomainError> {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => Ok(31),
        4 | 6 | 9 | 11 => Ok(30),
        2 => Ok(if is_leap(year) { 29 } else { 28 }),
        _ => Err(DomainError::new("invalid_month", "Mois invalide.")),
    }
}

pub fn clamp_day_to_month(year: i32, month: u32, day: i32) -> Result<i32, DomainError> {
    let dim = days_in_month(year, month)?;
    Ok(day.clamp(1, dim as i32))
}

fn occurrence_for(year: i32, month: u32, day: i32) -> Result<NaiveDate, DomainError> {
    let clamped = clamp_day_to_month(year, month, day)?;
    NaiveDate::from_ymd_opt(year, month, clamped as u32)
        .ok_or_else(|| DomainError::new("invalid_date", "Date d’occurrence invalide."))
}

fn requested_day(spec: &RechargeSpec) -> i32 {
    spec.day_of_month.unwrap_or_else(|| spec.first_date.day() as i32)
}

fn requested_month(spec: &RechargeSpec) -> u32 {
    spec.month_of_year.unwrap_or_else(|| spec.first_date.month())
}

const MONTH_NAMES_FR: [&str; 12] = [
    "janvier",
    "février",
    "mars",
    "avril",
    "mai",
    "juin",
    "juillet",
    "août",
    "septembre",
    "octobre",
    "novembre",
    "décembre",
];

pub fn day_clamp_note(spec: &RechargeSpec, year: i32, month: u32) -> Result<Option<String>, DomainError> {
    let requested = requested_day(spec);
    let clamped = clamp_day_to_month(year, month, requested)?;
    if clamped == requested {
        return Ok(None);
    }
    let name = MONTH_NAMES_FR
        .get((month.saturating_sub(1)) as usize)
        .copied()
        .ok_or_else(|| DomainError::new("invalid_month", "Mois invalide."))?;
    Ok(Some(format!(
        "Le jour {} n’existe pas en {} {} : la recharge est ramenée au {}.",
        requested, name, year, clamped
    )))
}

fn add_one_day(date: NaiveDate) -> Result<NaiveDate, DomainError> {
    date.succ_opt().ok_or_else(|| DomainError::new("invalid_date", "Date invalide."))
}

pub fn next_occurrence(
    spec: &RechargeSpec,
    from: NaiveDate,
    after: Option<NaiveDate>,
) -> Result<Option<NaiveDate>, DomainError> {
    let day = requested_day(spec);
    let month = requested_month(spec);
    let valid = |d: NaiveDate| -> bool {
        d >= spec.first_date && d >= from && after.is_none_or(|a| d > a) && spec.end_date.is_none_or(|e| d <= e)
    };

    match spec.cadence {
        RechargeCadence::Once => {
            if valid(spec.first_date) {
                Ok(Some(spec.first_date))
            } else {
                Ok(None)
            }
        }
        RechargeCadence::Monthly => {
            let mut base = spec.first_date.max(from);
            if let Some(a) = after {
                base = base.max(add_one_day(a)?);
            }
            let mut y = base.year();
            let mut m = base.month();
            if m > 1 {
                m -= 1;
            } else {
                m = 12;
                y -= 1;
            }
            for _ in 0..1300 {
                let cand = occurrence_for(y, m, day)?;
                if spec.end_date.is_some_and(|end| cand > end) {
                    return Ok(None);
                }
                if valid(cand) {
                    return Ok(Some(cand));
                }
                m += 1;
                if m > 12 {
                    m = 1;
                    y += 1;
                }
            }
            Ok(None)
        }
        RechargeCadence::Yearly => {
            let mut y = spec.first_date.year();
            let base_year = spec.first_date.max(from).year();
            if base_year > y {
                y = base_year - 1;
            }
            for _ in 0..200 {
                let cand = occurrence_for(y, month, day)?;
                if spec.end_date.is_some_and(|end| cand > end) {
                    return Ok(None);
                }
                if valid(cand) {
                    return Ok(Some(cand));
                }
                y += 1;
            }
            Ok(None)
        }
    }
}

pub fn occurrences_between(
    spec: &RechargeSpec,
    start: NaiveDate,
    end: NaiveDate,
) -> Result<Vec<NaiveDate>, DomainError> {
    let mut out = Vec::new();
    let mut cursor: Option<NaiveDate> = None;
    for _ in 0..2000 {
        let next = next_occurrence(spec, start, cursor)?;
        let Some(next) = next else { break };
        if next > end {
            break;
        }
        cursor = Some(next);
        out.push(next);
    }
    Ok(out)
}

pub fn is_occurrence_date(spec: &RechargeSpec, date: NaiveDate) -> Result<bool, DomainError> {
    if date < spec.first_date || spec.end_date.is_some_and(|e| date > e) {
        return Ok(false);
    }
    Ok(occurrences_between(spec, date, date)?.len() == 1)
}

pub fn is_past_once(spec: &RechargeSpec, from: NaiveDate) -> bool {
    spec.cadence == RechargeCadence::Once && spec.first_date < from
}

pub fn calendar_signature(spec: &RechargeSpec) -> String {
    let fmt_opt_date = |d: &Option<NaiveDate>| d.map(|v| v.to_string()).unwrap_or_default();
    let fmt_opt_i = |v: &Option<i32>| v.map(|x| x.to_string()).unwrap_or_default();
    let fmt_opt_u = |v: &Option<u32>| v.map(|x| x.to_string()).unwrap_or_default();
    [
        spec.cadence.name(),
        spec.first_date.to_string().as_str(),
        fmt_opt_date(&spec.end_date).as_str(),
        fmt_opt_i(&spec.day_of_month).as_str(),
        fmt_opt_u(&spec.month_of_year).as_str(),
    ]
    .join("|")
}

impl RechargeCadence {
    pub fn name(self) -> &'static str {
        match self {
            Self::Once => "ONCE",
            Self::Monthly => "MONTHLY",
            Self::Yearly => "YEARLY",
        }
    }
}

pub fn calendar_changes(previous: &RechargeSpec, next: &RechargeSpec) -> Vec<&'static str> {
    let mut out = Vec::new();
    if previous.cadence != next.cadence {
        out.push("la cadence");
    }
    if previous.first_date != next.first_date {
        out.push("la première date");
    }
    if previous.end_date != next.end_date {
        out.push("la date de fin");
    }
    if previous.day_of_month != next.day_of_month {
        out.push("le jour du mois");
    }
    if previous.month_of_year != next.month_of_year {
        out.push("le mois annuel");
    }
    out
}

pub fn recharge_source_key(program_id: &str, occurrence_date: NaiveDate, user_id: &str) -> String {
    format!("recharge:{}:{}:{}", program_id, occurrence_date, user_id)
}

pub fn validate_spec(spec: &RechargeSpec) -> Result<(), DomainError> {
    if spec.cadence == RechargeCadence::Monthly
        && let Some(d) = spec.day_of_month
        && !(1..=31).contains(&d)
    {
        return Err(DomainError::new("invalid_day_of_month", "Le jour du mois doit être compris entre 1 et 31."));
    }
    if spec.cadence == RechargeCadence::Yearly
        && let Some(m) = spec.month_of_year
        && !(1..=12).contains(&m)
    {
        return Err(DomainError::new("invalid_month_of_year", "Le mois annuel doit être compris entre 1 et 12."));
    }
    if spec.end_date.is_some_and(|end| end < spec.first_date) {
        return Err(DomainError::new("invalid_end_date", "La date de fin est antérieure à la première date."));
    }
    Ok(())
}

pub fn replayable_run_status_set() -> BTreeSet<RechargeRunStatus> {
    RECHARGE_REPLAYABLE_RUN_STATUSES.iter().copied().collect()
}

pub fn terminal_run_status_set() -> BTreeSet<RechargeRunStatus> {
    RECHARGE_TERMINAL_RUN_STATUSES.iter().copied().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    fn spec(overrides: impl FnOnce(&mut RechargeSpec)) -> RechargeSpec {
        let mut s = RechargeSpec {
            cadence: RechargeCadence::Monthly,
            first_date: d("2026-01-31"),
            end_date: None,
            day_of_month: None,
            month_of_year: None,
        };
        overrides(&mut s);
        s
    }

    #[test]
    fn clamps_day_and_documents_note() {
        let s = spec(|_| {});
        assert_eq!(next_occurrence(&s, d("2026-02-01"), None).unwrap(), Some(d("2026-02-28")));
        assert_eq!(next_occurrence(&s, d("2028-02-01"), None).unwrap(), Some(d("2028-02-29")));
        assert_eq!(next_occurrence(&s, d("2026-04-01"), None).unwrap(), Some(d("2026-04-30")));
        assert!(day_clamp_note(&s, 2026, 4).unwrap().unwrap().contains("ramenée au 30"));
        assert_eq!(day_clamp_note(&s, 2026, 3).unwrap(), None);
    }

    #[test]
    fn honors_bounds_and_strict_after() {
        let bounded = spec(|s| {
            s.first_date = d("2026-01-15");
            s.end_date = Some(d("2026-03-31"));
            s.day_of_month = Some(15);
        });
        assert_eq!(
            occurrences_between(&bounded, d("2026-01-01"), d("2026-12-31")).unwrap(),
            vec![d("2026-01-15"), d("2026-02-15"), d("2026-03-15")]
        );
        assert_eq!(next_occurrence(&bounded, d("2026-03-15"), Some(d("2026-03-15"))).unwrap(), None);
    }

    #[test]
    fn once_and_yearly() {
        let once = spec(|s| {
            s.cadence = RechargeCadence::Once;
            s.first_date = d("2026-05-01");
        });
        assert_eq!(next_occurrence(&once, d("2026-04-01"), None).unwrap(), Some(d("2026-05-01")));
        assert_eq!(next_occurrence(&once, d("2026-05-02"), None).unwrap(), None);
        assert!(is_past_once(&once, d("2026-05-02")));

        let yearly = spec(|s| {
            s.cadence = RechargeCadence::Yearly;
            s.first_date = d("2026-09-30");
            s.month_of_year = Some(9);
        });
        assert_eq!(next_occurrence(&yearly, d("2026-10-01"), None).unwrap(), Some(d("2027-09-30")));
        assert_eq!(
            occurrences_between(&yearly, d("2026-01-01"), d("2028-12-31")).unwrap(),
            vec![d("2026-09-30"), d("2027-09-30"), d("2028-09-30")]
        );
    }

    #[test]
    fn occurrence_recognition_and_calendar_changes() {
        let monthly = spec(|s| {
            s.first_date = d("2026-01-15");
            s.day_of_month = Some(15);
        });
        assert!(is_occurrence_date(&monthly, d("2026-02-15")).unwrap());
        assert!(!is_occurrence_date(&monthly, d("2026-02-16")).unwrap());
        assert!(!is_occurrence_date(&monthly, d("2025-12-15")).unwrap());

        let mut changed = monthly.clone();
        changed.day_of_month = Some(16);
        assert!(calendar_changes(&monthly, &changed).contains(&"le jour du mois"));
        let mut changed2 = monthly.clone();
        changed2.end_date = Some(d("2026-12-31"));
        assert!(calendar_changes(&monthly, &changed2).contains(&"la date de fin"));
        assert!(calendar_changes(&monthly, &monthly).is_empty());
    }

    #[test]
    fn source_keys_and_statuses() {
        assert_eq!(recharge_source_key("p1", d("2026-01-15"), "u1"), "recharge:p1:2026-01-15:u1");
        for (status, terminal, replayable) in [
            ("POSTED", true, false),
            ("COMPLETED", true, false),
            ("SKIPPED", true, false),
            ("PARTIAL", false, true),
            ("FAILED", false, true),
            ("DEFERRED", false, true),
            ("RUNNING", false, true),
            ("INCONNU", false, false),
        ] {
            assert_eq!(is_recharge_run_terminal(status), terminal, "{status}");
            assert_eq!(is_recharge_run_replayable(status), replayable, "{status}");
        }
        assert_eq!(RechargeRunStatus::parse("PARTIAL"), Some(RechargeRunStatus::Partial));
        assert_eq!(RechargeRunStatus::parse("INCONNU"), None);
    }

    #[test]
    fn leap_year_and_validation() {
        assert_eq!(days_in_month(2028, 2).unwrap(), 29);
        assert_eq!(days_in_month(2026, 2).unwrap(), 28);
        assert_eq!(clamp_day_to_month(2026, 2, 31).unwrap(), 28);
        assert_eq!(clamp_day_to_month(2026, 1, 0).unwrap(), 1);
        assert!(days_in_month(2026, 13).is_err());

        let feb29 = spec(|s| {
            s.cadence = RechargeCadence::Yearly;
            s.first_date = d("2024-02-29");
            s.month_of_year = Some(2);
            s.day_of_month = Some(29);
        });
        assert_eq!(next_occurrence(&feb29, d("2025-01-01"), None).unwrap(), Some(d("2025-02-28")));
        assert_eq!(next_occurrence(&feb29, d("2028-01-01"), None).unwrap(), Some(d("2028-02-29")));

        assert!(validate_spec(&spec(|s| s.day_of_month = Some(32))).is_err());
        assert!(
            validate_spec(&spec(|s| {
                s.cadence = RechargeCadence::Yearly;
                s.month_of_year = Some(13);
            }))
            .is_err()
        );
        assert!(validate_spec(&spec(|s| s.end_date = Some(d("2026-01-01")))).is_err());
        assert_eq!(calendar_signature(&spec(|_| {})), "MONTHLY|2026-01-31|||");
    }

    #[test]
    fn serde_round_trip() {
        let json = r#"{"cadence":"MONTHLY","firstDate":"2026-01-31","endDate":null,"dayOfMonth":31}"#;
        let parsed: RechargeSpec = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.day_of_month, Some(31));
        let out = serde_json::to_string(&parsed).unwrap();
        assert!(out.contains("\"cadence\":\"MONTHLY\""));
        assert!(out.contains("\"firstDate\":\"2026-01-31\""));
    }
}

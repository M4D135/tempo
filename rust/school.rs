use crate::DomainError;
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SchoolHolidayZone {
    A,
    B,
    C,
    Corse,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct SchoolHolidayZoneInfo {
    pub id: SchoolHolidayZone,
    pub label: &'static str,
}

pub const SCHOOL_HOLIDAY_ZONES: [SchoolHolidayZoneInfo; 4] = [
    SchoolHolidayZoneInfo { id: SchoolHolidayZone::A, label: "Zone A" },
    SchoolHolidayZoneInfo { id: SchoolHolidayZone::B, label: "Zone B" },
    SchoolHolidayZoneInfo { id: SchoolHolidayZone::C, label: "Zone C" },
    SchoolHolidayZoneInfo { id: SchoolHolidayZone::Corse, label: "Corse" },
];

impl SchoolHolidayZone {
    pub fn label(self) -> &'static str {
        match self {
            Self::A => "Zone A",
            Self::B => "Zone B",
            Self::C => "Zone C",
            Self::Corse => "Corse",
        }
    }
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "A" => Some(Self::A),
            "B" => Some(Self::B),
            "C" => Some(Self::C),
            "CORSE" => Some(Self::Corse),
            _ => None,
        }
    }
}

pub fn is_school_holiday_zone(value: &str) -> bool {
    SchoolHolidayZone::parse(value).is_some()
}

pub fn school_holiday_zone_label(zone: SchoolHolidayZone) -> &'static str {
    zone.label()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchoolHolidayPeriodSeed {
    pub name: String,
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
}

impl SchoolHolidayPeriodSeed {
    fn new(name: &str, start_date: &str, end_date: &str) -> Self {
        Self {
            name: name.to_string(),
            start_date: NaiveDate::parse_from_str(start_date, "%Y-%m-%d").expect("date du catalogue embarqué"),
            end_date: NaiveDate::parse_from_str(end_date, "%Y-%m-%d").expect("date du catalogue embarqué"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchoolHolidayCatalogSource {
    pub label: String,
    pub url: String,
    pub checked_on: NaiveDate,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchoolHolidayCatalogEntry {
    pub periods: Vec<SchoolHolidayPeriodSeed>,
    pub source: SchoolHolidayCatalogSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provisional_summer_end: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchoolHolidayCatalogStatus {
    pub target_school_year: i32,
    pub latest_available_year: Option<i32>,
    pub target_available: bool,
    pub next_available: bool,
    pub provisional_summer_end: bool,
    pub source: Option<SchoolHolidayCatalogSource>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchoolHolidayWindow {
    pub start: NaiveDate,
    pub end: NaiveDate,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClippedSchoolHolidayPeriod {
    pub name: String,
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub clipped_start: NaiveDate,
    pub clipped_end: NaiveDate,
}

fn src(label: &str, url: &str) -> SchoolHolidayCatalogSource {
    SchoolHolidayCatalogSource {
        label: label.to_string(),
        url: url.to_string(),
        checked_on: NaiveDate::from_ymd_opt(2026, 8, 26).unwrap(),
    }
}
fn p(name: &str, s: &str, e: &str) -> SchoolHolidayPeriodSeed {
    SchoolHolidayPeriodSeed::new(name, s, e)
}
fn entry(periods: Vec<SchoolHolidayPeriodSeed>, source: SchoolHolidayCatalogSource) -> SchoolHolidayCatalogEntry {
    SchoolHolidayCatalogEntry { periods, source, provisional_summer_end: None }
}
fn entry_prov(periods: Vec<SchoolHolidayPeriodSeed>, source: SchoolHolidayCatalogSource) -> SchoolHolidayCatalogEntry {
    SchoolHolidayCatalogEntry { periods, source, provisional_summer_end: Some(true) }
}

fn source_2025_2026_national() -> SchoolHolidayCatalogSource {
    src(
        "Arrêté du 7 décembre 2022 — année scolaire 2025-2026",
        "https://www.legifrance.gouv.fr/loda/id/JORFTEXT000046704476/",
    )
}
fn source_2025_2026_corse() -> SchoolHolidayCatalogSource {
    src(
        "Ministère de l’Éducation nationale — calendrier 2025-2026, Corse",
        "https://www.education.gouv.fr/calendrier-scolaire-toutes-les-dates-des-cours-et-des-vacances-100148?annee=308",
    )
}
fn source_2026_2027_national() -> SchoolHolidayCatalogSource {
    src(
        "Arrêté du 22 octobre 2025 — année scolaire 2026-2027",
        "https://www.legifrance.gouv.fr/loda/id/JORFTEXT000052416058/",
    )
}
fn source_2026_2027_corse() -> SchoolHolidayCatalogSource {
    src("Académie de Corse — calendrier scolaire 2026-2027", "https://www.ac-corse.fr/calendrier-scolaire-122048")
}
fn source_2027_2028_national() -> SchoolHolidayCatalogSource {
    src(
        "Arrêté du 21 juillet 2026 — année scolaire 2027-2028",
        "https://www.legifrance.gouv.fr/loda/id/JORFTEXT000054457294/",
    )
}

fn year_2025_2026(zone: SchoolHolidayZone) -> Vec<SchoolHolidayPeriodSeed> {
    match zone {
        SchoolHolidayZone::A => vec![
            p("Vacances de la Toussaint", "2025-10-18", "2025-11-02"),
            p("Vacances de Noël", "2025-12-20", "2026-01-04"),
            p("Vacances d’hiver", "2026-02-07", "2026-02-22"),
            p("Vacances de printemps", "2026-04-04", "2026-04-19"),
            p("Pont de l’Ascension", "2026-05-14", "2026-05-17"),
            p("Grandes vacances", "2026-07-04", "2026-08-31"),
        ],
        SchoolHolidayZone::B => vec![
            p("Vacances de la Toussaint", "2025-10-18", "2025-11-02"),
            p("Vacances de Noël", "2025-12-20", "2026-01-04"),
            p("Vacances d’hiver", "2026-02-14", "2026-03-01"),
            p("Vacances de printemps", "2026-04-11", "2026-04-26"),
            p("Pont de l’Ascension", "2026-05-14", "2026-05-17"),
            p("Grandes vacances", "2026-07-04", "2026-08-31"),
        ],
        SchoolHolidayZone::C => vec![
            p("Vacances de la Toussaint", "2025-10-18", "2025-11-02"),
            p("Vacances de Noël", "2025-12-20", "2026-01-04"),
            p("Vacances d’hiver", "2026-02-21", "2026-03-08"),
            p("Vacances de printemps", "2026-04-18", "2026-05-03"),
            p("Pont de l’Ascension", "2026-05-14", "2026-05-17"),
            p("Grandes vacances", "2026-07-04", "2026-08-31"),
        ],
        SchoolHolidayZone::Corse => vec![
            p("Vacances de la Toussaint", "2025-10-18", "2025-11-02"),
            p("Vacances de Noël", "2025-12-20", "2026-01-04"),
            p("Vacances d’hiver", "2026-02-14", "2026-03-01"),
            p("Vacances de printemps", "2026-04-11", "2026-04-26"),
            p("Pont de l’Ascension", "2026-05-15", "2026-05-15"),
            p("Grandes vacances", "2026-07-04", "2026-09-02"),
        ],
    }
}
fn year_2026_2027(zone: SchoolHolidayZone) -> Vec<SchoolHolidayPeriodSeed> {
    match zone {
        SchoolHolidayZone::A => vec![
            p("Vacances de la Toussaint", "2026-10-17", "2026-11-01"),
            p("Vacances de Noël", "2026-12-19", "2027-01-03"),
            p("Vacances d’hiver", "2027-02-13", "2027-02-28"),
            p("Vacances de printemps", "2027-04-10", "2027-04-25"),
            p("Pont de l’Ascension", "2027-05-07", "2027-05-07"),
            p("Grandes vacances", "2027-07-03", "2027-09-01"),
        ],
        SchoolHolidayZone::B => vec![
            p("Vacances de la Toussaint", "2026-10-17", "2026-11-01"),
            p("Vacances de Noël", "2026-12-19", "2027-01-03"),
            p("Vacances d’hiver", "2027-02-20", "2027-03-07"),
            p("Vacances de printemps", "2027-04-17", "2027-05-02"),
            p("Pont de l’Ascension", "2027-05-07", "2027-05-07"),
            p("Grandes vacances", "2027-07-03", "2027-09-01"),
        ],
        SchoolHolidayZone::C => vec![
            p("Vacances de la Toussaint", "2026-10-17", "2026-11-01"),
            p("Vacances de Noël", "2026-12-19", "2027-01-03"),
            p("Vacances d’hiver", "2027-02-06", "2027-02-21"),
            p("Vacances de printemps", "2027-04-03", "2027-04-18"),
            p("Pont de l’Ascension", "2027-05-07", "2027-05-07"),
            p("Grandes vacances", "2027-07-03", "2027-09-01"),
        ],
        SchoolHolidayZone::Corse => vec![
            p("Vacances de la Toussaint", "2026-10-17", "2026-11-01"),
            p("Vacances de Noël", "2026-12-19", "2027-01-03"),
            p("Vacances d’hiver", "2027-02-13", "2027-02-28"),
            p("Vacances de printemps", "2027-04-10", "2027-04-25"),
            p("Pont de l’Ascension", "2027-05-07", "2027-05-09"),
            p("Grandes vacances", "2027-07-03", "2027-08-31"),
        ],
    }
}
fn year_2027_2028(zone: SchoolHolidayZone) -> Vec<SchoolHolidayPeriodSeed> {
    match zone {
        SchoolHolidayZone::A => vec![
            p("Vacances de la Toussaint", "2027-10-23", "2027-11-07"),
            p("Vacances de Noël", "2027-12-18", "2028-01-02"),
            p("Vacances d’hiver", "2028-02-19", "2028-03-05"),
            p("Vacances de printemps", "2028-04-22", "2028-05-08"),
            p("Pont de l’Ascension", "2028-05-26", "2028-05-27"),
            p("Grandes vacances", "2028-07-04", "2028-08-31"),
        ],
        SchoolHolidayZone::B => vec![
            p("Vacances de la Toussaint", "2027-10-23", "2027-11-07"),
            p("Vacances de Noël", "2027-12-18", "2028-01-02"),
            p("Vacances d’hiver", "2028-02-05", "2028-02-20"),
            p("Vacances de printemps", "2028-04-08", "2028-04-23"),
            p("Pont de l’Ascension", "2028-05-26", "2028-05-27"),
            p("Grandes vacances", "2028-07-04", "2028-08-31"),
        ],
        SchoolHolidayZone::C => vec![
            p("Vacances de la Toussaint", "2027-10-23", "2027-11-07"),
            p("Vacances de Noël", "2027-12-18", "2028-01-02"),
            p("Vacances d’hiver", "2028-02-12", "2028-02-27"),
            p("Vacances de printemps", "2028-04-15", "2028-05-01"),
            p("Pont de l’Ascension", "2028-05-26", "2028-05-27"),
            p("Grandes vacances", "2028-07-04", "2028-08-31"),
        ],
        SchoolHolidayZone::Corse => Vec::new(),
    }
}

fn catalog_entry(year: i32, zone: SchoolHolidayZone) -> Option<SchoolHolidayCatalogEntry> {
    match (year, zone) {
        (2025, SchoolHolidayZone::Corse) => Some(entry(year_2025_2026(zone), source_2025_2026_corse())),
        (2025, _) => Some(entry(year_2025_2026(zone), source_2025_2026_national())),
        (2026, SchoolHolidayZone::Corse) => Some(entry_prov(year_2026_2027(zone), source_2026_2027_corse())),
        (2026, _) => Some(entry(year_2026_2027(zone), source_2026_2027_national())),
        (2027, SchoolHolidayZone::Corse) => None,
        (2027, _) => Some(entry_prov(year_2027_2028(zone), source_2027_2028_national())),
        _ => None,
    }
}

pub fn official_school_holiday_periods(zone: SchoolHolidayZone, school_year: i32) -> Vec<SchoolHolidayPeriodSeed> {
    catalog_entry(school_year, zone).map(|e| e.periods).unwrap_or_default()
}

pub fn available_school_holiday_years(zone: SchoolHolidayZone) -> Vec<i32> {
    [2025, 2026, 2027].into_iter().filter(|y| catalog_entry(*y, zone).is_some_and(|e| !e.periods.is_empty())).collect()
}

pub fn school_holiday_catalog_status(
    zone: SchoolHolidayZone,
    reference_date: NaiveDate,
) -> Result<SchoolHolidayCatalogStatus, DomainError> {
    let target = if reference_date.month() >= 7 { reference_date.year() } else { reference_date.year() - 1 };
    let years = available_school_holiday_years(zone);
    let entry = catalog_entry(target, zone);
    let last = years.last().and_then(|y| catalog_entry(*y, zone));
    Ok(SchoolHolidayCatalogStatus {
        target_school_year: target,
        latest_available_year: years.last().copied(),
        target_available: entry.is_some(),
        next_available: catalog_entry(target + 1, zone).is_some(),
        provisional_summer_end: entry.as_ref().and_then(|e| e.provisional_summer_end).unwrap_or(false),
        source: entry.as_ref().map(|e| e.source.clone()).or_else(|| last.map(|e| e.source)),
    })
}

pub fn validate_school_holiday_period(input: &SchoolHolidayPeriodSeed) -> Result<(), DomainError> {
    let trimmed = input.name.trim();
    if trimmed.is_empty() || trimmed.encode_utf16().count() > 80 {
        return Err(DomainError::new("invalid_name", "Nom de période requis (80 caractères maximum)."));
    }
    if input.end_date < input.start_date {
        return Err(DomainError::new("invalid_range", "La fin de la période doit suivre son début."));
    }
    Ok(())
}

pub fn school_holiday_periods_in_window(
    periods: &[SchoolHolidayPeriodSeed],
    window: SchoolHolidayWindow,
) -> Vec<ClippedSchoolHolidayPeriod> {
    periods
        .iter()
        .filter(|per| per.start_date <= window.end && per.end_date >= window.start)
        .map(|per| ClippedSchoolHolidayPeriod {
            name: per.name.clone(),
            start_date: per.start_date,
            end_date: per.end_date,
            clipped_start: per.start_date.max(window.start),
            clipped_end: per.end_date.min(window.end),
        })
        .collect()
}

pub fn school_holiday_days_in_window(
    periods: &[SchoolHolidayPeriodSeed],
    window: SchoolHolidayWindow,
) -> Vec<(NaiveDate, String)> {
    let mut days: Vec<(NaiveDate, String)> = Vec::new();
    for per in school_holiday_periods_in_window(periods, window) {
        let mut d = per.clipped_start;
        while d <= per.clipped_end {
            if !days.iter().any(|(k, _)| *k == d) {
                days.push((d, per.name.clone()));
            }
            d = match d.succ_opt() {
                Some(n) => n,
                None => break,
            };
        }
    }
    days
}

#[cfg(test)]
mod tests {
    use super::*;
    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }
    fn seed(name: &str, s: &str, e: &str) -> SchoolHolidayPeriodSeed {
        SchoolHolidayPeriodSeed::new(name, s, e)
    }

    #[test]
    fn zones_reconnues() {
        assert!(is_school_holiday_zone("A"));
        assert!(is_school_holiday_zone("CORSE"));
        assert!(!is_school_holiday_zone("D"));
        assert_eq!(school_holiday_zone_label(SchoolHolidayZone::Corse), "Corse");
    }

    #[test]
    fn catalogue_2026_2027_toutes_zones() {
        for z in [SchoolHolidayZone::A, SchoolHolidayZone::B, SchoolHolidayZone::C, SchoolHolidayZone::Corse] {
            let ps = official_school_holiday_periods(z, 2026);
            assert_eq!(ps.len(), 6);
            assert!(ps.iter().all(|p| p.start_date <= p.end_date));
        }
        assert!(
            official_school_holiday_periods(SchoolHolidayZone::C, 2026)
                .iter()
                .find(|p| p.name == "Vacances d’hiver")
                .unwrap()
                .start_date
                < official_school_holiday_periods(SchoolHolidayZone::A, 2026)
                    .iter()
                    .find(|p| p.name == "Vacances d’hiver")
                    .unwrap()
                    .start_date
        );
        assert_eq!(available_school_holiday_years(SchoolHolidayZone::Corse), vec![2025, 2026]);
        assert!(official_school_holiday_periods(SchoolHolidayZone::Corse, 2025).contains(&seed(
            "Grandes vacances",
            "2026-07-04",
            "2026-09-02"
        )));
        assert_eq!(available_school_holiday_years(SchoolHolidayZone::A), vec![2025, 2026, 2027]);
        assert!(official_school_holiday_periods(SchoolHolidayZone::Corse, 2027).is_empty());
        assert_eq!(
            official_school_holiday_periods(SchoolHolidayZone::A, 2026).last().unwrap(),
            &seed("Grandes vacances", "2027-07-03", "2027-09-01")
        );
    }

    #[test]
    fn statut_catalogue() {
        let n = school_holiday_catalog_status(SchoolHolidayZone::A, d("2026-08-26")).unwrap();
        assert_eq!(
            (
                n.target_school_year,
                n.latest_available_year,
                n.target_available,
                n.next_available,
                n.provisional_summer_end
            ),
            (2026, Some(2027), true, true, false)
        );
        assert!(n.source.unwrap().url.starts_with("https://www.legifrance.gouv.fr/"));
        let c = school_holiday_catalog_status(SchoolHolidayZone::Corse, d("2026-08-26")).unwrap();
        assert_eq!((c.latest_available_year, c.next_available, c.provisional_summer_end), (Some(2026), false, true));
        assert!(c.source.unwrap().url.starts_with("https://www.ac-corse.fr/"));
        let c27 = school_holiday_catalog_status(SchoolHolidayZone::Corse, d("2027-07-01")).unwrap();
        assert_eq!((c27.target_school_year, c27.target_available), (2027, false));
    }

    #[test]
    fn validation_periodes() {
        assert!(validate_school_holiday_period(&seed("Pont de mai", "2027-05-06", "2027-05-07")).is_ok());
        assert!(validate_school_holiday_period(&seed("", "2027-05-06", "2027-05-07")).is_err());
        assert!(validate_school_holiday_period(&seed("Inversée", "2027-05-08", "2027-05-07")).is_err());
    }

    #[test]
    fn fenetres_et_jours() {
        let ps = vec![seed("Vacances d’hiver", "2026-02-07", "2026-02-22")];
        let clipped =
            school_holiday_periods_in_window(&ps, SchoolHolidayWindow { start: d("2026-02-15"), end: d("2026-02-20") });
        assert_eq!(clipped.len(), 1);
        assert_eq!((clipped[0].clipped_start, clipped[0].clipped_end), (d("2026-02-15"), d("2026-02-20")));
        assert!(
            school_holiday_periods_in_window(&ps, SchoolHolidayWindow { start: d("2026-03-01"), end: d("2026-03-31") })
                .is_empty()
        );

        let days = school_holiday_days_in_window(
            &[
                seed("Vacances de la Toussaint", "2026-10-17", "2026-11-01"),
                seed("Recouvrement", "2026-10-20", "2026-10-25"),
            ],
            SchoolHolidayWindow { start: d("2026-10-15"), end: d("2026-11-03") },
        );
        assert_eq!(days.len(), 16);
        assert_eq!(
            days.iter().find(|(k, _)| *k == d("2026-10-24")).map(|(_, v)| v.as_str()),
            Some("Vacances de la Toussaint")
        );
    }
}

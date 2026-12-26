use crate::DomainError;
use chrono::{NaiveDate, TimeDelta};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Years {
    pub start_year: i32,
    pub end_year: i32,
}

impl Years {
    pub fn error(self) -> Option<&'static str> {
        if self.start_year < 2000 || self.end_year > 2100 {
            Some("La période doit être comprise entre 2000 et 2100.")
        } else if self.end_year < self.start_year {
            Some("L’année de fin doit suivre l’année de début.")
        } else if self.end_year - self.start_year >= 5 {
            Some("La génération est limitée à 5 années à la fois.")
        } else {
            None
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Holiday {
    pub date: NaiveDate,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Source {
    OfficialFr,
    Manual,
    Import,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Existing {
    pub id: String,
    #[serde(flatten)]
    pub holiday: Holiday,
    pub source: Source,
}

#[derive(Debug, Serialize)]
pub struct Update {
    pub id: String,
    #[serde(flatten)]
    pub holiday: Holiday,
}

#[derive(Default, Debug, Serialize)]
pub struct Plan {
    pub create: Vec<Holiday>,
    pub update: Vec<Update>,
    pub remove: Vec<Existing>,
    pub unchanged: Vec<Existing>,
    pub conflicts: Vec<Existing>,
}

const ABOLITION: [(&str, u32, u32); 7] = [
    ("guadeloupe", 5, 27),
    ("guyane", 6, 10),
    ("la-reunion", 12, 20),
    ("martinique", 5, 22),
    ("mayotte", 4, 27),
    ("saint-barthelemy", 10, 9),
    ("saint-martin", 5, 28),
];

// Comput grégorien de Meeus, pour le catalogue 2000–2100.
pub(crate) fn easter(year: i32) -> NaiveDate {
    let a = year % 19;
    let b = year / 100;
    let c = year % 100;
    let f = (b + 8) / 25;
    let g = (b - f + 1) / 3;
    let h = (19 * a + b - b / 4 - g + 15) % 30;
    let l = (32 + 2 * (b % 4) + 2 * (c / 4) - h - c % 4) % 7;
    let m = (a + 11 * h + 22 * l) / 451;
    let md = (h + l - 7 * m + 114) as u32;
    NaiveDate::from_ymd_opt(year, md / 31, md % 31 + 1).expect("Pâques en mars ou avril")
}

pub fn catalogue(range: Years, zone: &str) -> Result<Vec<Holiday>, DomainError> {
    if let Some(message) = range.error() {
        return Err(DomainError::new("invalid_range", message));
    }
    let abolition = ABOLITION.iter().find(|(id, _, _)| *id == zone);
    if abolition.is_none()
        && !matches!(
            zone,
            "metropole"
                | "alsace-moselle"
                | "nouvelle-caledonie"
                | "polynesie-francaise"
                | "saint-pierre-et-miquelon"
                | "wallis-et-futuna"
        )
    {
        return Err(DomainError::new("invalid_zone", format!("Zone française inconnue : {zone}.")));
    }
    let mut list = Vec::new();
    for year in range.start_year..=range.end_year {
        let sunday = easter(year);
        let date = |m, d| NaiveDate::from_ymd_opt(year, m, d).expect("date fixe du catalogue");
        let mut add = |date, name: &str| list.push(Holiday { date, name: name.into() });
        add(date(1, 1), "1er janvier");
        add(sunday + TimeDelta::days(1), "Lundi de Pâques");
        add(date(5, 1), "1er mai");
        add(date(5, 8), "8 mai");
        add(sunday + TimeDelta::days(39), "Ascension");
        add(sunday + TimeDelta::days(50), "Lundi de Pentecôte");
        add(date(7, 14), "14 juillet");
        add(date(8, 15), "Assomption");
        add(date(11, 1), "Toussaint");
        add(date(11, 11), "11 novembre");
        add(date(12, 25), "Jour de Noël");
        if zone == "alsace-moselle" {
            add(sunday - TimeDelta::days(2), "Vendredi saint");
            add(date(12, 26), "2ème jour de Noël");
        }
        if let Some(&(_, m, d)) = abolition {
            add(date(m, d), "Abolition de l’esclavage");
        }
    }
    list.sort_by_key(|h| h.date);
    Ok(list)
}

fn normalize(name: &str) -> String {
    name.to_lowercase()
        .nfd()
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn legacy(date: NaiveDate, name: &str) -> bool {
    use chrono::Datelike;
    matches!(
        (date.month(), date.day(), name),
        (1, 1, "jour de l an")
            | (5, 1, "fete du travail")
            | (5, 8, "victoire 1945")
            | (7, 14, "fete nationale")
            | (11, 11, "armistice 1918")
            | (12, 25, "noel")
    )
}

pub fn sync(existing: &[Existing], expected: &[Holiday], range: Years) -> Result<Plan, DomainError> {
    let by_date: BTreeMap<_, _> = existing.iter().map(|h| (h.holiday.date, h)).collect();
    let expected_dates: BTreeSet<_> = expected.iter().map(|h| h.date).collect();
    // L'Alsace-Moselle inclut toutes les dates métropolitaines.
    let mut known = BTreeSet::new();
    for zone in std::iter::once("alsace-moselle").chain(ABOLITION.iter().map(|z| z.0)) {
        for h in catalogue(range, zone)? {
            known.insert((h.date, normalize(&h.name)));
        }
    }
    let official = |row: &Existing| match row.source {
        Source::OfficialFr => true,
        Source::Import => false,
        Source::Manual => {
            let name = normalize(&row.holiday.name);
            legacy(row.holiday.date, &name) || known.contains(&(row.holiday.date, name))
        }
    };
    let mut plan = Plan::default();
    for h in expected {
        let Some(&row) = by_date.get(&h.date) else {
            plan.create.push(h.clone());
            continue;
        };
        let same = normalize(&row.holiday.name) == normalize(&h.name);
        if official(row) && (!same || row.source != Source::OfficialFr) {
            plan.update.push(Update { id: row.id.clone(), holiday: h.clone() });
        } else if same {
            plan.unchanged.push(row.clone());
        } else {
            plan.conflicts.push(row.clone());
        }
    }
    plan.remove =
        existing.iter().filter(|row| !expected_dates.contains(&row.holiday.date) && official(row)).cloned().collect();
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn movable_days_and_legacy_names() {
        let year = Years { start_year: 2026, end_year: 2026 };
        assert_eq!(catalogue(year, "metropole").unwrap()[1].date.to_string(), "2026-04-06");
        assert_eq!(catalogue(year, "alsace-moselle").unwrap().len(), 13);
        assert_eq!(normalize("Jour de l’An"), "jour de l an");
        assert_eq!(normalize(" Fête du Travail "), "fete du travail");
        assert!(catalogue(year, "inconnue").is_err());
    }
}

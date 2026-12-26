//! Comparaison manuelle avec les années publiées par le ministère.
//! La consultation quotidienne des calendriers utilise le catalogue embarqué.
use crate::school::*;
use chrono::{DateTime, NaiveDate};
use reqwest::{Client, Url};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
type Outcome<T> = Result<T, &'static str>;
const URL: &str = "https://data.education.gouv.fr/api/explore/v2.1/catalog/datasets/fr-en-calendrier-scolaire/records";
const ERROR: &str = "Impossible de lire les données du ministère.";
#[derive(Deserialize)]
struct Results<T> {
    results: Vec<T>,
    total_count: usize,
}
#[derive(Deserialize)]
struct Record {
    description: String,
    start_date: String,
    end_date: String,
    population: String,
}
#[derive(Deserialize)]
struct Year {
    zones: String,
    annee_scolaire: String,
}
fn paris(t: &str) -> Outcome<NaiveDate> {
    Ok(DateTime::parse_from_rfc3339(t).map_err(|_| ERROR)?.with_timezone(&chrono_tz::Europe::Paris).date_naive())
}
fn period(r: &Record) -> Outcome<Option<(SchoolHolidayPeriodSeed, bool)>> {
    if r.population != "-" && !r.population.contains("Élèves") {
        return Ok(None);
    }
    let s = r.description.to_lowercase().nfd().filter(|ch| !is_combining_mark(*ch)).collect::<String>();
    let Some((_, name)) = [
        ("toussaint", "Vacances de la Toussaint"),
        ("noel", "Vacances de Noël"),
        ("hiver", "Vacances d’hiver"),
        ("printemps", "Vacances de printemps"),
        ("ascension", "Pont de l’Ascension"),
        ("ete", "Grandes vacances"),
    ]
    .into_iter()
    .find(|(k, _)| s.contains(k)) else {
        return Ok(None);
    };
    let start_date = paris(&r.start_date)?;
    let end_date = paris(&r.end_date)?.pred_opt().ok_or(ERROR)?.max(start_date);
    Ok(Some((SchoolHolidayPeriodSeed { name: name.into(), start_date, end_date }, s.starts_with("debut des vacances"))))
}
async fn load<T: serde::de::DeserializeOwned>(client: &Client, params: &[(&str, &str)]) -> Outcome<Vec<T>> {
    let mut list = Vec::new();
    for offset in (0..10000).step_by(100) {
        let mut url = Url::parse_with_params(URL, params.iter().copied()).map_err(|_| ERROR)?;
        url.query_pairs_mut().append_pair("limit", "100").append_pair("offset", &offset.to_string());
        let mut res = client
            .get(url)
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|_| ERROR)?
            .error_for_status()
            .map_err(|_| ERROR)?;
        let mut body = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|_| ERROR)? {
            if body.len() + chunk.len() > 2 << 20 {
                return Err(ERROR);
            }
            body.extend_from_slice(&chunk);
        }
        let page: Results<T> = serde_json::from_slice(&body).map_err(|_| ERROR)?;
        let n = page.results.len();
        list.extend(page.results);
        if list.len() >= page.total_count {
            return Ok(list);
        }
        if n != 100 {
            return Err(ERROR);
        }
    }
    Err(ERROR)
}
pub async fn check() -> Outcome<()> {
    let client = Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| ERROR)?;
    let index = load::<Year>(
        &client,
        &[
            ("select", "annee_scolaire,zones"),
            ("where", r#"zones in ("Zone A","Zone B","Zone C","Corse")"#),
            ("group_by", "annee_scolaire,zones"),
            ("order_by", "annee_scolaire,zones"),
        ],
    )
    .await?;
    let mut errors = vec![];
    for SchoolHolidayZoneInfo { id, label } in SCHOOL_HOLIDAY_ZONES {
        let published = index
            .iter()
            .filter(|r| r.zones == label)
            .filter_map(|r| r.annee_scolaire.get(..4)?.parse::<i32>().ok())
            .collect::<BTreeSet<_>>();
        let years = available_school_holiday_years(id);
        if published.is_empty() {
            return Err(ERROR);
        }
        for &year in &published {
            if year > *years.last().ok_or(ERROR)? {
                errors.push(format!("{label} · année {year} absente du catalogue."));
            }
        }
        for y in years.into_iter().filter(|y| published.contains(y)) {
            let filter = format!(r#"annee_scolaire="{y}-{}" AND zones="{label}""#, y + 1);
            let records = load::<Record>(
                &client,
                &[
                    ("select", "description,start_date,end_date,population"),
                    ("where", &filter),
                    ("order_by", "start_date"),
                ],
            )
            .await?;
            let mut periods = BTreeMap::new();
            for record in records {
                if let Some((p, first)) = period(&record)? {
                    periods.entry(p.name.clone()).or_insert((p, first));
                }
            }
            let embedded = official_school_holiday_periods(id, y);
            for (p, first) in periods.values() {
                if !embedded
                    .iter()
                    .any(|e| e.name == p.name && e.start_date == p.start_date && (*first || e.end_date == p.end_date))
                {
                    errors.push(format!(
                        "{label} · {y} · {} · dates officielles du {} au {}.",
                        p.name, p.start_date, p.end_date
                    ));
                }
            }
        }
    }
    if !errors.is_empty() {
        for line in errors {
            eprintln!("{line}");
        }
        return Err("Catalogue scolaire à mettre à jour.");
    }
    println!("Le catalogue correspond aux périodes officielles comparées.");
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exclusive_end_in_paris_and_students_only() {
        let mut r = Record {
            description: "Vacances de Noël".into(),
            start_date: "2026-12-18T23:00:00Z".into(),
            end_date: "2027-01-03T23:00:00Z".into(),
            population: "Enseignants".into(),
        };
        assert!(period(&r).unwrap().is_none());
        r.population = "Élèves".into();
        let (p, first) = period(&r).unwrap().unwrap();
        assert_eq!(p.name, "Vacances de Noël");
        assert_eq!(p.start_date.to_string(), "2026-12-19");
        assert_eq!(p.end_date.to_string(), "2027-01-03");
        assert!(!first);
        r.description = "Début des vacances d’été".into();
        assert!(period(&r).unwrap().unwrap().1);
    }
}

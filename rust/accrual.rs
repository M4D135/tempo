use crate::DomainError;
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Month {
    pub month: String,
    pub start: String,
    pub end_exclusive: String,
}

fn name(n: i32) -> String {
    format!("{:04}-{:02}", n / 12, 1 + n % 12)
}

pub fn monthly(date: &str) -> Result<Month, DomainError> {
    let d = date
        .parse::<NaiveDate>()
        .ok()
        .filter(|d| d.to_string() == date && date.len() == 10)
        .ok_or_else(|| DomainError::new("invalid_date", format!("Date civile invalide : {date}")))?;
    let index = d.year() * 12 + d.month0() as i32;
    Ok(Month {
        month: name(index),
        start: format!("{}-01", name(index)),
        end_exclusive: format!("{}-01", name(index + 1)),
    })
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catchup {
    pub from_month: String,
    pub to_month: String,
    #[serde(default, deserialize_with = "present_id", skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, deserialize_with = "present_id", skip_serializing_if = "Option::is_none")]
    pub leave_type_id: Option<String>,
}

// Un identifiant explicitement nul ne doit pas élargir le rattrapage à tous les comptes.
fn present_id<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

fn index(month: &str) -> Result<i32, DomainError> {
    let date = format!("{month}-01")
        .parse::<NaiveDate>()
        .ok()
        .filter(|date| month.len() == 7 && date.year() >= 1970 && date.format("%Y-%m").to_string() == month)
        .ok_or_else(|| DomainError::new("invalid_month", "Choisissez deux mois valides, à partir de 1970."))?;
    Ok(date.year() * 12 + date.month0() as i32)
}

pub fn months(input: Catchup, latest: &str) -> Result<Vec<String>, DomainError> {
    let start = index(&input.from_month)?;
    let end = index(&input.to_month)?;
    let current = index(latest)?;
    if start > end || end > current {
        return Err(DomainError::new(
            "invalid_range",
            "La plage doit être chronologique et ne pas dépasser le mois courant.",
        ));
    }
    if end - start >= 12 {
        return Err(DomainError::new("too_many_months", "Limitez chaque rattrapage à douze mois."));
    }
    for id in [input.user_id, input.leave_type_id].into_iter().flatten() {
        if id.is_empty() || id.encode_utf16().count() > 128 {
            return Err(DomainError::new("invalid_id", "Sélection de compte invalide."));
        }
    }
    Ok((start..=end).map(name).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn months_are_civil_and_catchup_is_bounded() {
        assert_eq!(monthly("2028-02-29").unwrap().end_exclusive, "2028-03-01");
        assert!(monthly("2027-02-29").is_err());
        let range = |first: &str| Catchup {
            from_month: first.into(),
            to_month: "2026-03".into(),
            user_id: None,
            leave_type_id: None,
        };
        assert_eq!(months(range("2025-04"), "2026-03").unwrap().len(), 12);
        assert!(months(range("2025-03"), "2026-03").is_err());
        assert!(
            serde_json::from_str::<Catchup>(r#"{"fromMonth":"2025-04","toMonth":"2026-03","userId":null}"#).is_err()
        );
    }
}

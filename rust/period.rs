use crate::DomainError;
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Period {
    pub start_month: u32,
    pub start_day: u32,
}
impl Default for Period {
    fn default() -> Self {
        Self { start_month: 1, start_day: 1 }
    }
}
impl Period {
    pub fn valid(self) -> bool {
        NaiveDate::from_ymd_opt(2001, self.start_month, self.start_day).is_some()
    }
    pub fn parse(settings: &Value) -> Self {
        let number = |key: &str| {
            let value = &settings["leavePeriod"][key];
            let n = value.as_f64().or_else(|| value.as_str()?.trim().parse::<f64>().ok()).unwrap_or_default();
            if n.fract() == 0.0 { n as u32 } else { 0 }
        };
        let config = Self { start_month: number("startMonth"), start_day: number("startDay") };
        if config.valid() { config } else { Self::default() }
    }
    pub fn year(self, date: NaiveDate) -> i32 {
        date.year() - i32::from((self.start_month, self.start_day) > (date.month(), date.day()))
    }
    pub fn bounds(self, year: i32) -> Result<(NaiveDate, NaiveDate), DomainError> {
        let invalid = || DomainError::new("invalid_period", "Période annuelle invalide.");
        if !(1..=9998).contains(&year) || !self.valid() {
            return Err(invalid());
        }
        let start = |y| NaiveDate::from_ymd_opt(y, self.start_month, self.start_day);
        Ok((start(year).ok_or_else(invalid)?, start(year + 1).and_then(|d| d.pred_opt()).ok_or_else(invalid)?))
    }
    pub fn closeout_year_due(self, today: NaiveDate) -> Option<i32> {
        (self.valid() && (today.month(), today.day()) == (self.start_month, self.start_day)).then(|| today.year() - 1)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn annual() {
        let parse = |m, d| Period::parse(&json!({"leavePeriod":{"startMonth":m,"startDay":d}}));
        assert_eq!(parse(2, 29), Period::default());
        let p = parse(6, 1);
        let (a, b) = p.bounds(2023).unwrap();
        assert_eq!(p.year(b), 2023);
        assert_eq!((b - a).num_days(), 365);
        assert_eq!(p.closeout_year_due(b), None);
        assert_eq!(p.closeout_year_due(a), Some(2022));
        for y in [0, 9999, i32::MAX] {
            assert!(p.bounds(y).is_err());
        }
    }
}

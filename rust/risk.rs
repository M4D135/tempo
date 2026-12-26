use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RiskSeverity {
    Haute,
    Moyenne,
    Faible,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskDayInput {
    pub date: String,
    pub scheduled: i64,
    pub away: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimum_required: Option<i64>,
    #[serde(default)]
    pub below_minimum: bool,
    #[serde(default)]
    pub school_holiday: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskWindow {
    pub start: String,
    pub end: String,
    pub away_ratio_max: f64,
    pub away_peak: i64,
    pub below_minimum_days: usize,
    pub school_holiday_days: usize,
    pub scored_days: usize,
    pub severity: RiskSeverity,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskWindowConfig {
    pub away_ratio_threshold: f64,
    pub min_window_days: i64,
    pub merge_gap_days: i64,
}

impl Default for RiskWindowConfig {
    fn default() -> Self {
        Self { away_ratio_threshold: 0.5, min_window_days: 3, merge_gap_days: 2 }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskWindowConfigPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub away_ratio_threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_window_days: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_gap_days: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
struct ScoredDay {
    worked: bool,
    at_risk: bool,
    ratio: f64,
    below_minimum: bool,
    school_holiday: bool,
    away: i64,
}

fn parse_date(value: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(value, "%Y-%m-%d").ok().filter(|d| d.to_string() == value)
}

fn diff_days(start: &str, end: &str) -> i64 {
    match (parse_date(start), parse_date(end)) {
        (Some(s), Some(e)) => (e - s).num_days(),
        _ => 0,
    }
}

fn score_day(day: &RiskDayInput, config: &RiskWindowConfig) -> ScoredDay {
    let worked = day.scheduled > 0;
    let ratio = if worked { day.away as f64 / day.scheduled as f64 } else { 0.0 };
    let below_minimum = worked && day.below_minimum;
    ScoredDay {
        worked,
        at_risk: ratio >= config.away_ratio_threshold || below_minimum,
        ratio,
        below_minimum,
        school_holiday: day.school_holiday,
        away: day.away,
    }
}

pub fn severity_of(
    away_ratio_max: f64,
    below_minimum_days: usize,
    school_holiday_days: usize,
    scored_days: usize,
) -> RiskSeverity {
    let school_bonus = scored_days > 0 && school_holiday_days as f64 / scored_days as f64 >= 0.25;
    if below_minimum_days >= 1 {
        return RiskSeverity::Haute;
    }
    if (away_ratio_max >= 0.6 && school_bonus) || away_ratio_max >= 0.8 {
        return RiskSeverity::Haute;
    }
    if away_ratio_max >= 0.6 || (away_ratio_max >= 0.5 && school_bonus) {
        return RiskSeverity::Moyenne;
    }
    RiskSeverity::Faible
}

pub fn detect_risk_windows(days: &[RiskDayInput], config: RiskWindowConfigPatch) -> Vec<RiskWindow> {
    let defaults = RiskWindowConfig::default();
    let cfg = RiskWindowConfig {
        away_ratio_threshold: config.away_ratio_threshold.unwrap_or(defaults.away_ratio_threshold),
        min_window_days: config.min_window_days.unwrap_or(defaults.min_window_days),
        merge_gap_days: config.merge_gap_days.unwrap_or(defaults.merge_gap_days),
    };
    if days.is_empty() {
        return Vec::new();
    }
    let mut scored: BTreeMap<String, ScoredDay> = BTreeMap::new();
    for day in days {
        scored.insert(day.date.clone(), score_day(day, &cfg));
    }
    // Les dates manquantes et les jours sans service sont neutres.
    let mut segments: Vec<(String, String)> = Vec::new();
    let mut current: Option<(String, String)> = None;
    let mut calm_streak = 0i64;
    for (date, day) in &scored {
        if !day.worked || parse_date(date).is_none() {
            continue;
        }
        if day.at_risk {
            current.get_or_insert_with(|| (date.clone(), date.clone())).1 = date.clone();
            calm_streak = 0;
        } else if current.is_some() {
            calm_streak += 1;
            if calm_streak > cfg.merge_gap_days
                && let Some(s) = current.take()
            {
                segments.push(s);
                calm_streak = 0;
            }
        }
    }
    if let Some(current) = current {
        segments.push(current);
    }
    segments
        .into_iter()
        .filter_map(|(start, end)| {
            let evaluated: Vec<&RiskDayInput> = days
                .iter()
                .filter(|d| d.date >= start && d.date <= end)
                .filter(|d| scored.get(&d.date).is_some_and(|s| s.worked))
                .collect();
            let away_ratio_max =
                evaluated.iter().filter_map(|d| scored.get(&d.date)).map(|s| s.ratio).fold(0.0f64, f64::max);
            let below_minimum_days =
                evaluated.iter().filter(|d| scored.get(&d.date).is_some_and(|s| s.below_minimum)).count();
            let school_holiday_days =
                evaluated.iter().filter(|d| scored.get(&d.date).is_some_and(|s| s.school_holiday)).count();
            let away_peak = evaluated.iter().filter_map(|d| scored.get(&d.date)).map(|s| s.away).max().unwrap_or(0);
            let length = diff_days(&start, &end) + 1;
            if length < cfg.min_window_days {
                return None;
            }
            let scored_days = evaluated.len();
            let severity = severity_of(away_ratio_max, below_minimum_days, school_holiday_days, scored_days);
            let mut reasons: Vec<String> = Vec::new();
            if below_minimum_days >= 1 {
                reasons.push(format!(
                    "couverture minimale non atteinte {below_minimum_days} jour{}",
                    if below_minimum_days > 1 { "s" } else { "" }
                ));
            }
            if away_ratio_max >= 0.6 {
                reasons.push(format!("pic de {} % d’absence", away_ratio_max * 100.0));
            } else if away_ratio_max >= 0.5 {
                reasons.push(format!("concentration d’absences atteignant {} %", away_ratio_max * 100.0));
            }
            if school_holiday_days >= 1 {
                reasons.push(format!(
                    "chevauche {school_holiday_days} jour{} de vacances scolaires",
                    if school_holiday_days > 1 { "s" } else { "" }
                ));
            }
            if reasons.is_empty() {
                reasons.push("sous-effectif ponctuel".to_owned());
            }
            Some(RiskWindow {
                start,
                end,
                away_ratio_max,
                away_peak,
                below_minimum_days,
                school_holiday_days,
                scored_days,
                severity,
                reasons,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn worked(date: &str) -> RiskDayInput {
        RiskDayInput {
            date: date.to_owned(),
            scheduled: 10,
            away: 0,
            minimum_required: Some(0),
            below_minimum: false,
            school_holiday: false,
        }
    }

    fn day(date: &str, away: i64) -> RiskDayInput {
        RiskDayInput { away, ..worked(date) }
    }

    fn cfg() -> RiskWindowConfigPatch {
        RiskWindowConfigPatch::default()
    }

    fn patch(min_window_days: Option<i64>) -> RiskWindowConfigPatch {
        RiskWindowConfigPatch { min_window_days, ..Default::default() }
    }

    #[test]
    fn complete_team_no_window() {
        let days: Vec<_> = ["2026-08-03", "2026-08-04", "2026-08-05"].iter().map(|d| day(d, 1)).collect();
        assert!(detect_risk_windows(&days, cfg()).is_empty());
    }

    #[test]
    fn half_team_window() {
        let days: Vec<_> = ["2026-08-03", "2026-08-04", "2026-08-05"].iter().map(|d| day(d, 5)).collect();
        let windows = detect_risk_windows(&days, cfg());
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].start, "2026-08-03");
        assert_eq!(windows[0].end, "2026-08-05");
        assert_eq!(windows[0].away_ratio_max, 0.5);
        assert_eq!(windows[0].scored_days, 3);
        assert_eq!(windows[0].severity, RiskSeverity::Faible);
    }

    #[test]
    fn min_window_days_filter() {
        let days: Vec<_> = ["2026-08-03", "2026-08-04", "2026-08-05"].iter().map(|d| day(d, 5)).collect();
        assert!(detect_risk_windows(&days, patch(Some(4))).is_empty());
    }

    #[test]
    fn weekend_neutral() {
        let windows = detect_risk_windows(&[day("2026-08-05", 6), day("2026-08-10", 7)], patch(Some(2)));
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].start, "2026-08-05");
        assert_eq!(windows[0].end, "2026-08-10");
    }

    #[test]
    fn long_calm_gap_closes() {
        let mut days: Vec<_> = ["2026-08-03", "2026-08-04", "2026-08-05"].iter().map(|d| day(d, 6)).collect();
        days.extend([worked("2026-08-06"), worked("2026-08-07")]);
        days.extend([
            RiskDayInput { scheduled: 0, ..worked("2026-08-08") },
            RiskDayInput { scheduled: 0, ..worked("2026-08-09") },
        ]);
        days.extend([worked("2026-08-10"), day("2026-08-11", 7), day("2026-08-12", 7), day("2026-08-13", 7)]);
        let windows = detect_risk_windows(&days, patch(Some(2)));
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0].end, "2026-08-05");
        assert_eq!(windows[1].start, "2026-08-11");
    }

    #[test]
    fn single_calm_gap_merges() {
        let windows =
            detect_risk_windows(&[day("2026-08-03", 6), worked("2026-08-04"), day("2026-08-05", 7)], patch(Some(2)));
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].start, "2026-08-03");
        assert_eq!(windows[0].end, "2026-08-05");
    }

    #[test]
    fn below_minimum_high() {
        let days: Vec<_> = ["2026-08-03", "2026-08-04", "2026-08-05"]
            .iter()
            .map(|d| RiskDayInput { away: 4, below_minimum: true, ..worked(d) })
            .collect();
        let windows = detect_risk_windows(&days, cfg());
        assert_eq!(windows[0].severity, RiskSeverity::Haute);
        assert_eq!(windows[0].below_minimum_days, 3);
        assert!(windows[0].reasons[0].contains("couverture minimale"));
    }

    #[test]
    fn school_holiday_high() {
        let days: Vec<_> = ["2026-10-19", "2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23"]
            .iter()
            .map(|d| RiskDayInput { away: 6, school_holiday: true, ..worked(d) })
            .collect();
        let windows = detect_risk_windows(&days, patch(Some(3)));
        assert_eq!(windows[0].severity, RiskSeverity::Haute);
        assert_eq!(windows[0].school_holiday_days, 5);
    }

    #[test]
    fn sixty_percent_medium() {
        let days: Vec<_> = ["2026-08-03", "2026-08-04", "2026-08-05"].iter().map(|d| day(d, 6)).collect();
        let windows = detect_risk_windows(&days, cfg());
        assert_eq!(windows[0].away_ratio_max, 0.6);
        assert_eq!(windows[0].severity, RiskSeverity::Moyenne);
    }

    #[test]
    fn ninety_percent_high() {
        let days: Vec<_> = ["2026-08-03", "2026-08-04", "2026-08-05"].iter().map(|d| day(d, 9)).collect();
        let windows = detect_risk_windows(&days, cfg());
        assert_eq!(windows[0].away_ratio_max, 0.9);
        assert_eq!(windows[0].severity, RiskSeverity::Haute);
    }

    #[test]
    fn holiday_neutral() {
        let windows = detect_risk_windows(
            &[day("2026-08-03", 6), RiskDayInput { scheduled: 0, ..worked("2026-08-04") }, day("2026-08-05", 6)],
            patch(Some(2)),
        );
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].start, "2026-08-03");
        assert_eq!(windows[0].end, "2026-08-05");
    }

    #[test]
    fn empty_input() {
        assert!(detect_risk_windows(&[], cfg()).is_empty());
    }

    #[test]
    fn below_minimum_even_with_high_threshold() {
        let days: Vec<_> = ["2026-08-03", "2026-08-04", "2026-08-05"]
            .iter()
            .map(|d| RiskDayInput { away: 6, below_minimum: true, ..worked(d) })
            .collect();
        let windows =
            detect_risk_windows(&days, RiskWindowConfigPatch { away_ratio_threshold: Some(0.8), ..Default::default() });
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].below_minimum_days, 3);
        assert_eq!(windows[0].severity, RiskSeverity::Haute);
    }

    #[test]
    fn away_peak_and_serde() {
        let days: Vec<_> = ["2026-08-03", "2026-08-04", "2026-08-05"].iter().map(|d| day(d, 6)).collect();
        let windows = detect_risk_windows(&days, cfg());
        assert_eq!(windows[0].away_peak, 6);
        assert_eq!(serde_json::to_string(&windows[0].severity).unwrap(), "\"moyenne\"");
    }
}

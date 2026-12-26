use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

#[cfg(test)]
use crate::duration::default_schedule;
use crate::duration::{Part as DayPart, ScheduleDay};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AbsenceStatus {
    Pending,
    Approved,
    CancellationPending,
    ShortenPending,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CoverageMode {
    Off,
    Warn,
    Block,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ThresholdType {
    Absolute,
    Percent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AlertLevel {
    Info,
    Warn,
    Block,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedHalfDay {
    #[serde(rename = "MORNING", default, skip_serializing_if = "Option::is_none")]
    pub morning: Option<bool>,
    #[serde(rename = "AFTERNOON", default, skip_serializing_if = "Option::is_none")]
    pub afternoon: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberAbsence {
    pub start_date: String,
    pub end_date: String,
    pub status: AbsenceStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_part: Option<DayPart>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_part: Option<DayPart>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageMember {
    pub id: String,
    pub display_name: String,
    pub schedule: Vec<ScheduleDay>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holidays: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned_halves: Option<BTreeMap<String, PlannedHalfDay>>,
    pub absences: Vec<MemberAbsence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_until: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageTeam {
    pub name: String,
    pub minimum_available: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threshold_type: Option<ThresholdType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimum_available_percent: Option<f64>,
    pub mode: CoverageMode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageSkill {
    pub name: String,
    pub minimum_available: i64,
    pub mode: CoverageMode,
    pub holder_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holder_validity: Option<BTreeMap<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requester_validity: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SensitivePeriod {
    pub title: String,
    pub start_date: String,
    pub end_date: String,
    pub mode: CoverageMode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageInput {
    pub start_date: String,
    pub end_date: String,
    pub requester_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requester_start_part: Option<DayPart>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requester_end_part: Option<DayPart>,
    pub members: Vec<CoverageMember>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team: Option<CoverageTeam>,
    #[serde(default)]
    pub skills: Vec<CoverageSkill>,
    #[serde(default)]
    pub sensitive_periods: Vec<SensitivePeriod>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageAlert {
    pub level: AlertLevel,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageDay {
    pub date: String,
    pub part: DayPart,
    pub scheduled: usize,
    pub absent: usize,
    pub available: usize,
    pub absent_names: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageResult {
    pub days: Vec<CoverageDay>,
    pub worst: Option<CoverageDay>,
    pub max_concurrent_absences: usize,
    pub alerts: Vec<CoverageAlert>,
    pub blocked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillValidityPeriod {
    pub starts_on: Option<String>,
    pub ends_on: Option<String>,
}

fn civil_date(s: &str) -> Option<NaiveDate> {
    s.parse::<NaiveDate>().ok().filter(|d| s.len() == 10 && d.to_string() == s)
}

fn next_day(iso: &str) -> String {
    civil_date(iso).and_then(|d| d.succ_opt()).map_or_else(|| iso.to_owned(), |d| d.to_string())
}

pub fn ranges_overlap(a_start: &str, a_end: &str, b_start: &str, b_end: &str) -> bool {
    a_start <= b_end && b_start <= a_end
}

const WEEKDAYS_FR_SHORT: [&str; 7] = ["lun.", "mar.", "mer.", "jeu.", "ven.", "sam.", "dim."];
pub(crate) const MONTHS_FR_SHORT: [&str; 12] =
    ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

pub fn format_day_month_fr(iso: &str) -> String {
    match NaiveDate::parse_from_str(iso, "%Y-%m-%d") {
        Ok(d) => format!(
            "{} {} {}",
            WEEKDAYS_FR_SHORT[d.weekday().num_days_from_monday() as usize],
            d.day(),
            MONTHS_FR_SHORT[d.month0() as usize]
        ),
        Err(_) => iso.to_owned(),
    }
}

fn format_js_number(value: f64) -> String {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_992.0 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

fn parse_bound(raw: Option<&Value>) -> Result<Option<String>, String> {
    match raw {
        None => Err("Vérifiez les dates de début et de fin de validité.".to_owned()),
        Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if civil_date(s).is_some() => Ok(Some(s.clone())),
        _ => Err("Vérifiez les dates de début et de fin de validité.".to_owned()),
    }
}

pub fn parse_skill_validity(value: &Value) -> Result<Option<Vec<SkillValidityPeriod>>, String> {
    if value.is_null() {
        return Ok(None);
    }
    let arr = value.as_array().ok_or_else(|| "Renseignez au maximum 50 périodes de validité.".to_owned())?;
    if arr.len() > 50 {
        return Err("Renseignez au maximum 50 périodes de validité.".to_owned());
    }
    let mut periods: Vec<SkillValidityPeriod> = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item.as_object().ok_or_else(|| "Période de compétence invalide.".to_owned())?;
        let starts_on = parse_bound(obj.get("startsOn"))?;
        let ends_on = parse_bound(obj.get("endsOn"))?;
        if let (Some(s), Some(e)) = (&starts_on, &ends_on)
            && s > e
        {
            return Err("Vérifiez les dates de début et de fin de validité.".to_owned());
        }
        periods.push(SkillValidityPeriod { starts_on, ends_on });
    }
    periods.sort_by(|a, b| a.starts_on.as_deref().unwrap_or("").cmp(b.starts_on.as_deref().unwrap_or("")));
    for i in 1..periods.len() {
        match (&periods[i - 1].ends_on, &periods[i].starts_on) {
            (Some(prev_end), Some(curr_start)) => {
                if curr_start <= prev_end {
                    return Err("Les périodes de validité ne doivent pas se chevaucher.".to_owned());
                }
            }
            _ => {
                return Err("Les périodes de validité ne doivent pas se chevaucher.".to_owned());
            }
        }
    }
    Ok(Some(periods))
}

pub fn skill_valid_for_period(validity: &Value, start: &str, end: &str) -> bool {
    if civil_date(start).is_none() || civil_date(end).is_none() || end < start {
        return false;
    }
    let Ok(periods) = parse_skill_validity(validity) else {
        return false;
    };
    let Some(periods) = periods else {
        return true;
    };
    let mut next = start.to_owned();
    for period in &periods {
        if let Some(ends_on) = &period.ends_on
            && ends_on.as_str() < next.as_str()
        {
            continue;
        }
        if let Some(starts_on) = &period.starts_on
            && starts_on.as_str() > next.as_str()
        {
            return false;
        }
        if period.ends_on.is_none() || period.ends_on.as_deref().unwrap_or("") >= end {
            return true;
        }
        next = next_day(period.ends_on.as_deref().unwrap_or(""));
    }
    false
}

pub fn skill_valid_on(validity: &Value, date: &str) -> bool {
    skill_valid_for_period(validity, date, date)
}

pub fn skill_has_present_or_future_validity(validity: &Value, today: &str) -> bool {
    match parse_skill_validity(validity) {
        Ok(periods) => {
            periods.is_none()
                || periods
                    .unwrap_or_default()
                    .iter()
                    .any(|p| p.ends_on.is_none() || p.ends_on.as_deref().unwrap_or("") >= today)
        }
        Err(_) => false,
    }
}

pub fn skill_renewal_deadline(validity: &Value, today: &str) -> Option<String> {
    if !skill_valid_on(validity, today) {
        return None;
    }
    let periods = parse_skill_validity(validity).ok()??;
    let mut last: Option<String> = None;
    for period in &periods {
        if let Some(ends_on) = &period.ends_on
            && ends_on.as_str() < today
        {
            continue;
        }
        if let (Some(last_end), Some(starts_on)) = (&last, &period.starts_on)
            && starts_on.as_str() > next_day(last_end).as_str()
        {
            break;
        }
        let Some(ends_on) = &period.ends_on else {
            return None;
        };
        last = Some(ends_on.clone());
    }
    last
}

fn absence_covers_part(
    date: &str,
    part: DayPart,
    start_date: &str,
    end_date: &str,
    start_part: Option<DayPart>,
    end_part: Option<DayPart>,
) -> bool {
    if date < start_date || date > end_date {
        return false;
    }
    let start_part = start_part.unwrap_or(DayPart::Full);
    let end_part = end_part.unwrap_or(DayPart::Full);
    if start_date == end_date {
        return start_part == DayPart::Full || start_part == part;
    }
    if date == start_date && start_part == DayPart::Afternoon {
        return part == DayPart::Afternoon;
    }
    if date == end_date && end_part == DayPart::Morning {
        return part == DayPart::Morning;
    }
    true
}

fn absent_on(member: &CoverageMember, date: &str, part: DayPart) -> bool {
    member.absences.iter().any(|absence| {
        absence_covers_part(date, part, &absence.start_date, &absence.end_date, absence.start_part, absence.end_part)
    })
}

fn works_on(member: &CoverageMember, date: &str, weekday: u32, part: DayPart) -> bool {
    if let Some(active_from) = &member.active_from
        && date < active_from.as_str()
    {
        return false;
    }
    if let Some(active_until) = &member.active_until
        && date > active_until.as_str()
    {
        return false;
    }
    if let Some(planned) = &member.planned_halves
        && let Some(entry) = planned.get(date)
    {
        let published = match part {
            DayPart::Morning => entry.morning,
            DayPart::Afternoon => entry.afternoon,
            DayPart::Full => None,
        };
        if let Some(value) = published {
            return value;
        }
    }
    if let Some(holidays) = &member.holidays
        && holidays.iter().any(|h| h == date)
    {
        return false;
    }
    let Some(sched) = member.schedule.iter().find(|d| d.weekday == weekday) else {
        return false;
    };
    if !sched.working {
        return false;
    }
    match part {
        DayPart::Morning => sched.morning_working,
        DayPart::Afternoon => sched.afternoon_working,
        DayPart::Full => false,
    }
}

fn format_slot(date: &str, part: DayPart) -> String {
    format!("{} {}", format_day_month_fr(date), if part == DayPart::Morning { "matin" } else { "après-midi" })
}

fn day_ratio(day: &CoverageDay) -> f64 {
    if day.scheduled > 0 { day.available as f64 / day.scheduled as f64 } else { 1.0 }
}

pub fn minimum_required_for_team_slot(team: &CoverageTeam, scheduled: usize) -> usize {
    if team.threshold_type == Some(ThresholdType::Percent) {
        let percent = team.minimum_available_percent.unwrap_or(0.0).clamp(0.0, 100.0);
        (scheduled as f64 * percent / 100.0).ceil() as usize
    } else {
        team.minimum_available.max(0.0) as usize
    }
}

pub fn merge_coverage_results(results: Vec<CoverageResult>) -> CoverageResult {
    let multiple = results.len() > 1;
    let mut days = Vec::new();
    let mut seen = HashSet::new();
    let mut alerts = Vec::new();
    let mut max_concurrent_absences = 0;
    let mut blocked = false;
    for result in results {
        days.extend(result.days);
        max_concurrent_absences = max_concurrent_absences.max(result.max_concurrent_absences);
        blocked |= result.blocked;
        for alert in result.alerts {
            if alert.code != "coverage_ok"
                && seen.insert((alert.level as u8, alert.code.clone(), alert.message.clone()))
            {
                alerts.push(alert);
            }
        }
    }
    let worst = days
        .iter()
        .min_by(|a, b| a.available.cmp(&b.available).then_with(|| day_ratio(a).total_cmp(&day_ratio(b))))
        .cloned();
    if alerts.is_empty() && !days.is_empty() {
        alerts.push(CoverageAlert {
            level: AlertLevel::Info,
            code: "coverage_ok".into(),
            message: if multiple {
                "La couverture reste suffisante dans toutes les équipes concernées."
            } else {
                "La couverture de l’équipe reste suffisante sur toute la période."
            }
            .into(),
        });
    }
    CoverageResult { days, worst, alerts, max_concurrent_absences, blocked }
}

pub fn simulate_coverage(input: CoverageInput) -> Result<CoverageResult, crate::DomainError> {
    let (Some(start), Some(end)) = (civil_date(&input.start_date), civil_date(&input.end_date)) else {
        return Err(crate::DomainError::new("invalid_date", "Date civile invalide."));
    };
    if end < start {
        return Err(crate::DomainError::new("invalid_range", format!("Période invalide : {start} → {end}")));
    }
    let mut alerts: Vec<CoverageAlert> = Vec::new();
    let mut days: Vec<CoverageDay> = Vec::new();
    let requester = input.members.iter().find(|m| m.id == input.requester_id);
    let mut max_concurrent_absences = 0usize;

    for civil in start.iter_days().take_while(|d| *d <= end) {
        let weekday = civil.weekday().number_from_monday();
        let date = civil.to_string();
        for part in [DayPart::Morning, DayPart::Afternoon] {
            if !absence_covers_part(
                &date,
                part,
                &input.start_date,
                &input.end_date,
                input.requester_start_part,
                input.requester_end_part,
            ) {
                continue;
            }
            if let Some(requester) = requester
                && !works_on(requester, &date, weekday, part)
            {
                continue;
            }
            let mut scheduled = 0;
            let mut absent = 0;
            let mut absent_names = Vec::new();
            for member in &input.members {
                if !works_on(member, &date, weekday, part) {
                    continue;
                }
                scheduled += 1;
                if member.id == input.requester_id {
                    absent += 1;
                } else if absent_on(member, &date, part) {
                    absent += 1;
                    absent_names.push(member.display_name.clone());
                }
            }
            if scheduled == 0 {
                continue;
            }
            max_concurrent_absences = max_concurrent_absences.max(absent_names.len());
            days.push(CoverageDay {
                date: date.clone(),
                part,
                scheduled,
                absent,
                available: scheduled - absent,
                absent_names,
            });
        }
    }

    let worst = days.iter().min_by_key(|day| day.available).cloned();
    let team_breach = input.team.as_ref().filter(|team| team.mode != CoverageMode::Off).and_then(|team| {
        days.iter()
            .map(|day| (day, minimum_required_for_team_slot(team, day.scheduled)))
            .filter(|(day, required)| day.available < *required)
            .min_by(|(a, ra), (b, rb)| {
                (rb - b.available).cmp(&(ra - a.available)).then_with(|| day_ratio(a).total_cmp(&day_ratio(b)))
            })
    });
    if let (Some(team), Some((day, required))) = (&input.team, &team_breach) {
        let plural_available = if day.available > 1 { "s" } else { "" };
        let available_label =
            format!("{} personne{plural_available} disponible{plural_available} sur {}", day.available, day.scheduled);
        let expected_label = if team.threshold_type == Some(ThresholdType::Percent) {
            format!(
                "{} % de l’effectif planifié, soit {} personne{}",
                format_js_number(team.minimum_available_percent.unwrap_or(0.0)),
                required,
                if *required > 1 { "s" } else { "" }
            )
        } else {
            format!("{} personne{}", required, if *required > 1 { "s" } else { "" })
        };
        alerts.push(CoverageAlert {
            level: if team.mode == CoverageMode::Block { AlertLevel::Block } else { AlertLevel::Warn },
            code: "team_coverage".to_owned(),
            message: format!(
                "L'équipe {} passerait à {} le {} (minimum attendu : {}).",
                team.name,
                available_label,
                format_slot(&day.date, day.part),
                expected_label
            ),
        });
    } else if max_concurrent_absences > 0 {
        alerts.push(CoverageAlert {
            level: AlertLevel::Info,
            code: "concurrent_absences".to_owned(),
            message: if max_concurrent_absences == 1 {
                "Un autre membre de l’équipe sera déjà absent sur une partie de cette période.".to_owned()
            } else {
                format!(
                    "{max_concurrent_absences} autres membres de l’équipe seront déjà absents sur une partie de cette période."
                )
            },
        });
    }

    let mut member_by_id: BTreeMap<&str, &CoverageMember> = BTreeMap::new();
    for member in &input.members {
        member_by_id.insert(member.id.as_str(), member);
    }
    for skill in &input.skills {
        if skill.mode == CoverageMode::Off {
            continue;
        }
        let mut worst_remaining: i64 = i64::MAX;
        let mut worst_date: Option<String> = None;
        let mut worst_part = DayPart::Morning;
        for day in &days {
            let requester_valid = match &skill.requester_validity {
                Some(value) => skill_valid_on(value, &day.date),
                None => true,
            };
            if !requester_valid {
                continue;
            }
            let mut remaining: i64 = 0;
            let weekday = civil_date(&day.date).map_or(0, |d| d.weekday().number_from_monday());
            for id in &skill.holder_ids {
                if id == &input.requester_id {
                    continue;
                }
                let holder_valid = match skill.holder_validity.as_ref().and_then(|map| map.get(id)) {
                    Some(value) => skill_valid_on(value, &day.date),
                    None => true,
                };
                if !holder_valid {
                    continue;
                }
                match member_by_id.get(id.as_str()) {
                    None => remaining += 1,
                    Some(holder) if !works_on(holder, &day.date, weekday, day.part) => {}
                    Some(holder) => {
                        if !absent_on(holder, &day.date, day.part) {
                            remaining += 1;
                        }
                    }
                }
            }
            if remaining < worst_remaining {
                worst_remaining = remaining;
                worst_date = Some(day.date.clone());
                worst_part = day.part;
            }
        }
        if let Some(date) = worst_date
            && worst_remaining < skill.minimum_available
        {
            alerts.push(CoverageAlert {
                level: if skill.mode == CoverageMode::Block { AlertLevel::Block } else { AlertLevel::Warn },
                code: "skill_coverage".to_owned(),
                message: if worst_remaining == 0 {
                    format!(
                        "Cette absence laisserait l'équipe sans personne référente pour {} (le {}).",
                        skill.name,
                        format_slot(&date, worst_part)
                    )
                } else {
                    format!(
                        "Il ne resterait que {worst_remaining} personne{} pour {} le {} (minimum : {}).",
                        if worst_remaining > 1 { "s" } else { "" },
                        skill.name,
                        format_slot(&date, worst_part),
                        skill.minimum_available
                    )
                },
            });
        }
    }

    for period in &input.sensitive_periods {
        if period.mode == CoverageMode::Off {
            continue;
        }
        if ranges_overlap(&input.start_date, &input.end_date, &period.start_date, &period.end_date) {
            alerts.push(CoverageAlert {
                level: if period.mode == CoverageMode::Block { AlertLevel::Block } else { AlertLevel::Warn },
                code: "sensitive_period".to_owned(),
                message: format!(
                    "Cette période couvre « {} » — une vigilance particulière est attendue.",
                    period.title
                ),
            });
        }
    }

    if alerts.is_empty() && !days.is_empty() {
        alerts.push(CoverageAlert {
            level: AlertLevel::Info,
            code: "coverage_ok".to_owned(),
            message: "La couverture de l’équipe reste suffisante sur toute la période.".to_owned(),
        });
    }

    Ok(CoverageResult {
        days,
        worst,
        max_concurrent_absences,
        blocked: alerts.iter().any(|a| a.level == AlertLevel::Block),
        alerts,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn simulate(input: CoverageInput) -> CoverageResult {
        simulate_coverage(input).unwrap()
    }

    #[test]
    fn invalid_period_is_not_a_positive_coverage_result() {
        let input = base_input("2026-07-21", "2026-07-20", "a", vec![], None);
        assert_eq!(simulate_coverage(input).unwrap_err().code, "invalid_range");
    }

    fn member(id: &str, absences: Vec<MemberAbsence>) -> CoverageMember {
        CoverageMember {
            id: id.to_owned(),
            display_name: id.to_owned(),
            schedule: default_schedule(),
            holidays: None,
            planned_halves: None,
            absences,
            active_from: None,
            active_until: None,
        }
    }

    fn absence(start: &str, end: &str, status: AbsenceStatus) -> MemberAbsence {
        MemberAbsence {
            start_date: start.to_owned(),
            end_date: end.to_owned(),
            status,
            start_part: None,
            end_part: None,
        }
    }

    fn absence_parts(
        start: &str,
        end: &str,
        start_part: Option<DayPart>,
        end_part: Option<DayPart>,
        status: AbsenceStatus,
    ) -> MemberAbsence {
        MemberAbsence { start_date: start.to_owned(), end_date: end.to_owned(), status, start_part, end_part }
    }

    fn ok_team() -> CoverageTeam {
        CoverageTeam {
            name: "Plateforme".to_owned(),
            minimum_available: 2.0,
            threshold_type: None,
            minimum_available_percent: None,
            mode: CoverageMode::Warn,
        }
    }

    fn base_input(
        start: &str,
        end: &str,
        requester_id: &str,
        members: Vec<CoverageMember>,
        team: Option<CoverageTeam>,
    ) -> CoverageInput {
        CoverageInput {
            start_date: start.to_owned(),
            end_date: end.to_owned(),
            requester_id: requester_id.to_owned(),
            requester_start_part: None,
            requester_end_part: None,
            members,
            team,
            skills: Vec::new(),
            sensitive_periods: Vec::new(),
        }
    }

    fn skill(
        name: &str,
        minimum_available: i64,
        mode: CoverageMode,
        holder_ids: Vec<&str>,
        holder_validity: Option<BTreeMap<String, Value>>,
        requester_validity: Option<Value>,
    ) -> CoverageSkill {
        CoverageSkill {
            name: name.to_owned(),
            minimum_available,
            mode,
            holder_ids: holder_ids.into_iter().map(str::to_owned).collect(),
            holder_validity,
            requester_validity,
        }
    }

    #[test]
    fn detenteur_qualification_expiree() {
        let mut validity = BTreeMap::new();
        validity.insert("b".to_owned(), json!([{ "startsOn": null, "endsOn": "2026-07-20" }]));
        let mut input =
            base_input("2026-07-20", "2026-07-21", "a", vec![member("a", vec![]), member("b", vec![])], None);
        input.skills = vec![skill("Habilitation", 1, CoverageMode::Block, vec!["a", "b"], Some(validity), None)];
        let result = simulate(input);
        assert!(result.blocked);
        let alert = result.alerts.iter().find(|a| a.code == "skill_coverage").unwrap();
        assert!(alert.message.contains("21 juil."));
    }

    #[test]
    fn qualification_demandeur_expiree_ne_depente_pas() {
        let mut input = base_input("2026-07-20", "2026-07-21", "a", vec![member("a", vec![])], None);
        input.skills = vec![skill(
            "Habilitation",
            1,
            CoverageMode::Block,
            vec!["a"],
            None,
            Some(json!([{ "startsOn": null, "endsOn": "2026-07-19" }])),
        )];
        let result = simulate(input);
        assert!(!result.alerts.iter().any(|a| a.code == "skill_coverage"));
    }

    #[test]
    fn couverture_suffisante() {
        let result = simulate(base_input(
            "2026-07-20",
            "2026-07-21",
            "a",
            vec![member("a", vec![]), member("b", vec![]), member("c", vec![]), member("d", vec![])],
            Some(ok_team()),
        ));
        assert!(!result.blocked);
        assert_eq!(result.alerts.len(), 1);
        assert_eq!(result.alerts[0].code, "coverage_ok");
        assert_eq!(result.alerts[0].level, AlertLevel::Info);
        assert_eq!(result.worst.as_ref().unwrap().available, 3);
    }

    #[test]
    fn minimum_non_respecte_avertissement() {
        let result = simulate(base_input(
            "2026-07-20",
            "2026-07-21",
            "a",
            vec![
                member("a", vec![]),
                member("b", vec![absence("2026-07-20", "2026-07-22", AbsenceStatus::Approved)]),
                member("c", vec![]),
            ],
            Some(ok_team()),
        ));
        assert!(!result.blocked);
        let alert = result.alerts.iter().find(|a| a.code == "team_coverage").unwrap();
        assert_eq!(alert.level, AlertLevel::Warn);
        assert!(alert.message.contains("1 personne disponible"));
    }

    #[test]
    fn mode_blocage() {
        let result = simulate(base_input(
            "2026-07-20",
            "2026-07-20",
            "a",
            vec![member("a", vec![]), member("b", vec![absence("2026-07-20", "2026-07-20", AbsenceStatus::Pending)])],
            Some(CoverageTeam {
                name: "Support".to_owned(),
                minimum_available: 1.0,
                threshold_type: None,
                minimum_available_percent: None,
                mode: CoverageMode::Block,
            }),
        ));
        assert!(result.blocked);
    }

    #[test]
    fn seuil_pourcentage_30() {
        let existing = absence("2026-07-20", "2026-07-20", AbsenceStatus::Approved);
        let mut members = vec![member("a", vec![])];
        for id in ["b", "c", "d", "e", "f", "g", "h"] {
            members.push(member(id, vec![existing.clone()]));
        }
        members.push(member("i", vec![]));
        members.push(member("j", vec![]));
        let result = simulate(base_input(
            "2026-07-20",
            "2026-07-20",
            "a",
            members,
            Some(CoverageTeam {
                name: "Agence".to_owned(),
                minimum_available: 0.0,
                threshold_type: Some(ThresholdType::Percent),
                minimum_available_percent: Some(30.0),
                mode: CoverageMode::Warn,
            }),
        ));
        let alert = result.alerts.iter().find(|a| a.code == "team_coverage").unwrap();
        assert!(alert.message.contains("30 %"));
        assert!(result.alerts[0].message.contains("3 personnes"));
    }

    #[test]
    fn arrondi_minimum_proportionnel() {
        let team = CoverageTeam {
            name: "Agence".to_owned(),
            minimum_available: 0.0,
            threshold_type: Some(ThresholdType::Percent),
            minimum_available_percent: Some(30.0),
            mode: CoverageMode::Warn,
        };
        assert_eq!(minimum_required_for_team_slot(&team, 7), 3);
        assert_eq!(minimum_required_for_team_slot(&team, 1), 1);
        let absolute = CoverageTeam { minimum_available: 2.9, threshold_type: Some(ThresholdType::Absolute), ..team };
        assert_eq!(minimum_required_for_team_slot(&absolute, 10), 2);
    }

    #[test]
    fn seuil_proportionnel_matin_apres_midi() {
        let mut input = base_input(
            "2026-07-20",
            "2026-07-20",
            "a",
            vec![
                member("a", vec![]),
                member(
                    "b",
                    vec![absence_parts(
                        "2026-07-20",
                        "2026-07-20",
                        Some(DayPart::Morning),
                        Some(DayPart::Morning),
                        AbsenceStatus::Approved,
                    )],
                ),
                member("c", vec![]),
            ],
            Some(CoverageTeam {
                name: "SAM".to_owned(),
                minimum_available: 0.0,
                threshold_type: Some(ThresholdType::Percent),
                minimum_available_percent: Some(60.0),
                mode: CoverageMode::Warn,
            }),
        );
        input.requester_start_part = Some(DayPart::Morning);
        input.requester_end_part = Some(DayPart::Morning);
        let result = simulate(input);
        assert_eq!(result.days.len(), 1);
        assert_eq!(result.days[0].part, DayPart::Morning);
        assert_eq!(result.days[0].scheduled, 3);
        assert_eq!(result.days[0].available, 1);
        let alert = result.alerts.iter().find(|a| a.code == "team_coverage").unwrap();
        assert!(alert.message.contains("matin"));
    }

    #[test]
    fn competence_sans_detenteur_restant() {
        let mut input = base_input(
            "2026-07-20",
            "2026-07-20",
            "a",
            vec![member("a", vec![]), member("b", vec![]), member("c", vec![])],
            None,
        );
        input.skills = vec![skill("PostgreSQL", 1, CoverageMode::Warn, vec!["a"], None, None)];
        let result = simulate(input);
        let alert = result.alerts.iter().find(|x| x.code == "skill_coverage").unwrap();
        assert!(alert.message.contains("sans personne référente pour PostgreSQL"));
    }

    #[test]
    fn competence_couverte_par_autre_detenteur() {
        let mut input =
            base_input("2026-07-20", "2026-07-20", "a", vec![member("a", vec![]), member("b", vec![])], None);
        input.skills = vec![skill("Réseau", 1, CoverageMode::Warn, vec!["a", "b"], None, None)];
        let result = simulate(input);
        assert!(result.alerts.iter().all(|x| x.code != "skill_coverage"));
    }

    #[test]
    fn detenteur_absent_en_meme_temps() {
        let mut input = base_input(
            "2026-07-20",
            "2026-07-20",
            "a",
            vec![member("a", vec![]), member("b", vec![absence("2026-07-20", "2026-07-20", AbsenceStatus::Approved)])],
            None,
        );
        input.skills = vec![skill("Kubernetes", 1, CoverageMode::Block, vec!["a", "b"], None, None)];
        assert!(simulate(input).blocked);
    }

    #[test]
    fn periode_sensible_chevauchante() {
        let mut input =
            base_input("2026-07-20", "2026-07-22", "a", vec![member("a", vec![]), member("b", vec![])], None);
        input.sensitive_periods = vec![SensitivePeriod {
            title: "Mise en production ERP".to_owned(),
            start_date: "2026-07-22".to_owned(),
            end_date: "2026-07-23".to_owned(),
            mode: CoverageMode::Warn,
        }];
        let result = simulate(input);
        let alert = result.alerts.iter().find(|x| x.code == "sensitive_period").unwrap();
        assert!(alert.message.contains("Mise en production ERP"));
    }

    #[test]
    fn week_end_hors_calcul() {
        let result = simulate(base_input(
            "2026-07-25",
            "2026-07-26",
            "a",
            vec![member("a", vec![]), member("b", vec![])],
            Some(ok_team()),
        ));
        assert_eq!(result.days.len(), 0);
        assert!(!result.blocked);
    }

    #[test]
    fn jour_ferie_membre() {
        let mut b = member("b", vec![]);
        b.holidays = Some(vec!["2026-07-20".to_owned()]);
        let result = simulate(base_input(
            "2026-07-20",
            "2026-07-20",
            "a",
            vec![member("a", vec![]), b, member("c", vec![])],
            Some(CoverageTeam {
                name: "Support".to_owned(),
                minimum_available: 1.0,
                threshold_type: None,
                minimum_available_percent: None,
                mode: CoverageMode::Warn,
            }),
        ));
        assert_eq!(result.days.len(), 2);
        assert_eq!(result.days[0].scheduled, 2);
        assert_eq!(result.days[0].available, 1);
    }

    #[test]
    fn demi_journees_a_demi() {
        let mut input = base_input(
            "2026-07-20",
            "2026-07-20",
            "a",
            vec![
                member("a", vec![]),
                member(
                    "b",
                    vec![absence_parts(
                        "2026-07-20",
                        "2026-07-20",
                        Some(DayPart::Afternoon),
                        Some(DayPart::Afternoon),
                        AbsenceStatus::Approved,
                    )],
                ),
                member("c", vec![]),
            ],
            Some(CoverageTeam {
                name: "Support".to_owned(),
                minimum_available: 2.0,
                threshold_type: None,
                minimum_available_percent: None,
                mode: CoverageMode::Warn,
            }),
        );
        input.requester_start_part = Some(DayPart::Morning);
        input.requester_end_part = Some(DayPart::Morning);
        let result = simulate(input);
        assert_eq!(result.worst.as_ref().unwrap().absent, 1);
        assert_eq!(result.worst.as_ref().unwrap().available, 2);
        assert!(!result.blocked);
    }

    #[test]
    fn deux_absences_meme_demi_journee() {
        let mut input = base_input(
            "2026-07-20",
            "2026-07-20",
            "a",
            vec![
                member("a", vec![]),
                member(
                    "b",
                    vec![absence_parts(
                        "2026-07-20",
                        "2026-07-20",
                        Some(DayPart::Morning),
                        Some(DayPart::Morning),
                        AbsenceStatus::Approved,
                    )],
                ),
                member("c", vec![]),
            ],
            Some(CoverageTeam {
                name: "Support".to_owned(),
                minimum_available: 2.0,
                threshold_type: None,
                minimum_available_percent: None,
                mode: CoverageMode::Warn,
            }),
        );
        input.requester_start_part = Some(DayPart::Morning);
        input.requester_end_part = Some(DayPart::Morning);
        let result = simulate(input);
        assert_eq!(result.days.len(), 1);
        assert_eq!(result.worst.as_ref().unwrap().part, DayPart::Morning);
        assert_eq!(result.worst.as_ref().unwrap().absent, 2);
        assert_eq!(result.worst.as_ref().unwrap().available, 1);
        let alert = result.alerts.iter().find(|a| a.code == "team_coverage").unwrap();
        assert!(alert.message.contains("matin"));
    }

    #[test]
    fn rythme_limite_apres_midi() {
        let mut afternoon_only = default_schedule();
        if let Some(day) = afternoon_only.iter_mut().find(|d| d.weekday == 1) {
            day.morning_working = false;
            day.afternoon_working = true;
        }
        let mut a = member("a", vec![]);
        a.schedule = afternoon_only;
        let mut input = base_input(
            "2026-07-20",
            "2026-07-20",
            "a",
            vec![a, member("b", vec![])],
            Some(CoverageTeam {
                name: "Support".to_owned(),
                minimum_available: 1.0,
                threshold_type: None,
                minimum_available_percent: None,
                mode: CoverageMode::Warn,
            }),
        );
        input.requester_start_part = Some(DayPart::Full);
        input.requester_end_part = Some(DayPart::Full);
        let result = simulate(input);
        assert_eq!(result.days.len(), 1);
        assert_eq!(result.days[0].part, DayPart::Afternoon);
        assert_eq!(result.days[0].scheduled, 2);
        assert_eq!(result.days[0].absent, 1);
        assert_eq!(result.days[0].available, 1);
    }

    #[test]
    fn rattachement_membre_secondaire() {
        let mut renfort = member("renfort", vec![]);
        renfort.active_from = Some("2026-07-21".to_owned());
        renfort.active_until = Some("2026-07-21".to_owned());
        let result = simulate(base_input(
            "2026-07-20",
            "2026-07-22",
            "a",
            vec![member("a", vec![]), renfort],
            Some(CoverageTeam {
                name: "Support".to_owned(),
                minimum_available: 1.0,
                threshold_type: None,
                minimum_available_percent: None,
                mode: CoverageMode::Warn,
            }),
        ));
        let mut by_date = BTreeMap::new();
        for day in result.days.iter().filter(|d| d.part == DayPart::Morning) {
            by_date.insert(day.date.clone(), day.scheduled);
        }
        assert_eq!(by_date["2026-07-20"], 1);
        assert_eq!(by_date["2026-07-21"], 2);
        assert_eq!(by_date["2026-07-22"], 1);
    }

    #[test]
    fn fusion_bloque_si_une_equipe_bloque() {
        let safe = simulate(base_input(
            "2026-07-20",
            "2026-07-20",
            "a",
            vec![member("a", vec![]), member("b", vec![])],
            Some(CoverageTeam {
                name: "Produit".to_owned(),
                minimum_available: 1.0,
                threshold_type: None,
                minimum_available_percent: None,
                mode: CoverageMode::Block,
            }),
        ));
        let blocked = simulate(base_input(
            "2026-07-20",
            "2026-07-20",
            "a",
            vec![member("a", vec![])],
            Some(CoverageTeam {
                name: "Support".to_owned(),
                minimum_available: 1.0,
                threshold_type: None,
                minimum_available_percent: None,
                mode: CoverageMode::Block,
            }),
        ));
        let merged = merge_coverage_results(vec![safe, blocked]);
        assert!(merged.blocked);
        assert!(merged.alerts.iter().any(|a| a.level == AlertLevel::Block && a.message.contains("Support")));
    }

    #[test]
    fn fusion_vide() {
        let merged = merge_coverage_results(vec![]);
        assert!(merged.days.is_empty());
        assert_eq!(merged.worst, None);
        assert!(!merged.blocked);
    }

    #[test]
    fn format_fr() {
        assert_eq!(format_day_month_fr("2026-07-20"), "lun. 20 juil.");
        assert_eq!(format_day_month_fr("2026-07-21"), "mar. 21 juil.");
        assert_eq!(format_day_month_fr("2026-01-05"), "lun. 5 janv.");
    }

    #[test]
    fn validity_bornes_inclusives() {
        let periods = json!([
            { "startsOn": "2026-01-01", "endsOn": "2026-09-30" },
            { "startsOn": "2026-10-02", "endsOn": "2027-01-01" }
        ]);
        assert!(skill_valid_on(&Value::Null, "2030-05-01"));
        assert!(skill_valid_on(&periods, "2026-09-30"));
        assert!(!skill_valid_on(&periods, "2026-10-01"));
        assert!(skill_valid_on(&periods, "2026-10-02"));
        assert!(!skill_valid_on(&json!([]), "2026-09-01"));
    }

    #[test]
    fn validity_interruption() {
        let periods = json!([
            { "startsOn": "2026-01-01", "endsOn": "2026-09-30" },
            { "startsOn": "2026-10-02", "endsOn": "2027-01-01" }
        ]);
        assert!(!skill_valid_for_period(&periods, "2026-09-30", "2026-10-02"));
        let contiguous = json!([
            { "startsOn": null, "endsOn": "2026-09-30" },
            { "startsOn": "2026-10-01", "endsOn": null }
        ]);
        assert!(skill_valid_for_period(&contiguous, "2026-09-30", "2026-10-02"));
    }

    #[test]
    fn validity_corrompue() {
        assert!(!skill_valid_on(&json!({}), "2026-09-01"));
        assert!(!skill_valid_on(&Value::Null, "2026-02-30"));
        assert!(parse_skill_validity(&json!([{ "startsOn": "2026-10-01", "endsOn": "2026-09-01" }])).is_err());
        let periods = json!([
            { "startsOn": "2026-01-01", "endsOn": "2026-09-30" },
            { "startsOn": "2026-10-02", "endsOn": "2027-01-01" }
        ]);
        let mut bad = json!([{ "startsOn": null, "endsOn": null }]);
        bad.as_array_mut().unwrap().extend(periods.as_array().unwrap().iter().cloned());
        assert!(parse_skill_validity(&bad).is_err());
    }

    #[test]
    fn validity_deadline() {
        let periods = json!([
            { "startsOn": "2026-01-01", "endsOn": "2026-09-30" },
            { "startsOn": "2026-10-02", "endsOn": "2027-01-01" }
        ]);
        assert_eq!(skill_renewal_deadline(&periods, "2026-09-01"), Some("2026-09-30".to_owned()));
        let contiguous = json!([
            { "startsOn": null, "endsOn": "2026-09-30" },
            { "startsOn": "2026-10-01", "endsOn": null }
        ]);
        assert_eq!(skill_renewal_deadline(&contiguous, "2026-09-01"), None);
        assert!(skill_has_present_or_future_validity(&periods, "2026-09-01"));
        assert!(!skill_has_present_or_future_validity(
            &json!([{ "startsOn": null, "endsOn": "2026-01-01" }]),
            "2026-09-01"
        ));
    }
}

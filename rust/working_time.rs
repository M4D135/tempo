use chrono::{Datelike, NaiveDate, TimeZone};
use chrono_tz::Tz;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

use crate::DomainError;
pub const MIN_REST_MINUTES: i32 = 660;
pub const MAX_WEEK_MINUTES: i32 = 2880;
pub const REF_MAX_AVERAGE_WEEK_MINUTES: i32 = 2640;
pub const REF_MAX_DAY_MINUTES: i32 = 600;
pub const REF_MAX_CONSECUTIVE_DAYS: i32 = 6;
pub const REF_MIN_WEEKLY_REST_MINUTES: i32 = 2100;
pub const REF_BREAK_AFTER_MINUTES: i32 = 360;
pub const REF_MIN_BREAK_MINUTES: i32 = 20;
pub const REF_CHANGE_NOTICE_DAYS: i32 = 7;
pub const MIN_CONTEXT_DAYS: i32 = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SeveritySetting {
    Warn,
    Block,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTimeSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_average_week_minutes: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub average_weekly_hours_severity: Option<SeveritySetting>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_day_minutes: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day_hours_severity: Option<SeveritySetting>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_consecutive_days: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consecutive_days_severity: Option<SeveritySetting>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_weekly_rest_minutes: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weekly_rest_severity: Option<SeveritySetting>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub break_after_minutes: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_break_minutes: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub break_severity: Option<SeveritySetting>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub change_notice_days: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTimeSettingsWithDaily {
    #[serde(flatten)]
    pub settings: WorkingTimeSettings,
    pub min_rest_minutes: i32,
    pub max_week_minutes: i32,
}

fn check_int(field: &str, value: Option<i32>, lo: i32, hi: i32) -> Result<(), DomainError> {
    if let Some(v) = value
        && !(lo..=hi).contains(&v)
    {
        return Err(DomainError::new(
            "invalid_working_time_settings",
            format!("Réglage invalide : {field} doit être un entier entre {lo} et {hi}."),
        ));
    }
    Ok(())
}

pub fn validate_working_time_settings(settings: &WorkingTimeSettings) -> Result<(), DomainError> {
    check_int("maxAverageWeekMinutes", settings.max_average_week_minutes, 0, 10080)?;
    check_int("maxDayMinutes", settings.max_day_minutes, 0, 1440)?;
    check_int("maxConsecutiveDays", settings.max_consecutive_days, 0, 31)?;
    check_int("minWeeklyRestMinutes", settings.min_weekly_rest_minutes, 0, 10080)?;
    check_int("breakAfterMinutes", settings.break_after_minutes, 60, 1440)?;
    check_int("minBreakMinutes", settings.min_break_minutes, 0, 240)?;
    check_int("changeNoticeDays", settings.change_notice_days, 0, 60)?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Warn,
    Block,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTimeRules {
    pub max_average_week_minutes: i32,
    pub average_weekly_hours: Level,
    pub max_day_minutes: i32,
    pub day_hours: Level,
    pub max_consecutive_days: i32,
    pub consecutive_days: Level,
    pub min_weekly_rest_minutes: i32,
    pub weekly_rest: Level,
    pub break_after_minutes: i32,
    pub min_break_minutes: i32,
    pub r#break: Level,
    pub change_notice_days: i32,
}

fn level_of(v: Option<SeveritySetting>) -> Level {
    if v == Some(SeveritySetting::Block) { Level::Block } else { Level::Warn }
}

pub fn working_time_rules(settings: &WorkingTimeSettings) -> WorkingTimeRules {
    WorkingTimeRules {
        max_average_week_minutes: settings.max_average_week_minutes.unwrap_or(REF_MAX_AVERAGE_WEEK_MINUTES),
        average_weekly_hours: level_of(settings.average_weekly_hours_severity),
        max_day_minutes: settings.max_day_minutes.unwrap_or(REF_MAX_DAY_MINUTES),
        day_hours: level_of(settings.day_hours_severity),
        max_consecutive_days: settings.max_consecutive_days.unwrap_or(REF_MAX_CONSECUTIVE_DAYS),
        consecutive_days: level_of(settings.consecutive_days_severity),
        min_weekly_rest_minutes: settings.min_weekly_rest_minutes.unwrap_or(REF_MIN_WEEKLY_REST_MINUTES),
        weekly_rest: level_of(settings.weekly_rest_severity),
        break_after_minutes: settings.break_after_minutes.unwrap_or(REF_BREAK_AFTER_MINUTES),
        min_break_minutes: settings.min_break_minutes.unwrap_or(REF_MIN_BREAK_MINUTES),
        r#break: level_of(settings.break_severity),
        change_notice_days: settings.change_notice_days.unwrap_or(REF_CHANGE_NOTICE_DAYS),
    }
}

pub fn working_time_context_days(settings: &[WorkingTimeSettings]) -> i32 {
    let rules: Vec<WorkingTimeRules> = if settings.is_empty() {
        vec![working_time_rules(&WorkingTimeSettings::default())]
    } else {
        settings.iter().map(working_time_rules).collect()
    };
    let mut result = MIN_CONTEXT_DAYS;
    for r in &rules {
        result = result.max(r.max_consecutive_days + 1);
    }
    if rules.iter().any(|r| r.max_average_week_minutes > 0) {
        result = result.max(84);
    }
    result
}

pub fn format_working_duration(minutes: f64) -> String {
    let rounded = (minutes.max(0.0)).round() as i64;
    let hours = rounded / 60;
    let rest = rounded % 60;
    if rest == 0 { format!("{hours} h") } else { format!("{hours} h {rest:02}") }
}

fn days_fr(count: i32) -> String {
    if count > 1 { format!("{count} jours") } else { format!("{count} jour") }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkingTimeIssueCode {
    DayHours,
    ConsecutiveDays,
    WeeklyRest,
    Break,
    AverageWeeklyHours,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTimeIssue {
    pub code: WorkingTimeIssueCode,
    pub level: Level,
    pub date: NaiveDate,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shift_id: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTimeBreak {
    pub start: i64,
    pub end: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTimeShift {
    pub id: String,
    pub date: NaiveDate,
    pub start: i64,
    pub end: i64,
    pub worked_minutes: i32,
    pub break_minutes: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub breaks: Option<Vec<WorkingTimeBreak>>,
}

pub fn iso_weekday(date: NaiveDate) -> u32 {
    // 1 = lundi .. 7 = dimanche
    date.weekday().num_days_from_monday() + 1
}

pub fn monday_of(date: NaiveDate) -> NaiveDate {
    date - chrono::Duration::days((iso_weekday(date) - 1) as i64)
}

pub fn parse_tz(time_zone: &str) -> Result<Tz, DomainError> {
    time_zone
        .parse::<Tz>()
        .map_err(|_| DomainError::new("invalid_time_zone", format!("Fuseau horaire invalide : {time_zone}")))
}

fn resolve_civil_minutes(date: NaiveDate, minute: i32, zone: &str) -> Result<i64, DomainError> {
    Ok(crate::shift_time::resolve_civil_time(date, minute, zone)?.instant.div_euclid(60_000))
}
fn today_iso_at(minutes: i64, time_zone: &str) -> Result<NaiveDate, DomainError> {
    let tz = parse_tz(time_zone)?;
    let dt = tz
        .timestamp_millis_opt(minutes.saturating_mul(60_000))
        .single()
        .ok_or_else(|| DomainError::new("invalid_instant", "Instant invalide."))?;
    Ok(dt.date_naive())
}

#[derive(Clone)]
struct WorkSegment {
    start: i64,
    end: i64,
    shift_idx: usize,
}

fn work_segments(shift: &WorkingTimeShift) -> (Vec<(i64, i64)>, bool) {
    let assumed = shift.breaks.as_ref().map(|b| b.is_empty()).unwrap_or(true) && shift.break_minutes > 0;
    let pauses: Vec<WorkingTimeBreak> = if assumed {
        let middle = shift.start + ((shift.end - shift.start - shift.break_minutes as i64) / 2).max(0);
        vec![WorkingTimeBreak { start: middle, end: middle + shift.break_minutes as i64 }]
    } else {
        let mut p = shift.breaks.clone().unwrap_or_default();
        p.sort_by_key(|b| b.start);
        p
    };

    let mut segments = Vec::new();
    let mut cursor = shift.start;
    for pause in &pauses {
        if pause.start > cursor {
            segments.push((cursor, pause.start.min(shift.end)));
        }
        cursor = cursor.max(pause.end);
    }
    if cursor < shift.end {
        segments.push((cursor, shift.end));
    }
    (segments, assumed)
}

pub struct WorkingTimeIssueInput<'a> {
    pub shifts: &'a [WorkingTimeShift],
    pub focus_ids: HashSet<String>,
    pub rules_at: Box<dyn Fn(NaiveDate) -> WorkingTimeRules + 'a>,
    pub time_zone_at: Box<dyn Fn(NaiveDate) -> String + 'a>,
}

pub fn working_time_issues(input: WorkingTimeIssueInput) -> Vec<WorkingTimeIssue> {
    let mut dedup: BTreeMap<String, &WorkingTimeShift> = BTreeMap::new();
    for s in input.shifts {
        dedup.insert(s.id.clone(), s);
    }
    let mut shifts: Vec<&WorkingTimeShift> = dedup.into_values().collect();
    shifts.sort_by(|a, b| a.start.cmp(&b.start).then(a.id.cmp(&b.id)));
    if shifts.is_empty() {
        return Vec::new();
    }
    let focus: Vec<&&WorkingTimeShift> = shifts.iter().filter(|s| input.focus_ids.contains(&s.id)).collect();
    if focus.is_empty() {
        return Vec::new();
    }

    let mut issues: Vec<WorkingTimeIssue> = Vec::new();
    let mut assumed_ids: HashSet<String> = HashSet::new();
    let mut segments: Vec<WorkSegment> = Vec::new();
    for (idx, shift) in shifts.iter().enumerate() {
        let (segs, assumed) = work_segments(shift);
        if assumed {
            assumed_ids.insert(shift.id.clone());
        }
        for (start, end) in segs {
            segments.push(WorkSegment { start, end, shift_idx: idx });
        }
    }
    segments.sort_by(|a, b| a.start.cmp(&b.start).then(a.end.cmp(&b.end)));

    // Moyenne 12 semaines
    struct Window {
        week: NaiveDate,
        time_zone: String,
        shift: String,
        date: NaiveDate,
        rules: WorkingTimeRules,
    }
    let mut windows: IndexMap<String, Window> = IndexMap::new();
    let mut expanded: HashSet<String> = HashSet::new();
    for shift in &focus {
        let rules = (input.rules_at)(shift.date);
        if rules.max_average_week_minutes <= 0 {
            continue;
        }
        let tz = (input.time_zone_at)(shift.date);
        let first = match today_iso_at(shift.start, &tz) {
            Ok(d) => monday_of(d),
            Err(_) => continue,
        };
        let last = match today_iso_at(shift.end - 1, &tz) {
            Ok(d) => monday_of(d),
            Err(_) => continue,
        };
        let mut touched = first;
        while touched <= last {
            let group =
                format!("{}|{}|{}|{:?}", touched, tz, rules.max_average_week_minutes, rules.average_weekly_hours);
            if !expanded.contains(&group) {
                expanded.insert(group.clone());
                for before in 0..12 {
                    let week = touched - chrono::Duration::days((before * 7) as i64);
                    let key =
                        format!("{}|{}|{}|{:?}", week, tz, rules.max_average_week_minutes, rules.average_weekly_hours);
                    windows.entry(key).or_insert(Window {
                        week,
                        time_zone: tz.clone(),
                        shift: shift.id.clone(),
                        date: shift.date,
                        rules: rules.clone(),
                    });
                }
            }
            touched += chrono::Duration::days(7);
        }
    }
    if !windows.is_empty() {
        let mut merged: Vec<(i64, i64)> = Vec::new();
        for seg in &segments {
            if let Some(last) = merged.last_mut()
                && seg.start <= last.1
            {
                last.1 = last.1.max(seg.end);
                continue;
            }
            merged.push((seg.start, seg.end));
        }
        let mut prefix: Vec<i64> = Vec::with_capacity(merged.len());
        let mut total: i64 = 0;
        for &(s, e) in &merged {
            prefix.push(total);
            total += e - s;
        }
        let cumulative = |at: i64| -> i64 {
            let mut lo = 0usize;
            let mut hi = merged.len();
            while lo < hi {
                let mid = (lo + hi) / 2;
                if merged[mid].1 <= at {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            if lo < merged.len() { prefix[lo] + (at - merged[lo].0).max(0) } else { total }
        };
        let mut boundaries: HashMap<String, i64> = HashMap::new();
        let mut boundary = |date: NaiveDate, tz: &str| -> Result<i64, DomainError> {
            let key = format!("{date}|{tz}");
            if let Some(v) = boundaries.get(&key) {
                return Ok(*v);
            }
            let v = resolve_civil_minutes(date, 0, tz)?;
            boundaries.insert(key, v);
            Ok(v)
        };
        let mut worst: IndexMap<String, (Window, f64, bool)> = IndexMap::new();
        for window in windows.into_values() {
            let (Ok(from), Ok(to)) = (
                boundary(window.week, &window.time_zone),
                boundary(window.week + chrono::Duration::days(84), &window.time_zone),
            ) else {
                continue;
            };
            let minutes = (cumulative(to) - cumulative(from)) as f64;
            if minutes <= window.rules.max_average_week_minutes as f64 * 12.0 + 1e-7 {
                continue;
            }
            let key = format!(
                "{}|{}|{:?}",
                window.time_zone, window.rules.max_average_week_minutes, window.rules.average_weekly_hours
            );
            let assumed = shifts.iter().any(|s| assumed_ids.contains(&s.id) && s.start < to && s.end > from);
            let replace = worst.get(&key).map(|(_, m, _)| *m < minutes).unwrap_or(true);
            if replace {
                worst.insert(key, (window, minutes, assumed));
            }
        }
        for (_, (window, minutes, assumed)) in worst {
            let msg = format!(
                "Le planning connu totalise {} sur les douze semaines du {} au {}, soit une moyenne supérieure au repère de {} par semaine. Ce calcul porte sur les services planifiés connus.{}",
                format_working_duration(minutes),
                window.week,
                window.week + chrono::Duration::days(83),
                format_working_duration(window.rules.max_average_week_minutes as f64),
                if assumed { " Les pauses sans horaire sont supposées prises au milieu du service." } else { "" }
            );
            issues.push(WorkingTimeIssue {
                code: WorkingTimeIssueCode::AverageWeeklyHours,
                level: window.rules.average_weekly_hours,
                date: window.date,
                shift_id: Some(window.shift),
                message: msg,
            });
        }
    }

    // Pauses / stretches
    struct Stretch {
        minutes: i64,
        shift_idxs: Vec<usize>,
    }
    let mut stretches: Vec<Stretch> = Vec::new();
    let mut prev_end: i64 = i64::MIN / 2;
    for seg in &segments {
        let min_break = (input.rules_at)(shifts[seg.shift_idx].date).min_break_minutes as i64;
        if stretches.is_empty() || seg.start - prev_end >= min_break {
            stretches.push(Stretch { minutes: 0, shift_idxs: Vec::new() });
        }
        let last = stretches.last_mut().unwrap();
        last.minutes += (seg.end - seg.start.max(prev_end)).max(0);
        if !last.shift_idxs.contains(&seg.shift_idx) {
            last.shift_idxs.push(seg.shift_idx);
        }
        prev_end = prev_end.max(seg.end);
    }
    let mut longest: BTreeMap<String, (usize, i64, Vec<usize>)> = BTreeMap::new();
    for stretch in &stretches {
        let anchor_idx = stretch.shift_idxs.iter().rev().find(|&&i| input.focus_ids.contains(&shifts[i].id));
        let Some(&anchor_idx) = anchor_idx else { continue };
        let anchor = shifts[anchor_idx];
        let rules = (input.rules_at)(anchor.date);
        if rules.min_break_minutes <= 0 || stretch.minutes < rules.break_after_minutes as i64 {
            continue;
        }
        let entry = longest.entry(anchor.id.clone()).or_insert((anchor_idx, -1, Vec::new()));
        if entry.1 < stretch.minutes {
            *entry = (anchor_idx, stretch.minutes, stretch.shift_idxs.clone());
        }
    }
    let mut longest_vec: Vec<_> = longest.into_values().collect();
    longest_vec.sort_by(|a, b| shifts[a.0].start.cmp(&shifts[b.0].start).then(shifts[a.0].id.cmp(&shifts[b.0].id)));
    for (anchor_idx, minutes, involved) in longest_vec {
        let anchor = shifts[anchor_idx];
        let rules = (input.rules_at)(anchor.date);
        let duration = format_working_duration(minutes as f64);
        let subject = if involved.len() > 1 {
            format!("Services enchaînés sur {duration}")
        } else if minutes >= anchor.worked_minutes as i64 {
            format!("Service de {duration}")
        } else {
            format!("Séquence de {duration} de travail dans ce service")
        };
        let assumed = involved
            .iter()
            .any(|&i| assumed_ids.contains(&shifts[i].id) && shifts[i].break_minutes >= rules.min_break_minutes);
        let hypothesis = if !assumed {
            String::new()
        } else if involved.len() > 1 {
            " Une pause sans horaire est supposée prise d’un seul tenant au milieu de son service. Positionnez-la pour affiner ce repère.".to_string()
        } else {
            " La pause de ce service n’a pas d’horaire : elle est supposée prise d’un seul tenant au milieu du service. Positionnez-la pour affiner ce repère.".to_string()
        };
        issues.push(WorkingTimeIssue {
            code: WorkingTimeIssueCode::Break,
            level: rules.r#break,
            date: anchor.date,
            shift_id: Some(anchor.id.clone()),
            message: format!(
                "{subject} sans pause d’au moins {} minutes consécutives (repère : dès {} de travail).{hypothesis}",
                rules.min_break_minutes,
                format_working_duration(rules.break_after_minutes as f64)
            ),
        });
    }

    // Durée quotidienne
    let mut minutes_by_date: BTreeMap<NaiveDate, i32> = BTreeMap::new();
    for shift in &shifts {
        *minutes_by_date.entry(shift.date).or_insert(0) += shift.worked_minutes;
    }
    let mut focus_dates: Vec<NaiveDate> = focus.iter().map(|s| s.date).collect();
    focus_dates.sort();
    focus_dates.dedup();
    for date in focus_dates {
        let rules = (input.rules_at)(date);
        let total = minutes_by_date.get(&date).copied().unwrap_or(0);
        if rules.max_day_minutes > 0 && total > rules.max_day_minutes {
            issues.push(WorkingTimeIssue {
                code: WorkingTimeIssueCode::DayHours,
                level: rules.day_hours,
                date,
                shift_id: None,
                message: format!(
                    "{} planifiées sur la journée, au-delà du repère de {} (nuit rattachée à sa date de début).",
                    format_working_duration(total as f64),
                    format_working_duration(rules.max_day_minutes as f64)
                ),
            });
        }
    }

    // Jours d'affilée
    let focus_dates_set: HashSet<NaiveDate> = focus.iter().map(|s| s.date).collect();
    let mut all_dates: Vec<NaiveDate> = shifts.iter().map(|s| s.date).collect();
    all_dates.sort();
    all_dates.dedup();
    let mut runs: Vec<Vec<NaiveDate>> = Vec::new();
    for date in all_dates {
        if let Some(run) = runs.last_mut()
            && run.last().map(|l| *l + chrono::Duration::days(1) == date).unwrap_or(false)
        {
            run.push(date);
            continue;
        }
        runs.push(vec![date]);
    }
    for run in &runs {
        if !run.iter().any(|d| focus_dates_set.contains(d)) {
            continue;
        }
        let mut idx_opt: Option<usize> = None;
        for (pos, date) in run.iter().enumerate() {
            let max = (input.rules_at)(*date).max_consecutive_days;
            if max > 0 && (pos as i32 + 1) > max {
                idx_opt = Some(pos);
                break;
            }
        }
        let Some(index) = idx_opt else { continue };
        let rules = (input.rules_at)(run[index]);
        issues.push(WorkingTimeIssue {
            code: WorkingTimeIssueCode::ConsecutiveDays,
            level: rules.consecutive_days,
            date: run[index],
            shift_id: None,
            message: format!(
                "{} travaillés d’affilée, au-delà du repère de {}.",
                days_fr(run.len() as i32),
                days_fr(rules.max_consecutive_days)
            ),
        });
    }

    // Repos hebdomadaire
    let known_from = resolve_civil_minutes(
        focus[0].date - chrono::Duration::days(MIN_CONTEXT_DAYS as i64),
        0,
        &(input.time_zone_at)(focus[0].date),
    )
    .unwrap_or(i64::MIN / 2);
    let gaps_of = |list: &[&WorkingTimeShift]| -> Vec<(i64, i64)> {
        let mut busy: Vec<(i64, i64)> = Vec::new();
        for shift in list {
            if let Some(last) = busy.last_mut()
                && shift.start <= last.1
            {
                last.1 = last.1.max(shift.end);
                continue;
            }
            busy.push((shift.start, shift.end));
        }
        if busy.is_empty() {
            return vec![(known_from, i64::MAX / 2)];
        }
        let mut out = vec![(known_from.min(busy[0].0), busy[0].0)];
        for i in 1..busy.len() {
            out.push((busy[i - 1].1, busy[i].0));
        }
        out.push((busy.last().unwrap().1, i64::MAX / 2));
        out
    };
    let gaps = gaps_of(&shifts);
    let mut unexamined: Option<Vec<(i64, i64)>> = None;
    let mut weeks: BTreeMap<NaiveDate, (NaiveDate, bool)> = BTreeMap::new();
    for shift in &focus {
        let week = monday_of(shift.date);
        weeks.entry(week).or_insert((shift.date, false));
    }
    for shift in &focus {
        let required = (input.rules_at)(shift.date).min_weekly_rest_minutes;
        if required <= 0 {
            continue;
        }
        let tz = (input.time_zone_at)(shift.date);
        let last = match today_iso_at(shift.end + required as i64, &tz) {
            Ok(d) => monday_of(d),
            Err(_) => continue,
        };
        let first = match today_iso_at(shift.start - required as i64, &tz) {
            Ok(d) => monday_of(d),
            Err(_) => continue,
        };
        let mut week = first;
        while week <= last {
            weeks.entry(week).or_insert((shift.date, true));
            week += chrono::Duration::days(7);
        }
    }
    for (week, (date, neighbour)) in weeks {
        let rules = (input.rules_at)(date);
        let required = rules.min_weekly_rest_minutes;
        if required <= 0 {
            continue;
        }
        let inside = (1440).min(required);
        let tz = (input.time_zone_at)(date);
        let from = resolve_civil_minutes(week, 0, &tz).unwrap_or(0);
        let to = resolve_civil_minutes(week + chrono::Duration::days(7), 0, &tz).unwrap_or(0);
        let rests_of = |list: &[(i64, i64)]| -> Vec<(i64, i64)> {
            list.iter().map(|&(s, e)| ((e.min(to) - s.max(from)), e - s)).filter(|(within, _)| *within > 0).collect()
        };
        let enough = |list: Vec<(i64, i64)>| {
            list.iter().any(|(within, length)| *within >= inside as i64 && *length >= required as i64)
        };
        let rests = rests_of(&gaps);
        if enough(rests.clone()) {
            continue;
        }
        if neighbour {
            if unexamined.is_none() {
                let non_focus: Vec<&WorkingTimeShift> =
                    shifts.iter().filter(|s| !input.focus_ids.contains(&s.id)).copied().collect();
                unexamined = Some(gaps_of(&non_focus));
            }
            if !enough(rests_of(unexamined.as_ref().unwrap())) {
                continue;
            }
        }
        let mut best = (0i64, 0i64);
        for rest in &rests {
            if rest.0 > best.0 || (rest.0 == best.0 && rest.1 > best.1) {
                best = *rest;
            }
        }
        let rule_str = if inside < required {
            format!(
                "{}, dont {} dans la semaine",
                format_working_duration(required as f64),
                format_working_duration(inside as f64)
            )
        } else {
            format!("{} dans la semaine", format_working_duration(required as f64))
        };
        let longest_str = if best.0 >= inside as i64 && best.1 > best.0 {
            format!(
                "{}, au sein d’un repos continu de {}",
                format_working_duration(best.0 as f64),
                format_working_duration(best.1 as f64)
            )
        } else {
            format_working_duration(best.0 as f64)
        };
        issues.push(WorkingTimeIssue {
            code: WorkingTimeIssueCode::WeeklyRest,
            level: rules.weekly_rest,
            date: week,
            shift_id: None,
            message: format!(
                "Aucun repos continu d’au moins {rule_str} (plus long repos dans la semaine : {longest_str})."
            ),
        });
    }
    issues
}

pub fn working_time_setting_notices(input: &WorkingTimeSettingsWithDaily) -> Vec<String> {
    let rules = working_time_rules(&input.settings);
    let mut notices: Vec<String> = Vec::new();
    let check = "Vérifiez qu’un accord ou une dérogation applicable à l’équipe le permet.";
    if input.min_rest_minutes < MIN_REST_MINUTES {
        notices.push(format!("Le repos quotidien réglé ({}) est inférieur au repère de 11 heures consécutives du Code du travail (article L3131-1). {check}", format_working_duration(input.min_rest_minutes as f64)));
    }
    if input.max_week_minutes > MAX_WEEK_MINUTES {
        notices.push(format!("Le volume hebdomadaire réglé ({}) dépasse le repère de 48 heures du Code du travail (article L3121-20). {check}", format_working_duration(input.max_week_minutes as f64)));
    }
    if rules.max_average_week_minutes == 0 || rules.max_average_week_minutes > REF_MAX_AVERAGE_WEEK_MINUTES {
        notices.push(format!("{} (article L3121-22). {check}", if rules.max_average_week_minutes == 0 { "Le repère de moyenne sur douze semaines est désactivé".to_string() } else { format!("La moyenne hebdomadaire réglée ({}) dépasse le repère de 44 heures sur douze semaines consécutives", format_working_duration(rules.max_average_week_minutes as f64)) }));
    }
    if rules.max_day_minutes == 0 || rules.max_day_minutes > REF_MAX_DAY_MINUTES {
        notices.push(format!("{} : le Code du travail prévoit 10 heures par jour, jusqu’à 12 heures par accord (articles L3121-18 et L3121-19). {check}", if rules.max_day_minutes == 0 { "Le repère de durée quotidienne est désactivé".to_string() } else { format!("La durée quotidienne réglée ({}) dépasse le repère de 10 heures", format_working_duration(rules.max_day_minutes as f64)) }));
    }
    if rules.max_consecutive_days == 0 || rules.max_consecutive_days > REF_MAX_CONSECUTIVE_DAYS {
        notices.push(format!(
            "{} : le Code du travail limite le travail à six jours par semaine (article L3132-1). {check}",
            if rules.max_consecutive_days == 0 {
                "Le repère de jours travaillés d’affilée est désactivé".to_string()
            } else {
                format!(
                    "Le nombre de jours d’affilée réglé ({}) dépasse le repère de 6 jours",
                    rules.max_consecutive_days
                )
            }
        ));
    }
    if rules.min_weekly_rest_minutes < REF_MIN_WEEKLY_REST_MINUTES {
        notices.push(format!("{} : le Code du travail prévoit 24 heures consécutives auxquelles s’ajoutent les 11 heures de repos quotidien (article L3132-2). {check}", if rules.min_weekly_rest_minutes == 0 { "Le repère de repos hebdomadaire est désactivé".to_string() } else { format!("Le repos hebdomadaire réglé ({}) est inférieur au repère de 35 heures", format_working_duration(rules.min_weekly_rest_minutes as f64)) }));
    }
    if rules.min_break_minutes < REF_MIN_BREAK_MINUTES || rules.break_after_minutes > REF_BREAK_AFTER_MINUTES {
        notices.push(format!("{} : le Code du travail prévoit une pause d’au moins 20 minutes consécutives dès 6 heures de travail (article L3121-16). {check}", if rules.min_break_minutes == 0 { "Le repère de pause est désactivé".to_string() } else { format!("La pause réglée ({} minutes dès {} de travail) est en deçà du repère", rules.min_break_minutes, format_working_duration(rules.break_after_minutes as f64)) }));
    }
    if rules.change_notice_days < REF_CHANGE_NOTICE_DAYS {
        notices.push(format!("{} : le Code du travail prévoit 7 jours à défaut d’accord pour un changement d’horaires (article L3121-47). {check}", if rules.change_notice_days == 0 { "Le délai de prévenance est désactivé".to_string() } else { format!("Le délai de prévenance réglé ({}) est inférieur au repère de 7 jours", days_fr(rules.change_notice_days)) }));
    }
    notices
}

#[cfg(test)]
mod tests {
    use super::*;
    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }
    fn shift(id: &str, date: &str, start: i64, end: i64) -> WorkingTimeShift {
        WorkingTimeShift {
            id: id.into(),
            date: d(date),
            start,
            end,
            worked_minutes: (end - start) as i32,
            break_minutes: 0,
            breaks: None,
        }
    }
    fn run(shifts: Vec<WorkingTimeShift>, focus: Vec<&str>) -> Vec<WorkingTimeIssue> {
        let focus_ids: HashSet<String> = focus.into_iter().map(|s| s.to_string()).collect();
        working_time_issues(WorkingTimeIssueInput {
            shifts: &shifts,
            focus_ids,
            rules_at: Box::new(|_| working_time_rules(&WorkingTimeSettings::default())),
            time_zone_at: Box::new(|_| "UTC".to_string()),
        })
    }
    #[test]
    fn defaults_and_context() {
        assert!(run(vec![shift("a", "2027-01-04", 0, 601)], vec![]).is_empty());
        let r = working_time_rules(&WorkingTimeSettings::default());
        assert_eq!(r.max_average_week_minutes, 2640);
        assert_eq!(r.max_day_minutes, 600);
        assert_eq!(working_time_context_days(&[]), 84);
        assert_eq!(
            working_time_context_days(&[WorkingTimeSettings {
                max_consecutive_days: Some(12),
                max_average_week_minutes: Some(0),
                ..Default::default()
            }]),
            13
        );
    }
    #[test]
    fn format_duration() {
        assert_eq!(format_working_duration(0.0), "0 h");
        assert_eq!(format_working_duration(60.0), "1 h");
        assert_eq!(format_working_duration(400.0), "6 h 40");
        assert_eq!(format_working_duration(59.6), "1 h");
    }
    #[test]
    fn validation_bounds() {
        assert!(
            validate_working_time_settings(&WorkingTimeSettings {
                break_after_minutes: Some(59),
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            validate_working_time_settings(&WorkingTimeSettings {
                break_after_minutes: Some(60),
                ..Default::default()
            })
            .is_ok()
        );
        assert!(
            validate_working_time_settings(&WorkingTimeSettings {
                max_consecutive_days: Some(32),
                ..Default::default()
            })
            .is_err()
        );
    }
    #[test]
    fn day_hours_threshold() {
        let s = vec![shift("a", "2027-01-04", 0, 601)];
        let ids: HashSet<String> = ["a".into()].into_iter().collect();
        let issues = working_time_issues(WorkingTimeIssueInput {
            shifts: &s,
            focus_ids: ids,
            rules_at: Box::new(|_| working_time_rules(&WorkingTimeSettings::default())),
            time_zone_at: Box::new(|_| "UTC".to_string()),
        });
        assert_eq!(issues.iter().filter(|i| i.code == WorkingTimeIssueCode::DayHours).count(), 1);
        let s2 = vec![shift("a", "2027-01-04", 0, 600)];
        let ids: HashSet<String> = ["a".into()].into_iter().collect();
        let issues = working_time_issues(WorkingTimeIssueInput {
            shifts: &s2,
            focus_ids: ids,
            rules_at: Box::new(|_| working_time_rules(&WorkingTimeSettings::default())),
            time_zone_at: Box::new(|_| "UTC".to_string()),
        });
        assert_eq!(issues.iter().filter(|i| i.code == WorkingTimeIssueCode::DayHours).count(), 0);
    }
    #[test]
    fn notices_disabled_average() {
        let n = working_time_setting_notices(&WorkingTimeSettingsWithDaily {
            settings: WorkingTimeSettings { max_average_week_minutes: Some(0), ..Default::default() },
            min_rest_minutes: 660,
            max_week_minutes: 2880,
        });
        assert!(n.iter().any(|m| m.contains("douze semaines est désactivé")));
    }
    #[test]
    fn break_exactly_six_hours() {
        let s = vec![shift("a", "2027-01-04", 0, 360)];
        let ids: HashSet<String> = ["a".into()].into_iter().collect();
        let issues = working_time_issues(WorkingTimeIssueInput {
            shifts: &s,
            focus_ids: ids,
            rules_at: Box::new(|_| working_time_rules(&WorkingTimeSettings::default())),
            time_zone_at: Box::new(|_| "UTC".to_string()),
        });
        assert_eq!(issues.iter().filter(|i| i.code == WorkingTimeIssueCode::Break).count(), 1);
        let s = vec![shift("a", "2027-01-04", 0, 359)];
        let ids: HashSet<String> = ["a".into()].into_iter().collect();
        let issues = working_time_issues(WorkingTimeIssueInput {
            shifts: &s,
            focus_ids: ids,
            rules_at: Box::new(|_| working_time_rules(&WorkingTimeSettings::default())),
            time_zone_at: Box::new(|_| "UTC".to_string()),
        });
        assert_eq!(issues.iter().filter(|i| i.code == WorkingTimeIssueCode::Break).count(), 0);
    }
    #[test]
    fn monday_and_weekday() {
        assert_eq!(iso_weekday(d("2027-01-04")), 1);
        assert_eq!(monday_of(d("2027-01-10")), d("2027-01-04"));
    }
}

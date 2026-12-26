use crate::DomainError;
use crate::attendance::*;
use crate::shift_time::*;
use chrono::{DateTime, Datelike, NaiveDate, Timelike};
use serde::{Deserialize, Serialize};

const MINUTE_MS: i64 = 60_000;
const MAX_DAY_MINUTES: i64 = 600;
const BREAK_DUE_MINUTES: i64 = 360;
const MIN_BREAK_MINUTES: i64 = 20;
const MIN_REST_MINUTES: i64 = 660;
const MAX_WEEK_MINUTES: i64 = 2880;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceWorkingTimeGuides {
    pub max_day_minutes: i64,
    pub break_due_minutes: i64,
    pub min_break_minutes: i64,
    pub min_rest_minutes: i64,
    pub max_week_minutes: i64,
}

pub const ATTENDANCE_WORKING_TIME_GUIDES: AttendanceWorkingTimeGuides = AttendanceWorkingTimeGuides {
    max_day_minutes: MAX_DAY_MINUTES,
    break_due_minutes: BREAK_DUE_MINUTES,
    min_break_minutes: MIN_BREAK_MINUTES,
    min_rest_minutes: MIN_REST_MINUTES,
    max_week_minutes: MAX_WEEK_MINUTES,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AttendanceMarkerCode {
    LongDay,
    NoBreak,
    ShortRest,
    LongWeek,
}

pub const ATTENDANCE_MARKER_CODES: [AttendanceMarkerCode; 4] = [
    AttendanceMarkerCode::LongDay,
    AttendanceMarkerCode::NoBreak,
    AttendanceMarkerCode::ShortRest,
    AttendanceMarkerCode::LongWeek,
];

pub fn attendance_marker_label(code: AttendanceMarkerCode) -> &'static str {
    match code {
        AttendanceMarkerCode::LongDay => "Journée de plus de 10 h",
        AttendanceMarkerCode::NoBreak => "6 h de travail sans pause de 20 min",
        AttendanceMarkerCode::ShortRest => "Repos de moins de 11 h avant la reprise",
        AttendanceMarkerCode::LongWeek => "Semaine de plus de 48 h",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceMarker {
    pub code: AttendanceMarkerCode,
    pub minutes: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub week_start: Option<NaiveDate>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceWorkSegment {
    pub start: i64,
    pub end: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceGuideDay {
    pub work_date: NaiveDate,
    pub points: Vec<AttendancePoint>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceGuideResult {
    pub worked_milliseconds: i64,
    pub break_milliseconds: i64,
    pub longest_stretch_milliseconds: i64,
    pub markers: Vec<AttendanceMarker>,
}

fn monday_of(date: NaiveDate) -> NaiveDate {
    date.checked_sub_days(chrono::Days::new(date.weekday().num_days_from_monday() as u64)).unwrap_or(date)
}

fn replay_attendance(points: &[AttendancePoint]) -> (Vec<AttendanceWorkSegment>, Option<i64>) {
    let Ok(ordered) = analyze_attendance(points, None, false) else {
        return (Vec::new(), None);
    };
    let mut segments = Vec::new();
    let mut state = AttendanceState::Outside;
    let mut start: Option<i64> = None;
    let mut last_out: Option<i64> = None;
    for point in &ordered.points {
        if !allowed_attendance_kinds(state).contains(&point.kind) {
            continue;
        }
        if state == AttendanceState::Working
            && let Some(s) = start
            && matches!(point.kind, AttendanceKind::BreakStart | AttendanceKind::Out)
        {
            segments.push(AttendanceWorkSegment { start: s, end: point.at });
        }
        if point.kind == AttendanceKind::Out {
            last_out = Some(point.at);
        }
        state = match point.kind {
            AttendanceKind::In | AttendanceKind::BreakEnd => AttendanceState::Working,
            AttendanceKind::BreakStart => AttendanceState::Break,
            AttendanceKind::Out => AttendanceState::Outside,
        };
        start = if state == AttendanceState::Working { Some(point.at) } else { None };
    }
    (segments, last_out)
}

pub fn attendance_work_segments(points: &[AttendancePoint]) -> Vec<AttendanceWorkSegment> {
    replay_attendance(points).0
}

fn longest_stretch(segments: &[AttendanceWorkSegment]) -> i64 {
    let mut longest = 0i64;
    let mut current = 0i64;
    let mut previous_end: Option<i64> = None;
    for segment in segments {
        if let Some(prev) = previous_end
            && segment.start - prev >= MIN_BREAK_MINUTES * MINUTE_MS
        {
            current = 0;
        }
        current += segment.end - segment.start;
        if current > longest {
            longest = current;
        }
        previous_end = Some(segment.end);
    }
    longest
}

pub fn attendance_working_time_guides(
    days: &[AttendanceGuideDay],
) -> Result<Vec<(NaiveDate, AttendanceGuideResult)>, DomainError> {
    let mut seen: Vec<NaiveDate> = Vec::new();
    for day in days {
        if seen.contains(&day.work_date) {
            return Err(DomainError::new(
                "guide_duplicate",
                "Chaque journée de travail doit être fournie une seule fois pour calculer les repères.",
            ));
        }
        seen.push(day.work_date);
    }
    let mut ordered: Vec<&AttendanceGuideDay> = days.iter().collect();
    ordered.sort_by_key(|a| a.work_date);
    let mut results: Vec<(NaiveDate, AttendanceGuideResult)> = Vec::new();
    let mut week_totals: Vec<(NaiveDate, i64)> = Vec::new();
    let mut previous_end: Option<i64> = None;
    for day in &ordered {
        let analysis = analyze_attendance(&day.points, None, true)?;
        let (segments, last_out) = replay_attendance(&day.points);
        let stretch = longest_stretch(&segments);
        let mut markers = Vec::new();
        if analysis.worked_milliseconds > MAX_DAY_MINUTES * MINUTE_MS {
            markers.push(AttendanceMarker {
                code: AttendanceMarkerCode::LongDay,
                minutes: analysis.worked_milliseconds as f64 / MINUTE_MS as f64,
                week_start: None,
            });
        }
        if stretch >= BREAK_DUE_MINUTES * MINUTE_MS {
            markers.push(AttendanceMarker {
                code: AttendanceMarkerCode::NoBreak,
                minutes: stretch as f64 / MINUTE_MS as f64,
                week_start: None,
            });
        }
        if let Some(first) = segments.first() {
            if let Some(prev) = previous_end {
                let rest = first.start - prev;
                if rest < MIN_REST_MINUTES * MINUTE_MS {
                    markers.push(AttendanceMarker {
                        code: AttendanceMarkerCode::ShortRest,
                        minutes: rest.max(0) as f64 / MINUTE_MS as f64,
                        week_start: None,
                    });
                }
            }
            previous_end = if analysis.state == AttendanceState::Outside { last_out } else { None };
        } else if analysis.state != AttendanceState::Outside {
            previous_end = None;
        }
        let week = monday_of(day.work_date);
        if let Some(entry) = week_totals.iter_mut().find(|(w, _)| *w == week) {
            entry.1 += analysis.worked_milliseconds;
        } else {
            week_totals.push((week, analysis.worked_milliseconds));
        }
        results.push((
            day.work_date,
            AttendanceGuideResult {
                worked_milliseconds: analysis.worked_milliseconds,
                break_milliseconds: analysis.break_milliseconds,
                longest_stretch_milliseconds: stretch,
                markers,
            },
        ));
    }
    let mut cumulative: Vec<(NaiveDate, i64)> = Vec::new();
    for (idx, (date, result)) in results.iter_mut().enumerate() {
        let week = monday_of(*date);
        let before = cumulative.iter().find(|(w, _)| *w == week).map(|(_, v)| *v).unwrap_or(0);
        let after = before + result.worked_milliseconds;
        if let Some(entry) = cumulative.iter_mut().find(|(w, _)| *w == week) {
            entry.1 = after;
        } else {
            cumulative.push((week, after));
        }
        let limit = MAX_WEEK_MINUTES * MINUTE_MS;
        if before <= limit && after > limit {
            let total = week_totals.iter().find(|(w, _)| *w == week).map(|(_, v)| *v).unwrap_or(after);
            result.markers.push(AttendanceMarker {
                code: AttendanceMarkerCode::LongWeek,
                minutes: total as f64 / MINUTE_MS as f64,
                week_start: Some(week),
            });
        }
        let _ = idx;
    }
    Ok(results)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceGuideContext {
    pub from: NaiveDate,
    pub to: NaiveDate,
}

pub fn attendance_guide_context(from: NaiveDate, to: NaiveDate) -> AttendanceGuideContext {
    let monday = monday_of(from);
    let rest_start = from.checked_sub_days(chrono::Days::new(2)).unwrap_or(from);
    AttendanceGuideContext {
        from: if monday < rest_start { monday } else { rest_start },
        to: monday_of(to).checked_add_days(chrono::Days::new(6)).unwrap_or(to),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AttendancePeriodMode {
    Week,
    Month,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendancePeriod {
    pub from: NaiveDate,
    pub to: NaiveDate,
    pub dates: Vec<NaiveDate>,
    pub mode: AttendancePeriodMode,
}

pub fn attendance_period(anchor: NaiveDate, mode: AttendancePeriodMode) -> Result<AttendancePeriod, DomainError> {
    let (from, to) = match mode {
        AttendancePeriodMode::Week => {
            let from = monday_of(anchor);
            (
                from,
                from.checked_add_days(chrono::Days::new(6)).ok_or_else(|| {
                    DomainError::new(
                        "invalid_attendance_period",
                        "Choisissez une date et un bilan par semaine ou par mois.",
                    )
                })?,
            )
        }
        AttendancePeriodMode::Month => {
            let from = NaiveDate::from_ymd_opt(anchor.year(), anchor.month(), 1).ok_or_else(|| {
                DomainError::new(
                    "invalid_attendance_period",
                    "Choisissez une date et un bilan par semaine ou par mois.",
                )
            })?;
            let next = if anchor.month() == 12 {
                NaiveDate::from_ymd_opt(anchor.year() + 1, 1, 1)
            } else {
                NaiveDate::from_ymd_opt(anchor.year(), anchor.month() + 1, 1)
            }
            .ok_or_else(|| {
                DomainError::new(
                    "invalid_attendance_period",
                    "Choisissez une date et un bilan par semaine ou par mois.",
                )
            })?;
            let to = next.checked_sub_days(chrono::Days::new(1)).ok_or_else(|| {
                DomainError::new(
                    "invalid_attendance_period",
                    "Choisissez une date et un bilan par semaine ou par mois.",
                )
            })?;
            (from, to)
        }
    };
    let mut dates = Vec::new();
    let mut d = from;
    while d <= to {
        dates.push(d);
        let Some(next) = d.checked_add_days(chrono::Days::new(1)) else { break };
        d = next;
    }
    Ok(AttendancePeriod { from, to, dates, mode })
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendancePeriodTotals {
    pub expected_minutes: f64,
    pub worked_milliseconds: i64,
    pub break_milliseconds: i64,
    pub provisional_milliseconds: i64,
    pub delta_minutes: f64,
    pub comparable_days: i64,
    pub known_days: i64,
    pub unknown_days: i64,
    pub missing_days: i64,
    pub open_days: i64,
    pub incomplete_days: i64,
    pub approved_milliseconds: i64,
    pub approved_days: i64,
    pub pending_days: i64,
    pub unpublished_days: i64,
    pub days: i64,
}

pub fn empty_attendance_period_totals() -> AttendancePeriodTotals {
    AttendancePeriodTotals::default()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendancePeriodDayInput {
    pub points: Vec<AttendancePoint>,
    pub expected_minutes: Option<f64>,
    pub corrected: bool,
    pub approved: bool,
    pub pending: bool,
    pub now: i64,
    pub ended: bool,
}

pub fn attendance_period_day(input: &AttendancePeriodDayInput) -> Result<AttendancePeriodTotals, DomainError> {
    let recorded = analyze_attendance(&input.points, None, true)?;
    let live = analyze_attendance(&input.points, Some(input.now), false)?;
    let known = !input.points.is_empty() || input.corrected;
    let unknown = !known && input.ended && input.expected_minutes != Some(0.0);
    let comparable = known && recorded.complete && input.expected_minutes.is_some();
    Ok(AttendancePeriodTotals {
        expected_minutes: input.expected_minutes.unwrap_or(0.0),
        worked_milliseconds: recorded.worked_milliseconds,
        break_milliseconds: recorded.break_milliseconds,
        provisional_milliseconds: (live.worked_milliseconds - recorded.worked_milliseconds).max(0),
        delta_minutes: if comparable {
            recorded.worked_milliseconds as f64 / MINUTE_MS as f64 - input.expected_minutes.unwrap_or(0.0)
        } else {
            0.0
        },
        comparable_days: comparable as i64,
        known_days: known as i64,
        unknown_days: unknown as i64,
        missing_days: (unknown && input.expected_minutes.is_some()) as i64,
        open_days: (recorded.state != AttendanceState::Outside) as i64,
        incomplete_days: recorded.anomalies.iter().any(|a| a.code == AttendanceAnomalyCode::UnexpectedEvent) as i64,
        approved_milliseconds: if input.approved { recorded.worked_milliseconds } else { 0 },
        approved_days: input.approved as i64,
        pending_days: input.pending as i64,
        unpublished_days: input.expected_minutes.is_none() as i64,
        days: 1,
    })
}

pub fn add_attendance_period_totals(target: &mut AttendancePeriodTotals, source: &AttendancePeriodTotals) {
    target.expected_minutes += source.expected_minutes;
    target.worked_milliseconds += source.worked_milliseconds;
    target.break_milliseconds += source.break_milliseconds;
    target.provisional_milliseconds += source.provisional_milliseconds;
    target.delta_minutes += source.delta_minutes;
    target.comparable_days += source.comparable_days;
    target.known_days += source.known_days;
    target.unknown_days += source.unknown_days;
    target.missing_days += source.missing_days;
    target.open_days += source.open_days;
    target.incomplete_days += source.incomplete_days;
    target.approved_milliseconds += source.approved_milliseconds;
    target.approved_days += source.approved_days;
    target.pending_days += source.pending_days;
    target.unpublished_days += source.unpublished_days;
    target.days += source.days;
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceCorrectionMetrics {
    pub worked_milliseconds: i64,
    pub break_milliseconds: i64,
    pub night_milliseconds: Option<i64>,
    pub complete: bool,
}

fn civil_date_instant(instant: i64, time_zone: &str) -> Result<NaiveDate, DomainError> {
    let tz: chrono_tz::Tz = time_zone.parse().map_err(|_| {
        DomainError::new("invalid_shift_timezone", "Choisissez un fuseau horaire valide pour cette équipe.")
    })?;
    let dt = DateTime::from_timestamp_millis(instant)
        .ok_or_else(|| DomainError::new("invalid_instant", "L'horodatage du pointage est invalide."))?;
    Ok(dt.with_timezone(&tz).date_naive())
}

fn diff_days(a: NaiveDate, b: NaiveDate) -> i64 {
    (b - a).num_days()
}

pub fn attendance_correction_metrics(
    points: &[AttendancePoint],
    time_zone: &str,
) -> Result<AttendanceCorrectionMetrics, DomainError> {
    let analysis = analyze_attendance(points, None, false)?;
    let mut state = AttendanceState::Outside;
    let mut start: Option<i64> = None;
    let mut night_milliseconds: i64 = 0;

    for point in &analysis.points {
        if !allowed_attendance_kinds(state).contains(&point.kind) {
            continue;
        }
        if state == AttendanceState::Working
            && let Some(s) = start
            && matches!(point.kind, AttendanceKind::BreakStart | AttendanceKind::Out)
        {
            let start_date = civil_date_instant(s, time_zone)?;
            let end_date = civil_date_instant(point.at, time_zone)?;
            if diff_days(start_date, end_date) > 3 {
                return Ok(AttendanceCorrectionMetrics {
                    worked_milliseconds: analysis.worked_milliseconds,
                    break_milliseconds: analysis.break_milliseconds,
                    night_milliseconds: None,
                    complete: analysis.complete,
                });
            }
            let mut date = start_date.checked_sub_days(chrono::Days::new(1)).unwrap_or(start_date);
            loop {
                if date > end_date {
                    break;
                }
                let from = civil_time_to_instant(date, 22 * 60, time_zone)?;
                let next = date.checked_add_days(chrono::Days::new(1)).unwrap_or(date);
                let to = civil_time_to_instant(next, 6 * 60, time_zone)?;
                night_milliseconds += (point.at.min(to) - s.max(from)).max(0);
                let Some(after) = date.checked_add_days(chrono::Days::new(1)) else { break };
                date = after;
            }
        }
        state = match point.kind {
            AttendanceKind::In | AttendanceKind::BreakEnd => AttendanceState::Working,
            AttendanceKind::BreakStart => AttendanceState::Break,
            AttendanceKind::Out => AttendanceState::Outside,
        };
        start = if state == AttendanceState::Working { Some(point.at) } else { None };
    }

    Ok(AttendanceCorrectionMetrics {
        worked_milliseconds: analysis.worked_milliseconds,
        break_milliseconds: analysis.break_milliseconds,
        night_milliseconds: Some(night_milliseconds),
        complete: analysis.complete,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceWallFields {
    pub date: NaiveDate,
    pub time: String,
}

pub fn attendance_wall_fields(at: i64, time_zone: &str) -> Result<AttendanceWallFields, DomainError> {
    let tz: chrono_tz::Tz = time_zone.parse().map_err(|_| {
        DomainError::new("invalid_shift_timezone", "Choisissez un fuseau horaire valide pour cette équipe.")
    })?;
    let dt = DateTime::from_timestamp_millis(at)
        .ok_or_else(|| DomainError::new("invalid_instant", "L'horodatage du pointage est invalide."))?;
    let local = dt.with_timezone(&tz);
    let time = format!(
        "{:02}:{:02}:{:02}.{:03}",
        local.hour(),
        local.minute(),
        local.second(),
        local.timestamp_subsec_millis()
    );
    Ok(AttendanceWallFields { date: local.date_naive(), time })
}

pub fn attendance_wall_instant(date: NaiveDate, time: &str, time_zone: &str) -> Result<i64, DomainError> {
    let invalid = || DomainError::new("invalid_wall_time", "Renseignez une heure valide pour chaque événement.");
    let mut parts = time.split(':');
    let hh = parts.next().ok_or_else(invalid)?;
    let mm = parts.next().ok_or_else(invalid)?;
    if hh.len() != 2
        || mm.len() != 2
        || !hh.bytes().all(|b| b.is_ascii_digit())
        || !mm.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(invalid());
    }
    let hour: i64 = hh.parse().map_err(|_| invalid())?;
    let minute: i64 = mm.parse().map_err(|_| invalid())?;
    let mut second: i64 = 0;
    let mut millis: i64 = 0;
    if let Some(ss) = parts.next() {
        let (sec, frac) = match ss.split_once('.') {
            Some((a, b)) => (a, Some(b)),
            None => (ss, None),
        };
        if sec.len() != 2 || !sec.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid());
        }
        second = sec.parse().map_err(|_| invalid())?;
        if let Some(f) = frac {
            if f.is_empty() || f.len() > 3 || !f.bytes().all(|b| b.is_ascii_digit()) {
                return Err(invalid());
            }
            let mut padded = f.to_string();
            while padded.len() < 3 {
                padded.push('0');
            }
            millis = padded.parse().map_err(|_| invalid())?;
        }
    }
    if parts.next().is_some() || hour > 23 || minute > 59 || second > 59 {
        return Err(invalid());
    }
    Ok(civil_time_to_instant(date, (hour * 60 + minute) as i32, time_zone)? + second * 1000 + millis)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(s: &str) -> i64 {
        DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis()
    }
    fn pt(kind: AttendanceKind, at: i64) -> AttendancePoint {
        AttendancePoint { id: None, kind, at }
    }
    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).unwrap()
    }
    fn day(work_date: NaiveDate, events: Vec<(AttendanceKind, &str, Option<NaiveDate>)>) -> AttendanceGuideDay {
        AttendanceGuideDay {
            work_date,
            points: events
                .into_iter()
                .map(|(kind, t, date)| {
                    let date = date.unwrap_or(work_date);
                    pt(kind, ms(&format!("{date}T{t}Z")))
                })
                .collect(),
        }
    }
    fn codes(days: &[AttendanceGuideDay]) -> Vec<AttendanceMarkerCode> {
        attendance_working_time_guides(days)
            .unwrap()
            .into_iter()
            .flat_map(|(_, r)| r.markers.into_iter().map(|m| m.code))
            .collect()
    }

    #[test]
    fn guides_constants() {
        assert_eq!(ATTENDANCE_WORKING_TIME_GUIDES.max_day_minutes, 600);
        assert_eq!(ATTENDANCE_WORKING_TIME_GUIDES.break_due_minutes, 360);
        assert_eq!(ATTENDANCE_WORKING_TIME_GUIDES.min_break_minutes, 20);
        assert_eq!(ATTENDANCE_WORKING_TIME_GUIDES.min_rest_minutes, 660);
        assert_eq!(ATTENDANCE_WORKING_TIME_GUIDES.max_week_minutes, 2880);
        assert_eq!(
            ATTENDANCE_MARKER_CODES,
            [
                AttendanceMarkerCode::LongDay,
                AttendanceMarkerCode::NoBreak,
                AttendanceMarkerCode::ShortRest,
                AttendanceMarkerCode::LongWeek
            ]
        );
        assert!(!attendance_marker_label(AttendanceMarkerCode::LongDay).contains("conform"));
    }

    #[test]
    fn long_day_threshold() {
        let exact = day(
            d(2030, 1, 7),
            vec![
                (AttendanceKind::In, "07:00:00", None),
                (AttendanceKind::BreakStart, "12:00:00", None),
                (AttendanceKind::BreakEnd, "13:00:00", None),
                (AttendanceKind::Out, "18:00:00", None),
            ],
        );
        assert_eq!(codes(&[exact]), Vec::<AttendanceMarkerCode>::new());
        let over = day(
            d(2030, 1, 7),
            vec![
                (AttendanceKind::In, "07:00:00", None),
                (AttendanceKind::BreakStart, "12:00:00", None),
                (AttendanceKind::BreakEnd, "13:00:00", None),
                (AttendanceKind::Out, "18:00:01", None),
            ],
        );
        let r = attendance_working_time_guides(&[over]).unwrap();
        assert_eq!(r[0].1.markers[0].code, AttendanceMarkerCode::LongDay);
        assert!((r[0].1.markers[0].minutes - (600.0 + 1.0 / 60.0)).abs() < 1e-9);
        assert_eq!(r[0].1.worked_milliseconds, 600 * 60_000 + 1000);
    }

    #[test]
    fn no_break_threshold() {
        assert_eq!(
            codes(&[day(
                d(2030, 1, 7),
                vec![(AttendanceKind::In, "08:00:00", None), (AttendanceKind::Out, "14:00:00", None)]
            )]),
            vec![AttendanceMarkerCode::NoBreak]
        );
        assert!(
            codes(&[day(
                d(2030, 1, 7),
                vec![(AttendanceKind::In, "08:00:00", None), (AttendanceKind::Out, "13:59:59", None)]
            )])
            .is_empty()
        );
        assert!(
            codes(&[day(
                d(2030, 1, 7),
                vec![
                    (AttendanceKind::In, "08:00:00", None),
                    (AttendanceKind::BreakStart, "11:00:00", None),
                    (AttendanceKind::BreakEnd, "11:20:00", None),
                    (AttendanceKind::Out, "14:20:00", None)
                ]
            )])
            .is_empty()
        );
        assert_eq!(
            codes(&[day(
                d(2030, 1, 7),
                vec![
                    (AttendanceKind::In, "08:00:00", None),
                    (AttendanceKind::BreakStart, "11:00:00", None),
                    (AttendanceKind::BreakEnd, "11:19:59", None),
                    (AttendanceKind::Out, "14:19:59", None)
                ]
            )]),
            vec![AttendanceMarkerCode::NoBreak]
        );
    }

    #[test]
    fn short_rest_from_out() {
        let days = vec![
            day(
                d(2030, 1, 7),
                vec![
                    (AttendanceKind::In, "14:00:00", None),
                    (AttendanceKind::BreakStart, "21:00:00", None),
                    (AttendanceKind::Out, "23:00:00", None),
                ],
            ),
            day(d(2030, 1, 8), vec![(AttendanceKind::In, "08:30:00", None), (AttendanceKind::Out, "12:00:00", None)]),
        ];
        let r = attendance_working_time_guides(&days).unwrap();
        assert_eq!(
            r[1].1.markers,
            vec![AttendanceMarker { code: AttendanceMarkerCode::ShortRest, minutes: 570.0, week_start: None }]
        );
    }

    #[test]
    fn long_week_crossing() {
        let mut days: Vec<AttendanceGuideDay> = Vec::new();
        for i in 0..6 {
            let date = d(2030, 1, 7).checked_add_days(chrono::Days::new(i as u64)).unwrap();
            days.push(day(
                date,
                vec![
                    (AttendanceKind::In, "08:00:00", None),
                    (AttendanceKind::BreakStart, "12:00:00", None),
                    (AttendanceKind::BreakEnd, "12:30:00", None),
                    (AttendanceKind::Out, "16:30:00", None),
                ],
            ));
        }
        days.push(day(
            d(2030, 1, 13),
            vec![(AttendanceKind::In, "09:00:00", None), (AttendanceKind::Out, "09:00:01", None)],
        ));
        let r = attendance_working_time_guides(&days).unwrap();
        let last = &r.last().unwrap().1;
        assert_eq!(last.markers.last().unwrap().code, AttendanceMarkerCode::LongWeek);
        assert_eq!(last.markers.last().unwrap().week_start, Some(d(2030, 1, 7)));
    }

    #[test]
    fn guides_duplicates_and_segments() {
        assert!(attendance_working_time_guides(&[day(d(2030, 1, 7), vec![]), day(d(2030, 1, 7), vec![])]).is_err());
        let points = vec![
            pt(AttendanceKind::Out, ms("2030-01-07T07:00:00Z")),
            pt(AttendanceKind::In, ms("2030-01-07T08:00:00Z")),
            pt(AttendanceKind::BreakStart, ms("2030-01-07T12:00:00Z")),
            pt(AttendanceKind::BreakEnd, ms("2030-01-07T12:45:00Z")),
            pt(AttendanceKind::Out, ms("2030-01-07T16:00:00Z")),
        ];
        assert_eq!(attendance_work_segments(&points).len(), 2);
    }

    #[test]
    fn period_week_month() {
        let p = attendance_period(d(2030, 1, 9), AttendancePeriodMode::Week).unwrap();
        assert_eq!((p.from, p.to, p.dates.len()), (d(2030, 1, 7), d(2030, 1, 13), 7));
        let p = attendance_period(d(2030, 2, 15), AttendancePeriodMode::Month).unwrap();
        assert_eq!((p.from, p.to, p.dates.len()), (d(2030, 2, 1), d(2030, 2, 28), 28));
    }

    #[test]
    fn period_day_totals_and_add() {
        let input = AttendancePeriodDayInput {
            points: Vec::new(),
            expected_minutes: None,
            corrected: false,
            approved: false,
            pending: false,
            now: ms("2030-01-07T12:00:00Z"),
            ended: true,
        };
        let t = attendance_period_day(&input).unwrap();
        assert_eq!(t.unpublished_days, 1);
        assert_eq!(t.unknown_days, 1);
        assert_eq!(t.missing_days, 0);
        assert_eq!(
            attendance_period_day(&AttendancePeriodDayInput { expected_minutes: Some(0.0), ..input })
                .unwrap()
                .unknown_days,
            0
        );
        let mut sum = empty_attendance_period_totals();
        add_attendance_period_totals(&mut sum, &t);
        assert_eq!(sum.days, 1);
    }

    #[test]
    fn correction_metrics_night() {
        let points = vec![
            pt(AttendanceKind::In, ms("2030-01-07T21:00:00Z")),
            pt(AttendanceKind::Out, ms("2030-01-08T05:00:00Z")),
        ];
        let m = attendance_correction_metrics(&points, "UTC").unwrap();
        assert_eq!(m.worked_milliseconds, 8 * 3_600_000);
        assert_eq!(m.night_milliseconds, Some(7 * 3_600_000));
    }

    #[test]
    fn wall_fields_and_instant() {
        let at = ms("2030-01-07T07:00:00.123Z");
        let f = attendance_wall_fields(at, "Europe/Paris").unwrap();
        assert_eq!((f.date, f.time.as_str()), (d(2030, 1, 7), "08:00:00.123"));
        assert_eq!(attendance_wall_instant(d(2030, 1, 7), "08:00:00.123", "Europe/Paris").unwrap(), at);
        assert!(attendance_wall_instant(d(2030, 1, 7), "24:00", "UTC").is_err());
        assert!(attendance_wall_instant(d(2030, 1, 7), "08:00:60", "UTC").is_err());
    }
}

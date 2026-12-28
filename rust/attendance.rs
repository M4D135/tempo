use chrono::{DateTime, NaiveDate, Timelike};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const MAX_PUNCHES: usize = 512;
const MAX_CORRECTIONS: usize = 64;
const MAX_CORRECTION_SPAN_MS: i64 = 36 * 60 * 60 * 1_000;

fn invalid_instant() -> crate::DomainError {
    crate::DomainError::new("invalid_instant", "L’horodatage du pointage est invalide.")
}
fn invalid_policy() -> crate::DomainError {
    crate::DomainError::new("invalid_policy", "Le fuseau et le début de journée doivent être configurés dans l’équipe.")
}
fn assert_instant(at: i64) -> Result<(), crate::DomainError> {
    if !(-8_640_000_000_000_000..=8_640_000_000_000_000).contains(&at) {
        return Err(invalid_instant());
    }
    Ok(())
}
fn is_valid_instant(at: i64) -> bool {
    assert_instant(at).is_ok()
}
fn parse_tz(time_zone: &str) -> Result<chrono_tz::Tz, crate::DomainError> {
    if time_zone.is_empty() || time_zone.len() > 100 {
        return Err(invalid_policy());
    }
    time_zone.parse().map_err(|_| invalid_policy())
}
fn local_parts(at: i64, tz: chrono_tz::Tz) -> Result<(NaiveDate, i32, i32), crate::DomainError> {
    let dt = DateTime::from_timestamp_millis(at).ok_or_else(invalid_instant)?;
    let local = dt.with_timezone(&tz);
    Ok((local.date_naive(), local.hour() as i32, local.minute() as i32))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AttendanceKind {
    In,
    BreakStart,
    BreakEnd,
    Out,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AttendanceState {
    Outside,
    Working,
    Break,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendancePoint {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub kind: AttendanceKind,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttendanceAnomalyCode {
    UnexpectedEvent,
    MissingOut,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceAnomaly {
    pub code: AttendanceAnomalyCode,
    pub index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<AttendanceKind>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceAnalysis {
    pub state: AttendanceState,
    pub session_start: Option<i64>,
    pub last_at: Option<i64>,
    pub worked_milliseconds: i64,
    pub break_milliseconds: i64,
    pub anomalies: Vec<AttendanceAnomaly>,
    pub complete: bool,
    pub points: Vec<AttendancePoint>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AttendanceVarianceStatus {
    Incomplete,
    NoPlan,
    Missing,
    Match,
    Short,
    Excess,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceVariance {
    pub expected_minutes: Option<f64>,
    pub actual_minutes: f64,
    pub delta_minutes: Option<f64>,
    pub status: AttendanceVarianceStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceCorrection {
    pub points: Vec<AttendancePoint>,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceRawPoint {
    pub id: String,
    pub kind: AttendanceKind,
    pub at: i64,
    pub recorded_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedShift {
    pub date: NaiveDate,
    pub starts_at: i64,
    pub ends_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceFeatures {
    pub attendance: Option<bool>,
    #[serde(rename = "attendance_web")]
    pub attendance_web: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendancePolicy {
    pub attendance_enabled: bool,
    pub web_clock_enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CorrectionRequestFeatures {
    pub attendance_enabled: bool,
    pub corrections_enabled: bool,
    pub raw_count: usize,
    pub correction_count: usize,
    pub historical_published_service: Option<bool>,
}

pub fn is_attendance_kind(value: &str) -> bool {
    matches!(value, "IN" | "BREAK_START" | "BREAK_END" | "OUT")
}

pub fn is_attendance_time_zone(value: &str) -> bool {
    parse_tz(value).is_ok()
}

pub fn attendance_work_date(
    at: i64,
    time_zone: &str,
    work_day_start_minutes: i32,
) -> Result<NaiveDate, crate::DomainError> {
    assert_instant(at)?;
    let tz = parse_tz(time_zone)?;
    if !(0..=1439).contains(&work_day_start_minutes) {
        return Err(invalid_policy());
    }
    let (date, hour, minute) = local_parts(at, tz)?;
    if hour * 60 + minute < work_day_start_minutes { date.pred_opt().ok_or_else(invalid_policy) } else { Ok(date) }
}

pub fn allowed_attendance_kinds(state: AttendanceState) -> Vec<AttendanceKind> {
    match state {
        AttendanceState::Outside => vec![AttendanceKind::In],
        AttendanceState::Working => vec![AttendanceKind::BreakStart, AttendanceKind::Out],
        AttendanceState::Break => vec![AttendanceKind::BreakEnd, AttendanceKind::Out],
    }
}

pub fn assert_attendance_transition(state: AttendanceState, kind: AttendanceKind) -> Result<(), crate::DomainError> {
    if !allowed_attendance_kinds(state).contains(&kind) {
        return Err(crate::DomainError::new(
            "invalid_transition",
            "Ce pointage ne correspond plus à votre état actuel. Actualisez la page.",
        ));
    }
    Ok(())
}

pub fn analyze_attendance(
    points: &[AttendancePoint],
    now: Option<i64>,
    closed_day: bool,
) -> Result<AttendanceAnalysis, crate::DomainError> {
    if points.len() > MAX_PUNCHES {
        return Err(crate::DomainError::new(
            "too_many_punches",
            "Cette journée contient trop de pointages pour être calculée. Contactez un responsable.",
        ));
    }
    for p in points {
        assert_instant(p.at)?;
    }
    if let Some(n) = now {
        assert_instant(n)?;
    }
    let mut ordered: Vec<(usize, &AttendancePoint)> = points.iter().enumerate().collect();
    ordered.sort_by(|a, b| a.1.at.cmp(&b.1.at).then(a.0.cmp(&b.0)));
    let mut state = AttendanceState::Outside;
    let mut segment_start: Option<i64> = None;
    let mut session_start: Option<i64> = None;
    let mut worked_milliseconds: i64 = 0;
    let mut break_milliseconds: i64 = 0;
    let mut anomalies: Vec<AttendanceAnomaly> = Vec::new();
    for (index, point) in ordered.iter() {
        if !allowed_attendance_kinds(state).contains(&point.kind) {
            anomalies.push(AttendanceAnomaly {
                code: AttendanceAnomalyCode::UnexpectedEvent,
                index: *index,
                kind: Some(point.kind),
            });
            continue;
        }
        match point.kind {
            AttendanceKind::In => {
                state = AttendanceState::Working;
                segment_start = Some(point.at);
                session_start = Some(point.at);
            }
            AttendanceKind::BreakStart => {
                if let Some(s) = segment_start {
                    worked_milliseconds += point.at - s;
                }
                state = AttendanceState::Break;
                segment_start = Some(point.at);
            }
            AttendanceKind::BreakEnd => {
                if let Some(s) = segment_start {
                    break_milliseconds += point.at - s;
                }
                state = AttendanceState::Working;
                segment_start = Some(point.at);
            }
            AttendanceKind::Out => {
                if let Some(s) = segment_start {
                    if state == AttendanceState::Break {
                        break_milliseconds += point.at - s;
                    } else {
                        worked_milliseconds += point.at - s;
                    }
                }
                state = AttendanceState::Outside;
                segment_start = None;
                session_start = None;
            }
        }
    }
    if state != AttendanceState::Outside {
        if let Some(s) = segment_start
            && let Some(n) = now
            && n > s
        {
            if state == AttendanceState::Break {
                break_milliseconds += n - s;
            } else {
                worked_milliseconds += n - s;
            }
        }
        if closed_day {
            anomalies.push(AttendanceAnomaly {
                code: AttendanceAnomalyCode::MissingOut,
                index: ordered.last().map(|(i, _)| *i).unwrap_or(0),
                kind: None,
            });
        }
    }
    let complete = state == AttendanceState::Outside && anomalies.is_empty();
    Ok(AttendanceAnalysis {
        state,
        session_start,
        last_at: ordered.last().map(|(_, p)| p.at),
        worked_milliseconds,
        break_milliseconds,
        anomalies,
        complete,
        points: ordered.iter().map(|(_, p)| (*p).clone()).collect(),
    })
}

pub fn attendance_variance(
    expected_minutes: Option<f64>,
    worked_milliseconds: i64,
    tolerance_minutes: f64,
    complete: bool,
    point_count: usize,
) -> Result<AttendanceVariance, crate::DomainError> {
    let invalid = crate::DomainError::new(
        "invalid_duration",
        "Le prévu et la tolérance doivent être configurés avec des durées valides.",
    );
    if let Some(e) = expected_minutes
        && (!e.is_finite() || e < 0.0)
    {
        return Err(invalid);
    }
    if worked_milliseconds < 0 || !tolerance_minutes.is_finite() || tolerance_minutes < 0.0 {
        return Err(invalid);
    }
    let actual_minutes = worked_milliseconds as f64 / 60_000.0;
    let delta_minutes = expected_minutes.map(|e| actual_minutes - e);
    let status = match delta_minutes {
        _ if !complete => AttendanceVarianceStatus::Incomplete,
        None => AttendanceVarianceStatus::NoPlan,
        Some(_) if point_count == 0 && expected_minutes.is_some_and(|n| n > 0.0) => AttendanceVarianceStatus::Missing,
        Some(d) if d.abs() <= tolerance_minutes => AttendanceVarianceStatus::Match,
        Some(d) if d < 0.0 => AttendanceVarianceStatus::Short,
        Some(_) => AttendanceVarianceStatus::Excess,
    };
    Ok(AttendanceVariance { expected_minutes, actual_minutes, delta_minutes, status })
}

pub fn validate_attendance_correction(
    points: &[AttendancePoint],
    reason: &str,
) -> Result<AttendanceCorrection, crate::DomainError> {
    let trimmed = reason.trim();
    if trimmed.encode_utf16().count() < 3 || trimmed.encode_utf16().count() > 2000 {
        return Err(crate::DomainError::new("invalid_reason", "Expliquez la correction en 3 à 2 000 caractères."));
    }
    Ok(AttendanceCorrection { points: validate_correction_points(points)?, reason: trimmed.to_string() })
}

pub fn validate_correction_points(points: &[AttendancePoint]) -> Result<Vec<AttendancePoint>, crate::DomainError> {
    if points.len() > MAX_CORRECTIONS {
        return Err(crate::DomainError::new(
            "too_many_corrections",
            "Une correction accepte au maximum 64 événements.",
        ));
    }
    for w in points.windows(2) {
        if w[1].at <= w[0].at {
            return Err(crate::DomainError::new(
                "correction_order",
                "Les horaires corrigés doivent se suivre sans doublon.",
            ));
        }
    }
    let result = analyze_attendance(points, None, true)?;
    if !result.complete {
        return Err(crate::DomainError::new(
            "correction_incomplete",
            "La correction doit contenir des entrées, pauses et sorties cohérentes.",
        ));
    }
    if let (Some(first), Some(last)) = (points.first(), points.last())
        && last.at - first.at > MAX_CORRECTION_SPAN_MS
    {
        return Err(crate::DomainError::new(
            "correction_span",
            "La correction dépasse 36 heures. Séparez les journées de travail.",
        ));
    }
    Ok(result.points)
}

pub fn attendance_kinds_for_features(state: AttendanceState, new_actions_enabled: bool) -> Vec<AttendanceKind> {
    allowed_attendance_kinds(state)
        .into_iter()
        .filter(|k| new_actions_enabled || matches!(k, AttendanceKind::Out | AttendanceKind::BreakEnd))
        .collect()
}

pub fn can_request_attendance_correction_for_features(input: &CorrectionRequestFeatures) -> bool {
    input.corrections_enabled
        && (input.attendance_enabled
            || input.raw_count > 0
            || input.correction_count > 0
            || input.historical_published_service.unwrap_or(false))
}

pub fn team_offers_web_clock(features: Option<&AttendanceFeatures>, policy: Option<&AttendancePolicy>) -> bool {
    features.map(|f| f.attendance == Some(true) && f.attendance_web == Some(true)).unwrap_or(false)
        && policy.map(|p| p.attendance_enabled && p.web_clock_enabled).unwrap_or(false)
}

pub fn published_attendance_service_date(shifts: &[PublishedShift], at: i64) -> Option<NaiveDate> {
    let mut found: Option<NaiveDate> = None;
    let mut count = 0usize;
    for s in shifts {
        if s.starts_at <= at && at < s.ends_at {
            count += 1;
            found = Some(s.date);
        }
    }
    if count == 1 { found } else { None }
}

fn correction_source_error() -> crate::DomainError {
    crate::DomainError::new(
        "invalid_correction_source",
        "Une correction approuvée contient une date de décision absente ou invalide. Contactez un administrateur.",
    )
}
fn correction_unreadable() -> crate::DomainError {
    crate::DomainError::new(
        "invalid_correction_source",
        "Une correction enregistrée est illisible. Contactez un administrateur.",
    )
}

pub fn resolve_attendance_points(
    raw: &[AttendanceRawPoint],
    correction: Option<&serde_json::Value>,
) -> Result<Vec<AttendancePoint>, crate::DomainError> {
    let Some(c) = correction else {
        return Ok(raw.iter().map(|r| AttendancePoint { id: Some(r.id.clone()), kind: r.kind, at: r.at }).collect());
    };
    let reviewed_at = c.get("reviewedAt").and_then(|v| v.as_i64());
    let Some(reviewed_at) = reviewed_at.filter(|v| is_valid_instant(*v)) else {
        return Err(correction_source_error());
    };
    let proposed = c.get("proposedPunches").ok_or_else(correction_unreadable)?;
    let legacy = proposed.is_array();
    let (points_val, ids_val): (&serde_json::Value, Vec<String>) = if legacy {
        let arr = proposed.as_array().ok_or_else(correction_unreadable)?;
        if arr.len() > MAX_CORRECTIONS {
            return Err(correction_unreadable());
        }
        (proposed, Vec::new())
    } else {
        let obj = proposed.as_object().ok_or_else(correction_unreadable)?;
        let points = obj.get("points").ok_or_else(correction_unreadable)?;
        if points.as_array().map(|a| a.len()).unwrap_or(usize::MAX) > MAX_CORRECTIONS {
            return Err(correction_unreadable());
        }
        let ids_raw = obj.get("sourcePunchIds").and_then(|v| v.as_array()).ok_or_else(correction_unreadable)?;
        let mut ids = Vec::with_capacity(ids_raw.len());
        for id in ids_raw {
            ids.push(id.as_str().ok_or_else(correction_unreadable)?.to_string());
        }
        (points, ids)
    };
    let points_arr = points_val.as_array().ok_or_else(correction_unreadable)?;
    let mut corrected: Vec<AttendancePoint> = Vec::with_capacity(points_arr.len());
    for p in points_arr {
        let kind_str = p.get("kind").and_then(|v| v.as_str()).ok_or_else(correction_unreadable)?;
        let kind = match kind_str {
            "IN" => AttendanceKind::In,
            "BREAK_START" => AttendanceKind::BreakStart,
            "BREAK_END" => AttendanceKind::BreakEnd,
            "OUT" => AttendanceKind::Out,
            _ => return Err(correction_unreadable()),
        };
        let at = p.get("at").and_then(|v| v.as_i64()).ok_or_else(correction_unreadable)?;
        if !is_valid_instant(at) {
            return Err(correction_unreadable());
        }
        corrected.push(AttendancePoint { id: None, kind, at });
    }
    let source_ids: HashSet<&str> = ids_val.iter().map(|s| s.as_str()).collect();
    let mut out = corrected;
    for r in raw {
        let keep = if legacy { r.recorded_at > reviewed_at } else { !source_ids.contains(r.id.as_str()) };
        if keep {
            out.push(AttendancePoint { id: Some(r.id.clone()), kind: r.kind, at: r.at });
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn ms(s: &str) -> i64 {
        DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis()
    }
    fn pt(kind: AttendanceKind, at: i64) -> AttendancePoint {
        AttendancePoint { id: None, kind, at }
    }
    fn day() -> Vec<AttendancePoint> {
        vec![
            pt(AttendanceKind::In, ms("2030-01-07T08:00:00Z")),
            pt(AttendanceKind::BreakStart, ms("2030-01-07T12:00:00Z")),
            pt(AttendanceKind::BreakEnd, ms("2030-01-07T12:45:00Z")),
            pt(AttendanceKind::Out, ms("2030-01-07T16:00:00Z")),
        ]
    }
    fn date(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).unwrap()
    }

    #[test]
    fn analyze_day() {
        let r = analyze_attendance(&day(), None, false).unwrap();
        assert_eq!(r.state, AttendanceState::Outside);
        assert!(r.complete);
        assert_eq!(r.worked_milliseconds, 435 * 60_000);
        assert_eq!(r.break_milliseconds, 45 * 60_000);
        assert!(r.anomalies.is_empty());
    }
    #[test]
    fn out_during_break() {
        let d = day();
        let r = analyze_attendance(&[d[0].clone(), d[1].clone(), d[3].clone()], None, false).unwrap();
        assert_eq!(r.worked_milliseconds, 240 * 60_000);
        assert_eq!(r.break_milliseconds, 240 * 60_000);
    }
    #[test]
    fn open_and_closed() {
        let d = day();
        assert_eq!(analyze_attendance(&[d[0].clone()], None, false).unwrap().state, AttendanceState::Working);
        let r = analyze_attendance(&[d[0].clone()], Some(ms("2030-01-07T10:00:00Z")), false).unwrap();
        assert_eq!(r.worked_milliseconds, 120 * 60_000);
        assert_eq!(r.session_start, Some(d[0].at));
        let r = analyze_attendance(&[d[0].clone()], None, true).unwrap();
        assert_eq!(r.anomalies[0].code, AttendanceAnomalyCode::MissingOut);
    }
    #[test]
    fn unexpected_events() {
        let d = day();
        let pts = vec![
            pt(AttendanceKind::Out, ms("2030-01-07T07:00:00Z")),
            d[0].clone(),
            pt(AttendanceKind::In, ms("2030-01-07T09:00:00Z")),
            d[3].clone(),
        ];
        let r = analyze_attendance(&pts, None, false).unwrap();
        assert_eq!(r.worked_milliseconds, 480 * 60_000);
        assert_eq!(r.anomalies.len(), 2);
    }
    #[test]
    fn transitions() {
        assert_eq!(allowed_attendance_kinds(AttendanceState::Outside), vec![AttendanceKind::In]);
        assert!(assert_attendance_transition(AttendanceState::Outside, AttendanceKind::Out).is_err());
    }
    #[test]
    fn work_date() {
        assert_eq!(attendance_work_date(ms("2029-12-31T23:30:00Z"), "Europe/Paris", 0).unwrap(), date(2030, 1, 1));
        assert_eq!(attendance_work_date(ms("2029-12-31T23:30:00Z"), "Europe/Paris", 240).unwrap(), date(2029, 12, 31));
        assert_eq!(attendance_work_date(ms("2030-03-31T01:30:00Z"), "Europe/Paris", 240).unwrap(), date(2030, 3, 30));
        assert!(attendance_work_date(ms("2030-01-07T08:00:00Z"), "Not/AZone", 0).is_err());
        assert!(attendance_work_date(9_007_199_254_740_992, "UTC", 0).is_err());
    }
    #[test]
    fn variance_cases() {
        let v = attendance_variance(Some(480.0), 475 * 60_000, 5.0, true, 2).unwrap();
        assert_eq!(v.status, AttendanceVarianceStatus::Match);
        assert_eq!(
            attendance_variance(Some(480.0), 475 * 60_000 - 1, 5.0, true, 2).unwrap().status,
            AttendanceVarianceStatus::Short
        );
        assert_eq!(attendance_variance(None, 0, 5.0, true, 0).unwrap().status, AttendanceVarianceStatus::NoPlan);
        assert_eq!(
            attendance_variance(Some(480.0), 0, 5.0, true, 0).unwrap().status,
            AttendanceVarianceStatus::Missing
        );
        assert_eq!(
            attendance_variance(Some(480.0), 0, 5.0, false, 0).unwrap().status,
            AttendanceVarianceStatus::Incomplete
        );
    }
    #[test]
    fn correction_cases() {
        let c = validate_attendance_correction(&day(), " Pause oubliée ").unwrap();
        assert_eq!(c.reason, "Pause oubliée");
        assert!(validate_attendance_correction(&[], "Aucun travail effectué ce jour").is_ok());
        assert!(validate_attendance_correction(&day(), " ").is_err());
        assert!(validate_attendance_correction(&[day()[0].clone()], "Sortie oubliée").is_err());
        let pts = vec![day()[0].clone(), pt(AttendanceKind::Out, ms("2030-01-09T08:00:00Z"))];
        assert!(validate_attendance_correction(&pts, "Service trop long").is_err());
    }
    #[test]
    fn features() {
        assert!(attendance_kinds_for_features(AttendanceState::Outside, false).is_empty());
        assert_eq!(attendance_kinds_for_features(AttendanceState::Working, false), vec![AttendanceKind::Out]);
        let base = CorrectionRequestFeatures {
            attendance_enabled: false,
            corrections_enabled: true,
            raw_count: 0,
            correction_count: 0,
            historical_published_service: None,
        };
        assert!(!can_request_attendance_correction_for_features(&base));
        assert!(can_request_attendance_correction_for_features(&CorrectionRequestFeatures {
            raw_count: 1,
            ..base.clone()
        }));
    }
    #[test]
    fn service_day() {
        let night = PublishedShift {
            date: date(2030, 10, 26),
            starts_at: ms("2030-10-26T20:00:00Z"),
            ends_at: ms("2030-10-27T05:00:00Z"),
        };
        assert_eq!(published_attendance_service_date(std::slice::from_ref(&night), night.starts_at), Some(night.date));
        assert_eq!(published_attendance_service_date(std::slice::from_ref(&night), night.ends_at), None);
        assert_eq!(
            published_attendance_service_date(
                &[night.clone(), PublishedShift { date: date(2030, 10, 27), ..night }],
                night.starts_at
            ),
            None
        );
    }
    #[test]
    fn resolve_sources() {
        let raw = vec![AttendanceRawPoint {
            id: "1".into(),
            kind: AttendanceKind::In,
            at: ms("2030-01-07T08:00:00Z"),
            recorded_at: ms("2030-01-07T08:00:01Z"),
        }];
        assert_eq!(resolve_attendance_points(&raw, None).unwrap().len(), 1);
        let corr = serde_json::json!({"reviewedAt": ms("2030-01-08T00:00:00Z"), "proposedPunches": {"points": [{"kind": "IN", "at": ms("2030-01-07T08:05:00Z")}], "sourcePunchIds": ["1"]}});
        let out = resolve_attendance_points(&raw, Some(&corr)).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, None);
    }
}

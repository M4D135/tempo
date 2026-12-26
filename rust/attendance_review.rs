use crate::DomainError;
use crate::attendance::*;
use crate::attendance_time::*;
use crate::shift_time::*;
use chrono::{DateTime, Datelike, NaiveDate, Timelike};
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

// ---------- dates helpers ----------
fn parse_iso_date(s: &str) -> Option<NaiveDate> {
    let bytes = s.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    if !bytes.iter().enumerate().all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit()) {
        return None;
    }
    let year: i32 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    NaiveDate::from_ymd_opt(year, month, day)
}
fn is_valid_iso_date(s: &str) -> bool {
    parse_iso_date(s).is_some()
}
fn diff_days(a: NaiveDate, b: NaiveDate) -> i64 {
    (b - a).num_days()
}

// ---------- policy ----------
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendancePolicyInput {
    pub effective_from: NaiveDate,
    pub time_zone: String,
    pub attendance_enabled: bool,
    pub web_clock_enabled: bool,
    pub work_day_start_minutes: i32,
    pub attendance_tolerance_minutes: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_delay_minutes: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_quiet_start_minutes: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_quiet_end_minutes: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_manager_escalation_minutes: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendancePolicyValidated {
    pub effective_from: NaiveDate,
    pub time_zone: String,
    pub attendance_enabled: bool,
    pub web_clock_enabled: bool,
    pub work_day_start_minutes: i32,
    pub attendance_tolerance_minutes: i32,
    pub reminder_enabled: bool,
    pub reminder_delay_minutes: i32,
    pub reminder_quiet_start_minutes: Option<i32>,
    pub reminder_quiet_end_minutes: Option<i32>,
    pub reminder_manager_escalation_minutes: Option<i32>,
}

fn invalid_policy() -> DomainError {
    DomainError::new(
        "invalid_policy",
        "Vérifiez la date d’application, le fuseau, le début de journée et la tolérance en minutes.",
    )
}
fn invalid_reminder() -> DomainError {
    DomainError::new(
        "invalid_attendance_reminder",
        "Choisissez un délai de 5 à 1 440 minutes, deux heures de silence différentes, et une remontée au responsable après le rappel personnel (au maximum 7 jours).",
    )
}
fn hhmm(minute: i32) -> String {
    format!("{:02}:{:02}", minute / 60, minute % 60)
}

pub fn validate_attendance_policy(input: &AttendancePolicyInput) -> Result<AttendancePolicyValidated, DomainError> {
    if !is_valid_iso_date(&input.effective_from.to_string())
        || !is_attendance_time_zone(&input.time_zone)
        || !(0..=1439).contains(&input.work_day_start_minutes)
        || !(0..=1440).contains(&input.attendance_tolerance_minutes)
    {
        return Err(invalid_policy());
    }
    let reminder_enabled = input.reminder_enabled.unwrap_or(false);
    let reminder_delay_minutes = input.reminder_delay_minutes.unwrap_or(30);
    let quiet_start = input.reminder_quiet_start_minutes;
    let quiet_end = input.reminder_quiet_end_minutes;
    let escalation = input.reminder_manager_escalation_minutes;
    let minute_ok = |v: i32| (0..1440).contains(&v);
    if !(5..=1440).contains(&reminder_delay_minutes)
        || quiet_start.is_some() != quiet_end.is_some()
        || (quiet_start.is_some()
            && (!minute_ok(quiet_start.unwrap()) || !minute_ok(quiet_end.unwrap()) || quiet_start == quiet_end))
        || escalation.map(|e| !((reminder_delay_minutes..=10080).contains(&e))).unwrap_or(false)
    {
        return Err(invalid_reminder());
    }
    let dst =
        civil_time_transitions_affecting(input.work_day_start_minutes, &input.time_zone, input.effective_from, 24)?;
    if let Some(first) = dst.first() {
        let date = format!("{:02}/{:02}/{}", first.date.day(), first.date.month(), first.date.year());
        return Err(DomainError::new(
            "dst_work_day_start",
            format!(
                "Le début de journée à {} tombe dans l’heure du changement d’heure du {} (de {} à {}). Choisissez une heure en dehors de cette plage.",
                hhmm(input.work_day_start_minutes),
                date,
                hhmm(first.range_start_minute),
                hhmm(first.range_end_minute)
            ),
        ));
    }
    Ok(AttendancePolicyValidated {
        effective_from: input.effective_from,
        time_zone: input.time_zone.clone(),
        attendance_enabled: input.attendance_enabled,
        web_clock_enabled: input.web_clock_enabled,
        work_day_start_minutes: input.work_day_start_minutes,
        attendance_tolerance_minutes: input.attendance_tolerance_minutes,
        reminder_enabled,
        reminder_delay_minutes,
        reminder_quiet_start_minutes: quiet_start,
        reminder_quiet_end_minutes: quiet_end,
        reminder_manager_escalation_minutes: escalation,
    })
}

// ---------- fingerprint ----------
pub fn attendance_calculation_policy(policy: Option<&serde_json::Value>) -> Option<serde_json::Value> {
    let mut fields = policy?.as_object()?.clone();
    for key in [
        "reminderEnabled",
        "reminderDelayMinutes",
        "reminderQuietStartMinutes",
        "reminderQuietEndMinutes",
        "reminderManagerEscalationMinutes",
    ] {
        fields.remove(key);
    }
    Some(serde_json::Value::Object(fields))
}

// ---------- review queue ----------
pub const ATTENDANCE_LONG_SESSION_MINUTES: i64 = 840;
pub const ATTENDANCE_REVIEW_TYPES: [AttendanceReviewType; 8] = [
    AttendanceReviewType::PendingCorrection,
    AttendanceReviewType::OpenSession,
    AttendanceReviewType::LongSession,
    AttendanceReviewType::Incomplete,
    AttendanceReviewType::NoPunch,
    AttendanceReviewType::DurationVariance,
    AttendanceReviewType::SourceError,
    AttendanceReviewType::WorkingTime,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AttendanceReviewType {
    PendingCorrection,
    OpenSession,
    LongSession,
    Incomplete,
    NoPunch,
    DurationVariance,
    SourceError,
    WorkingTime,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttendanceReviewSource {
    PublishedPlanning,
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceReviewRow {
    pub user_id: String,
    pub name: String,
    pub work_date: NaiveDate,
    pub time_zone: String,
    #[serde(rename = "type")]
    pub review_type: AttendanceReviewType,
    pub expected_minutes: Option<f64>,
    pub worked_milliseconds: Option<i64>,
    pub delta_minutes: Option<f64>,
    pub tolerance_minutes: i32,
    pub pending_corrections: usize,
    pub corrected: bool,
    pub previous_approval: bool,
    pub source: AttendanceReviewSource,
    pub markers: Vec<AttendanceMarker>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceReviewFilters {
    pub from: NaiveDate,
    pub to: NaiveDate,
    #[serde(rename = "type")]
    pub review_type: AttendanceReviewFilterType,
    pub query: String,
    pub page: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AttendanceReviewFilterType {
    All,
    PendingCorrection,
    OpenSession,
    LongSession,
    Incomplete,
    NoPunch,
    DurationVariance,
    SourceError,
    WorkingTime,
}

impl AttendanceReviewFilterType {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "ALL" => Some(Self::All),
            "PENDING_CORRECTION" => Some(Self::PendingCorrection),
            "OPEN_SESSION" => Some(Self::OpenSession),
            "LONG_SESSION" => Some(Self::LongSession),
            "INCOMPLETE" => Some(Self::Incomplete),
            "NO_PUNCH" => Some(Self::NoPunch),
            "DURATION_VARIANCE" => Some(Self::DurationVariance),
            "SOURCE_ERROR" => Some(Self::SourceError),
            "WORKING_TIME" => Some(Self::WorkingTime),
            _ => None,
        }
    }
    pub fn as_review_type(self) -> Option<AttendanceReviewType> {
        match self {
            Self::All => None,
            Self::PendingCorrection => Some(AttendanceReviewType::PendingCorrection),
            Self::OpenSession => Some(AttendanceReviewType::OpenSession),
            Self::LongSession => Some(AttendanceReviewType::LongSession),
            Self::Incomplete => Some(AttendanceReviewType::Incomplete),
            Self::NoPunch => Some(AttendanceReviewType::NoPunch),
            Self::DurationVariance => Some(AttendanceReviewType::DurationVariance),
            Self::SourceError => Some(AttendanceReviewType::SourceError),
            Self::WorkingTime => Some(AttendanceReviewType::WorkingTime),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFiltersInput {
    pub from: serde_json::Value,
    pub to: serde_json::Value,
    #[serde(default)]
    #[serde(rename = "type")]
    pub review_type: Option<serde_json::Value>,
    #[serde(default)]
    pub query: Option<serde_json::Value>,
    #[serde(default)]
    pub page: Option<serde_json::Value>,
}

pub fn normalize_review_name(name: &str) -> String {
    name.nfd().filter(|c| !('\u{0300}'..='\u{036f}').contains(c)).collect::<String>().to_lowercase()
}

pub fn validate_attendance_review_filters(
    input: &ReviewFiltersInput,
    today: NaiveDate,
) -> Result<AttendanceReviewFilters, DomainError> {
    let period_err = || {
        DomainError::new("review_period", "Choisissez une période de 1 à 31 jours, terminée au plus tard aujourd’hui.")
    };
    let from = input.from.as_str().and_then(parse_iso_date).ok_or_else(period_err)?;
    let to = input.to.as_str().and_then(parse_iso_date).ok_or_else(period_err)?;
    if to < from || diff_days(from, to) > 30 || to > today {
        return Err(period_err());
    }
    let type_str = match &input.review_type {
        None => "ALL".to_string(),
        Some(v) => v
            .as_str()
            .map(|s| s.to_string())
            .ok_or_else(|| DomainError::new("review_filter", "Choisissez un motif de vérification proposé."))?,
    };
    let review_type = AttendanceReviewFilterType::parse(&type_str)
        .ok_or_else(|| DomainError::new("review_filter", "Choisissez un motif de vérification proposé."))?;
    let query_raw = match &input.query {
        None => String::new(),
        Some(v) => v
            .as_str()
            .map(|s| s.to_string())
            .ok_or_else(|| DomainError::new("review_search", "Limitez la recherche à 100 caractères."))?,
    };
    if query_raw.encode_utf16().count() > 100 {
        return Err(DomainError::new("review_search", "Limitez la recherche à 100 caractères."));
    }
    let page = match &input.page {
        None => 1usize,
        Some(serde_json::Value::Number(n)) => n
            .as_u64()
            .filter(|v| *v >= 1 && *v <= 1000)
            .and_then(|v| usize::try_from(v).ok())
            .ok_or_else(|| DomainError::new("review_page", "Choisissez une page comprise entre 1 et 1 000."))?,
        Some(serde_json::Value::String(s)) => {
            if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) || s.starts_with('0') {
                return Err(DomainError::new("review_page", "Choisissez une page comprise entre 1 et 1 000."));
            }
            s.parse::<usize>()
                .ok()
                .filter(|v| *v >= 1 && *v <= 1000)
                .ok_or_else(|| DomainError::new("review_page", "Choisissez une page comprise entre 1 et 1 000."))?
        }
        Some(_) => return Err(DomainError::new("review_page", "Choisissez une page comprise entre 1 et 1 000.")),
    };
    Ok(AttendanceReviewFilters { from, to, review_type, query: query_raw.trim().to_string(), page })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewPolicyInput {
    pub attendance_enabled: bool,
    pub web_clock_enabled: bool,
    pub work_day_start_minutes: i32,
    pub attendance_tolerance_minutes: i32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDayInput {
    pub user_id: String,
    pub name: String,
    pub work_date: NaiveDate,
    pub time_zone: String,
    pub now: i64,
    pub points: Vec<AttendancePoint>,
    pub expected_minutes: Option<f64>,
    pub source: AttendanceReviewSource,
    pub planned_end_at: Option<i64>,
    pub published_service_active: bool,
    pub policy: Option<ReviewPolicyInput>,
    pub pending_corrections: usize,
    pub corrected: bool,
    pub approval_current: bool,
    pub previous_approval: bool,
    #[serde(default)]
    pub source_error: bool,
    #[serde(default)]
    pub markers: Vec<AttendanceMarker>,
}

pub fn review_attendance_day(input: &ReviewDayInput) -> Result<Option<AttendanceReviewRow>, DomainError> {
    let mut row = AttendanceReviewRow {
        user_id: input.user_id.clone(),
        name: input.name.clone(),
        work_date: input.work_date,
        time_zone: input.time_zone.clone(),
        review_type: AttendanceReviewType::SourceError,
        expected_minutes: input.expected_minutes,
        worked_milliseconds: None,
        delta_minutes: None,
        tolerance_minutes: input.policy.as_ref().map(|p| p.attendance_tolerance_minutes).unwrap_or(0),
        pending_corrections: input.pending_corrections,
        corrected: input.corrected,
        previous_approval: input.previous_approval,
        source: input.source,
        markers: if input.source_error { Vec::new() } else { input.markers.clone() },
    };
    if input.pending_corrections > 0 {
        row.review_type = AttendanceReviewType::PendingCorrection;
        return Ok(Some(row));
    }
    if input.approval_current {
        return Ok(None);
    }
    if input.source_error {
        return Ok(Some(row));
    }
    let analysis = match analyze_attendance(&input.points, None, true) {
        Ok(a) => a,
        Err(_) => return Ok(Some(row)),
    };
    row.worked_milliseconds = Some(analysis.worked_milliseconds);
    let current_day = attendance_work_date(
        input.now,
        &input.time_zone,
        input.policy.as_ref().map(|p| p.work_day_start_minutes).unwrap_or(0),
    )?;
    let period_ended = match input.planned_end_at {
        Some(end) => end <= input.now,
        None => input.work_date < current_day,
    };
    if analysis.anomalies.iter().any(|a| a.code == AttendanceAnomalyCode::UnexpectedEvent) {
        row.review_type = AttendanceReviewType::Incomplete;
        return Ok(Some(row));
    }
    if analysis.state != AttendanceState::Outside {
        if input.published_service_active || !period_ended {
            return Ok(None);
        }
        row.review_type = AttendanceReviewType::OpenSession;
        return Ok(Some(row));
    }
    if analysis.worked_milliseconds > ATTENDANCE_LONG_SESSION_MINUTES * 60_000 {
        row.review_type = AttendanceReviewType::LongSession;
        return Ok(Some(row));
    }
    if !period_ended || input.published_service_active {
        return Ok(None);
    }
    if input.points.is_empty()
        && !input.corrected
        && (!input.policy.as_ref().map(|p| p.attendance_enabled).unwrap_or(false)
            || !input.policy.as_ref().map(|p| p.web_clock_enabled).unwrap_or(false))
    {
        return Ok(None);
    }
    let variance = attendance_variance(
        input.expected_minutes,
        analysis.worked_milliseconds,
        row.tolerance_minutes as f64,
        analysis.complete,
        input.points.len(),
    )?;
    row.delta_minutes = variance.delta_minutes;
    if variance.status == AttendanceVarianceStatus::Missing && !input.corrected {
        row.review_type = AttendanceReviewType::NoPunch;
        return Ok(Some(row));
    }
    if variance.status == AttendanceVarianceStatus::Missing
        && input.corrected
        && variance.delta_minutes.map(|d| d.abs() <= row.tolerance_minutes as f64).unwrap_or(false)
    {
        return Ok(None);
    }
    if matches!(variance.status, AttendanceVarianceStatus::Short | AttendanceVarianceStatus::Excess)
        || (variance.status == AttendanceVarianceStatus::Missing && input.corrected)
    {
        row.review_type = AttendanceReviewType::DurationVariance;
        return Ok(Some(row));
    }
    if !row.markers.is_empty() {
        row.review_type = AttendanceReviewType::WorkingTime;
        return Ok(Some(row));
    }
    Ok(None)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaginatedAttendanceReview {
    pub rows: Vec<AttendanceReviewRow>,
    pub total: usize,
    pub searched_total: usize,
    pub counts: std::collections::BTreeMap<AttendanceReviewType, usize>,
    pub page: usize,
    pub pages: usize,
    pub page_size: usize,
}

pub fn paginate_attendance_review(
    rows: &[AttendanceReviewRow],
    filters: &AttendanceReviewFilters,
) -> PaginatedAttendanceReview {
    let search = normalize_review_name(&filters.query);
    let searched: Vec<&AttendanceReviewRow> =
        rows.iter().filter(|r| normalize_review_name(&r.name).contains(&search)).collect();
    let counts: std::collections::BTreeMap<AttendanceReviewType, usize> =
        ATTENDANCE_REVIEW_TYPES.iter().map(|t| (*t, searched.iter().filter(|r| r.review_type == *t).count())).collect();
    let mut filtered: Vec<AttendanceReviewRow> = searched
        .iter()
        .copied()
        .filter(|r| {
            filters.review_type.as_review_type().is_none()
                || filters.review_type.as_review_type() == Some(r.review_type)
        })
        .cloned()
        .collect();
    filtered.sort_by(|a, b| {
        ATTENDANCE_REVIEW_TYPES
            .iter()
            .position(|t| *t == a.review_type)
            .cmp(&ATTENDANCE_REVIEW_TYPES.iter().position(|t| *t == b.review_type))
            .then(a.work_date.cmp(&b.work_date))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then(a.user_id.cmp(&b.user_id))
    });
    let page_size = 20usize;
    let pages = filtered.len().div_ceil(page_size).max(1);
    let page = filters.page.clamp(1, pages);
    let start = (page - 1) * page_size;
    let end = (start + page_size).min(filtered.len());
    PaginatedAttendanceReview {
        rows: filtered[start..end].to_vec(),
        total: filtered.len(),
        searched_total: searched.len(),
        counts,
        page,
        pages,
        page_size,
    }
}

// ---------- reminders ----------
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceReminderRule {
    pub effective_from: NaiveDate,
    pub created_at: i64,
    #[serde(default)]
    pub work_day_start_minutes: Option<i32>,
    pub time_zone: String,
    pub reminder_enabled: bool,
    pub reminder_delay_minutes: i32,
    pub reminder_quiet_start_minutes: Option<i32>,
    pub reminder_quiet_end_minutes: Option<i32>,
    pub reminder_manager_escalation_minutes: Option<i32>,
}

pub const ATTENDANCE_FALLBACK_REMINDER_MINUTES: i64 = 600;

pub fn attendance_reminder_in_quiet_hours(
    now: i64,
    time_zone: &str,
    quiet_start: Option<i32>,
    quiet_end: Option<i32>,
) -> Result<bool, DomainError> {
    let (Some(start), Some(end)) = (quiet_start, quiet_end) else {
        return Ok(false);
    };
    let tz: chrono_tz::Tz = time_zone.parse().map_err(|_| {
        DomainError::new("invalid_shift_timezone", "Choisissez un fuseau horaire valide pour cette équipe.")
    })?;
    let dt = DateTime::from_timestamp_millis(now)
        .ok_or_else(|| DomainError::new("invalid_instant", "L'horodatage du pointage est invalide."))?;
    let local = dt.with_timezone(&tz);
    let minute = local.hour() as i32 * 60 + local.minute() as i32;
    Ok(if start < end { minute >= start && minute < end } else { minute >= start || minute < end })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceReminderEligibility {
    pub session_start: i64,
    pub personal: bool,
    pub fallback: bool,
    pub manager: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderEligibilityInput {
    pub points: Vec<AttendancePoint>,
    pub rule: AttendanceReminderRule,
    pub now: i64,
    pub planned_end_at: Option<i64>,
    pub pending_correction: bool,
}

pub fn attendance_reminder_eligibility(
    input: &ReminderEligibilityInput,
) -> Result<Option<AttendanceReminderEligibility>, DomainError> {
    let analysis = analyze_attendance(&input.points, None, false)?;
    let Some(starts_at) = analysis.session_start else {
        return Ok(None);
    };
    let resolved = resolve_civil_time(
        input.rule.effective_from,
        input.rule.work_day_start_minutes.unwrap_or(0),
        &input.rule.time_zone,
    )?;
    let activated_at = input.rule.created_at.max(resolved.instant);
    if !input.rule.reminder_enabled
        || analysis.state == AttendanceState::Outside
        || !analysis.anomalies.is_empty()
        || starts_at < activated_at
        || input.planned_end_at.map(|end| end <= starts_at).unwrap_or(false)
        || input.pending_correction
        || attendance_reminder_in_quiet_hours(
            input.now,
            &input.rule.time_zone,
            input.rule.reminder_quiet_start_minutes,
            input.rule.reminder_quiet_end_minutes,
        )?
    {
        return Ok(None);
    }
    let fallback = input.planned_end_at.is_none();
    let planned_end_at = input.planned_end_at.unwrap_or(
        starts_at + (ATTENDANCE_FALLBACK_REMINDER_MINUTES - input.rule.reminder_delay_minutes as i64) * 60_000,
    );
    let late_minutes = (i128::from(input.now) - i128::from(planned_end_at)) as f64 / 60_000.0;
    if late_minutes < input.rule.reminder_delay_minutes as f64 {
        return Ok(None);
    }
    Ok(Some(AttendanceReminderEligibility {
        session_start: starts_at,
        personal: true,
        fallback,
        manager: input.rule.reminder_manager_escalation_minutes.map(|e| late_minutes >= e as f64).unwrap_or(false),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).unwrap()
    }
    fn ms(s: &str) -> i64 {
        DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis()
    }
    fn pt(kind: AttendanceKind, at: i64) -> AttendancePoint {
        AttendancePoint { id: None, kind, at }
    }
    fn base_policy() -> AttendancePolicyInput {
        AttendancePolicyInput {
            effective_from: d(2030, 1, 7),
            time_zone: "Europe/Paris".into(),
            attendance_enabled: false,
            web_clock_enabled: false,
            work_day_start_minutes: 0,
            attendance_tolerance_minutes: 0,
            reminder_enabled: None,
            reminder_delay_minutes: None,
            reminder_quiet_start_minutes: None,
            reminder_quiet_end_minutes: None,
            reminder_manager_escalation_minutes: None,
        }
    }
    fn review_base() -> ReviewDayInput {
        ReviewDayInput {
            user_id: "person".into(),
            name: "Léa Exemple".into(),
            work_date: d(2030, 1, 7),
            time_zone: "Europe/Paris".into(),
            now: ms("2030-01-08T10:00:00Z"),
            points: vec![
                pt(AttendanceKind::In, ms("2030-01-07T08:00:00Z")),
                pt(AttendanceKind::Out, ms("2030-01-07T15:00:00Z")),
            ],
            expected_minutes: Some(480.0),
            source: AttendanceReviewSource::PublishedPlanning,
            planned_end_at: Some(ms("2030-01-07T16:00:00Z")),
            published_service_active: false,
            policy: Some(ReviewPolicyInput {
                attendance_enabled: true,
                web_clock_enabled: true,
                work_day_start_minutes: 0,
                attendance_tolerance_minutes: 10,
            }),
            pending_corrections: 0,
            corrected: false,
            approval_current: false,
            previous_approval: false,
            source_error: false,
            markers: Vec::new(),
        }
    }

    #[test]
    fn policy_valid_and_defaults() {
        let v = validate_attendance_policy(&base_policy()).unwrap();
        assert!(!v.reminder_enabled && v.reminder_delay_minutes == 30);
        let mut p = base_policy();
        p.attendance_enabled = true;
        p.web_clock_enabled = true;
        p.work_day_start_minutes = 1439;
        p.attendance_tolerance_minutes = 1440;
        assert_eq!(validate_attendance_policy(&p).unwrap().work_day_start_minutes, 1439);
    }
    #[test]
    fn policy_invalid() {
        let mut bad = serde_json::json!(base_policy());
        bad["effectiveFrom"] = serde_json::json!("2030-02-30");
        assert!(serde_json::from_value::<AttendancePolicyInput>(bad).is_err());
        for f in [
            |p: &mut AttendancePolicyInput| p.time_zone = "France".into(),
            |p: &mut AttendancePolicyInput| p.work_day_start_minutes = -1,
            |p: &mut AttendancePolicyInput| p.work_day_start_minutes = 1440,
            |p: &mut AttendancePolicyInput| p.attendance_tolerance_minutes = 1441,
            |p: &mut AttendancePolicyInput| p.reminder_delay_minutes = Some(4),
            |p: &mut AttendancePolicyInput| p.reminder_quiet_start_minutes = Some(120),
        ] {
            let mut p = base_policy();
            f(&mut p);
            assert!(validate_attendance_policy(&p).is_err(), "{p:?}");
        }
    }
    #[test]
    fn policy_dst() {
        let mut p = base_policy();
        p.effective_from = d(2026, 10, 1);
        p.work_day_start_minutes = 150;
        let err = validate_attendance_policy(&p).unwrap_err();
        assert_eq!(err.code, "dst_work_day_start");
        assert!(err.message.contains("25/10/2026"));
        p.work_day_start_minutes = 180;
        assert!(validate_attendance_policy(&p).is_ok());
        p.time_zone = "Asia/Tokyo".into();
        p.work_day_start_minutes = 150;
        assert!(validate_attendance_policy(&p).is_ok());
    }
    #[test]
    fn fingerprint_drops_reminders() {
        let mut p = base_policy();
        p.reminder_enabled = Some(true);
        p.reminder_delay_minutes = Some(45);
        let v = validate_attendance_policy(&p).unwrap();
        let f = attendance_calculation_policy(Some(&serde_json::json!(v))).unwrap();
        assert!(f.get("reminderEnabled").is_none() && f.get("reminderDelayMinutes").is_none());
        assert!(attendance_calculation_policy(None).is_none());
    }
    #[test]
    fn review_variance_and_threshold() {
        let row = review_attendance_day(&review_base()).unwrap().unwrap();
        assert_eq!(row.review_type, AttendanceReviewType::DurationVariance);
        assert_eq!(row.delta_minutes, Some(-60.0));
        let mut data = review_base();
        data.policy.as_mut().unwrap().attendance_tolerance_minutes = 60;
        assert!(review_attendance_day(&data).unwrap().is_none());
        data.points[1].at -= 1000;
        assert_eq!(review_attendance_day(&data).unwrap().unwrap().review_type, AttendanceReviewType::DurationVariance);
    }
    #[test]
    fn review_no_punch_and_corrected() {
        assert_eq!(
            review_attendance_day(&ReviewDayInput { points: vec![], ..review_base() }).unwrap().unwrap().review_type,
            AttendanceReviewType::NoPunch
        );
        let mut data = ReviewDayInput { points: vec![], corrected: true, ..review_base() };
        assert_eq!(review_attendance_day(&data).unwrap().unwrap().review_type, AttendanceReviewType::DurationVariance);
        data.policy.as_mut().unwrap().attendance_tolerance_minutes = 500;
        assert!(review_attendance_day(&data).unwrap().is_none());
    }
    #[test]
    fn review_open_and_long() {
        let mut data = ReviewDayInput {
            points: vec![
                pt(AttendanceKind::In, ms("2030-01-07T08:00:00Z")),
                pt(AttendanceKind::BreakStart, ms("2030-01-07T10:00:00Z")),
            ],
            ..review_base()
        };
        assert_eq!(review_attendance_day(&data).unwrap().unwrap().review_type, AttendanceReviewType::OpenSession);
        data = ReviewDayInput {
            work_date: d(2030, 1, 4),
            now: ms("2030-01-07T09:00:00Z"),
            points: vec![
                pt(AttendanceKind::In, ms("2030-01-04T08:00:00Z")),
                pt(AttendanceKind::Out, ms("2030-01-07T08:00:00Z")),
            ],
            expected_minutes: None,
            source: AttendanceReviewSource::None,
            planned_end_at: None,
            ..review_base()
        };
        assert_eq!(review_attendance_day(&data).unwrap().unwrap().review_type, AttendanceReviewType::LongSession);
        let mut exact = review_base();
        exact.points = vec![
            pt(AttendanceKind::In, ms("2030-01-07T06:00:00Z")),
            pt(AttendanceKind::Out, ms("2030-01-07T20:00:00Z")),
        ];
        exact.expected_minutes = Some(840.0);
        assert!(review_attendance_day(&exact).unwrap().is_none());
    }
    #[test]
    fn review_priority_and_markers() {
        assert!(review_attendance_day(&ReviewDayInput { approval_current: true, ..review_base() }).unwrap().is_none());
        assert_eq!(
            review_attendance_day(&ReviewDayInput { approval_current: true, pending_corrections: 1, ..review_base() })
                .unwrap()
                .unwrap()
                .review_type,
            AttendanceReviewType::PendingCorrection
        );
        let marker = AttendanceMarker { code: AttendanceMarkerCode::LongDay, minutes: 601.0, week_start: None };
        let mut data = review_base();
        data.policy.as_mut().unwrap().attendance_tolerance_minutes = 60;
        data.markers = vec![marker.clone()];
        assert_eq!(review_attendance_day(&data).unwrap().unwrap().review_type, AttendanceReviewType::WorkingTime);
    }
    #[test]
    fn filters_validation_and_pagination() {
        let input = ReviewFiltersInput {
            from: serde_json::json!("2030-01-01"),
            to: serde_json::json!("2030-01-08"),
            review_type: None,
            query: None,
            page: None,
        };
        let f = validate_attendance_review_filters(&input, d(2030, 1, 8)).unwrap();
        assert_eq!(f.page, 1);
        let bad = ReviewFiltersInput {
            from: serde_json::json!("2029-12-08"),
            to: serde_json::json!("2030-01-08"),
            ..input.clone()
        };
        assert!(validate_attendance_review_filters(&bad, d(2030, 1, 8)).is_err());
        let row = review_attendance_day(&review_base()).unwrap().unwrap();
        let rows: Vec<AttendanceReviewRow> = (0..45)
            .map(|i| AttendanceReviewRow {
                user_id: format!("p{i:02}"),
                review_type: if i % 2 == 0 {
                    AttendanceReviewType::DurationVariance
                } else {
                    AttendanceReviewType::NoPunch
                },
                ..row.clone()
            })
            .collect();
        let f2 = AttendanceReviewFilters {
            query: "lea".into(),
            review_type: AttendanceReviewFilterType::DurationVariance,
            ..f
        };
        let page = paginate_attendance_review(&rows, &f2);
        assert_eq!((page.total, page.pages, page.rows.len()), (23, 2, 20));
    }
    #[test]
    fn normalize_accents() {
        assert_eq!(normalize_review_name("Léa"), "lea");
        assert!(normalize_review_name("Léa").contains(normalize_review_name("lea").as_str()));
    }
    #[test]
    fn reminder_dst_rule() {
        let rule = AttendanceReminderRule {
            effective_from: d(2026, 10, 25),
            created_at: ms("2026-01-01T00:00:00Z"),
            work_day_start_minutes: Some(150),
            time_zone: "Europe/Paris".into(),
            reminder_enabled: true,
            reminder_delay_minutes: 30,
            reminder_quiet_start_minutes: None,
            reminder_quiet_end_minutes: None,
            reminder_manager_escalation_minutes: None,
        };
        let out = attendance_reminder_eligibility(&ReminderEligibilityInput {
            points: vec![pt(AttendanceKind::In, ms("2026-10-25T01:00:00Z"))],
            rule,
            now: ms("2026-10-25T04:30:00Z"),
            planned_end_at: Some(ms("2026-10-25T04:00:00Z")),
            pending_correction: false,
        })
        .unwrap()
        .unwrap();
        assert!(out.personal && !out.manager);
    }
    #[test]
    fn quiet_hours_wrap() {
        assert!(attendance_reminder_in_quiet_hours(ms("2026-01-07T23:30:00Z"), "UTC", Some(1320), Some(360)).unwrap());
        assert!(attendance_reminder_in_quiet_hours(ms("2026-01-07T02:00:00Z"), "UTC", Some(1320), Some(360)).unwrap());
        assert!(!attendance_reminder_in_quiet_hours(ms("2026-01-07T12:00:00Z"), "UTC", Some(1320), Some(360)).unwrap());
        assert!(!attendance_reminder_in_quiet_hours(ms("2026-01-07T12:00:00Z"), "UTC", None, None).unwrap());
    }
    #[test]
    fn reminder_fallback_10h() {
        let rule = AttendanceReminderRule {
            effective_from: d(2030, 1, 7),
            created_at: ms("2030-01-01T00:00:00Z"),
            work_day_start_minutes: Some(0),
            time_zone: "UTC".into(),
            reminder_enabled: true,
            reminder_delay_minutes: 30,
            reminder_quiet_start_minutes: None,
            reminder_quiet_end_minutes: None,
            reminder_manager_escalation_minutes: None,
        };
        let input = ReminderEligibilityInput {
            points: vec![pt(AttendanceKind::In, ms("2030-01-07T08:00:00Z"))],
            rule,
            now: ms("2030-01-07T17:59:59Z"),
            planned_end_at: None,
            pending_correction: false,
        };
        assert!(attendance_reminder_eligibility(&input).unwrap().is_none());
        let input2 = ReminderEligibilityInput { now: ms("2030-01-07T18:00:00Z"), ..input };
        let out = attendance_reminder_eligibility(&input2).unwrap().unwrap();
        assert!(out.fallback);
    }
    #[test]
    fn reminder_disabled_and_closed() {
        let rule = AttendanceReminderRule {
            effective_from: d(2030, 1, 7),
            created_at: ms("2030-01-01T00:00:00Z"),
            work_day_start_minutes: Some(0),
            time_zone: "UTC".into(),
            reminder_enabled: false,
            reminder_delay_minutes: 30,
            reminder_quiet_start_minutes: None,
            reminder_quiet_end_minutes: None,
            reminder_manager_escalation_minutes: None,
        };
        let out = attendance_reminder_eligibility(&ReminderEligibilityInput {
            points: vec![
                pt(AttendanceKind::In, ms("2030-01-07T08:00:00Z")),
                pt(AttendanceKind::Out, ms("2030-01-07T09:00:00Z")),
            ],
            rule,
            now: ms("2030-01-07T12:00:00Z"),
            planned_end_at: Some(ms("2030-01-07T09:00:00Z")),
            pending_correction: false,
        });
        assert!(out.unwrap().is_none());
    }
}

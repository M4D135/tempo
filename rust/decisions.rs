use crate::DomainError;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

pub fn is_valid_iso_date(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10
        || b[4] != b'-'
        || b[7] != b'-'
        || !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
    {
        return false;
    }
    NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

pub fn diff_days(a: &str, b: &str) -> Option<i64> {
    let a = NaiveDate::parse_from_str(a, "%Y-%m-%d").ok()?;
    let b = NaiveDate::parse_from_str(b, "%Y-%m-%d").ok()?;
    Some((b - a).num_days())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DecisionKind {
    Leave,
    Cancellation,
    Shortening,
    Balance,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DecisionPriority {
    Current,
    Soon,
    Regularize,
    Later,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionTiming {
    pub id: String,
    pub kind: DecisionKind,
    pub date: String,
    pub end_date: Option<String>,
    pub requested_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionUrgency {
    pub priority: DecisionPriority,
    pub label: Option<String>,
    pub urgent: bool,
}

pub fn decision_kind_label(kind: DecisionKind) -> &'static str {
    match kind {
        DecisionKind::Leave => "Demande d’absence",
        DecisionKind::Cancellation => "Annulation",
        DecisionKind::Shortening => "Raccourcissement",
        DecisionKind::Balance => "Correction de solde",
    }
}

pub fn decision_urgency(item: &DecisionTiming, today: &str) -> DecisionUrgency {
    let days = diff_days(today, &item.date).unwrap_or(0);
    if item.kind == DecisionKind::Balance {
        if days < 0 {
            return DecisionUrgency {
                priority: DecisionPriority::Regularize,
                label: Some("Effet passé — à régulariser".to_string()),
                urgent: true,
            };
        }
        if days == 0 {
            return DecisionUrgency {
                priority: DecisionPriority::Current,
                label: Some("Effet aujourd’hui".to_string()),
                urgent: true,
            };
        }
    } else {
        if let Some(end) = &item.end_date
            && end.as_str() < today
        {
            return DecisionUrgency {
                priority: DecisionPriority::Regularize,
                label: Some("Période terminée — à régulariser".to_string()),
                urgent: true,
            };
        }
        if days < 0 {
            return DecisionUrgency {
                priority: DecisionPriority::Current,
                label: Some("En cours — à régulariser".to_string()),
                urgent: true,
            };
        }
        if days == 0 {
            return DecisionUrgency {
                priority: DecisionPriority::Current,
                label: Some("Commence aujourd’hui".to_string()),
                urgent: true,
            };
        }
    }
    if days <= 7 {
        let label = if item.kind == DecisionKind::Balance {
            format!("Effet dans {} j", days)
        } else {
            format!("Dans {} j", days)
        };
        return DecisionUrgency { priority: DecisionPriority::Soon, label: Some(label), urgent: true };
    }
    DecisionUrgency { priority: DecisionPriority::Later, label: None, urgent: false }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrioritizedDecision<T> {
    #[serde(flatten)]
    pub item: T,
    pub urgency: DecisionUrgency,
}

fn priority_order(p: DecisionPriority) -> u8 {
    match p {
        DecisionPriority::Current => 0,
        DecisionPriority::Soon => 1,
        DecisionPriority::Regularize => 2,
        DecisionPriority::Later => 3,
    }
}

pub fn prioritize_decisions<T: Clone + DecisionTimingLike>(items: &[T], today: &str) -> Vec<PrioritizedDecision<T>> {
    let mut out: Vec<PrioritizedDecision<T>> = items
        .iter()
        .map(|item| PrioritizedDecision { item: item.clone(), urgency: decision_urgency(item.as_timing(), today) })
        .collect();
    out.sort_by(|a, b| {
        priority_order(a.urgency.priority)
            .cmp(&priority_order(b.urgency.priority))
            .then_with(|| a.item.as_timing().date.cmp(&b.item.as_timing().date))
            .then_with(|| a.item.as_timing().requested_at.cmp(&b.item.as_timing().requested_at))
            .then_with(|| a.item.as_timing().id.cmp(&b.item.as_timing().id))
    });
    out
}

pub trait DecisionTimingLike {
    fn as_timing(&self) -> &DecisionTiming;
}

impl DecisionTimingLike for DecisionTiming {
    fn as_timing(&self) -> &DecisionTiming {
        self
    }
}

pub fn filter_decisions<T>(items: &[T], kind: Option<DecisionKind>, urgent_only: bool) -> Vec<T>
where
    T: DecisionFilterLike + Clone,
{
    items
        .iter()
        .filter(|item| (kind.is_none_or(|k| item.kind() == k)) && (!urgent_only || item.urgency().urgent))
        .cloned()
        .collect()
}

pub trait DecisionFilterLike {
    fn kind(&self) -> DecisionKind;
    fn urgency(&self) -> &DecisionUrgency;
}

impl<T: DecisionTimingLike> DecisionFilterLike for PrioritizedDecision<T> {
    fn kind(&self) -> DecisionKind {
        self.item.as_timing().kind
    }
    fn urgency(&self) -> &DecisionUrgency {
        &self.urgency
    }
}

// decision-reminders
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ReminderStatus {
    Pending,
    CancellationPending,
    ShortenPending,
}

pub const REMINDER_STATUSES: [ReminderStatus; 3] =
    [ReminderStatus::Pending, ReminderStatus::CancellationPending, ReminderStatus::ShortenPending];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderPolicy {
    pub key: &'static str,
    pub label: &'static str,
    pub event: &'static str,
}

pub fn reminder_policy(status: &str) -> Option<ReminderPolicy> {
    match status {
        "PENDING" => Some(ReminderPolicy { key: "approval", label: "Pré-validation", event: "submitted" }),
        "CANCELLATION_PENDING" => {
            Some(ReminderPolicy { key: "cancellation", label: "Annulation", event: "cancellation_requested" })
        }
        "SHORTEN_PENDING" => {
            Some(ReminderPolicy { key: "shortening", label: "Raccourcissement", event: "shorten_requested" })
        }
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionEvent {
    pub r#type: String,
    pub created_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovedStep {
    pub sequence: i64,
    pub acted_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionWaitingInput {
    pub status: String,
    pub submitted_at: Option<i64>,
    pub sequence: i64,
    pub events: Vec<DecisionEvent>,
    pub approved_steps: Vec<ApprovedStep>,
}

pub fn decision_waiting_since(input: &DecisionWaitingInput) -> Option<i64> {
    let policy = reminder_policy(&input.status)?;
    let requested_at = if input.status == "PENDING" {
        input.submitted_at?
    } else {
        input.events.iter().filter(|e| e.r#type == policy.event).map(|e| e.created_at).max()?
    };
    Some(
        input
            .approved_steps
            .iter()
            .filter(|s| s.sequence < input.sequence)
            .filter_map(|s| s.acted_at)
            .max()
            .unwrap_or(requested_at)
            .max(requested_at),
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum ReminderLevel {
    J2,
    J5,
}

pub fn decision_reminder_type(status: ReminderStatus, level: ReminderLevel, escalation: bool) -> String {
    if escalation && status == ReminderStatus::Pending {
        return "reminder_escalation_j5".to_string();
    }
    let key = match status {
        ReminderStatus::Pending => "approval",
        ReminderStatus::CancellationPending => "cancellation",
        ReminderStatus::ShortenPending => "shortening",
    };
    let lvl = match level {
        ReminderLevel::J2 => "j2",
        ReminderLevel::J5 => "j5",
    };
    if escalation { format!("reminder_{key}_escalation_{lvl}") } else { format!("reminder_{key}_{lvl}") }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedDecisionReminder {
    pub status: ReminderStatus,
    pub escalation: bool,
}

pub fn parse_decision_reminder(r#type: &str) -> Option<ParsedDecisionReminder> {
    for status in REMINDER_STATUSES {
        if r#type == decision_reminder_type(status, ReminderLevel::J5, true) {
            return Some(ParsedDecisionReminder { status, escalation: true });
        }
        if r#type == decision_reminder_type(status, ReminderLevel::J2, false)
            || r#type == decision_reminder_type(status, ReminderLevel::J5, false)
        {
            return Some(ParsedDecisionReminder { status, escalation: false });
        }
    }
    None
}

// departure-order
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DepartureOrderStatus {
    Draft,
    Published,
    Archived,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedDepartureOrderDraft {
    pub team_id: String,
    pub period_start: String,
    pub period_end: String,
    pub criteria: String,
    pub consultation_reference: Option<String>,
    pub client_request_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryPosition {
    pub leave_request_id: String,
    pub position: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestPeriod {
    pub start_date: String,
    pub end_date: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CivilPeriod {
    pub start: String,
    pub end: String,
}

fn text(v: &serde_json::Value) -> String {
    v.as_str().map(str::trim).unwrap_or("").to_string()
}

fn is_uuid_v1_8(v: &str) -> bool {
    let b = v.as_bytes();
    if b.len() != 36 || b[8] != b'-' || b[13] != b'-' || b[18] != b'-' || b[23] != b'-' {
        return false;
    }
    let hex = |c: u8| c.is_ascii_hexdigit();
    let mut ok = true;
    for (i, c) in b.iter().enumerate() {
        if ![8, 13, 18, 23].contains(&i) && !hex(*c) {
            ok = false;
        }
    }
    ok && matches!(b[14], b'1'..=b'8') && matches!(b[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

pub fn validate_departure_order_draft(input: &serde_json::Value) -> Result<NormalizedDepartureOrderDraft, DomainError> {
    let Some(root) = input.as_object() else {
        return Err(DomainError::new("invalid_team", "Choisissez une équipe."));
    };
    let team_id = text(root.get("teamId").unwrap_or(&serde_json::Value::Null));
    if team_id.is_empty() {
        return Err(DomainError::new("invalid_team", "Choisissez une équipe."));
    }
    let period_start = text(root.get("periodStart").unwrap_or(&serde_json::Value::Null));
    let period_end = text(root.get("periodEnd").unwrap_or(&serde_json::Value::Null));
    if !is_valid_iso_date(&period_start) || !is_valid_iso_date(&period_end) || period_end < period_start {
        return Err(DomainError::new(
            "invalid_period",
            "La période doit contenir deux dates civiles valides, début avant ou égal à fin.",
        ));
    }
    if diff_days(&period_start, &period_end).unwrap_or(0) > 366 {
        return Err(DomainError::new("period_too_long", "La période choisie ne peut pas dépasser 366 jours."));
    }
    let criteria = text(root.get("criteria").unwrap_or(&serde_json::Value::Null));
    if criteria.is_empty() {
        return Err(DomainError::new("criteria_required", "Indiquez les critères appliqués."));
    }
    if criteria.encode_utf16().count() > 2000 {
        return Err(DomainError::new("criteria_too_long", "Les critères ne peuvent pas dépasser 2 000 caractères."));
    }
    let raw_reference = text(root.get("consultationReference").unwrap_or(&serde_json::Value::Null));
    if raw_reference.encode_utf16().count() > 300 {
        return Err(DomainError::new("reference_too_long", "La référence ne peut pas dépasser 300 caractères."));
    }
    let client_request_id = text(root.get("clientRequestId").unwrap_or(&serde_json::Value::Null)).to_lowercase();
    if !is_uuid_v1_8(&client_request_id) {
        return Err(DomainError::new("invalid_request_id", "Identifiant de soumission invalide."));
    }
    Ok(NormalizedDepartureOrderDraft {
        team_id,
        period_start,
        period_end,
        criteria,
        consultation_reference: if raw_reference.is_empty() { None } else { Some(raw_reference) },
        client_request_id,
    })
}

pub fn validate_entry_positions(entries: &serde_json::Value) -> Result<Vec<EntryPosition>, DomainError> {
    let Some(arr) = entries.as_array() else {
        return Err(DomainError::new("invalid_entries", "La liste des demandes est invalide."));
    };
    if arr.len() > 500 {
        return Err(DomainError::new("too_many_entries", "Une décision ne peut pas contenir plus de 500 demandes."));
    }
    let mut seen_req = std::collections::HashSet::new();
    let mut seen_pos = std::collections::HashSet::new();
    let mut parsed = Vec::new();
    for raw in arr {
        let Some(item) = raw.as_object() else {
            return Err(DomainError::new(
                "invalid_entries",
                "Chaque ligne doit avoir une demande et une position entière positive.",
            ));
        };
        let leave_request_id = text(item.get("leaveRequestId").unwrap_or(&serde_json::Value::Null));
        let position = item.get("position").and_then(serde_json::Value::as_i64).filter(|p| *p >= 1);
        let Some(position) = position else {
            return Err(DomainError::new(
                "invalid_entries",
                "Chaque ligne doit avoir une demande et une position entière positive.",
            ));
        };
        if leave_request_id.is_empty() {
            return Err(DomainError::new(
                "invalid_entries",
                "Chaque ligne doit avoir une demande et une position entière positive.",
            ));
        }
        if !seen_req.insert(leave_request_id.clone()) {
            return Err(DomainError::new("duplicate_request", "Une même demande ne peut pas être ajoutée deux fois."));
        }
        if !seen_pos.insert(position) {
            return Err(DomainError::new("duplicate_position", "Deux lignes ne peuvent pas avoir la même position."));
        }
        parsed.push(EntryPosition { leave_request_id, position });
    }
    parsed.sort_by_key(|e| e.position);
    Ok(parsed
        .into_iter()
        .enumerate()
        .map(|(i, e)| EntryPosition { leave_request_id: e.leave_request_id, position: (i + 1) as i64 })
        .collect())
}

pub fn validate_informed_on(value: &serde_json::Value, today: &str) -> Result<String, DomainError> {
    let informed_on = text(value);
    if !is_valid_iso_date(&informed_on) || informed_on.as_str() > today {
        return Err(DomainError::new(
            "invalid_informed_on",
            "La date d’information doit être une date civile valide, pas dans le futur.",
        ));
    }
    Ok(informed_on)
}

pub fn request_overlaps_period(request: &RequestPeriod, period: &CivilPeriod) -> bool {
    request.start_date.as_str() <= period.end.as_str() && period.start.as_str() <= request.end_date.as_str()
}

// notifications
pub fn safe_notification_target(value: Option<&str>) -> String {
    match value {
        Some(v)
            if !v.is_empty()
                && v.starts_with('/')
                && !v.starts_with("//")
                && !v.contains('\\')
                && !v.chars().any(|c| matches!(c, '\r' | '\n' | '\0')) =>
        {
            v.to_string()
        }
        _ => "/notifications".to_string(),
    }
}

// email-outbox
pub const EMAIL_TTL_MS: i64 = 24 * 60 * 60 * 1000;
pub const EMAIL_LEASE_MS: i64 = 5 * 60 * 1000;
pub const EMAIL_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
pub const EMAIL_MAX_ATTEMPTS: u32 = 6;
pub const EMAIL_BATCH_SIZE: usize = 25;

pub fn email_retry_delay_ms(attempts: i64) -> i64 {
    let exp = attempts.saturating_sub(1).clamp(0, 20);
    std::cmp::min(3_600_000, 60_000i64.saturating_mul(1i64 << exp))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum ApprovalReminderLevel {
    J2,
    J5,
}

pub fn approval_reminder_level(age_in_civil_days: i64) -> Option<ApprovalReminderLevel> {
    if age_in_civil_days >= 5 {
        Some(ApprovalReminderLevel::J5)
    } else if age_in_civil_days >= 2 {
        Some(ApprovalReminderLevel::J2)
    } else {
        None
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EmailPreference {
    NotifyApprovals,
    NotifyDecisions,
    NotifyReminders,
}

pub fn email_preference(event_type: &str) -> EmailPreference {
    if event_type == "approval_requested" {
        EmailPreference::NotifyApprovals
    } else if event_type.starts_with("reminder_") {
        EmailPreference::NotifyReminders
    } else {
        EmailPreference::NotifyDecisions
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dec(id: &str, date: &str, end: &str, kind: DecisionKind, req: &str) -> DecisionTiming {
        DecisionTiming {
            id: id.to_string(),
            kind,
            date: date.to_string(),
            end_date: if kind == DecisionKind::Balance { None } else { Some(end.to_string()) },
            requested_at: req.to_string(),
        }
    }

    #[test]
    fn urgency_thresholds() {
        let today = "2026-09-07";
        assert_eq!(
            decision_urgency(&dec("p", "2026-09-01", "2026-09-06", DecisionKind::Leave, "2026-09-01T10:00:00Z"), today)
                .priority,
            DecisionPriority::Regularize
        );
        assert_eq!(
            decision_urgency(&dec("o", "2026-09-01", today, DecisionKind::Leave, "2026-09-01T10:00:00Z"), today)
                .priority,
            DecisionPriority::Current
        );
        assert_eq!(
            decision_urgency(&dec("s", "2026-09-14", "2026-09-14", DecisionKind::Leave, "2026-09-01T10:00:00Z"), today)
                .priority,
            DecisionPriority::Soon
        );
        assert_eq!(
            decision_urgency(&dec("e", "2026-09-15", "2026-09-15", DecisionKind::Leave, "2026-09-01T10:00:00Z"), today)
                .priority,
            DecisionPriority::Later
        );
        assert_eq!(
            decision_urgency(
                &dec("b", "2026-09-06", "2026-09-06", DecisionKind::Balance, "2026-09-01T10:00:00Z"),
                today
            )
            .priority,
            DecisionPriority::Regularize
        );
    }

    #[test]
    fn prioritize_and_filter() {
        let items = vec![
            dec("later", "2026-10-01", "2026-10-01", DecisionKind::Leave, "2026-09-01T10:00:00Z"),
            dec("past", "2026-09-01", "2026-09-01", DecisionKind::Leave, "2026-09-01T10:00:00Z"),
            dec("soon", "2026-09-08", "2026-09-08", DecisionKind::Leave, "2026-09-01T10:00:00Z"),
            dec("current", "2026-09-07", "2026-09-07", DecisionKind::Leave, "2026-09-01T10:00:00Z"),
        ];
        let sorted = prioritize_decisions(&items, "2026-09-07");
        let ids: Vec<_> = sorted.iter().map(|x| x.item.id.as_str()).collect();
        assert_eq!(ids, ["current", "soon", "past", "later"]);
        assert_eq!(filter_decisions(&sorted, Some(DecisionKind::Balance), true).len(), 0);
        assert_eq!(filter_decisions(&sorted, None, false).len(), 4);
    }

    #[test]
    fn reminders() {
        let input = DecisionWaitingInput {
            status: "PENDING".into(),
            submitted_at: Some(1),
            sequence: 3,
            events: vec![],
            approved_steps: vec![
                ApprovedStep { sequence: 1, acted_at: Some(2) },
                ApprovedStep { sequence: 2, acted_at: Some(3) },
            ],
        };
        assert_eq!(decision_waiting_since(&input), Some(3));
        let mut c = input.clone();
        c.status = "CANCELLATION_PENDING".into();
        c.events = vec![
            DecisionEvent { r#type: "cancellation_requested".into(), created_at: 4 },
            DecisionEvent { r#type: "cancellation_requested".into(), created_at: 8 },
        ];
        assert_eq!(decision_waiting_since(&c), Some(8));
        assert_eq!(
            parse_decision_reminder(&decision_reminder_type(ReminderStatus::Pending, ReminderLevel::J5, true)),
            Some(ParsedDecisionReminder { status: ReminderStatus::Pending, escalation: true })
        );
        assert_eq!(parse_decision_reminder("reminder_unrecognized"), None);
    }

    #[test]
    fn departure_order() {
        let good = serde_json::json!({"teamId":"team","periodStart":"2026-01-01","periodEnd":"2026-01-02","criteria":"Test","clientRequestId":"11111111-1111-4111-8111-111111111111"});
        let d = validate_departure_order_draft(&good).unwrap();
        assert_eq!(d.consultation_reference, None);
        assert!(validate_departure_order_draft(&serde_json::json!({"teamId":"","periodStart":"2026-01-01","periodEnd":"2026-01-02","criteria":"Test","clientRequestId":"11111111-1111-4111-8111-111111111111"})).is_err());
        assert_eq!(
            validate_entry_positions(
                &serde_json::json!([{"leaveRequestId":"a","position":5},{"leaveRequestId":"b","position":2}])
            )
            .unwrap(),
            vec![
                EntryPosition { leave_request_id: "b".into(), position: 1 },
                EntryPosition { leave_request_id: "a".into(), position: 2 }
            ]
        );
        assert_eq!(
            validate_informed_on(&serde_json::json!("2026-01-02"), "2026-01-01").unwrap_err().code,
            "invalid_informed_on"
        );
        assert!(request_overlaps_period(
            &RequestPeriod { start_date: "2026-01-01".into(), end_date: "2026-01-05".into() },
            &CivilPeriod { start: "2026-01-05".into(), end: "2026-01-10".into() }
        ));
    }

    #[test]
    fn notifications_and_email() {
        assert_eq!(safe_notification_target(Some("/calendrier?vue=semaine#jour")), "/calendrier?vue=semaine#jour");
        assert_eq!(safe_notification_target(Some("//evil.example")), "/notifications");
        assert_eq!(safe_notification_target(None), "/notifications");
        assert_eq!(
            [1, 2, 3, 4, 5, 6, 20].iter().map(|&a| email_retry_delay_ms(a)).collect::<Vec<_>>(),
            [60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000]
        );
        assert_eq!(approval_reminder_level(5), Some(ApprovalReminderLevel::J5));
        assert_eq!(approval_reminder_level(1), None);
        assert_eq!(email_preference("reminder_leave_j1"), EmailPreference::NotifyReminders);
        assert_eq!(email_preference("approval_requested"), EmailPreference::NotifyApprovals);
    }
}

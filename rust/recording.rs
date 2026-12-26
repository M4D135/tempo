use crate::DomainError;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordableLeaveType {
    pub code: String,
    pub requires_balance: bool,
}

pub fn is_observed_leave_type(type_: &RecordableLeaveType) -> bool {
    (type_.code == "MAL" || type_.code == "FORM") && !type_.requires_balance
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingRights {
    pub can_record: bool,
    pub can_record_debiting: bool,
    pub whole_organization: bool,
}

pub fn recording_rights(permissions: Option<&HashSet<String>>) -> RecordingRights {
    let has = |permission: &str| permissions.is_some_and(|set| set.contains(permission));
    let can_record = has("request.record.team");
    RecordingRights {
        can_record,
        can_record_debiting: can_record && (has("request.approve.team") || has("request.approve.any")),
        whole_organization: can_record && has("request.approve.any"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaveTypeBalance {
    pub requires_balance: bool,
}

pub fn can_record_leave_type(rights: &RecordingRights, type_: &LeaveTypeBalance) -> bool {
    rights.can_record && (!type_.requires_balance || rights.can_record_debiting)
}

pub const APPROVAL_RIGHT_REQUIRED_MESSAGE: &str = "Un congé qui débite un solde (congés payés, RTT…) ne peut être enregistré directement que par une personne habilitée à pré-valider les demandes de ce collaborateur. Proposez-lui de poser sa demande depuis « Poser un congé », ou adressez-vous à son responsable.";

pub fn of_person(name: &str) -> String {
    let trimmed = name.trim();
    let initial =
        trimmed.nfd().find(|c| !('\u{0300}'..='\u{036f}').contains(c)).unwrap_or_default().to_ascii_lowercase();
    if initial != '\0' && "aeiouyh".contains(initial) { format!("d’{trimmed}") } else { format!("de {trimmed}") }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeShortfall {
    pub required: i64,
    pub given: i64,
}

pub fn notice_shortfall(
    today: NaiveDate,
    start_date: NaiveDate,
    minimum_notice_days: Option<i64>,
) -> Option<NoticeShortfall> {
    let minimum = minimum_notice_days?;
    if minimum <= 0 {
        return None;
    }
    let given = (start_date - today).num_days();
    (given < minimum).then_some(NoticeShortfall { required: minimum, given })
}

pub fn recording_notice_warning(shortfall: &NoticeShortfall) -> String {
    let given = if shortfall.given < 0 {
        "la date est déjà passée".to_string()
    } else if shortfall.given == 0 {
        "elle commence aujourd’hui".to_string()
    } else {
        format!("elle commence dans {} jour{}", shortfall.given, if shortfall.given > 1 { "s" } else { "" })
    };
    format!(
        "Saisie tardive : ce type demande normalement {} jours de prévenance et {}. L’enregistrement par un responsable reste possible et il est tracé dans le journal d’audit.",
        shortfall.required, given
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExtraApprovalOutcome {
    None,
    Bypassed,
    Refused,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtraApprovalInput {
    pub threshold_days: Option<f64>,
    pub block_days: f64,
    pub can_approve_any: bool,
}

pub fn extra_approval_outcome(input: &ExtraApprovalInput) -> ExtraApprovalOutcome {
    let Some(threshold) = input.threshold_days else { return ExtraApprovalOutcome::None };
    if threshold <= 0. || input.block_days <= threshold {
        return ExtraApprovalOutcome::None;
    }
    if input.can_approve_any { ExtraApprovalOutcome::Bypassed } else { ExtraApprovalOutcome::Refused }
}

pub fn format_days_fr(quantity: f64) -> String {
    format!("{} jour{}", quantity.to_string().replace('.', ","), if quantity >= 2.0 { "s" } else { "" })
}

pub fn extra_approval_refusal(threshold_days: f64, subject_name: &str) -> String {
    format!(
        "Au-delà de {} consécutifs, la politique de ce type prévoit une pré-validation supplémentaire. Seule une personne habilitée à pré-valider toutes les demandes (administration) peut enregistrer directement cette absence : proposez à {subject_name} de poser sa demande depuis « Poser un congé », ou demandez à l’administration de l’enregistrer.",
        format_days_fr(threshold_days)
    )
}

pub fn consecutive_limit_message(maximum: f64, requested: f64, block: f64) -> String {
    let base = format!("La durée dépasse le maximum autorisé de {} consécutifs.", format_days_fr(maximum));
    if block > requested {
        format!(
            "{base} Avec les absences accolées déjà posées, le bloc atteint {} : réduisez cette demande ou laissez un jour travaillé entre les deux.",
            format_days_fr(block)
        )
    } else {
        base
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingPolicyFacts {
    pub observed: bool,
    pub today: NaiveDate,
    pub start_date: NaiveDate,
    pub charged_days: f64,
    pub block_days: f64,
    pub minimum_notice_days: Option<i64>,
    pub maximum_consecutive_days: Option<f64>,
    pub extra_approval_threshold_days: Option<f64>,
    pub coverage_block_messages: Vec<String>,
    pub can_approve_any: bool,
    pub subject_name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordingBlockerCode {
    TooLong,
    ExtraApprovalRequired,
    CoverageBlocked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingBlocker {
    pub code: RecordingBlockerCode,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingPolicyAssessment {
    pub warnings: Vec<String>,
    pub blockers: Vec<RecordingBlocker>,
    pub notice_waived: Option<NoticeShortfall>,
    pub extra_approval: ExtraApprovalOutcome,
}

pub fn assess_recording_policy(facts: &RecordingPolicyFacts) -> RecordingPolicyAssessment {
    if facts.observed {
        return RecordingPolicyAssessment {
            warnings: Vec::new(),
            blockers: Vec::new(),
            notice_waived: None,
            extra_approval: ExtraApprovalOutcome::None,
        };
    }
    let mut warnings = Vec::new();
    let mut blockers = Vec::new();
    let notice_waived = notice_shortfall(facts.today, facts.start_date, facts.minimum_notice_days);
    if let Some(shortfall) = &notice_waived {
        warnings.push(recording_notice_warning(shortfall));
    }
    if let Some(maximum) = facts.maximum_consecutive_days
        && maximum != 0.
        && facts.block_days > maximum
    {
        blockers.push(RecordingBlocker {
            code: RecordingBlockerCode::TooLong,
            message: consecutive_limit_message(maximum, facts.charged_days, facts.block_days),
        });
    }
    let extra_approval = extra_approval_outcome(&ExtraApprovalInput {
        threshold_days: facts.extra_approval_threshold_days,
        block_days: facts.block_days,
        can_approve_any: facts.can_approve_any,
    });
    match extra_approval {
        ExtraApprovalOutcome::Refused => blockers.push(RecordingBlocker {
            code: RecordingBlockerCode::ExtraApprovalRequired,
            message: extra_approval_refusal(facts.extra_approval_threshold_days.unwrap_or(0.), &facts.subject_name),
        }),
        ExtraApprovalOutcome::Bypassed => warnings.push(format!("Au-delà de {} consécutifs, cette politique prévoit une pré-validation supplémentaire : votre droit de pré-valider toutes les demandes permet de l’enregistrer directement, et c’est tracé dans le journal d’audit.", format_days_fr(facts.extra_approval_threshold_days.unwrap_or(0.)))),
        ExtraApprovalOutcome::None => {}
    }
    if !facts.coverage_block_messages.is_empty() {
        blockers.push(RecordingBlocker {
            code: RecordingBlockerCode::CoverageBlocked,
            message: facts.coverage_block_messages.join(" "),
        });
    }
    RecordingPolicyAssessment { warnings, blockers, notice_waived, extra_approval }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingInput {
    pub target_user_id: String,
    pub leave_type_id: String,
    pub start_date: String,
    pub end_date: String,
    pub start_part: String,
    pub end_part: String,
}

pub fn recording_input_key(input: &RecordingInput) -> String {
    [
        input.target_user_id.as_str(),
        input.leave_type_id.as_str(),
        input.start_date.as_str(),
        input.end_date.as_str(),
        input.start_part.as_str(),
        input.end_part.as_str(),
    ]
    .join("|")
}

pub const CANCELLATION_REASON_MAX: usize = 2000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CancellationReasonResult {
    Ok { reason: String },
    Err { message: String },
}

impl CancellationReasonResult {
    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Ok { .. })
    }
}

pub fn normalize_cancellation_reason(raw: Option<&str>) -> CancellationReasonResult {
    let reason = raw.unwrap_or("").trim().to_string();
    if reason.is_empty() {
        return CancellationReasonResult::Err {
            message: "Indiquez le motif de l’annulation : il est transmis à la personne concernée.".to_string(),
        };
    }
    if reason.encode_utf16().count() > CANCELLATION_REASON_MAX {
        return CancellationReasonResult::Err { message: "Le motif est limité à 2 000 caractères.".to_string() };
    }
    CancellationReasonResult::Ok { reason }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectLeaveAudienceInput {
    pub requester_id: String,
    pub active_manager_id: Option<String>,
    pub team_manager_ids: Vec<String>,
    pub administrator_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectLeaveAudience {
    pub user_ids: Vec<String>,
    pub administrators_informed: bool,
}

pub fn direct_leave_audience(input: &DirectLeaveAudienceInput) -> DirectLeaveAudience {
    let mut recipients: Vec<String> = Vec::new();
    let add = |id: &str, recipients: &mut Vec<String>| {
        if !recipients.iter().any(|existing| existing == id) {
            recipients.push(id.to_string());
        }
    };
    let manager = input.active_manager_id.as_ref().filter(|id| !id.is_empty() && *id != &input.requester_id);
    if let Some(manager) = manager {
        add(manager, &mut recipients);
    }
    for id in &input.team_manager_ids {
        if id != &input.requester_id {
            add(id, &mut recipients);
        }
    }
    let administrators_informed = manager.is_none();
    if administrators_informed {
        for id in &input.administrator_ids {
            if id != &input.requester_id {
                add(id, &mut recipients);
            }
        }
    }
    DirectLeaveAudience { user_ids: recipients, administrators_informed }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShiftHandoverContent {
    pub title: String,
    pub instructions: String,
    pub incidents: String,
    pub follow_up: String,
}

pub fn parse_shift_handover_content(input: &serde_json::Value) -> Result<ShiftHandoverContent, DomainError> {
    let Some(value) = input.as_object() else {
        return Err(DomainError::new("handover_invalid", "Renseignez la relève."));
    };
    let text = |key: &str, limit: usize, required: bool| -> Result<String, DomainError> {
        let Some(raw) = value.get(key).and_then(serde_json::Value::as_str) else {
            return Err(DomainError::new("handover_invalid", "Le contenu de la relève est invalide."));
        };
        let result = raw.trim().to_string();
        if result.encode_utf16().count() > limit || (required && result.is_empty()) {
            return Err(DomainError::new(
                "handover_invalid",
                if key == "title" {
                    "Indiquez un titre de 1 à 160 caractères."
                } else {
                    "Chaque rubrique accepte au maximum 8 000 caractères."
                },
            ));
        }
        Ok(result)
    };
    let content = ShiftHandoverContent {
        title: text("title", 160, true)?,
        instructions: text("instructions", 8000, false)?,
        incidents: text("incidents", 8000, false)?,
        follow_up: text("followUp", 8000, false)?,
    };
    if content.instructions.is_empty() && content.incidents.is_empty() && content.follow_up.is_empty() {
        return Err(DomainError::new(
            "handover_invalid",
            "Renseignez au moins une consigne, un incident ou une action à reprendre.",
        ));
    }
    Ok(content)
}

pub fn validate_handover_date(date: &str) -> Result<NaiveDate, DomainError> {
    date.parse::<NaiveDate>()
        .ok()
        .filter(|d| d.to_string() == date && date.len() == 10)
        .ok_or_else(|| DomainError::new("handover_date_invalid", "Choisissez une journée de relève valide."))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoverPeriod {
    pub start_date: Option<String>,
    pub end_date: Option<String>,
}

pub fn handover_date_allowed(date: &str, periods: Option<&[HandoverPeriod]>) -> bool {
    periods.is_none_or(|periods| {
        periods.iter().any(|period| {
            period.start_date.as_deref().is_none_or(|start| start <= date)
                && period.end_date.as_deref().is_none_or(|end| end >= date)
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn date(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }
    fn perms(items: &[&str]) -> HashSet<String> {
        items.iter().map(|s| s.to_string()).collect()
    }
    fn facts() -> RecordingPolicyFacts {
        RecordingPolicyFacts {
            observed: false,
            today: date("2026-10-22"),
            start_date: date("2026-10-25"),
            charged_days: 2.0,
            block_days: 2.0,
            minimum_notice_days: None,
            maximum_consecutive_days: None,
            extra_approval_threshold_days: None,
            coverage_block_messages: Vec::new(),
            can_approve_any: false,
            subject_name: "Marie".to_string(),
        }
    }

    #[test]
    fn half_day_policy_thresholds() {
        let mut f = facts();
        f.maximum_consecutive_days = Some(1.5);
        f.extra_approval_threshold_days = Some(1.5);
        f.block_days = 1.5;
        assert!(assess_recording_policy(&f).blockers.is_empty());
        f.block_days = 2.;
        let result = assess_recording_policy(&f);
        assert_eq!(result.blockers.len(), 2);
        assert!(result.blockers.iter().all(|b| b.message.contains("1,5")));
    }
    #[test]
    fn observed_types() {
        assert!(is_observed_leave_type(&RecordableLeaveType { code: "MAL".into(), requires_balance: false }));
        assert!(is_observed_leave_type(&RecordableLeaveType { code: "FORM".into(), requires_balance: false }));
        assert!(!is_observed_leave_type(&RecordableLeaveType { code: "MAL".into(), requires_balance: true }));
        assert!(!is_observed_leave_type(&RecordableLeaveType { code: "CP".into(), requires_balance: false }));
    }

    #[test]
    fn recording_rights_matrix() {
        assert_eq!(
            recording_rights(None),
            RecordingRights { can_record: false, can_record_debiting: false, whole_organization: false }
        );
        let record = recording_rights(Some(&perms(&["request.record.team"])));
        assert!(record.can_record && !record.can_record_debiting && !record.whole_organization);
        let approver = recording_rights(Some(&perms(&["request.record.team", "request.approve.team"])));
        assert!(approver.can_record_debiting && !approver.whole_organization);
        let admin = recording_rights(Some(&perms(&["request.record.team", "request.approve.any"])));
        assert!(admin.can_record_debiting && admin.whole_organization);
    }

    #[test]
    fn record_leave_type_balance_gate() {
        let record = recording_rights(Some(&perms(&["request.record.team"])));
        assert!(!can_record_leave_type(&record, &LeaveTypeBalance { requires_balance: true }));
        assert!(can_record_leave_type(&record, &LeaveTypeBalance { requires_balance: false }));
        assert!(APPROVAL_RIGHT_REQUIRED_MESSAGE.contains("pré-valider"));
    }

    #[test]
    fn of_person_elision() {
        assert_eq!(of_person("Hugo"), "d’Hugo");
        assert_eq!(of_person("Élodie"), "d’Élodie");
        assert_eq!(of_person("Yves"), "d’Yves");
        assert_eq!(of_person(" Ana "), "d’Ana");
        assert_eq!(of_person("Marie"), "de Marie");
        assert_eq!(of_person("Sophie"), "de Sophie");
    }

    #[test]
    fn notice_shortfall_and_warning() {
        assert_eq!(notice_shortfall(date("2026-10-22"), date("2026-10-25"), None), None);
        assert_eq!(notice_shortfall(date("2026-10-22"), date("2026-10-25"), Some(0)), None);
        assert_eq!(
            notice_shortfall(date("2026-10-22"), date("2026-10-25"), Some(5)),
            Some(NoticeShortfall { required: 5, given: 3 })
        );
        assert_eq!(notice_shortfall(date("2026-10-22"), date("2026-10-30"), Some(5)), None);
        assert!(recording_notice_warning(&NoticeShortfall { required: 5, given: -1 }).contains("déjà passée"));
        assert!(recording_notice_warning(&NoticeShortfall { required: 5, given: 0 }).contains("commence aujourd’hui"));
        assert!(recording_notice_warning(&NoticeShortfall { required: 5, given: 1 }).contains("dans 1 jour"));
        assert!(recording_notice_warning(&NoticeShortfall { required: 5, given: 3 }).contains("dans 3 jours"));
    }

    #[test]
    fn extra_approval_outcomes() {
        assert_eq!(
            extra_approval_outcome(&ExtraApprovalInput {
                threshold_days: None,
                block_days: 5.0,
                can_approve_any: false
            }),
            ExtraApprovalOutcome::None
        );
        assert_eq!(
            extra_approval_outcome(&ExtraApprovalInput {
                threshold_days: Some(3.),
                block_days: 3.0,
                can_approve_any: false
            }),
            ExtraApprovalOutcome::None
        );
        assert_eq!(
            extra_approval_outcome(&ExtraApprovalInput {
                threshold_days: Some(1.),
                block_days: 2.0,
                can_approve_any: false
            }),
            ExtraApprovalOutcome::Refused
        );
        assert_eq!(
            extra_approval_outcome(&ExtraApprovalInput {
                threshold_days: Some(1.),
                block_days: 2.0,
                can_approve_any: true
            }),
            ExtraApprovalOutcome::Bypassed
        );
        assert!(extra_approval_refusal(2., "Marie").contains("proposez à Marie"));
    }

    #[test]
    fn consecutive_limit_messages() {
        assert!(consecutive_limit_message(5.0, 4.5, 5.5).contains("5,5 jours"));
        assert!(consecutive_limit_message(5.0, 6.0, 6.0).contains("maximum autorisé"));
        assert!(!consecutive_limit_message(5.0, 6.0, 6.0).contains("absences accolées"));
        assert!(consecutive_limit_message(5.0, 4.0, 6.0).contains("absences accolées déjà posées"));
    }

    #[test]
    fn assess_policy_cases() {
        let observed = RecordingPolicyAssessment {
            warnings: Vec::new(),
            blockers: Vec::new(),
            notice_waived: None,
            extra_approval: ExtraApprovalOutcome::None,
        };
        let mut f = facts();
        f.observed = true;
        f.maximum_consecutive_days = Some(1.);
        f.coverage_block_messages = vec!["bloque".into()];
        assert_eq!(assess_recording_policy(&f), observed);
        let mut f = facts();
        f.minimum_notice_days = Some(5);
        let r = assess_recording_policy(&f);
        assert_eq!(r.warnings.len(), 1);
        assert!(r.blockers.is_empty());
        assert_eq!(r.notice_waived, Some(NoticeShortfall { required: 5, given: 3 }));
        let mut f = facts();
        f.maximum_consecutive_days = Some(1.);
        f.coverage_block_messages = vec!["il manque du monde".into()];
        let r = assess_recording_policy(&f);
        assert_eq!(
            r.blockers.iter().map(|b| b.code).collect::<Vec<_>>(),
            vec![RecordingBlockerCode::TooLong, RecordingBlockerCode::CoverageBlocked]
        );
        assert_eq!(r.blockers[1].message, "il manque du monde");
        let mut f = facts();
        f.extra_approval_threshold_days = Some(1.);
        let r = assess_recording_policy(&f);
        assert_eq!(r.extra_approval, ExtraApprovalOutcome::Refused);
        assert_eq!(r.blockers[0].code, RecordingBlockerCode::ExtraApprovalRequired);
        f.can_approve_any = true;
        let r = assess_recording_policy(&f);
        assert_eq!(r.extra_approval, ExtraApprovalOutcome::Bypassed);
        assert!(r.blockers.is_empty());
        assert!(r.warnings.join(" ").contains("pré-validation supplémentaire"));
    }

    #[test]
    fn recording_key_and_cancellation() {
        assert_eq!(
            recording_input_key(&RecordingInput {
                target_user_id: "u1".into(),
                leave_type_id: "t1".into(),
                start_date: "2026-10-25".into(),
                end_date: "2026-10-26".into(),
                start_part: "FULL".into(),
                end_part: "MORNING".into()
            }),
            "u1|t1|2026-10-25|2026-10-26|FULL|MORNING"
        );
        assert!(!normalize_cancellation_reason(Some("   ")).is_ok());
        assert!(!normalize_cancellation_reason(None).is_ok());
        assert_eq!(
            normalize_cancellation_reason(Some("  Mauvaise saisie  ")),
            CancellationReasonResult::Ok { reason: "Mauvaise saisie".into() }
        );
        assert!(
            matches!(normalize_cancellation_reason(Some(&"x".repeat(2001))), CancellationReasonResult::Err { message } if message.contains("2 000"))
        );
    }

    #[test]
    fn direct_audience() {
        assert_eq!(
            direct_leave_audience(&DirectLeaveAudienceInput {
                requester_id: "me".into(),
                active_manager_id: Some("n1".into()),
                team_manager_ids: vec!["tm1".into(), "tm2".into()],
                administrator_ids: vec!["adm".into()]
            }),
            DirectLeaveAudience {
                user_ids: vec!["n1".into(), "tm1".into(), "tm2".into()],
                administrators_informed: false
            }
        );
        assert_eq!(
            direct_leave_audience(&DirectLeaveAudienceInput {
                requester_id: "me".into(),
                active_manager_id: None,
                team_manager_ids: vec!["me".into()],
                administrator_ids: vec!["adm".into(), "me".into()]
            }),
            DirectLeaveAudience { user_ids: vec!["adm".into()], administrators_informed: true }
        );
        assert_eq!(
            direct_leave_audience(&DirectLeaveAudienceInput {
                requester_id: "me".into(),
                active_manager_id: Some("me".into()),
                team_manager_ids: Vec::new(),
                administrator_ids: vec!["adm".into()]
            }),
            DirectLeaveAudience { user_ids: vec!["adm".into()], administrators_informed: true }
        );
    }

    #[test]
    fn handover_parsing() {
        assert!(
            parse_shift_handover_content(
                &serde_json::json!({"title":"Service","instructions":"","incidents":"","followUp":""})
            )
            .is_err()
        );
        assert_eq!(parse_shift_handover_content(&serde_json::json!({"title":"  Nuit  ","instructions":"  Surveiller la température. ","incidents":"","followUp":""})).unwrap(), ShiftHandoverContent { title: "Nuit".into(), instructions: "Surveiller la température.".into(), incidents: String::new(), follow_up: String::new() });
        assert!(
            parse_shift_handover_content(
                &serde_json::json!({"title":"Nuit","instructions":"a".repeat(8001),"incidents":"","followUp":""})
            )
            .is_err()
        );
        assert!(parse_shift_handover_content(&serde_json::json!("x")).is_err());
    }

    #[test]
    fn handover_dates() {
        assert!(validate_handover_date("2026-02-30").is_err());
        assert!(validate_handover_date("2026-09-12").is_ok());
        let periods =
            vec![HandoverPeriod { start_date: Some("2026-09-01".into()), end_date: Some("2026-09-12".into()) }];
        assert!(handover_date_allowed("2026-09-12", Some(&periods)));
        assert!(!handover_date_allowed("2026-09-13", Some(&periods)));
        assert!(!handover_date_allowed("2026-09-13", Some(&[])));
        assert!(handover_date_allowed("2026-09-13", None));
    }
}

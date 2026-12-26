use crate::DomainError;
use crate::attendance::is_attendance_kind;
use crate::ledger::{self, Entry, Kind, Summary};
use chrono::DateTime;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const PERSONAL_EXPORT_FORMAT: &str = "tempo.personal-export.v1";
pub const PERSONAL_EXPORT_TEMPORARY_CONTRACT_NOTE: &str = "Contrat temporaire (champ « temporaryContract » de la rubrique person) : true lorsque l’administration de votre organisation a indiqué un contrat temporaire dans votre compte, false sinon. Ce statut sert uniquement à afficher un repère discret dans le calendrier, visible par les responsables et l’administration ; il ne modifie ni vos droits à congés ni vos soldes.";
pub const PERSONAL_EXPORT_TRANSFER_NOTE: &str = "Une demande transférée à votre nom lors du départ d’une autre personne figure sans les textes rédigés par elle ou pour elle (motif privé, commentaire, consignes de relais, avis).";
pub const PERSONAL_EXPORT_NOTES: [&str; 7] = [
    "Ce fichier contient vos demandes d’absence, vos soldes et leurs écritures, vos demandes de correction de solde, vos dossiers de droits (report maladie, fractionnement), vos pointages, leurs corrections, vos journées validées et votre place dans les ordres des départs consignés.",
    "Les dates civiles sont au format AAAA-MM-JJ. Les instants sont en temps universel (UTC, ISO 8601) ; le fuseau d’origine accompagne chaque pointage.",
    "Les quantités sont exprimées dans l’unité du type d’absence (DAYS : jours, HOURS : heures).",
    "Les soldes sont indicatifs : la décision définitive reste enregistrée dans l’outil officiel RH.",
    PERSONAL_EXPORT_TEMPORARY_CONTRACT_NOTE,
    "Les autres personnes n’y figurent que par leur nom, lorsqu’il explique une décision (valideur, relais, auteur ou examinateur d’une correction).",
    "Les autres données vous concernant (planning, échanges de service, délégations, abonnements au calendrier, rattachements aux équipes, messagerie, notifications…) ne figurent pas dans ce fichier. Pour en obtenir une copie, adressez-vous à l’administration de votre organisation.",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPersonName {
    pub first_name: String,
    pub last_name: Option<String>,
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportLeaveType {
    pub code: String,
    pub label: String,
    pub unit: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportLeaveTypeId {
    pub id: String,
    pub code: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportApprovalStep {
    pub sequence: i64,
    pub status: String,
    pub approver: Option<ExportPersonName>,
    pub delegated: bool,
    pub comment: Option<String>,
    pub acted_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequestEvent {
    pub r#type: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportLeaveRequest {
    pub id: String,
    pub leave_type: ExportLeaveType,
    pub start_date: String,
    pub end_date: String,
    pub start_part: String,
    pub end_part: String,
    pub charged_quantity: f64,
    pub status: String,
    pub public_comment: Option<String>,
    pub private_reason: Option<String>,
    pub handover_note: Option<String>,
    pub backup: Option<ExportPersonName>,
    pub submitted_at: Option<i64>,
    pub decided_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub approval_steps: Vec<ExportApprovalStep>,
    pub events: Vec<ExportRequestEvent>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub transferred_on_offboarding: bool,
}
fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportTransaction {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: Kind,
    pub quantity: f64,
    pub effective_date: String,
    pub reason: Option<String>,
    pub request_id: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportBalanceAccount {
    pub leave_type: ExportLeaveType,
    pub period_start: String,
    pub period_end: String,
    pub locked: bool,
    pub frozen: bool,
    pub transactions: Vec<ExportTransaction>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportAdjustmentRequest {
    pub id: String,
    pub leave_type: ExportLeaveType,
    pub effective_date: String,
    pub quantity: f64,
    pub reason: String,
    pub status: String,
    pub decided_by: Option<ExportPersonName>,
    pub decision_comment: Option<String>,
    pub decided_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPunch {
    pub team: Option<String>,
    pub kind: String,
    pub occurred_at: i64,
    pub recorded_at: i64,
    pub work_date: String,
    pub time_zone: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCorrection {
    pub id: String,
    pub team: Option<String>,
    pub work_date: String,
    pub time_zone: String,
    pub proposed_punches: serde_json::Value,
    pub reason: String,
    pub status: String,
    pub requested_by_self: bool,
    pub requested_by: Option<ExportPersonName>,
    pub reviewed_by: Option<ExportPersonName>,
    pub review_comment: Option<String>,
    pub reviewed_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportDayApproval {
    pub team: Option<String>,
    pub work_date: String,
    pub approved_milliseconds: i64,
    pub approved_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportEntitlementCase {
    pub leave_type: ExportLeaveType,
    pub kind: String,
    pub source_period_start: String,
    pub quantity: f64,
    pub basis: String,
    pub status: String,
    pub return_date: Option<String>,
    pub information_date: Option<String>,
    pub deadline_date: Option<String>,
    pub decided_at: Option<i64>,
    pub decision_comment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportDepartureOrder {
    pub team: Option<String>,
    pub period_start: String,
    pub period_end: String,
    pub status: String,
    pub position: i64,
    pub informed_on: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPerson {
    pub id: String,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
    pub display_name: Option<String>,
    pub role: String,
    pub status: String,
    pub locale: String,
    pub timezone: String,
    pub birth_date: Option<String>,
    pub birthday_visible: bool,
    pub temporary_contract: bool,
    pub created_at: i64,
    pub organization: String,
    pub primary_team: Option<String>,
    pub manager: Option<ExportPersonName>,
    pub site: Option<String>,
    pub work_schedule: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalExportInput {
    pub generated_at: i64,
    pub person: ExportPerson,
    pub leave_requests: Vec<ExportLeaveRequest>,
    pub balance_accounts: Vec<ExportBalanceAccount>,
    pub balance_adjustment_requests: Vec<ExportAdjustmentRequest>,
    pub attendance_punches: Vec<ExportPunch>,
    pub attendance_corrections: Vec<ExportCorrection>,
    pub attendance_day_approvals: Vec<ExportDayApproval>,
    pub leave_entitlement_cases: Vec<ExportEntitlementCase>,
    pub departure_orders: Vec<ExportDepartureOrder>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalExportCounts {
    pub leave_requests: usize,
    pub balance_accounts: usize,
    pub balance_transactions: usize,
    pub balance_adjustment_requests: usize,
    pub attendance_punches: usize,
    pub attendance_corrections: usize,
    pub attendance_day_approvals: usize,
    pub departure_orders: usize,
    pub leave_entitlement_cases: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportLeaveRequestOut {
    pub id: String,
    pub leave_type: ExportLeaveType,
    pub start_date: String,
    pub end_date: String,
    pub start_part: String,
    pub end_part: String,
    pub charged_quantity: f64,
    pub status: String,
    pub transferred_on_offboarding: bool,
    pub public_comment: Option<String>,
    pub private_reason: Option<String>,
    pub handover_note: Option<String>,
    pub backup: Option<String>,
    pub submitted_at: Option<String>,
    pub decided_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub approval_steps: Vec<ExportApprovalStepOut>,
    pub events: Vec<ExportEventOut>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportApprovalStepOut {
    pub sequence: i64,
    pub status: String,
    pub approver: Option<String>,
    pub delegated: bool,
    pub comment: Option<String>,
    pub acted_at: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportEventOut {
    pub r#type: String,
    pub at: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportBalanceOut {
    pub leave_type: ExportLeaveType,
    pub period: ExportPeriod,
    pub locked: bool,
    pub frozen: bool,
    pub summary: Summary,
    pub transactions: Vec<ExportTransactionOut>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportPeriod {
    pub start: String,
    pub end: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportTransactionOut {
    #[serde(rename = "type")]
    pub kind: Kind,
    pub quantity: f64,
    pub effective_date: String,
    pub reason: Option<String>,
    pub request_id: Option<String>,
    pub created_at: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportAdjustmentOut {
    pub id: String,
    pub leave_type: ExportLeaveType,
    pub effective_date: String,
    pub quantity: f64,
    pub reason: String,
    pub status: String,
    pub decided_by: Option<String>,
    pub decision_comment: Option<String>,
    pub decided_at: Option<String>,
    pub created_at: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPunchOut {
    pub work_date: String,
    pub kind: String,
    pub occurred_at: String,
    pub recorded_at: String,
    pub time_zone: String,
    pub source: String,
    pub team: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CorrectionPointOut {
    pub kind: String,
    pub at: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCorrectionOut {
    pub id: String,
    pub work_date: String,
    pub time_zone: String,
    pub team: Option<String>,
    pub proposed_punches: Vec<CorrectionPointOut>,
    pub reason: String,
    pub status: String,
    pub requested_by_self: bool,
    pub requested_by: Option<String>,
    pub reviewed_by: Option<String>,
    pub review_comment: Option<String>,
    pub reviewed_at: Option<String>,
    pub created_at: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportDayApprovalOut {
    pub work_date: String,
    pub team: Option<String>,
    pub approved_minutes: f64,
    pub approved_at: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportEntitlementOut {
    pub leave_type: ExportLeaveType,
    pub kind: String,
    pub source_period_start: String,
    pub quantity: f64,
    pub basis: String,
    pub status: String,
    pub return_date: Option<String>,
    pub information_date: Option<String>,
    pub deadline_date: Option<String>,
    pub decided_at: Option<String>,
    pub decision_comment: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportDepartureOut {
    pub team: Option<String>,
    pub period_start: String,
    pub period_end: String,
    pub status: String,
    pub position: i64,
    pub informed_on_declared: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPersonOut {
    pub id: String,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
    pub display_name: Option<String>,
    pub role: String,
    pub status: String,
    pub locale: String,
    pub timezone: String,
    pub birth_date: Option<String>,
    pub birthday_visible: bool,
    pub temporary_contract: bool,
    pub created_at: String,
    pub organization: String,
    pub primary_team: Option<String>,
    pub manager: Option<String>,
    pub site: Option<String>,
    pub work_schedule: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportAttendance {
    pub punches: Vec<ExportPunchOut>,
    pub corrections: Vec<ExportCorrectionOut>,
    pub day_approvals: Vec<ExportDayApprovalOut>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalExportDocument {
    pub format: &'static str,
    pub generated_at: String,
    pub notes: Vec<&'static str>,
    pub person: ExportPersonOut,
    pub counts: PersonalExportCounts,
    pub leave_requests: Vec<ExportLeaveRequestOut>,
    pub balances: Vec<ExportBalanceOut>,
    pub balance_adjustment_requests: Vec<ExportAdjustmentOut>,
    pub attendance: ExportAttendance,
    pub departure_orders: Vec<ExportDepartureOut>,
    pub leave_entitlement_cases: Vec<ExportEntitlementOut>,
}

pub fn iso_ms(ms: Option<i64>) -> Option<String> {
    ms.and_then(DateTime::from_timestamp_millis).map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}
pub fn iso_required(ms: i64) -> Result<String, DomainError> {
    DateTime::from_timestamp_millis(ms)
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .ok_or_else(|| DomainError::new("invalid_instant", "L’horodatage est invalide."))
}
fn display_name(p: Option<&ExportPersonName>) -> Option<String> {
    p.and_then(|person| {
        let d = person.display_name.as_deref().map(str::trim).filter(|s| !s.is_empty());
        if d.is_some() {
            return d.map(str::to_string);
        }
        let n = crate::people::person_display_name(&person.first_name, person.last_name.as_deref());
        if n.is_empty() { None } else { Some(n) }
    })
}
pub fn minutes_from_ms(ms: i64) -> f64 {
    ((ms as f64 / 60_000.0) * 100.0).round() / 100.0
}
pub fn summarize_in_hundredths(transactions: &[ExportTransaction]) -> Summary {
    let entries: Vec<Entry> =
        transactions.iter().map(|t| Entry { kind: t.kind, quantity: (t.quantity * 100.0).round() }).collect();
    let s = ledger::summarize(&entries);
    let back = |v: f64| v / 100.0 + 0.0;
    Summary {
        entitled: back(s.entitled),
        adjusted: back(s.adjusted),
        reserved: back(s.reserved),
        consumed: back(s.consumed),
        expired: back(s.expired),
        carried_out: back(s.carried_out),
        available: back(s.available),
    }
}
pub fn correction_points(value: &serde_json::Value) -> Vec<CorrectionPointOut> {
    let points = if value.is_array() { Some(value) } else { value.get("points") };
    let Some(serde_json::Value::Array(arr)) = points else { return Vec::new() };
    let mut out: Vec<CorrectionPointOut> = Vec::new();
    for point in arr {
        let Some(obj) = point.as_object() else { continue };
        let (Some(kind), Some(at)) = (obj.get("kind").and_then(|v| v.as_str()), obj.get("at").and_then(|v| v.as_i64()))
        else {
            continue;
        };
        if !is_attendance_kind(kind) {
            continue;
        }
        if let Ok(iso) = iso_required(at) {
            out.push(CorrectionPointOut { kind: kind.to_string(), at: iso });
        }
    }
    out.sort_by(|a, b| a.at.cmp(&b.at));
    out
}
pub fn personal_export_filename(day: &str) -> String {
    format!("tempo-mes-donnees-{day}.json")
}

pub fn build_personal_export(input: &PersonalExportInput) -> Result<PersonalExportDocument, DomainError> {
    let mut leave_requests: Vec<_> = input.leave_requests.clone();
    leave_requests.sort_by(|a, b| a.start_date.cmp(&b.start_date).then_with(|| a.id.cmp(&b.id)));
    let leave_requests: Vec<_> = leave_requests
        .into_iter()
        .map(|r| {
            let own = |v: Option<String>| if r.transferred_on_offboarding { None } else { v };
            let own_str = |v: Option<String>| if r.transferred_on_offboarding { None } else { v };
            let mut steps = r.approval_steps.clone();
            steps.sort_by_key(|s| s.sequence);
            let mut events = r.events.clone();
            events.sort_by_key(|e| e.created_at);
            Ok(ExportLeaveRequestOut {
                id: r.id,
                leave_type: r.leave_type,
                start_date: r.start_date,
                end_date: r.end_date,
                start_part: r.start_part,
                end_part: r.end_part,
                charged_quantity: r.charged_quantity,
                status: r.status,
                transferred_on_offboarding: r.transferred_on_offboarding,
                public_comment: own(r.public_comment),
                private_reason: own_str(r.private_reason),
                handover_note: own_str(r.handover_note),
                backup: display_name(r.backup.as_ref()),
                submitted_at: iso_ms(r.submitted_at),
                decided_at: iso_ms(r.decided_at),
                created_at: iso_required(r.created_at)?,
                updated_at: iso_required(r.updated_at)?,
                approval_steps: steps
                    .into_iter()
                    .map(|s| ExportApprovalStepOut {
                        sequence: s.sequence,
                        status: s.status,
                        approver: display_name(s.approver.as_ref()),
                        delegated: s.delegated,
                        comment: if r.transferred_on_offboarding { None } else { s.comment },
                        acted_at: iso_ms(s.acted_at),
                    })
                    .collect(),
                events: events
                    .into_iter()
                    .map(|e| Ok(ExportEventOut { r#type: e.r#type, at: iso_required(e.created_at)? }))
                    .collect::<Result<_, _>>()?,
            })
        })
        .collect::<Result<_, DomainError>>()?;
    let mut balances_input = input.balance_accounts.clone();
    balances_input
        .sort_by(|a, b| a.period_start.cmp(&b.period_start).then_with(|| a.leave_type.code.cmp(&b.leave_type.code)));
    let mut balances = Vec::new();
    for account in balances_input {
        let mut tx = account.transactions.clone();
        tx.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
        let summary = summarize_in_hundredths(&tx);
        let transactions = tx
            .into_iter()
            .map(|t| {
                Ok(ExportTransactionOut {
                    kind: t.kind,
                    quantity: t.quantity,
                    effective_date: t.effective_date,
                    reason: t.reason,
                    request_id: t.request_id,
                    created_at: iso_required(t.created_at)?,
                })
            })
            .collect::<Result<Vec<_>, DomainError>>()?;
        balances.push(ExportBalanceOut {
            leave_type: account.leave_type,
            period: ExportPeriod { start: account.period_start, end: account.period_end },
            locked: account.locked,
            frozen: account.frozen,
            summary,
            transactions,
        });
    }
    let mut adj = input.balance_adjustment_requests.clone();
    adj.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
    let balance_adjustment_requests = adj
        .into_iter()
        .map(|r| {
            Ok(ExportAdjustmentOut {
                id: r.id,
                leave_type: r.leave_type,
                effective_date: r.effective_date,
                quantity: r.quantity,
                reason: r.reason,
                status: r.status,
                decided_by: display_name(r.decided_by.as_ref()),
                decision_comment: r.decision_comment,
                decided_at: iso_ms(r.decided_at),
                created_at: iso_required(r.created_at)?,
            })
        })
        .collect::<Result<Vec<_>, DomainError>>()?;
    let mut punches = input.attendance_punches.clone();
    punches.sort_by_key(|p| p.occurred_at);
    let punches = punches
        .into_iter()
        .map(|p| {
            Ok(ExportPunchOut {
                work_date: p.work_date,
                kind: p.kind,
                occurred_at: iso_required(p.occurred_at)?,
                recorded_at: iso_required(p.recorded_at)?,
                time_zone: p.time_zone,
                source: p.source,
                team: p.team,
            })
        })
        .collect::<Result<Vec<_>, DomainError>>()?;
    let mut corrections = input.attendance_corrections.clone();
    corrections.sort_by(|a, b| a.work_date.cmp(&b.work_date).then_with(|| a.created_at.cmp(&b.created_at)));
    let corrections = corrections
        .into_iter()
        .map(|c| {
            Ok(ExportCorrectionOut {
                id: c.id,
                work_date: c.work_date,
                time_zone: c.time_zone,
                team: c.team,
                proposed_punches: correction_points(&c.proposed_punches),
                reason: c.reason,
                status: c.status,
                requested_by_self: c.requested_by_self,
                requested_by: if c.requested_by_self { None } else { display_name(c.requested_by.as_ref()) },
                reviewed_by: display_name(c.reviewed_by.as_ref()),
                review_comment: c.review_comment,
                reviewed_at: iso_ms(c.reviewed_at),
                created_at: iso_required(c.created_at)?,
            })
        })
        .collect::<Result<Vec<_>, DomainError>>()?;
    let mut approvals = input.attendance_day_approvals.clone();
    approvals.sort_by(|a, b| {
        a.work_date.cmp(&b.work_date).then_with(|| a.team.as_deref().unwrap_or("").cmp(b.team.as_deref().unwrap_or("")))
    });
    let day_approvals = approvals
        .into_iter()
        .map(|a| {
            Ok(ExportDayApprovalOut {
                work_date: a.work_date,
                team: a.team,
                approved_minutes: minutes_from_ms(a.approved_milliseconds),
                approved_at: iso_required(a.approved_at)?,
            })
        })
        .collect::<Result<Vec<_>, DomainError>>()?;
    let mut departures = input.departure_orders.clone();
    departures.sort_by(|a, b| {
        a.period_start
            .cmp(&b.period_start)
            .then_with(|| a.team.as_deref().unwrap_or("").cmp(b.team.as_deref().unwrap_or("")))
            .then_with(|| a.position.cmp(&b.position))
    });
    let departure_orders = departures
        .into_iter()
        .map(|l| ExportDepartureOut {
            team: l.team,
            period_start: l.period_start,
            period_end: l.period_end,
            status: l.status,
            position: l.position,
            informed_on_declared: l.informed_on,
        })
        .collect::<Vec<_>>();
    let mut cases = input.leave_entitlement_cases.clone();
    cases.sort_by(|a, b| {
        a.source_period_start
            .cmp(&b.source_period_start)
            .then_with(|| a.leave_type.code.cmp(&b.leave_type.code))
            .then_with(|| a.quantity.partial_cmp(&b.quantity).unwrap_or(std::cmp::Ordering::Equal))
    });
    let leave_entitlement_cases = cases
        .into_iter()
        .map(|e| {
            Ok(ExportEntitlementOut {
                leave_type: e.leave_type,
                kind: e.kind,
                source_period_start: e.source_period_start,
                quantity: e.quantity,
                basis: e.basis,
                status: e.status,
                return_date: e.return_date,
                information_date: e.information_date,
                deadline_date: e.deadline_date,
                decided_at: iso_ms(e.decided_at),
                decision_comment: e.decision_comment,
            })
        })
        .collect::<Result<Vec<_>, DomainError>>()?;
    let p = &input.person;
    let mut notes: Vec<&'static str> = PERSONAL_EXPORT_NOTES.to_vec();
    if leave_requests.iter().any(|r| r.transferred_on_offboarding) {
        notes.push(PERSONAL_EXPORT_TRANSFER_NOTE);
    }
    Ok(PersonalExportDocument {
        format: PERSONAL_EXPORT_FORMAT,
        generated_at: iso_required(input.generated_at)?,
        notes,
        person: ExportPersonOut {
            id: p.id.clone(),
            email: p.email.clone(),
            first_name: p.first_name.clone(),
            last_name: p.last_name.clone(),
            display_name: p.display_name.clone(),
            role: p.role.clone(),
            status: p.status.clone(),
            locale: p.locale.clone(),
            timezone: p.timezone.clone(),
            birth_date: p.birth_date.clone(),
            birthday_visible: p.birthday_visible,
            temporary_contract: p.temporary_contract,
            created_at: iso_required(p.created_at)?,
            organization: p.organization.clone(),
            primary_team: p.primary_team.clone(),
            manager: display_name(p.manager.as_ref()),
            site: p.site.clone(),
            work_schedule: p.work_schedule.clone(),
        },
        counts: PersonalExportCounts {
            leave_requests: leave_requests.len(),
            balance_accounts: balances.len(),
            balance_transactions: balances.iter().map(|b| b.transactions.len()).sum(),
            balance_adjustment_requests: balance_adjustment_requests.len(),
            attendance_punches: punches.len(),
            attendance_corrections: corrections.len(),
            attendance_day_approvals: day_approvals.len(),
            departure_orders: departure_orders.len(),
            leave_entitlement_cases: leave_entitlement_cases.len(),
        },
        leave_requests,
        balances,
        balance_adjustment_requests,
        attendance: ExportAttendance { punches, corrections, day_approvals },
        departure_orders,
        leave_entitlement_cases,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionUser {
    pub id: String,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionAccount {
    pub user: ProvisionUser,
    pub leave_type: ExportLeaveTypeId,
    pub transactions: Vec<ProvisionTransaction>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionTransaction {
    #[serde(rename = "type")]
    pub kind: Kind,
    pub quantity: serde_json::Value,
}

pub fn provision_rows(accounts: &[ProvisionAccount], as_of: &str) -> Result<Vec<Vec<String>>, DomainError> {
    let mut groups: HashMap<(String, String), (ProvisionAccount, Vec<Entry>)> = HashMap::new();
    for account in accounts {
        let key = (account.user.id.clone(), account.leave_type.id.clone());
        let entry = groups.entry(key).or_insert_with(|| (account.clone(), Vec::new()));
        for row in &account.transactions {
            let q = row
                .quantity
                .as_f64()
                .ok_or_else(|| DomainError::new("invalid_quantity", "Quantité de provision invalide."))?;
            entry.1.push(Entry { kind: row.kind, quantity: q });
        }
    }
    let mut rows: Vec<(String, String, Vec<String>)> = Vec::new();
    for (_, (account, entries)) in groups {
        let s = ledger::summarize(&entries);
        let fmt = |v: f64| format!("{v:.2}");
        rows.push((
            account.user.email.clone(),
            account.leave_type.code.clone(),
            vec![
                account.user.email.clone(),
                format!("{} {}", account.user.first_name, account.user.last_name),
                account.leave_type.code.clone(),
                account.leave_type.label.clone(),
                as_of.to_string(),
                fmt(s.entitled - s.carried_out),
                fmt(s.adjusted),
                fmt(s.reserved),
                fmt(s.consumed),
                fmt(s.available),
            ],
        ));
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    Ok(rows.into_iter().map(|(_, _, r)| r).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ms(s: &str) -> i64 {
        DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis()
    }
    fn unit() -> ExportLeaveType {
        ExportLeaveType { code: "CP".into(), label: "Congés payés".into(), unit: "DAYS".into() }
    }
    fn name(first: &str, last: Option<&str>, display: Option<&str>) -> ExportPersonName {
        ExportPersonName {
            first_name: first.into(),
            last_name: last.map(str::to_string),
            display_name: display.map(str::to_string),
        }
    }
    fn base() -> PersonalExportInput {
        PersonalExportInput {
            generated_at: ms("2031-03-04T08:00:00Z"),
            person: ExportPerson {
                id: "me".into(),
                email: "moi@example.invalid".into(),
                first_name: "Camille".into(),
                last_name: "Durand".into(),
                display_name: None,
                role: "EMPLOYEE".into(),
                status: "ACTIVE".into(),
                locale: "fr-FR".into(),
                timezone: "Europe/Paris".into(),
                birth_date: Some("1990-05-17".into()),
                birthday_visible: false,
                temporary_contract: false,
                created_at: ms("2030-01-02T09:00:00Z"),
                organization: "Organisation".into(),
                primary_team: Some("Accueil".into()),
                manager: Some(name("Paul", Some("Martin"), None)),
                site: None,
                work_schedule: None,
            },
            leave_requests: vec![],
            balance_accounts: vec![],
            balance_adjustment_requests: vec![],
            attendance_punches: vec![],
            attendance_corrections: vec![],
            attendance_day_approvals: vec![],
            leave_entitlement_cases: vec![],
            departure_orders: vec![],
        }
    }
    #[test]
    fn document_versioned() {
        let d = build_personal_export(&base()).unwrap();
        assert_eq!(d.format, PERSONAL_EXPORT_FORMAT);
        assert_eq!(d.generated_at, "2031-03-04T08:00:00.000Z");
        assert_eq!(d.person.manager.as_deref(), Some("Paul Martin"));
        assert!(d.notes.join(" ").contains("AAAA-MM-JJ"));
        assert!(d.notes.contains(&PERSONAL_EXPORT_TEMPORARY_CONTRACT_NOTE));
        assert_eq!(d.counts.leave_requests, 0);
    }
    #[test]
    fn transferred_hides_texts() {
        let mut input = base();
        input.leave_requests.push(ExportLeaveRequest {
            id: "legacy".into(),
            leave_type: unit(),
            start_date: "2031-06-02".into(),
            end_date: "2031-06-03".into(),
            start_part: "FULL".into(),
            end_part: "FULL".into(),
            charged_quantity: 2.0,
            status: "APPROVED".into(),
            public_comment: Some("Texte du partant".into()),
            private_reason: Some("Motif du partant".into()),
            handover_note: Some("Consignes du partant".into()),
            backup: None,
            submitted_at: None,
            decided_at: None,
            created_at: ms("2031-03-01T10:00:00Z"),
            updated_at: ms("2031-03-01T10:00:00Z"),
            approval_steps: vec![ExportApprovalStep {
                sequence: 1,
                status: "APPROVED".into(),
                approver: Some(name("Paul", Some("Martin"), None)),
                delegated: false,
                comment: Some("Avis au partant".into()),
                acted_at: None,
            }],
            events: vec![],
            transferred_on_offboarding: true,
        });
        let d = build_personal_export(&input).unwrap();
        assert!(d.leave_requests[0].private_reason.is_none() && d.leave_requests[0].public_comment.is_none());
        assert!(d.leave_requests[0].approval_steps[0].comment.is_none());
        assert!(!serde_json::to_string(&d).unwrap().contains("partant"));
        assert!(d.notes.iter().any(|n| n.contains("transférée")));
    }
    #[test]
    fn correction_points_cases() {
        assert!(correction_points(&serde_json::json!(null)).is_empty());
        assert!(correction_points(&serde_json::json!({"points":"non"})).is_empty());
        let out = correction_points(
            &serde_json::json!([{"kind":"IN","at":0},{"kind":"NAP","at":1},{"kind":"OUT","at":1.5},null,"x"]),
        );
        assert_eq!(out, vec![CorrectionPointOut { kind: "IN".into(), at: "1970-01-01T00:00:00.000Z".into() }]);
    }
    #[test]
    fn hundredths_summary() {
        let mut tx = Vec::new();
        for i in 0..12 {
            tx.push(ExportTransaction {
                id: format!("t{i:02}"),
                kind: Kind::Accrual,
                quantity: 2.08,
                effective_date: "2031-01-01".into(),
                reason: None,
                request_id: None,
                created_at: ms("2031-01-01T00:00:00Z"),
            });
        }
        tx.push(ExportTransaction {
            id: "u1".into(),
            kind: Kind::Reservation,
            quantity: -0.1,
            effective_date: "2031-06-01".into(),
            reason: None,
            request_id: Some("r".into()),
            created_at: ms("2031-06-02T00:00:00Z"),
        });
        tx.push(ExportTransaction {
            id: "u2".into(),
            kind: Kind::Reservation,
            quantity: -0.2,
            effective_date: "2031-06-02".into(),
            reason: None,
            request_id: Some("r".into()),
            created_at: ms("2031-06-03T00:00:00Z"),
        });
        tx.push(ExportTransaction {
            id: "u3".into(),
            kind: Kind::Adjustment,
            quantity: 0.1,
            effective_date: "2031-06-03".into(),
            reason: Some("Correction".into()),
            request_id: None,
            created_at: ms("2031-06-04T00:00:00Z"),
        });
        tx.push(ExportTransaction {
            id: "u4".into(),
            kind: Kind::Adjustment,
            quantity: 0.2,
            effective_date: "2031-06-04".into(),
            reason: Some("Correction".into()),
            request_id: None,
            created_at: ms("2031-06-05T00:00:00Z"),
        });
        let mut input = base();
        input.balance_accounts.push(ExportBalanceAccount {
            leave_type: unit(),
            period_start: "2031-01-01".into(),
            period_end: "2031-12-31".into(),
            locked: false,
            frozen: false,
            transactions: tx,
        });
        let d = build_personal_export(&input).unwrap();
        let s = &d.balances[0].summary;
        assert_eq!((s.entitled, s.adjusted, s.reserved, s.available), (24.96, 0.3, 0.3, 24.96));
        assert_eq!(minutes_from_ms(9 * 3_600_000 + 30_000), 540.5);
        assert_eq!(personal_export_filename("2031-03-04"), "tempo-mes-donnees-2031-03-04.json");
    }
    #[test]
    fn provision_groups_carryover_once() {
        let user = ProvisionUser {
            id: "u".into(),
            email: "lea@example.test".into(),
            first_name: "Léa".into(),
            last_name: "Robin".into(),
        };
        let lt = ExportLeaveTypeId { id: "t".into(), code: "CP".into(), label: "Congés payés".into() };
        let mk = |tx: Vec<(&str, f64)>| ProvisionAccount {
            user: user.clone(),
            leave_type: lt.clone(),
            transactions: tx
                .into_iter()
                .map(|(kind, quantity)| ProvisionTransaction {
                    kind: match kind {
                        "ALLOCATION" => Kind::Allocation,
                        "CONSUMPTION" => Kind::Consumption,
                        "CARRYOVER_OUT" => Kind::CarryoverOut,
                        _ => Kind::Carryover,
                    },
                    quantity: serde_json::json!(quantity),
                })
                .collect(),
        };
        let rows = provision_rows(
            &[
                mk(vec![("ALLOCATION", 10.0), ("CONSUMPTION", -3.0), ("CARRYOVER_OUT", -7.0)]),
                mk(vec![("CARRYOVER", 7.0), ("CONSUMPTION", -2.0)]),
            ],
            "2027-03-31",
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0],
            vec![
                "lea@example.test",
                "Léa Robin",
                "CP",
                "Congés payés",
                "2027-03-31",
                "10.00",
                "0.00",
                "0.00",
                "5.00",
                "5.00"
            ]
        );
    }
}

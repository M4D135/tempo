use crate::DomainError;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;

pub type Valid<T> = Result<T, DomainError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum LeaveRuleRegime {
    NotDefined,
    LegalDefault,
    Agreement,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum LeaveRuleDayUnit {
    Unknown,
    Ouvrables,
    Ouvres,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaveRuleSubject {
    pub regime: LeaveRuleRegime,
    pub reference: Option<String>,
    pub validated_by_id: Option<String>,
    pub validated_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaveRules {
    pub sick_carryover: LeaveRuleSubject,
    pub splitting: LeaveRuleSubject,
    pub departure_order: LeaveRuleSubject,
    pub day_unit: LeaveRuleDayUnit,
    pub day_unit_validated_by_id: Option<String>,
    pub day_unit_validated_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaveRuleSubjectInput {
    pub regime: LeaveRuleRegime,
    pub reference: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaveRulesInput {
    pub sick_carryover: LeaveRuleSubjectInput,
    pub splitting: LeaveRuleSubjectInput,
    pub departure_order: LeaveRuleSubjectInput,
    pub day_unit: LeaveRuleDayUnit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaveRulesChange {
    pub sick_carryover: bool,
    pub splitting: bool,
    pub departure_order: bool,
    pub day_unit: bool,
    pub any: bool,
}

pub const LEAVE_RULE_SUBJECT_KEYS: [&str; 3] = ["sickCarryover", "splitting", "departureOrder"];
pub const LEAVE_RULE_REGIMES: [&str; 3] = ["NOT_DEFINED", "LEGAL_DEFAULT", "AGREEMENT"];
pub const LEAVE_RULE_DAY_UNITS: [&str; 3] = ["UNKNOWN", "OUVRABLES", "OUVRES"];

pub fn default_leave_rule_subject() -> LeaveRuleSubject {
    LeaveRuleSubject { regime: LeaveRuleRegime::NotDefined, reference: None, validated_by_id: None, validated_at: None }
}

pub fn default_leave_rules() -> LeaveRules {
    LeaveRules {
        sick_carryover: default_leave_rule_subject(),
        splitting: default_leave_rule_subject(),
        departure_order: default_leave_rule_subject(),
        day_unit: LeaveRuleDayUnit::Unknown,
        day_unit_validated_by_id: None,
        day_unit_validated_at: None,
    }
}

fn record(value: &Value) -> Option<&serde_json::Map<String, Value>> {
    value.as_object().filter(|_| !value.is_array())
}

fn parse_regime(value: &Value) -> Option<LeaveRuleRegime> {
    match value.as_str() {
        Some("NOT_DEFINED") => Some(LeaveRuleRegime::NotDefined),
        Some("LEGAL_DEFAULT") => Some(LeaveRuleRegime::LegalDefault),
        Some("AGREEMENT") => Some(LeaveRuleRegime::Agreement),
        _ => None,
    }
}

fn parse_day_unit(value: &Value) -> Option<LeaveRuleDayUnit> {
    match value.as_str() {
        Some("UNKNOWN") => Some(LeaveRuleDayUnit::Unknown),
        Some("OUVRABLES") => Some(LeaveRuleDayUnit::Ouvrables),
        Some("OUVRES") => Some(LeaveRuleDayUnit::Ouvres),
        _ => None,
    }
}

fn normalize_reference(value: &Value) -> Option<Option<String>> {
    if value.is_null() {
        return Some(None);
    }
    let text = value.as_str()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        Some(None)
    } else if trimmed.encode_utf16().count() > 300 {
        None
    } else {
        Some(Some(trimmed.to_string()))
    }
}

fn parse_validator(value: &Value) -> Option<String> {
    value.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

fn parse_subject(raw: &Value) -> LeaveRuleSubject {
    let Some(subject) = record(raw) else { return default_leave_rule_subject() };
    let Some(regime) = subject.get("regime").and_then(parse_regime) else { return default_leave_rule_subject() };
    if regime == LeaveRuleRegime::NotDefined {
        return default_leave_rule_subject();
    }
    let Some(reference) = subject.get("reference").map(normalize_reference).unwrap_or(Some(None)) else {
        return default_leave_rule_subject();
    };
    if regime == LeaveRuleRegime::Agreement && reference.is_none() {
        return default_leave_rule_subject();
    }
    LeaveRuleSubject {
        regime,
        reference,
        validated_by_id: subject.get("validatedById").and_then(parse_validator),
        validated_at: subject.get("validatedAt").and_then(parse_validator),
    }
}

pub fn parse_leave_rules(settings: &Value) -> LeaveRules {
    let Some(root) = record(settings) else { return default_leave_rules() };
    let Some(raw) = root.get("leaveRules").and_then(record) else { return default_leave_rules() };
    let day_unit = raw.get("dayUnit").and_then(parse_day_unit).unwrap_or(LeaveRuleDayUnit::Unknown);
    LeaveRules {
        sick_carryover: parse_subject(raw.get("sickCarryover").unwrap_or(&Value::Null)),
        splitting: parse_subject(raw.get("splitting").unwrap_or(&Value::Null)),
        departure_order: parse_subject(raw.get("departureOrder").unwrap_or(&Value::Null)),
        day_unit,
        day_unit_validated_by_id: if day_unit == LeaveRuleDayUnit::Unknown {
            None
        } else {
            raw.get("dayUnitValidatedById").and_then(parse_validator)
        },
        day_unit_validated_at: if day_unit == LeaveRuleDayUnit::Unknown {
            None
        } else {
            raw.get("dayUnitValidatedAt").and_then(parse_validator)
        },
    }
}

fn validate_reference(value: Option<&Value>, regime: LeaveRuleRegime) -> Valid<Option<String>> {
    let Some(v) = value else {
        return if regime == LeaveRuleRegime::Agreement {
            Err(DomainError::new(
                "reference_required",
                "Une référence est obligatoire pour un accord ou une convention.",
            ))
        } else {
            Ok(None)
        };
    };
    if v.is_null() {
        return if regime == LeaveRuleRegime::Agreement {
            Err(DomainError::new(
                "reference_required",
                "Une référence est obligatoire pour un accord ou une convention.",
            ))
        } else {
            Ok(None)
        };
    }
    let Some(text) = v.as_str() else {
        return if regime == LeaveRuleRegime::Agreement {
            Err(DomainError::new(
                "reference_required",
                "Une référence est obligatoire pour un accord ou une convention.",
            ))
        } else {
            Ok(None)
        };
    };
    let trimmed = text.trim();
    if trimmed.encode_utf16().count() > 300 {
        return Err(DomainError::new("reference_too_long", "La référence doit faire au plus 300 caractères."));
    }
    if trimmed.is_empty() {
        return if regime == LeaveRuleRegime::Agreement {
            Err(DomainError::new(
                "reference_required",
                "Une référence est obligatoire pour un accord ou une convention.",
            ))
        } else {
            Ok(None)
        };
    }
    Ok(Some(trimmed.to_string()))
}

fn validate_subject(raw: &Value) -> Valid<LeaveRuleSubjectInput> {
    let Some(subject) = record(raw) else {
        return Err(DomainError::new("invalid_regime", "Le régime choisi est inconnu."));
    };
    let Some(regime) = subject.get("regime").and_then(parse_regime) else {
        return Err(DomainError::new("invalid_regime", "Le régime choisi est inconnu."));
    };
    if regime == LeaveRuleRegime::NotDefined {
        return Ok(LeaveRuleSubjectInput { regime, reference: None });
    }
    Ok(LeaveRuleSubjectInput { regime, reference: validate_reference(subject.get("reference"), regime)? })
}

pub fn validate_leave_rules_input(input: &Value) -> Valid<LeaveRulesInput> {
    let Some(root) = record(input) else {
        return Err(DomainError::new("invalid_day_unit", "L’unité de décompte est inconnue."));
    };
    let Some(day_unit) = root.get("dayUnit").and_then(parse_day_unit) else {
        return Err(DomainError::new("invalid_day_unit", "L’unité de décompte est inconnue."));
    };
    Ok(LeaveRulesInput {
        sick_carryover: validate_subject(root.get("sickCarryover").unwrap_or(&Value::Null))?,
        splitting: validate_subject(root.get("splitting").unwrap_or(&Value::Null))?,
        departure_order: validate_subject(root.get("departureOrder").unwrap_or(&Value::Null))?,
        day_unit,
    })
}

fn subject_changed(before: &LeaveRuleSubject, input: &LeaveRuleSubjectInput) -> bool {
    let reference = if input.regime == LeaveRuleRegime::NotDefined { None } else { input.reference.clone() };
    before.regime != input.regime || before.reference != reference
}

pub fn leave_rules_changed(before: &LeaveRules, input: &LeaveRulesInput) -> LeaveRulesChange {
    let sick_carryover = subject_changed(&before.sick_carryover, &input.sick_carryover);
    let splitting = subject_changed(&before.splitting, &input.splitting);
    let departure_order = subject_changed(&before.departure_order, &input.departure_order);
    let day_unit = before.day_unit != input.day_unit;
    LeaveRulesChange {
        sick_carryover,
        splitting,
        departure_order,
        day_unit,
        any: sick_carryover || splitting || departure_order || day_unit,
    }
}

fn apply_subject(
    before: LeaveRuleSubject,
    input: &LeaveRuleSubjectInput,
    changed: bool,
    actor_id: &str,
    now: &str,
) -> LeaveRuleSubject {
    if !changed {
        return before;
    }
    if input.regime == LeaveRuleRegime::NotDefined {
        return default_leave_rule_subject();
    }
    LeaveRuleSubject {
        regime: input.regime,
        reference: input.reference.clone(),
        validated_by_id: Some(actor_id.to_string()),
        validated_at: Some(now.to_string()),
    }
}

pub fn apply_leave_rules_input(
    before: LeaveRules,
    input: &LeaveRulesInput,
    change: LeaveRulesChange,
    actor_id: &str,
    now: &str,
) -> LeaveRules {
    LeaveRules {
        sick_carryover: apply_subject(
            before.sick_carryover,
            &input.sick_carryover,
            change.sick_carryover,
            actor_id,
            now,
        ),
        splitting: apply_subject(before.splitting, &input.splitting, change.splitting, actor_id, now),
        departure_order: apply_subject(
            before.departure_order,
            &input.departure_order,
            change.departure_order,
            actor_id,
            now,
        ),
        day_unit: input.day_unit,
        day_unit_validated_by_id: if change.day_unit {
            if input.day_unit == LeaveRuleDayUnit::Unknown { None } else { Some(actor_id.to_string()) }
        } else {
            before.day_unit_validated_by_id
        },
        day_unit_validated_at: if change.day_unit {
            if input.day_unit == LeaveRuleDayUnit::Unknown { None } else { Some(now.to_string()) }
        } else {
            before.day_unit_validated_at
        },
    }
}

pub fn subject_is_defined(rules: &LeaveRules, subject: &str) -> bool {
    let subject = match subject {
        "sickCarryover" => &rules.sick_carryover,
        "splitting" => &rules.splitting,
        "departureOrder" => &rules.departure_order,
        _ => return false,
    };
    subject.regime != LeaveRuleRegime::NotDefined
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkAllocationPayload {
    pub organization_id: String,
    pub actor_id: String,
    pub leave_type_id: String,
    pub year: i64,
    pub quantity: f64,
    pub effective_date: String,
    pub reason: String,
    pub beneficiary_ids: Vec<String>,
    pub eligibility: Option<Vec<EligibilityEntry>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EligibilityEntry {
    pub id: String,
    pub will_credit: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkAllocationScopeInput {
    pub team_id: Option<String>,
    pub user_ids: Option<Vec<String>>,
}

pub fn bulk_allocation_scope_key(input: &BulkAllocationScopeInput) -> String {
    if let Some(team_id) = input.team_id.as_deref().filter(|s| !s.is_empty()) {
        return format!("team:{team_id}");
    }
    if let Some(user_ids) = input.user_ids.as_ref().filter(|v| !v.is_empty()) {
        let mut unique: Vec<&String> = user_ids.iter().collect();
        unique.sort();
        unique.dedup();
        return format!("users:{}", unique.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(","));
    }
    "all".to_string()
}

pub fn canonical_bulk_allocation_payload(p: &BulkAllocationPayload) -> String {
    let mut beneficiaries: Vec<&String> = p.beneficiary_ids.iter().collect();
    beneficiaries.sort();
    let eligibility: Option<Vec<serde_json::Value>> = p.eligibility.as_ref().map(|entries| {
        let mut mapped: Vec<serde_json::Value> =
            entries.iter().map(|e| serde_json::json!([e.id, e.will_credit])).collect();
        mapped.sort_by(|a, b| a[0].as_str().unwrap_or_default().cmp(b[0].as_str().unwrap_or_default()));
        mapped
    });
    serde_json::json!([
        p.organization_id,
        p.actor_id,
        p.leave_type_id,
        p.year,
        if p.quantity.fract() == 0.0 && p.quantity.abs() <= 9_007_199_254_740_991.0 {
            serde_json::json!(p.quantity as i64)
        } else {
            serde_json::json!(p.quantity)
        },
        p.effective_date,
        p.reason,
        beneficiaries,
        eligibility,
    ])
    .to_string()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkAllocationSourceKeyInput {
    pub organization_id: String,
    pub actor_id: String,
    pub client_request_id: String,
}

pub fn bulk_allocation_source_key_prefix(input: &BulkAllocationSourceKeyInput) -> String {
    format!("admin-allocation:{}:{}:{}:", input.organization_id, input.actor_id, input.client_request_id)
}

pub fn bulk_allocation_source_key(prefix: &str, payload_hash: &str, user_id: &str) -> String {
    format!("{prefix}{payload_hash}:{user_id}")
}

pub fn bulk_allocation_source_key_matches_prefix(source_key: &str, prefix: &str, payload_hash: &str) -> bool {
    source_key.starts_with(&format!("{prefix}{payload_hash}:"))
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodBounds {
    pub period_start: NaiveDate,
    pub period_end: NaiveDate,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClampResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_date: Option<NaiveDate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn clamp_effective_date(today: NaiveDate, requested: Option<NaiveDate>, bounds: &PeriodBounds) -> ClampResult {
    if requested.is_none() {
        let clamped = if today < bounds.period_start {
            bounds.period_start
        } else if today > bounds.period_end {
            bounds.period_end
        } else {
            today
        };
        return ClampResult { ok: true, effective_date: Some(clamped), error: None };
    }
    let requested = requested.unwrap();
    if requested < bounds.period_start || requested > bounds.period_end {
        return ClampResult {
            ok: false,
            effective_date: None,
            error: Some(format!(
                "La date d’attribution doit être comprise dans l’exercice choisi ({} au {}).",
                bounds.period_start, bounds.period_end
            )),
        };
    }
    let funding_next_exercise = today < bounds.period_start && requested == bounds.period_start;
    if requested > today && !funding_next_exercise {
        return ClampResult {
            ok: false,
            effective_date: None,
            error: Some("Une allocation ponctuelle ne peut pas être datée dans le futur : programmez cette attribution via un programme de recharge.".to_string()),
        };
    }
    ClampResult { ok: true, effective_date: Some(requested), error: None }
}

pub const TEMPORARY_CONTRACT_VIEW_PERMISSIONS: [&str; 4] =
    ["user.manage", "request.view.all", "request.approve.team", "request.approve.any"];

pub fn can_see_temporary_contract(permissions: Option<&BTreeSet<String>>) -> bool {
    permissions.is_some_and(|set| TEMPORARY_CONTRACT_VIEW_PERMISSIONS.iter().any(|p| set.contains(*p)))
}

pub fn visible_temporary_contract(temporary_contract: Option<bool>, viewer_can_see: bool) -> bool {
    viewer_can_see && temporary_contract == Some(true)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemporaryFilterInput {
    pub only_temporary: bool,
    pub temporary_count: i64,
}

pub fn temporary_filter_active(input: &TemporaryFilterInput) -> bool {
    input.only_temporary && input.temporary_count > 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn input() -> LeaveRulesInput {
        LeaveRulesInput {
            sick_carryover: LeaveRuleSubjectInput { regime: LeaveRuleRegime::NotDefined, reference: None },
            splitting: LeaveRuleSubjectInput { regime: LeaveRuleRegime::NotDefined, reference: None },
            departure_order: LeaveRuleSubjectInput { regime: LeaveRuleRegime::NotDefined, reference: None },
            day_unit: LeaveRuleDayUnit::Unknown,
        }
    }

    fn stored() -> Value {
        json!({"leaveRules":{"sickCarryover":{"regime":"AGREEMENT","reference":"Accord","validatedById":"a","validatedAt":"2026-01-01T00:00:00.000Z"},"dayUnit":"OUVRABLES","dayUnitValidatedById":"a","dayUnitValidatedAt":"2026-01-01T00:00:00.000Z"}})
    }

    #[test]
    fn parse_leave_rules_defensive() {
        assert_eq!(parse_leave_rules(&Value::Null), default_leave_rules());
        assert_eq!(parse_leave_rules(&json!([])), default_leave_rules());
        assert_eq!(parse_leave_rules(&json!({"leaveRules":"AGREEMENT"})), default_leave_rules());
        assert_eq!(parse_leave_rules(&json!({"leaveRules":{"sickCarryover":{"regime":"BAD"}}})), default_leave_rules());
        assert_eq!(parse_leave_rules(&json!({"leaveRules":{"dayUnit":"JOURS"}})), default_leave_rules());
        assert_eq!(
            parse_leave_rules(&json!({"leaveRules":{"sickCarryover":{"regime":"AGREEMENT"}}})),
            default_leave_rules()
        );
        assert_eq!(
            parse_leave_rules(
                &json!({"leaveRules":{"sickCarryover":{"regime":"AGREEMENT","reference":"x".repeat(301)}}} )
            ),
            default_leave_rules()
        );
        assert_eq!(
            parse_leave_rules(
                &json!({"leaveRules":{"dayUnit":"UNKNOWN","dayUnitValidatedById":"a","dayUnitValidatedAt":"2026-01-01T00:00:00.000Z"}})
            ),
            default_leave_rules()
        );
        let parsed = parse_leave_rules(&stored());
        assert_eq!(parsed.sick_carryover.reference.as_deref(), Some("Accord"));
        assert_eq!(parsed.day_unit, LeaveRuleDayUnit::Ouvrables);
        assert_eq!(
            parse_leave_rules(
                &json!({"leaveRules":{"splitting":{"regime":"LEGAL_DEFAULT","reference":"  Code du travail  "}}})
            )
            .splitting
            .reference
            .as_deref(),
            Some("Code du travail")
        );
    }

    #[test]
    fn rejects_invalid_leave_rules() {
        assert_eq!(validate_leave_rules_input(&json!({"sickCarryover":{"regime":"BAD","reference":null},"splitting":{"regime":"NOT_DEFINED","reference":null},"departureOrder":{"regime":"NOT_DEFINED","reference":null},"dayUnit":"UNKNOWN"})).unwrap_err().code, "invalid_regime");
        assert_eq!(
            validate_leave_rules_input(
                &json!({"sickCarryover":{"regime":"NOT_DEFINED","reference":null},"dayUnit":"UNKNOWN"})
            )
            .unwrap_err()
            .code,
            "invalid_regime"
        );
        assert_eq!(validate_leave_rules_input(&json!({"sickCarryover":{"regime":"NOT_DEFINED","reference":null},"splitting":{"regime":"NOT_DEFINED","reference":null},"departureOrder":{"regime":"NOT_DEFINED","reference":null},"dayUnit":"JOURS"})).unwrap_err().code, "invalid_day_unit");
        assert_eq!(validate_leave_rules_input(&Value::Null).unwrap_err().code, "invalid_day_unit");
        let mut bad = input();
        bad.sick_carryover = LeaveRuleSubjectInput { regime: LeaveRuleRegime::Agreement, reference: None };
        let _ = &bad;
        assert_eq!(
            validate_leave_rules_input(&serde_json::to_value(input()).unwrap()).unwrap().day_unit,
            LeaveRuleDayUnit::Unknown
        );
    }

    #[test]
    fn leave_rules_change_and_apply() {
        let before = parse_leave_rules(&stored());
        let mut next = input();
        next.sick_carryover =
            LeaveRuleSubjectInput { regime: LeaveRuleRegime::Agreement, reference: Some("Accord".into()) };
        next.splitting = LeaveRuleSubjectInput { regime: LeaveRuleRegime::LegalDefault, reference: None };
        next.day_unit = LeaveRuleDayUnit::Ouvrables;
        let change = leave_rules_changed(&before, &next);
        assert!(!change.sick_carryover && change.splitting && !change.day_unit);
        let after = apply_leave_rules_input(before.clone(), &next, change, "b", "2026-02-01T00:00:00.000Z");
        assert_eq!(after.splitting.validated_by_id.as_deref(), Some("b"));
        assert_eq!(after.sick_carryover.validated_by_id.as_deref(), Some("a"));
        assert_eq!(
            apply_leave_rules_input(
                before,
                &input(),
                leave_rules_changed(&parse_leave_rules(&stored()), &input()),
                "b",
                "2026-02-01T00:00:00.000Z"
            ),
            default_leave_rules()
        );
        assert!(subject_is_defined(
            &parse_leave_rules(&json!({"leaveRules":{"splitting":{"regime":"LEGAL_DEFAULT"}}})),
            "splitting"
        ));
        assert!(!subject_is_defined(&default_leave_rules(), "departureOrder"));
    }

    fn base_payload() -> BulkAllocationPayload {
        BulkAllocationPayload {
            organization_id: "org-1".into(),
            actor_id: "admin-1".into(),
            leave_type_id: "type-1".into(),
            year: 2026,
            quantity: 5.0,
            effective_date: "2026-03-10".into(),
            reason: "Allocation CP".into(),
            beneficiary_ids: vec!["u1".into(), "u2".into()],
            eligibility: None,
        }
    }

    #[test]
    fn bulk_scope_and_canonical() {
        assert_eq!(bulk_allocation_scope_key(&BulkAllocationScopeInput { team_id: None, user_ids: None }), "all");
        assert_eq!(
            bulk_allocation_scope_key(&BulkAllocationScopeInput { team_id: Some("t1".into()), user_ids: None }),
            "team:t1"
        );
        assert_eq!(
            bulk_allocation_scope_key(&BulkAllocationScopeInput {
                team_id: None,
                user_ids: Some(vec!["b".into(), "a".into(), "b".into()])
            }),
            "users:a,b"
        );
        let base = base_payload();
        assert_eq!(
            canonical_bulk_allocation_payload(&base),
            r#"["org-1","admin-1","type-1",2026,5,"2026-03-10","Allocation CP",["u1","u2"],null]"#
        );
        let mut other = base.clone();
        other.quantity = 5.5;
        assert_ne!(canonical_bulk_allocation_payload(&other), canonical_bulk_allocation_payload(&base));
        let mut eligible = base.clone();
        eligible.eligibility = Some(vec![
            EligibilityEntry { id: "u1".into(), will_credit: true },
            EligibilityEntry { id: "u2".into(), will_credit: true },
        ]);
        let mut partly = eligible.clone();
        partly.eligibility.as_mut().unwrap()[1].will_credit = false;
        assert_ne!(canonical_bulk_allocation_payload(&eligible), canonical_bulk_allocation_payload(&partly));
        eligible.eligibility.as_mut().unwrap().reverse();
        assert_eq!(
            canonical_bulk_allocation_payload(&eligible),
            canonical_bulk_allocation_payload(&BulkAllocationPayload {
                eligibility: Some(vec![
                    EligibilityEntry { id: "u1".into(), will_credit: true },
                    EligibilityEntry { id: "u2".into(), will_credit: true }
                ]),
                ..base
            })
        );
    }

    #[test]
    fn bulk_source_keys_and_clamp() {
        let prefix = bulk_allocation_source_key_prefix(&BulkAllocationSourceKeyInput {
            organization_id: "org-1".into(),
            actor_id: "admin-1".into(),
            client_request_id: "req-1".into(),
        });
        assert_eq!(prefix, "admin-allocation:org-1:admin-1:req-1:");
        let key = bulk_allocation_source_key(&prefix, "hash-abc", "user-9");
        assert!(bulk_allocation_source_key_matches_prefix(&key, &prefix, "hash-abc"));
        assert!(!bulk_allocation_source_key_matches_prefix(&key, &prefix, "hash-autre"));
        let d = |s: &str| s.parse().unwrap();
        let bounds = PeriodBounds { period_start: d("2026-01-01"), period_end: d("2026-12-31") };
        assert_eq!(clamp_effective_date(d("2026-06-15"), None, &bounds).effective_date, Some(d("2026-06-15")));
        assert_eq!(clamp_effective_date(d("2025-12-31"), None, &bounds).effective_date, Some(d("2026-01-01")));
        assert_eq!(clamp_effective_date(d("2027-01-05"), None, &bounds).effective_date, Some(d("2026-12-31")));
        assert!(!clamp_effective_date(d("2026-06-15"), Some(d("2025-12-31")), &bounds).ok);
        assert!(!clamp_effective_date(d("2026-06-15"), Some(d("2026-08-01")), &bounds).ok);
        let next = PeriodBounds { period_start: d("2027-01-01"), period_end: d("2027-12-31") };
        assert_eq!(
            clamp_effective_date(d("2026-10-23"), Some(d("2027-01-01")), &next).effective_date,
            Some(d("2027-01-01"))
        );
        assert!(!clamp_effective_date(d("2026-10-23"), Some(d("2027-02-01")), &next).ok);
    }

    #[test]
    fn temporary_contract_rules() {
        let set = |items: &[&str]| BTreeSet::from_iter(items.iter().map(|s| s.to_string()));
        assert!(can_see_temporary_contract(Some(&set(&["user.manage"]))));
        assert!(can_see_temporary_contract(Some(&set(&["request.approve.any"]))));
        assert!(!can_see_temporary_contract(Some(&set(&["request.create.self"]))));
        assert!(!can_see_temporary_contract(None));
        assert!(visible_temporary_contract(Some(true), true));
        assert!(!visible_temporary_contract(Some(true), false));
        assert!(!visible_temporary_contract(None, true));
        assert!(temporary_filter_active(&TemporaryFilterInput { only_temporary: true, temporary_count: 3 }));
        assert!(!temporary_filter_active(&TemporaryFilterInput { only_temporary: true, temporary_count: 0 }));
        assert!(!temporary_filter_active(&TemporaryFilterInput { only_temporary: false, temporary_count: 1 }));
    }
}

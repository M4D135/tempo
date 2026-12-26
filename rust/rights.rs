use crate::DomainError;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::Value;

type Valid<T> = Result<T, DomainError>;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default().trim()
}

fn require(condition: bool, code: &'static str, message: &str) -> Valid<()> {
    if condition { Ok(()) } else { Err(DomainError::new(code, message)) }
}

fn validate_id(id: &str) -> Valid<()> {
    let b = id.as_bytes();
    let valid = b.len() == 36
        && matches!(b[14], b'1'..=b'8')
        && matches!(b[19].to_ascii_lowercase(), b'8' | b'9' | b'a' | b'b')
        && b.iter().enumerate().all(
            |(i, c)| {
                if matches!(i, 8 | 13 | 18 | 23) { *c == b'-' } else { c.is_ascii_hexdigit() }
            },
        );
    require(valid, "invalid_request_id", "Identifiant de soumission invalide.")
}

#[derive(Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Adjustment {
    pub leave_type_id: String,
    pub effective_date: String,
    pub quantity: f64,
    pub reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    #[serde(flatten)]
    pub adjustment: Adjustment,
    pub client_request_id: String,
}

pub fn adjustment(input: &Value) -> Valid<Draft> {
    let leave_type_id = text(&input["leaveTypeId"]);
    let reason = text(&input["reason"]);
    let id = text(&input["clientRequestId"]);
    require(!leave_type_id.is_empty(), "leave_type_required", "Le type d'absence est obligatoire.")?;
    let q = input["quantity"].as_f64().unwrap_or_default();
    require(q != 0.0, "invalid_quantity", "La correction doit être un nombre non nul.")?;
    require(q % 0.5 == 0.0, "invalid_granularity", "La correction doit être exprimée par demi-journée (0,5).")?;
    require(q.abs() <= 999_999.5, "quantity_too_large", "La correction demandée est trop élevée.")?;
    let length = reason.encode_utf16().count();
    require(length >= 3, "reason_required", "Expliquez la correction demandée.")?;
    require(length <= 500, "reason_too_long", "La justification ne peut pas dépasser 500 caractères.")?;
    validate_id(id)?;
    let adjustment = Adjustment {
        leave_type_id: leave_type_id.into(),
        effective_date: input["effectiveDate"].as_str().unwrap_or_default().into(),
        quantity: q,
        reason: reason.into(),
    };
    Ok(Draft { adjustment, client_request_id: id.into() })
}

pub fn adjustment_decision(input: &Value) -> Valid<Option<&str>> {
    require(input["status"] == "PENDING", "already_decided", "Cette demande a déjà été traitée.")?;
    let comment = text(&input["comment"]);
    require(
        input["decision"] != "reject" || !comment.is_empty(),
        "decision_comment_required",
        "Expliquez au collaborateur pourquoi la correction est refusée.",
    )?;
    require(
        comment.encode_utf16().count() <= 2000,
        "decision_comment_too_long",
        "Le commentaire ne peut pas dépasser 2 000 caractères.",
    )?;
    Ok((!comment.is_empty()).then_some(comment))
}

#[derive(Debug, Copy, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Kind {
    SickCarryover,
    Splitting,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entitlement<'a> {
    pub kind: Kind,
    pub user_id: &'a str,
    pub leave_type_id: &'a str,
    pub source_period_start: &'a str,
    pub quantity: f64,
    pub basis: &'a str,
    pub return_date: Option<&'a str>,
    pub information_date: Option<&'a str>,
    pub deadline_date: Option<&'a str>,
    pub client_request_id: String,
}

fn civil(s: &str) -> bool {
    s.len() == 10 && s.parse::<NaiveDate>().is_ok_and(|d| d.to_string() == s)
}

fn optional_date<'a>(value: &'a Value, code: &'static str, label: &str) -> Valid<Option<&'a str>> {
    if value.is_null() || value == "" {
        return Ok(None);
    }
    value
        .as_str()
        .filter(|s| civil(s))
        .map(Some)
        .ok_or_else(|| DomainError::new(code, format!("{label} doit être une date civile valide ou vide.")))
}

pub fn entitlement(input: &Value) -> Valid<Entitlement<'_>> {
    let kind = match input["kind"].as_str() {
        Some("SICK_CARRYOVER") => Kind::SickCarryover,
        Some("SPLITTING") => Kind::Splitting,
        _ => {
            return Err(DomainError::new("invalid_kind", "Choisissez une nature de dossier connue."));
        }
    };
    let user_id = text(&input["userId"]);
    let leave_type_id = text(&input["leaveTypeId"]);
    let source_period_start = text(&input["sourcePeriodStart"]);
    require(!user_id.is_empty(), "invalid_user", "Choisissez une personne.")?;
    require(!leave_type_id.is_empty(), "invalid_leave_type", "Choisissez un type de congé.")?;
    require(
        civil(source_period_start),
        "invalid_source_period",
        "L’exercice d’origine doit être une date civile valide.",
    )?;
    let quantity = input["quantity"].as_f64().unwrap_or_default();
    require(quantity > 0.0, "invalid_quantity", "La quantité doit être un nombre positif.")?;
    require(quantity <= 366.0, "quantity_too_large", "La quantité ne peut pas dépasser 366.")?;
    require(
        kind != Kind::Splitting || quantity <= 30.0,
        "splitting_quantity_too_large",
        "La borne de saisie du fractionnement est de 30.",
    )?;
    require(
        ((quantity * 2.0).round() - quantity * 2.0).abs() <= 1e-9,
        "invalid_granularity",
        "La quantité doit être exprimée par demi-unité (0,5).",
    )?;
    let basis = text(&input["basis"]);
    require(!basis.is_empty(), "basis_required", "Indiquez comment la quantité a été établie.")?;
    require(
        basis.encode_utf16().count() <= 1000,
        "basis_too_long",
        "La justification ne peut pas dépasser 1 000 caractères.",
    )?;
    let return_date = optional_date(&input["returnDate"], "invalid_return_date", "La date de retour")?;
    let information_date =
        optional_date(&input["informationDate"], "invalid_information_date", "La date d’information")?;
    let deadline_date = optional_date(&input["deadlineDate"], "invalid_deadline_date", "La date limite")?;
    require(
        kind != Kind::Splitting || return_date.or(information_date).or(deadline_date).is_none(),
        "splitting_dates_not_allowed",
        "Les dates déclaratives sont réservées au report maladie.",
    )?;
    let client_request_id = text(&input["clientRequestId"]).to_ascii_lowercase();
    validate_id(&client_request_id)?;
    Ok(Entitlement {
        kind,
        user_id,
        leave_type_id,
        source_period_start,
        quantity,
        basis,
        return_date,
        information_date,
        deadline_date,
        client_request_id,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision<'a> {
    pub decision: &'a str,
    pub rights_already_carried: Option<bool>,
    pub comment: &'a str,
    pub confirm: bool,
}

pub fn decision(input: &Value) -> Valid<Decision<'_>> {
    let decision = input["decision"].as_str().unwrap_or_default();
    require(matches!(decision, "CREDIT" | "NO_CREDIT"), "invalid_decision", "Choisissez créditer ou sans crédit.")?;
    let rights = &input["rightsAlreadyCarried"];
    require(
        rights.is_null() || rights.is_boolean(),
        "invalid_rights_status",
        "L’état de report doit être oui, non ou inconnu.",
    )?;
    let comment = text(&input["comment"]);
    require(
        comment.encode_utf16().count() <= 1000,
        "comment_too_long",
        "Le commentaire ne peut pas dépasser 1 000 caractères.",
    )?;
    let confirm = input["confirm"]
        .as_bool()
        .ok_or_else(|| DomainError::new("invalid_confirmation", "La confirmation doit être booléenne."))?;
    Ok(Decision { decision, rights_already_carried: rights.as_bool(), comment, confirm })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Credit {
    pub kind: Kind,
    pub source_closed: bool,
    pub rights_already_carried: Option<bool>,
    pub expired_on_source: f64,
    pub already_credited_for_source: f64,
    pub quantity: f64,
}

pub fn check_credit(c: Credit) -> Valid<()> {
    if c.kind == Kind::Splitting {
        return require(
            c.already_credited_for_source <= 1e-9,
            "splitting_already_credited",
            "Un dossier de fractionnement a déjà été crédité pour cette personne, ce type et cet exercice d’origine.",
        );
    }
    require(
        c.source_closed,
        "source_not_closed",
        "L’exercice d’origine n’est pas clos : ses jours sont encore sur son compte. Aucun crédit n’est nécessaire.",
    )?;
    require(
        c.rights_already_carried != Some(true),
        "rights_already_carried",
        "Les jours ont déjà été reportés par la clôture : seule la décision sans crédit est permise.",
    )?;
    require(
        c.rights_already_carried.is_some(),
        "carry_status_required",
        "Déclarez si ces jours ont déjà été reportés par la clôture.",
    )?;
    require(
        c.already_credited_for_source + c.quantity <= c.expired_on_source + 1e-9,
        "exceeds_expired",
        "Le cumul des crédits dépasserait la quantité expirée par la clôture sur l’exercice d’origine.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_double_credit() {
        let c = Credit {
            kind: Kind::SickCarryover,
            source_closed: true,
            rights_already_carried: Some(false),
            expired_on_source: 3.0,
            already_credited_for_source: 2.5,
            quantity: 1.0,
        };
        assert_eq!(check_credit(c).unwrap_err().code, "exceeds_expired");
        assert!(validate_id("A3DA466C-C0FB-4E67-BFE6-2E5253359182").is_ok());
        assert!(validate_id("a3da466c-c0fb-4e67-0fe6-2e5253359182").is_err());
    }
}

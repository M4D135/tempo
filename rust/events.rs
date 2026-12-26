use crate::DomainError;
use crate::duration::Part;
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const TEAM_EVENT_RECURRENCES: [&str; 4] = ["NONE", "WEEKLY", "MONTHLY", "YEARLY"];
pub const MAX_TEAM_EVENT_SPAN_DAYS: i64 = 366;
pub const MAX_OCCURRENCES_PER_WINDOW: usize = 10_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TeamEventRecurrence {
    None,
    Weekly,
    Monthly,
    Yearly,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamEventInput {
    pub team_id: String,
    pub event_type_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_option_id: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub start_part: Part,
    pub end_part: Part,
    pub recurrence: TeamEventRecurrence,
    pub recurrence_interval: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recurrence_until: Option<NaiveDate>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedTeamEventInput {
    pub team_id: String,
    pub event_type_id: String,
    pub reminder_option_id: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub start_part: Part,
    pub end_part: Part,
    pub recurrence: TeamEventRecurrence,
    pub recurrence_interval: i64,
    pub recurrence_until: Option<NaiveDate>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamEventRecurrenceSpec {
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub start_part: Part,
    pub end_part: Part,
    pub recurrence: TeamEventRecurrence,
    pub recurrence_interval: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recurrence_until: Option<NaiveDate>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamEventOccurrence {
    pub occurrence_index: i64,
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub start_part: Part,
    pub end_part: Part,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamEventTypeInput {
    pub label: String,
    pub emoji: String,
    pub color: String,
    pub active: bool,
    pub sort_order: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamEventReminderOptionInput {
    pub days_before: i64,
    pub label: String,
    pub active: bool,
    pub sort_order: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventWindow {
    pub start: NaiveDate,
    pub end: NaiveDate,
}

fn err(code: &'static str, message: impl Into<String>) -> DomainError {
    DomainError::new(code, message)
}

fn opt_trimmed(v: &Option<Value>) -> Result<Option<String>, DomainError> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let t = s.trim();
            Ok(if t.is_empty() { None } else { Some(t.to_string()) })
        }
        Some(_) => Err(err("invalid_event_input", "Une valeur textuelle est attendue.")),
    }
}

fn req_string<'a>(
    obj: &'a serde_json::Map<String, Value>,
    key: &str,
    code: &'static str,
) -> Result<&'a str, DomainError> {
    match obj.get(key) {
        Some(Value::String(s)) => Ok(s),
        _ => Err(err(code, format!("Le champ « {key} » est requis."))),
    }
}

fn req_int(obj: &serde_json::Map<String, Value>, key: &str, code: &'static str) -> Result<i64, DomainError> {
    match obj.get(key) {
        Some(Value::Number(n)) if n.is_i64() => Ok(n.as_i64().unwrap()),
        Some(Value::Number(n)) if n.is_u64() && n.as_u64().unwrap() <= i64::MAX as u64 => {
            Ok(n.as_u64().unwrap() as i64)
        }
        _ => Err(err(code, format!("Le champ « {key} » doit être un entier."))),
    }
}

fn req_bool(obj: &serde_json::Map<String, Value>, key: &str, code: &'static str) -> Result<bool, DomainError> {
    match obj.get(key) {
        Some(Value::Bool(b)) => Ok(*b),
        _ => Err(err(code, format!("Le champ « {key} » doit être booléen."))),
    }
}

fn parse_date(value: &str, code: &'static str, label: &str) -> Result<NaiveDate, DomainError> {
    NaiveDate::parse_from_str(value, "%Y-%m-%d").map_err(|_| err(code, format!("{label} est invalide.")))
}

fn opt_date(
    obj: &serde_json::Map<String, Value>,
    key: &str,
    code: &'static str,
    label: &str,
) -> Result<Option<NaiveDate>, DomainError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(parse_date(s, code, label)?)),
        Some(_) => Err(err(code, format!("{label} est invalide."))),
    }
}

fn parse_part(value: &str) -> Result<Part, DomainError> {
    match value {
        "FULL" => Ok(Part::Full),
        "MORNING" => Ok(Part::Morning),
        "AFTERNOON" => Ok(Part::Afternoon),
        _ => Err(err("invalid_event_part", "La demi-journée est inconnue.")),
    }
}

fn parse_recurrence(value: &str) -> Result<TeamEventRecurrence, DomainError> {
    match value {
        "NONE" => Ok(TeamEventRecurrence::None),
        "WEEKLY" => Ok(TeamEventRecurrence::Weekly),
        "MONTHLY" => Ok(TeamEventRecurrence::Monthly),
        "YEARLY" => Ok(TeamEventRecurrence::Yearly),
        _ => Err(err("invalid_event_recurrence", "La récurrence est inconnue.")),
    }
}

fn validate_parts(start: NaiveDate, end: NaiveDate, start_part: Part, end_part: Part) -> Result<(), DomainError> {
    let p = crate::duration::Period { start_date: start, end_date: end, start_part, end_part };
    p.validate().map_err(|e| {
        let msg = e.message.replace("congé", "événement");
        err(
            match e.code {
                "invalid_range" => "event_invalid_range",
                "invalid_parts" => "event_invalid_parts",
                other => other,
            },
            msg,
        )
    })
}

pub fn validate_recurrence_spec(spec: &TeamEventRecurrenceSpec) -> Result<(), DomainError> {
    if let Some(until) = spec.recurrence_until
        && until < spec.start_date
    {
        return Err(err(
            "invalid_event_recurrence_until",
            "La fin de récurrence doit être postérieure ou égale au premier événement.",
        ));
    }
    if !(1..=12).contains(&spec.recurrence_interval) {
        return Err(err(
            "invalid_event_recurrence_interval",
            "L’intervalle de récurrence doit être compris entre 1 et 12.",
        ));
    }
    let span_days = (spec.end_date - spec.start_date).num_days();
    if span_days > MAX_TEAM_EVENT_SPAN_DAYS {
        return Err(err("event_span_too_long", "Un événement ne peut pas couvrir plus de 366 jours."));
    }
    if spec.recurrence != TeamEventRecurrence::None {
        let minimum = match spec.recurrence {
            TeamEventRecurrence::Weekly => 7 * spec.recurrence_interval,
            TeamEventRecurrence::Monthly => 28 * spec.recurrence_interval,
            TeamEventRecurrence::Yearly => 365 * spec.recurrence_interval,
            TeamEventRecurrence::None => unreachable!(),
        };
        if span_days >= minimum {
            return Err(err(
                "overlapping_event_recurrence",
                "La durée de l’événement doit être plus courte que sa fréquence de répétition.",
            ));
        }
    }
    validate_parts(spec.start_date, spec.end_date, spec.start_part, spec.end_part)?;
    Ok(())
}

fn normalized_label(value: &str, maximum: usize) -> Result<String, DomainError> {
    let label = value.trim();
    if label.is_empty() || label.encode_utf16().count() > maximum {
        return Err(err(
            "invalid_event_config_label",
            format!("Le libellé doit contenir entre 1 et {maximum} caractères."),
        ));
    }
    Ok(label.to_string())
}

fn normalized_sort_order(value: i64) -> Result<i64, DomainError> {
    if !(0..=10_000).contains(&value) {
        return Err(err("invalid_event_config_order", "L’ordre doit être un entier compris entre 0 et 10 000."));
    }
    Ok(value)
}

pub fn normalize_team_event_input(input: TeamEventInput) -> Result<NormalizedTeamEventInput, DomainError> {
    normalize_team_event_input_value(
        &serde_json::to_value(input).map_err(|_| err("invalid_event_input", "Entrée invalide."))?,
    )
}

pub fn normalize_team_event_input_value(value: &Value) -> Result<NormalizedTeamEventInput, DomainError> {
    let obj = value.as_object().ok_or_else(|| err("invalid_event_input", "Une activité est requise."))?;
    let team_id = req_string(obj, "teamId", "missing_event_team")?.trim();
    if team_id.is_empty() {
        return Err(err("missing_event_team", "Une activité est requise."));
    }
    let event_type_id = req_string(obj, "eventTypeId", "missing_event_type")?.trim();
    if event_type_id.is_empty() {
        return Err(err("missing_event_type", "Un type d’événement est requis."));
    }
    let reminder_option_id = opt_trimmed(&obj.get("reminderOptionId").cloned())?;
    let title = req_string(obj, "title", "invalid_event_title")?.trim();
    if title.is_empty() || title.encode_utf16().count() > 120 {
        return Err(err("invalid_event_title", "Le titre doit contenir entre 1 et 120 caractères."));
    }
    let description = opt_trimmed(&obj.get("description").cloned())?;
    if let Some(d) = &description
        && d.encode_utf16().count() > 2_000
    {
        return Err(err("invalid_event_description", "La description ne peut pas dépasser 2 000 caractères."));
    }
    let start_date =
        parse_date(req_string(obj, "startDate", "invalid_event_start")?, "invalid_event_start", "La date de début")?;
    let end_date = parse_date(req_string(obj, "endDate", "invalid_event_end")?, "invalid_event_end", "La date de fin")?;
    let start_part = parse_part(req_string(obj, "startPart", "invalid_event_part")?)?;
    let end_part = parse_part(req_string(obj, "endPart", "invalid_event_part")?)?;
    let recurrence = parse_recurrence(req_string(obj, "recurrence", "invalid_event_recurrence")?)?;
    let (recurrence_interval, recurrence_until) = if recurrence == TeamEventRecurrence::None {
        (1, None)
    } else {
        (
            req_int(obj, "recurrenceInterval", "invalid_event_recurrence_interval")?,
            opt_date(obj, "recurrenceUntil", "invalid_event_recurrence_until", "La fin de récurrence")?,
        )
    };
    let spec = TeamEventRecurrenceSpec {
        start_date,
        end_date,
        start_part,
        end_part,
        recurrence,
        recurrence_interval,
        recurrence_until,
    };
    validate_recurrence_spec(&spec)?;
    Ok(NormalizedTeamEventInput {
        team_id: team_id.to_string(),
        event_type_id: event_type_id.to_string(),
        reminder_option_id,
        title: title.to_string(),
        description,
        start_date,
        end_date,
        start_part,
        end_part,
        recurrence,
        recurrence_interval,
        recurrence_until,
    })
}

pub fn normalize_team_event_type_input(input: TeamEventTypeInput) -> Result<TeamEventTypeInput, DomainError> {
    normalize_team_event_type_input_value(
        &serde_json::to_value(input).map_err(|_| err("invalid_event_input", "Entrée invalide."))?,
    )
}

pub fn normalize_team_event_type_input_value(value: &Value) -> Result<TeamEventTypeInput, DomainError> {
    let obj = value.as_object().ok_or_else(|| err("invalid_event_input", "Entrée invalide."))?;
    let emoji = req_string(obj, "emoji", "invalid_event_type_emoji")?.trim();
    if emoji.is_empty() || emoji.encode_utf16().count() > 16 {
        return Err(err("invalid_event_type_emoji", "Le pictogramme doit contenir entre 1 et 16 caractères."));
    }
    let color = req_string(obj, "color", "invalid_event_type_color")?;
    let valid_hex = color.len() == 7 && color.starts_with('#') && color[1..].chars().all(|c| c.is_ascii_hexdigit());
    if !valid_hex {
        return Err(err("invalid_event_type_color", "La couleur doit être au format hexadécimal."));
    }
    Ok(TeamEventTypeInput {
        label: normalized_label(req_string(obj, "label", "invalid_event_config_label")?, 80)?,
        emoji: emoji.to_string(),
        color: color.to_uppercase(),
        active: req_bool(obj, "active", "invalid_event_input")?,
        sort_order: normalized_sort_order(req_int(obj, "sortOrder", "invalid_event_config_order")?)?,
    })
}

pub fn normalize_team_event_reminder_option_input(
    input: TeamEventReminderOptionInput,
) -> Result<TeamEventReminderOptionInput, DomainError> {
    normalize_team_event_reminder_option_input_value(
        &serde_json::to_value(input).map_err(|_| err("invalid_event_input", "Entrée invalide."))?,
    )
}

pub fn normalize_team_event_reminder_option_input_value(
    value: &Value,
) -> Result<TeamEventReminderOptionInput, DomainError> {
    let obj = value.as_object().ok_or_else(|| err("invalid_event_input", "Entrée invalide."))?;
    let days_before = req_int(obj, "daysBefore", "invalid_event_reminder_days")?;
    if !(0..=366).contains(&days_before) {
        return Err(err(
            "invalid_event_reminder_days",
            "Le délai doit être un nombre entier compris entre 0 et 366 jours.",
        ));
    }
    Ok(TeamEventReminderOptionInput {
        days_before,
        label: normalized_label(req_string(obj, "label", "invalid_event_config_label")?, 80)?,
        active: req_bool(obj, "active", "invalid_event_input")?,
        sort_order: normalized_sort_order(req_int(obj, "sortOrder", "invalid_event_config_order")?)?,
    })
}

fn months_between(a: NaiveDate, b: NaiveDate) -> i64 {
    (b.year() as i64 - a.year() as i64) * 12 + (b.month() as i64 - a.month() as i64)
}

fn occurrence_start_at(input: &TeamEventRecurrenceSpec, index: i64) -> Option<NaiveDate> {
    if index == 0 || input.recurrence == TeamEventRecurrence::None {
        return Some(input.start_date);
    }
    match input.recurrence {
        TeamEventRecurrence::Weekly => {
            input.start_date.checked_add_days(chrono::Days::new((index * input.recurrence_interval * 7).max(0) as u64))
        }
        TeamEventRecurrence::Monthly => input
            .start_date
            .checked_add_months(chrono::Months::new((index * input.recurrence_interval).try_into().ok()?)),
        TeamEventRecurrence::Yearly => input
            .start_date
            .checked_add_months(chrono::Months::new((index * input.recurrence_interval * 12).try_into().ok()?)),
        TeamEventRecurrence::None => None,
    }
}

fn first_candidate_index(input: &TeamEventRecurrenceSpec, earliest_start: NaiveDate) -> i64 {
    if input.recurrence == TeamEventRecurrence::None || earliest_start <= input.start_date {
        return 0;
    }
    match input.recurrence {
        TeamEventRecurrence::Weekly => {
            let step = input.recurrence_interval * 7;
            ((earliest_start - input.start_date).num_days() / step - 1).max(0)
        }
        TeamEventRecurrence::Monthly => {
            let step = input.recurrence_interval;
            (months_between(input.start_date, earliest_start) / step - 1).max(0)
        }
        TeamEventRecurrence::Yearly => {
            let step = input.recurrence_interval * 12;
            (months_between(input.start_date, earliest_start) / step - 1).max(0)
        }
        TeamEventRecurrence::None => 0,
    }
}

pub fn generate_team_event_occurrences(
    input: TeamEventRecurrenceSpec,
    window: EventWindow,
) -> Result<Vec<TeamEventOccurrence>, DomainError> {
    generate_team_event_occurrences_value(
        &serde_json::to_value(&input).map_err(|_| err("invalid_event_input", "Entrée invalide."))?,
        &serde_json::to_value(&window).map_err(|_| err("invalid_event_input", "Entrée invalide."))?,
    )
}

pub fn generate_team_event_occurrences_value(
    spec_value: &Value,
    window_value: &Value,
) -> Result<Vec<TeamEventOccurrence>, DomainError> {
    let obj = spec_value.as_object().ok_or_else(|| err("invalid_event_input", "Entrée invalide."))?;
    let input = TeamEventRecurrenceSpec {
        start_date: parse_date(
            req_string(obj, "startDate", "invalid_event_start")?,
            "invalid_event_start",
            "La date de début",
        )?,
        end_date: parse_date(req_string(obj, "endDate", "invalid_event_end")?, "invalid_event_end", "La date de fin")?,
        start_part: parse_part(req_string(obj, "startPart", "invalid_event_part")?)?,
        end_part: parse_part(req_string(obj, "endPart", "invalid_event_part")?)?,
        recurrence: parse_recurrence(req_string(obj, "recurrence", "invalid_event_recurrence")?)?,
        recurrence_interval: req_int(obj, "recurrenceInterval", "invalid_event_recurrence_interval")?,
        recurrence_until: opt_date(obj, "recurrenceUntil", "invalid_event_recurrence_until", "La fin de récurrence")?,
    };
    validate_recurrence_spec(&input)?;
    let wobj =
        window_value.as_object().ok_or_else(|| err("invalid_event_window", "Le début de fenêtre est invalide."))?;
    let window = EventWindow {
        start: parse_date(
            req_string(wobj, "start", "invalid_event_window")?,
            "invalid_event_window",
            "Le début de fenêtre",
        )?,
        end: parse_date(req_string(wobj, "end", "invalid_event_window")?, "invalid_event_window", "La fin de fenêtre")?,
    };
    if window.end < window.start {
        return Err(err("invalid_event_window", "La fenêtre d’affichage est inversée."));
    }
    let duration_days = (input.end_date - input.start_date).num_days();
    let earliest_start =
        window.start.checked_sub_days(chrono::Days::new(duration_days.max(0) as u64)).unwrap_or(window.start);
    let mut index = first_candidate_index(&input, earliest_start);
    let mut occurrences = Vec::new();
    while let Some(start_date) = occurrence_start_at(&input, index) {
        if start_date > window.end {
            break;
        }
        if let Some(until) = input.recurrence_until
            && start_date > until
        {
            break;
        }
        let end_date =
            start_date.checked_add_days(chrono::Days::new(duration_days.max(0) as u64)).unwrap_or(start_date);
        if start_date <= window.end && window.start <= end_date {
            occurrences.push(TeamEventOccurrence {
                occurrence_index: index,
                start_date,
                end_date,
                start_part: input.start_part,
                end_part: input.end_part,
            });
            if occurrences.len() > MAX_OCCURRENCES_PER_WINDOW {
                return Err(err("event_window_too_large", "La fenêtre contient trop d’occurrences."));
            }
        }
        if input.recurrence == TeamEventRecurrence::None {
            break;
        }
        index += 1;
    }
    Ok(occurrences)
}

#[cfg(test)]
mod tests {
    use super::*;

    use serde_json::json;

    fn base() -> Value {
        json!({"teamId":"team-1","eventTypeId":"type-1","reminderOptionId":"reminder-2","title":"Déjeuner d’équipe","description":null,"startDate":"2026-01-31","endDate":"2026-01-31","startPart":"FULL","endPart":"FULL","recurrence":"NONE","recurrenceInterval":1,"recurrenceUntil":null})
    }
    fn spec(overrides: Value) -> Value {
        let mut s = json!({"startDate":"2026-01-31","endDate":"2026-01-31","startPart":"FULL","endPart":"FULL","recurrence":"MONTHLY","recurrenceInterval":1,"recurrenceUntil":null});
        if let (Some(a), Some(b)) = (s.as_object_mut(), overrides.as_object()) {
            for (k, v) in b {
                a.insert(k.clone(), v.clone());
            }
        }
        s
    }
    fn dates(occs: &[TeamEventOccurrence]) -> Vec<String> {
        occs.iter().map(|o| o.start_date.to_string()).collect()
    }

    #[test]
    fn normalize_trims_and_neutralizes_none() {
        let mut v = base();
        v["teamId"] = json!(" team-1 ");
        v["title"] = json!("  Déjeuner d’équipe  ");
        v["description"] = json!("  Terrasse  ");
        v["recurrenceInterval"] = json!(12);
        v["recurrenceUntil"] = json!("2028-12-31");
        let n = normalize_team_event_input_value(&v).unwrap();
        assert_eq!(
            (n.team_id.as_str(), n.title.as_str(), n.description.as_deref()),
            ("team-1", "Déjeuner d’équipe", Some("Terrasse"))
        );
        assert_eq!((n.recurrence, n.recurrence_interval, n.recurrence_until), (TeamEventRecurrence::None, 1, None));
    }

    #[test]
    fn invalid_inputs_rejected() {
        for mut v in [
            {
                let mut x = base();
                x["startDate"] = json!("2026-02-30");
                x
            },
            {
                let mut x = base();
                x["recurrence"] = json!("WEEKLY");
                x["recurrenceInterval"] = json!(0);
                x
            },
            {
                let mut x = base();
                x["eventTypeId"] = json!("");
                x
            },
            {
                let mut x = base();
                x["startPart"] = json!("MORNING");
                x["endPart"] = json!("AFTERNOON");
                x
            },
            {
                let mut x = base();
                x["recurrence"] = json!("MONTHLY");
                x["recurrenceUntil"] = json!("2025-12-31");
                x
            },
        ] {
            assert!(normalize_team_event_input_value(&v).is_err(), "{}", v["startDate"]);
            let _ = &mut v;
        }
        let mut v = base();
        v["startDate"] = json!("2026-01-01");
        v["endDate"] = json!("2027-01-03");
        assert_eq!(normalize_team_event_input_value(&v).unwrap_err().code, "event_span_too_long");
        let mut v = base();
        v["startDate"] = json!("2026-01-01");
        v["endDate"] = json!("2026-01-08");
        v["recurrence"] = json!("WEEKLY");
        v["recurrenceInterval"] = json!(1);
        v["recurrenceUntil"] = json!("2026-12-31");
        assert!(normalize_team_event_input_value(&v).unwrap_err().message.contains("plus courte"));
    }

    #[test]
    fn catalogues_normalized() {
        let t = normalize_team_event_type_input_value(
            &json!({"label":"  Moment collectif ","emoji":" 🤝 ","color":"#5b5bd6","active":true,"sortOrder":25}),
        )
        .unwrap();
        assert_eq!(
            (t.label.as_str(), t.emoji.as_str(), t.color.as_str(), t.sort_order),
            ("Moment collectif", "🤝", "#5B5BD6", 25)
        );
        let r = normalize_team_event_reminder_option_input_value(
            &json!({"daysBefore":45,"label":"  Un mois et demi avant ","active":true,"sortOrder":60}),
        )
        .unwrap();
        assert_eq!((r.days_before, r.label.as_str(), r.sort_order), (45, "Un mois et demi avant", 60));
        assert!(
            normalize_team_event_reminder_option_input_value(
                &json!({"daysBefore":367,"label":"Trop loin","active":true,"sortOrder":1})
            )
            .is_err()
        );
        assert!(
            normalize_team_event_type_input_value(
                &json!({"label":"x","emoji":"🤝","color":"red","active":true,"sortOrder":1})
            )
            .is_err()
        );
    }

    #[test]
    fn monthly_clamps_from_anchor() {
        let occs =
            generate_team_event_occurrences_value(&spec(json!({})), &json!({"start":"2026-01-01","end":"2026-04-30"}))
                .unwrap();
        assert_eq!(dates(&occs), ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
    }

    #[test]
    fn yearly_leap_clamps_then_restores() {
        let occs = generate_team_event_occurrences_value(
            &spec(json!({"startDate":"2024-02-29","endDate":"2024-02-29","recurrence":"YEARLY"})),
            &json!({"start":"2024-01-01","end":"2028-12-31"}),
        )
        .unwrap();
        assert_eq!(dates(&occs), ["2024-02-29", "2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29"]);
    }

    #[test]
    fn weekly_interval_and_inclusive_until() {
        let occs = generate_team_event_occurrences_value(&spec(json!({"startDate":"2026-01-05","endDate":"2026-01-05","recurrence":"WEEKLY","recurrenceInterval":2,"recurrenceUntil":"2026-02-02"})), &json!({"start":"2026-01-01","end":"2026-03-31"})).unwrap();
        assert_eq!(dates(&occs), ["2026-01-05", "2026-01-19", "2026-02-02"]);
    }

    #[test]
    fn multi_day_overlap_kept() {
        let occs = generate_team_event_occurrences_value(
            &spec(json!({"startDate":"2026-01-30","endDate":"2026-02-02","startPart":"AFTERNOON","endPart":"MORNING"})),
            &json!({"start":"2026-02-01","end":"2026-02-01"}),
        )
        .unwrap();
        assert_eq!(occs.len(), 1);
        assert_eq!(
            (occs[0].start_date.to_string(), occs[0].end_date.to_string(), occs[0].start_part, occs[0].end_part),
            ("2026-01-30".into(), "2026-02-02".into(), Part::Afternoon, Part::Morning)
        );
    }

    #[test]
    fn distant_window_jumps_ahead() {
        let occs = generate_team_event_occurrences_value(
            &spec(json!({"startDate":"2000-01-31","endDate":"2000-01-31"})),
            &json!({"start":"2026-02-01","end":"2026-04-30"}),
        )
        .unwrap();
        assert_eq!(dates(&occs), ["2026-02-28", "2026-03-31", "2026-04-30"]);
        assert_eq!(occs[0].occurrence_index, 313);
    }

    #[test]
    fn inverted_window_and_span_and_interval_bounds() {
        assert!(
            generate_team_event_occurrences_value(&spec(json!({})), &json!({"start":"2026-02-01","end":"2026-01-01"}))
                .is_err()
        );
        let mut v = base();
        v["recurrenceInterval"] = json!(13);
        v["recurrence"] = json!("WEEKLY");
        assert_eq!(normalize_team_event_input_value(&v).unwrap_err().code, "invalid_event_recurrence_interval");
    }
}

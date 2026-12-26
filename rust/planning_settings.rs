use crate::DomainError;
use crate::working_time::{WorkingTimeSettings, validate_working_time_settings};
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PlanningMode {
    Office,
    Cycle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PlanningCoverageMode {
    Warn,
    Block,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PlanningSeverity {
    Warn,
    Block,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanningBreak {
    pub start_minute: i32,
    pub day_offset: i32,
    pub duration_minutes: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanningCycle {
    pub anchor_date: NaiveDate,
    pub days: Vec<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningNamedCycle {
    #[serde(flatten)]
    pub cycle: PlanningCycle,
    pub code: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningPosition {
    pub code: String,
    pub label: String,
    pub skill_ids: Vec<String>,
    pub minimum_by_slot: BTreeMap<String, i32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningSlot {
    pub code: String,
    pub label: String,
    pub start_minute: i32,
    pub end_minute: i32,
    pub end_day_offset: i32,
    pub break_minutes: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned_breaks: Option<Vec<PlanningBreak>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanningCoverageOverride {
    pub id: String,
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekdays: Option<Vec<i32>>,
    pub slot_code: String,
    pub position_code: String,
    pub required: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_minute: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_minute: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_day_offset: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPlanningSettings {
    pub mode: PlanningMode,
    pub timezone: String,
    pub slots: Vec<PlanningSlot>,
    pub positions: Vec<PlanningPosition>,
    pub cycle: PlanningCycle,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub named_cycles: Option<Vec<PlanningNamedCycle>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_overrides: Option<Vec<PlanningCoverageOverride>>,
    pub respect_holidays: bool,
    pub coverage_weekdays: Vec<i32>,
    pub coverage_mode: PlanningCoverageMode,
    pub min_rest_minutes: i32,
    pub max_week_minutes: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rest_severity: Option<PlanningSeverity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_hours_severity: Option<PlanningSeverity>,
    #[serde(flatten)]
    pub working_time: WorkingTimeSettings,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPlanningRevision {
    pub version: i32,
    pub effective_from: NaiveDate,
    pub settings: TeamPlanningSettings,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageWindow {
    pub start_minute: i32,
    pub end_minute: i32,
    pub end_day_offset: i32,
    pub start_day_offset: i32,
    pub start: i32,
    pub end: i32,
}

pub fn planning_cycle<'a>(
    settings: &'a TeamPlanningSettings,
    cycle_code: Option<&str>,
) -> Result<&'a PlanningCycle, DomainError> {
    let Some(code) = cycle_code else {
        return Ok(&settings.cycle);
    };
    settings
        .named_cycles
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .find(|cycle| cycle.code == code)
        .map(|cycle| &cycle.cycle)
        .ok_or_else(|| {
            DomainError::new(
                "unknown_cycle",
                "Ce cycle nommé n’existe pas dans les horaires applicables. Choisissez un cycle disponible pour toute la période.",
            )
        })
}

pub fn planning_settings_at(
    revisions: &[TeamPlanningRevision],
    date: NaiveDate,
) -> Result<&TeamPlanningSettings, DomainError> {
    let mut selected: Option<&TeamPlanningRevision> = None;
    for revision in revisions {
        if revision.effective_from > date {
            continue;
        }
        if selected.is_none_or(|current| {
            revision.effective_from > current.effective_from
                || (revision.effective_from == current.effective_from && revision.version > current.version)
        }) {
            selected = Some(revision);
        }
    }
    selected
        .map(|revision| &revision.settings)
        .ok_or_else(|| DomainError::new("missing_configuration", "Aucun paramétrage ne s’applique à cette date."))
}

pub fn parse_planned_breaks(value: &serde_json::Value) -> Result<Vec<PlanningBreak>, DomainError> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    let invalid = || {
        DomainError::new(
            "invalid_planned_break",
            "Indiquez au maximum 12 pauses, avec une heure, un jour et une durée entière de 1 à 240 minutes.",
        )
    };
    let Some(items) = value.as_array() else {
        return Err(invalid());
    };
    if items.len() > 12 {
        return Err(invalid());
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(object) = item.as_object() else {
            return Err(invalid());
        };
        if object.len() != 3
            || !object.keys().all(|key| key == "startMinute" || key == "dayOffset" || key == "durationMinutes")
        {
            return Err(invalid());
        }
        let start_minute = item
            .get("startMinute")
            .and_then(serde_json::Value::as_i64)
            .filter(|value| *value >= 0 && *value <= 1439)
            .ok_or_else(invalid)?;
        let day_offset = item
            .get("dayOffset")
            .and_then(serde_json::Value::as_i64)
            .filter(|value| *value == 0 || *value == 1)
            .ok_or_else(invalid)?;
        let duration_minutes = item
            .get("durationMinutes")
            .and_then(serde_json::Value::as_i64)
            .filter(|value| *value >= 1 && *value <= 240)
            .ok_or_else(invalid)?;
        out.push(PlanningBreak {
            start_minute: start_minute as i32,
            day_offset: day_offset as i32,
            duration_minutes: duration_minutes as i32,
        });
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BreakTiming<'a> {
    pub start_minute: i32,
    pub end_minute: i32,
    pub end_day_offset: i32,
    pub break_minutes: i32,
    pub planned_breaks: Option<&'a [PlanningBreak]>,
}

pub fn validate_planned_breaks(timing: BreakTiming<'_>) -> Result<(), DomainError> {
    if let Some(b) = timing.planned_breaks
        && (b.len() > 12
            || b.iter().any(|p| {
                !(0..1440).contains(&p.start_minute)
                    || !(0..=1).contains(&p.day_offset)
                    || !(1..=240).contains(&p.duration_minutes)
            }))
    {
        return Err(err("invalid_planned_break", "Pause planifiée invalide."));
    }
    let Some(planned_breaks) = timing.planned_breaks else {
        return Ok(());
    };
    if planned_breaks.is_empty() {
        return Ok(());
    }
    let total: i32 = planned_breaks.iter().map(|pause| pause.duration_minutes).sum();
    if total != timing.break_minutes {
        return Err(DomainError::new(
            "invalid_planned_break",
            "La somme des pauses positionnées doit être égale à la durée totale de pause.",
        ));
    }
    if !(0..=1).contains(&timing.end_day_offset)
        || !(0..1440).contains(&timing.end_minute)
        || !(0..1440).contains(&timing.start_minute)
    {
        return Err(err("invalid_planned_break", "Horaires du service invalides."));
    }
    let end = timing.end_minute + timing.end_day_offset * 1440;
    let mut intervals: Vec<(i32, i32)> = planned_breaks
        .iter()
        .map(|pause| {
            let start = pause.start_minute + pause.day_offset * 1440;
            (start, start + pause.duration_minutes)
        })
        .collect();
    intervals.sort_by_key(|(start, _)| *start);
    if intervals.iter().enumerate().any(|(index, (start, pause_end))| {
        *start < timing.start_minute || *pause_end > end || (index > 0 && intervals[index - 1].1 > *start)
    }) {
        return Err(DomainError::new(
            "invalid_planned_break",
            "Placez les pauses à l’intérieur du service, sans chevauchement.",
        ));
    }
    Ok(())
}

pub fn coverage_window(slot: &PlanningSlot, override_: Option<&PlanningCoverageOverride>) -> CoverageWindow {
    let start_minute = override_.and_then(|item| item.start_minute).unwrap_or(slot.start_minute);
    let end_minute = override_.and_then(|item| item.end_minute).unwrap_or(slot.end_minute);
    let end_day_offset = override_.and_then(|item| item.end_day_offset).unwrap_or(slot.end_day_offset);
    let start_day_offset = if slot.end_day_offset == 1 && start_minute < slot.start_minute { 1 } else { 0 };
    CoverageWindow {
        start_minute,
        end_minute,
        end_day_offset,
        start_day_offset,
        start: start_minute + start_day_offset * 1440,
        end: end_minute + end_day_offset * 1440,
    }
}

pub fn coverage_override_applies(override_: &PlanningCoverageOverride, date: NaiveDate) -> bool {
    override_.start_date <= date
        && override_.end_date >= date
        && override_
            .weekdays
            .as_deref()
            .is_none_or(|weekdays| weekdays.contains(&(date.weekday().number_from_monday() as i32)))
}

fn err(code: &'static str, message: impl Into<String>) -> DomainError {
    DomainError::new(code, message)
}

fn valid_code(value: &str) -> bool {
    !value.is_empty() && value.len() <= 30 && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn check_code(value: &str) -> Result<(), DomainError> {
    if valid_code(value) { Ok(()) } else { Err(err("invalid_settings", "Code invalide.")) }
}

fn check_range(value: i32, lo: i32, hi: i32, field: &str) -> Result<(), DomainError> {
    if (lo..=hi).contains(&value) {
        Ok(())
    } else {
        Err(err("invalid_settings", format!("Réglage invalide : {field} doit être un entier entre {lo} et {hi}.")))
    }
}

fn check_weekdays(weekdays: &[i32], field: &str) -> Result<(), DomainError> {
    if weekdays.is_empty() || weekdays.len() > 7 || weekdays.iter().any(|value| !(1..=7).contains(value)) {
        return Err(err("invalid_settings", format!("{field} doit contenir au moins un jour de semaine de 1 à 7.")));
    }
    Ok(())
}

fn check_cycle(cycle: &PlanningCycle) -> Result<(), DomainError> {
    if cycle.days.is_empty() || cycle.days.len() > 84 {
        return Err(err("invalid_settings", "Le cycle doit contenir entre 1 et 84 jours."));
    }
    Ok(())
}

fn check_slot(slot: &PlanningSlot, settings: &TeamPlanningSettings) -> Result<(), DomainError> {
    check_code(&slot.code)?;
    if slot.label.trim().is_empty() || slot.label.trim().encode_utf16().count() > 60 {
        return Err(err("invalid_settings", "Libellé de créneau invalide."));
    }
    check_range(slot.start_minute, 0, 1439, "startMinute")?;
    check_range(slot.end_minute, 0, 1439, "endMinute")?;
    if !matches!(slot.end_day_offset, 0 | 1) {
        return Err(err("invalid_settings", "endDayOffset invalide."));
    }
    check_range(slot.break_minutes, 0, 240, "breakMinutes")?;
    let length = slot.end_minute + slot.end_day_offset * 1440 - slot.start_minute;
    if length <= 0 || length > 1440 || slot.break_minutes >= length {
        return Err(err(
            "invalid_slot",
            "Les horaires doivent décrire un créneau de moins de 24 h, avec une pause plus courte que sa durée.",
        ));
    }
    if let Some(planned_breaks) = &slot.planned_breaks {
        validate_planned_breaks(BreakTiming {
            start_minute: slot.start_minute,
            end_minute: slot.end_minute,
            end_day_offset: slot.end_day_offset,
            break_minutes: slot.break_minutes,
            planned_breaks: Some(planned_breaks),
        })?;
    }
    if settings.mode == PlanningMode::Office
        && (slot.end_day_offset != 0 || (slot.start_minute < 720 && slot.end_minute > 720))
    {
        return Err(err("office_half", "En bureau, séparez les créneaux du matin et de l’après-midi à midi."));
    }
    Ok(())
}

fn check_position(position: &PlanningPosition) -> Result<(), DomainError> {
    check_code(&position.code)?;
    if position.label.trim().is_empty() || position.label.trim().encode_utf16().count() > 60 {
        return Err(err("invalid_settings", "Libellé de poste invalide."));
    }
    if position.skill_ids.len() > 20 || position.skill_ids.iter().any(|skill| skill.is_empty() || skill.len() > 100) {
        return Err(err("invalid_settings", "Compétences de poste invalides."));
    }
    for (slot, required) in &position.minimum_by_slot {
        check_code(slot)?;
        check_range(*required, 0, 200, "minimumBySlot")?;
    }
    Ok(())
}

pub fn validate_coverage_overrides(settings: &TeamPlanningSettings) -> Result<(), DomainError> {
    let Some(overrides) = &settings.coverage_overrides else {
        return Ok(());
    };
    if overrides.len() > 200 {
        return Err(err("invalid_settings", "Au maximum 200 besoins datés."));
    }
    let mut ids = HashSet::new();
    for override_ in overrides {
        if override_.id.trim().is_empty() || override_.id.trim().encode_utf16().count() > 100 {
            return Err(err("invalid_settings", "Identifiant de besoin invalide."));
        }
        if !ids.insert(override_.id.as_str()) {
            return Err(err("duplicate_coverage_override", "Chaque besoin daté doit avoir un identifiant unique."));
        }
        let Some(slot) = settings.slots.iter().find(|slot| slot.code == override_.slot_code) else {
            return Err(err(
                "unknown_coverage_reference",
                "Chaque besoin daté doit désigner un créneau et un poste existants.",
            ));
        };
        if !settings.positions.iter().any(|position| position.code == override_.position_code) {
            return Err(err(
                "unknown_coverage_reference",
                "Chaque besoin daté doit désigner un créneau et un poste existants.",
            ));
        }
        if override_.end_date < override_.start_date {
            return Err(err("invalid_coverage_dates", "La fin du besoin doit suivre sa date de début."));
        }
        if let Some(weekdays) = &override_.weekdays {
            check_weekdays(weekdays, "weekdays")?;
            if HashSet::<&i32>::from_iter(weekdays).len() != weekdays.len() {
                return Err(err(
                    "invalid_coverage_weekdays",
                    "Choisissez chaque jour de semaine une seule fois pour ce besoin.",
                ));
            }
        }
        check_range(override_.required, 0, 200, "required")?;
        if let Some(value) = override_.start_minute {
            check_range(value, 0, 1439, "startMinute")?;
        }
        if let Some(value) = override_.end_minute {
            check_range(value, 0, 1439, "endMinute")?;
        }
        if let Some(value) = override_.end_day_offset
            && !matches!(value, 0 | 1)
        {
            return Err(err("invalid_settings", "endDayOffset invalide."));
        }
        let timing_fields = [override_.start_minute, override_.end_minute, override_.end_day_offset]
            .iter()
            .filter(|field| field.is_some())
            .count();
        if timing_fields != 0 && timing_fields != 3 {
            return Err(err(
                "invalid_coverage_window",
                "Précisez ensemble le début, la fin et le jour de fin de la plage requise.",
            ));
        }
        let window = coverage_window(slot, Some(override_));
        if window.start < slot.start_minute
            || window.end > slot.end_minute + slot.end_day_offset * 1440
            || window.end <= window.start
        {
            return Err(err(
                "invalid_coverage_window",
                "La plage requise doit rester dans le créneau choisi et sa fin doit suivre son début.",
            ));
        }
        let possible_days = (override_.end_date - override_.start_date).num_days().min(6);
        let mut applicable = false;
        for offset in 0..=possible_days {
            if let Some(date) = override_.start_date.checked_add_days(chrono::Days::new(offset as u64))
                && coverage_override_applies(override_, date)
            {
                applicable = true;
                break;
            }
        }
        if !applicable {
            return Err(err(
                "invalid_coverage_weekdays",
                "Aucun des jours choisis n’appartient à la période du besoin.",
            ));
        }
    }
    for index in 0..overrides.len() {
        for other in &overrides[index + 1..] {
            let current = &overrides[index];
            if current.slot_code != other.slot_code || current.position_code != other.position_code {
                continue;
            }
            let start_date = current.start_date.max(other.start_date);
            let end_date = current.end_date.min(other.end_date);
            if start_date > end_date {
                continue;
            }
            let Some(slot) = settings.slots.iter().find(|slot| slot.code == current.slot_code) else {
                continue;
            };
            let first = coverage_window(slot, Some(current));
            let second = coverage_window(slot, Some(other));
            if first.start >= second.end || second.start >= first.end {
                continue;
            }
            let days = (end_date - start_date).num_days().min(6);
            for offset in 0..=days {
                if let Some(date) = start_date.checked_add_days(chrono::Days::new(offset as u64))
                    && coverage_override_applies(current, date)
                    && coverage_override_applies(other, date)
                {
                    return Err(err(
                        "overlapping_coverage_overrides",
                        "Deux besoins du même poste et créneau se chevauchent. Séparez leurs dates, leurs jours ou leurs plages horaires.",
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Valide les paramètres reçus d’un formulaire ou relus en JSONB.
pub fn decode_settings(value: serde_json::Value) -> Result<TeamPlanningSettings, DomainError> {
    let invalid = || err("invalid_settings", "Paramètres de planning invalides.");
    let object = value.as_object().ok_or_else(invalid)?;
    if object.iter().any(|(key, v)| {
        v.is_null()
            || !matches!(
                key.as_str(),
                "mode"
                    | "timezone"
                    | "slots"
                    | "positions"
                    | "cycle"
                    | "namedCycles"
                    | "coverageOverrides"
                    | "respectHolidays"
                    | "coverageWeekdays"
                    | "coverageMode"
                    | "minRestMinutes"
                    | "maxWeekMinutes"
                    | "restSeverity"
                    | "weeklyHoursSeverity"
                    | "maxAverageWeekMinutes"
                    | "averageWeeklyHoursSeverity"
                    | "maxDayMinutes"
                    | "dayHoursSeverity"
                    | "maxConsecutiveDays"
                    | "consecutiveDaysSeverity"
                    | "minWeeklyRestMinutes"
                    | "weeklyRestSeverity"
                    | "breakAfterMinutes"
                    | "minBreakMinutes"
                    | "breakSeverity"
                    | "changeNoticeDays"
            )
    }) {
        return Err(invalid());
    }
    parse_team_planning_settings(serde_json::from_value(value).map_err(|_| invalid())?)
}
pub fn parse_team_planning_settings(mut settings: TeamPlanningSettings) -> Result<TeamPlanningSettings, DomainError> {
    let trim = |s: &mut String| *s = s.trim().to_owned();
    for slot in &mut settings.slots {
        trim(&mut slot.code);
        trim(&mut slot.label);
    }
    for position in &mut settings.positions {
        trim(&mut position.code);
        trim(&mut position.label);
        position.minimum_by_slot =
            std::mem::take(&mut position.minimum_by_slot).into_iter().map(|(k, n)| (k.trim().to_owned(), n)).collect();
    }
    for day in settings.cycle.days.iter_mut().flatten() {
        trim(day);
    }
    for cycle in settings.named_cycles.iter_mut().flatten() {
        trim(&mut cycle.code);
        trim(&mut cycle.label);
        for day in cycle.cycle.days.iter_mut().flatten() {
            trim(day);
        }
    }
    for rule in settings.coverage_overrides.iter_mut().flatten() {
        trim(&mut rule.id);
        trim(&mut rule.slot_code);
        trim(&mut rule.position_code);
    }

    if settings.timezone.is_empty() || settings.timezone.len() > 80 {
        return Err(err("invalid_settings", "Fuseau horaire invalide."));
    }
    if settings.timezone.parse::<chrono_tz::Tz>().is_err() {
        return Err(err("invalid_settings", "Fuseau horaire invalide."));
    }
    if settings.slots.is_empty() || settings.slots.len() > 8 {
        return Err(err("invalid_settings", "Entre 1 et 8 créneaux sont requis."));
    }
    if settings.positions.is_empty() || settings.positions.len() > 20 {
        return Err(err("invalid_settings", "Entre 1 et 20 postes sont requis."));
    }
    check_weekdays(&settings.coverage_weekdays, "coverageWeekdays")?;
    check_range(settings.min_rest_minutes, 0, 2880, "minRestMinutes")?;
    check_range(settings.max_week_minutes, 60, 10080, "maxWeekMinutes")?;
    validate_working_time_settings(&settings.working_time)?;
    check_cycle(&settings.cycle)?;
    if let Some(named_cycles) = &settings.named_cycles {
        if named_cycles.len() > 20 {
            return Err(err("invalid_settings", "Au maximum 20 cycles nommés."));
        }
        for named_cycle in named_cycles {
            check_code(&named_cycle.code)?;
            if named_cycle.label.trim().is_empty() || named_cycle.label.trim().encode_utf16().count() > 60 {
                return Err(err("invalid_settings", "Libellé de cycle invalide."));
            }
            check_cycle(&named_cycle.cycle)?;
        }
    }
    if HashSet::<&str>::from_iter(settings.slots.iter().map(|slot| slot.code.as_str())).len() != settings.slots.len()
        || HashSet::<&str>::from_iter(settings.positions.iter().map(|position| position.code.as_str())).len()
            != settings.positions.len()
    {
        return Err(err("duplicate_code", "Chaque créneau et chaque poste doivent avoir un code unique."));
    }
    if let Some(named_cycles) = &settings.named_cycles
        && HashSet::<&str>::from_iter(named_cycles.iter().map(|cycle| cycle.code.as_str())).len() != named_cycles.len()
    {
        return Err(err("duplicate_cycle", "Chaque cycle nommé doit avoir un code unique."));
    }
    let slot_codes: HashSet<&str> = settings.slots.iter().map(|slot| slot.code.as_str()).collect();
    let mut cycles = vec![&settings.cycle];
    if let Some(named_cycles) = &settings.named_cycles {
        cycles.extend(named_cycles.iter().map(|cycle| &cycle.cycle));
    }
    if cycles
        .iter()
        .any(|cycle| cycle.days.iter().any(|day| day.as_deref().is_some_and(|code| !slot_codes.contains(code))))
        || settings
            .positions
            .iter()
            .any(|position| position.minimum_by_slot.keys().any(|slot| !slot_codes.contains(slot.as_str())))
    {
        return Err(err("unknown_slot", "Un créneau du cycle ou d’un seuil n’existe plus."));
    }
    for slot in &settings.slots {
        check_slot(slot, &settings)?;
    }
    for position in &settings.positions {
        check_position(position)?;
    }
    validate_coverage_overrides(&settings)?;
    Ok(settings)
}

pub fn default_team_planning_settings(today: NaiveDate, timezone: Option<&str>) -> TeamPlanningSettings {
    TeamPlanningSettings {
        mode: PlanningMode::Office,
        timezone: timezone.unwrap_or("Europe/Paris").to_string(),
        slots: vec![
            PlanningSlot {
                code: "AM".to_string(),
                label: "Matin".to_string(),
                start_minute: 540,
                end_minute: 720,
                end_day_offset: 0,
                break_minutes: 0,
                planned_breaks: None,
            },
            PlanningSlot {
                code: "PM".to_string(),
                label: "Après-midi".to_string(),
                start_minute: 780,
                end_minute: 1020,
                end_day_offset: 0,
                break_minutes: 0,
                planned_breaks: None,
            },
        ],
        positions: vec![PlanningPosition {
            code: "GENERAL".to_string(),
            label: "Équipe".to_string(),
            skill_ids: Vec::new(),
            minimum_by_slot: BTreeMap::from([("AM".to_string(), 1), ("PM".to_string(), 1)]),
        }],
        cycle: PlanningCycle {
            anchor_date: today,
            days: vec![
                Some("AM".to_string()),
                Some("AM".to_string()),
                Some("AM".to_string()),
                Some("AM".to_string()),
                Some("AM".to_string()),
                None,
                None,
            ],
        },
        named_cycles: None,
        coverage_overrides: None,
        respect_holidays: true,
        coverage_weekdays: vec![1, 2, 3, 4, 5],
        coverage_mode: PlanningCoverageMode::Warn,
        min_rest_minutes: 660,
        max_week_minutes: 2880,
        rest_severity: None,
        weekly_hours_severity: None,
        working_time: WorkingTimeSettings::default(),
    }
}

pub fn shifted_cycle_codes(previous: &TeamPlanningSettings, next: &TeamPlanningSettings) -> Vec<Option<String>> {
    if previous.mode != PlanningMode::Cycle || next.mode != PlanningMode::Cycle {
        return Vec::new();
    }
    let mut shifted = Vec::new();
    if previous.cycle != next.cycle {
        shifted.push(None);
    }
    for old in previous.named_cycles.iter().flatten() {
        if !next.named_cycles.iter().flatten().any(|c| c.code == old.code && c.cycle == old.cycle) {
            shifted.push(Some(old.code.clone()));
        }
    }
    shifted
}
pub fn planning_settings_differ_on(
    previous: &[TeamPlanningRevision],
    next: &[TeamPlanningRevision],
    start: NaiveDate,
    end: NaiveDate,
) -> bool {
    if start > end {
        return false;
    }
    // Le paramétrage ne peut changer qu’à la prise d’effet d’une révision.
    std::iter::once(start)
        .chain(previous.iter().chain(next).map(|r| r.effective_from).filter(|d| *d > start && *d <= end))
        .any(|d| planning_settings_at(previous, d).ok() != planning_settings_at(next, d).ok())
}
#[cfg(test)]
mod tests {
    use super::*;

    fn date() -> NaiveDate {
        NaiveDate::from_ymd_opt(2030, 1, 7).unwrap()
    }

    fn settings() -> TeamPlanningSettings {
        default_team_planning_settings(date(), None)
    }

    fn break_json(start: i64, offset: i64, duration: i64) -> serde_json::Value {
        serde_json::json!({
            "startMinute": start,
            "dayOffset": offset,
            "durationMinutes": duration
        })
    }

    #[test]
    fn defaults_are_valid_and_cycle_is_default() {
        let settings = settings();
        assert_eq!(parse_team_planning_settings(settings.clone()).unwrap(), settings);
        assert_eq!(planning_cycle(&settings, None).unwrap(), &settings.cycle);
        assert_eq!(planning_cycle(&settings, Some("missing")).unwrap_err().code, "unknown_cycle");
    }

    #[test]
    fn planned_breaks_parse_strictness() {
        assert_eq!(parse_planned_breaks(&serde_json::Value::Null).unwrap(), vec![]);
        assert_eq!(
            parse_planned_breaks(&serde_json::json!([break_json(720, 0, 30)])).unwrap(),
            vec![PlanningBreak { start_minute: 720, day_offset: 0, duration_minutes: 30 }]
        );
        assert!(
            parse_planned_breaks(&serde_json::json!([{
                "startMinute": 720,
                "dayOffset": 0,
                "durationMinutes": 30,
                "extra": 1
            }]))
            .is_err()
        );
        assert!(parse_planned_breaks(&serde_json::json!([break_json(1440, 0, 30)])).is_err());
        assert!(parse_planned_breaks(&serde_json::json!([break_json(720, 2, 30)])).is_err());
    }

    #[test]
    fn planned_breaks_validate_sum_and_overlap() {
        let valid = BreakTiming {
            start_minute: 540,
            end_minute: 1020,
            end_day_offset: 0,
            break_minutes: 30,
            planned_breaks: Some(&[PlanningBreak { start_minute: 720, day_offset: 0, duration_minutes: 30 }]),
        };
        assert!(validate_planned_breaks(valid.clone()).is_ok());
        assert_eq!(
            validate_planned_breaks(BreakTiming { break_minutes: 20, ..valid }).unwrap_err().code,
            "invalid_planned_break"
        );
        assert!(
            validate_planned_breaks(BreakTiming {
                planned_breaks: Some(&[
                    PlanningBreak { start_minute: 720, day_offset: 0, duration_minutes: 20 },
                    PlanningBreak { start_minute: 730, day_offset: 0, duration_minutes: 10 },
                ]),
                break_minutes: 30,
                ..valid
            })
            .is_err()
        );
    }

    #[test]
    fn settings_at_picks_latest_and_higher_version() {
        let first = TeamPlanningRevision { version: 1, effective_from: date(), settings: settings() };
        let mut second_settings = settings();
        second_settings.min_rest_minutes = 720;
        let second = TeamPlanningRevision { version: 3, effective_from: date(), settings: second_settings };
        let revisions = [first, second];
        assert_eq!(planning_settings_at(&revisions, date()).unwrap().min_rest_minutes, 720);
        assert_eq!(
            planning_settings_at(&revisions, date() - chrono::Duration::days(1)).unwrap_err().code,
            "missing_configuration"
        );
    }

    #[test]
    fn coverage_window_and_applicability() {
        let settings = settings();
        let slot = &settings.slots[0];
        let override_ = PlanningCoverageOverride {
            id: "need".to_string(),
            start_date: date(),
            end_date: date(),
            weekdays: None,
            slot_code: "AM".to_string(),
            position_code: "GENERAL".to_string(),
            required: 1,
            start_minute: Some(600),
            end_minute: Some(660),
            end_day_offset: Some(0),
        };
        let window = coverage_window(slot, Some(&override_));
        assert_eq!((window.start, window.end), (600, 660));
        assert!(coverage_override_applies(&override_, date()));
        assert!(!coverage_override_applies(&override_, date() + chrono::Duration::days(1)));
    }

    #[test]
    fn coverage_overrides_reject_duplicates_and_overlap() {
        let mut settings = settings();
        let make = |id: &str, start: i32, end: i32, weekday: Option<i32>| PlanningCoverageOverride {
            id: id.to_string(),
            start_date: date(),
            end_date: date(),
            weekdays: weekday.map(|value| vec![value]),
            slot_code: "AM".to_string(),
            position_code: "GENERAL".to_string(),
            required: 1,
            start_minute: Some(start),
            end_minute: Some(end),
            end_day_offset: Some(0),
        };
        settings.coverage_overrides = Some(vec![make("first", 600, 660, None), make("first", 660, 700, None)]);
        assert_eq!(parse_team_planning_settings(settings.clone()).unwrap_err().code, "duplicate_coverage_override");
        settings.coverage_overrides = Some(vec![make("first", 600, 660, None), make("second", 659, 700, None)]);
        assert_eq!(parse_team_planning_settings(settings).unwrap_err().code, "overlapping_coverage_overrides");
    }

    #[test]
    fn revisions_only_apply_on_their_effective_date() {
        let current = TeamPlanningRevision { version: 1, effective_from: date(), settings: settings() };
        let mut future = current.clone();
        future.version = 2;
        future.effective_from = date().succ_opt().unwrap();
        future.settings.respect_holidays = false;
        let next = [future.clone(), current.clone()];
        assert!(!planning_settings_differ_on(std::slice::from_ref(&current), &next, date(), date()));
        assert!(planning_settings_differ_on(&[current], &next, date(), future.effective_from));
    }
    #[test]
    fn named_and_default_cycles() {
        let mut s = settings();
        s.mode = PlanningMode::Cycle;
        s.named_cycles =
            Some(vec![PlanningNamedCycle { cycle: s.cycle.clone(), code: "jour".into(), label: "Jour".into() }]);
        let mut next = decode_settings(serde_json::json!(&s)).unwrap();
        assert_eq!(next, s);
        next.cycle.days.rotate_left(1);
        next.named_cycles = None;
        assert_eq!(shifted_cycle_codes(&s, &next), [None, Some("jour".into())]);
        let mut invalid = serde_json::json!(s);
        invalid["extra"] = serde_json::json!(false);
        assert!(decode_settings(invalid).is_err());
    }
}

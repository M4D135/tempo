use crate::DomainError;
use crate::membership::{TeamMembership, team_membership_overlaps};
pub use crate::planning_settings::{
    BreakTiming, PlanningCycle, TeamPlanningRevision, TeamPlanningSettings, planning_cycle, planning_settings_at,
    validate_planned_breaks,
};
use crate::presence::PresenceRequest;
use crate::shift_time::{
    CivilTimeAdjustment, ResolvedTime, civil_minute_of, civil_time_to_instant, resolve_civil_time,
};

use chrono::{Duration, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

pub use crate::planning_settings::CoverageWindow;
pub use crate::planning_settings::PlanningBreak;
pub use crate::planning_settings::PlanningCoverageOverride;
pub use crate::planning_settings::PlanningMode;
pub use crate::planning_settings::PlanningPosition;
pub use crate::planning_settings::PlanningSlot;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningMember {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_team_id: Option<String>,
    pub memberships: Vec<TeamMembership>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<Vec<crate::duration::ScheduleDay>>,
    #[serde(default)]
    pub holidays: BTreeSet<NaiveDate>,
    pub requests: Vec<PresenceRequest>,
    #[serde(default)]
    pub skill_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_validity: Option<BTreeMap<String, serde_json::Value>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningCycleAssignment {
    pub user_id: String,
    pub start_date: NaiveDate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_date: Option<NaiveDate>,
    pub offset: i32,
    pub position_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle_code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningShift {
    pub id: String,
    pub team_id: String,
    pub user_id: String,
    pub date: NaiveDate,
    pub slot_code: String,
    pub position_code: String,
    pub start_minute: i32,
    pub end_minute: i32,
    pub end_day_offset: i32,
    pub break_minutes: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned_breaks: Option<Vec<PlanningBreak>>,
    #[serde(default)]
    pub required_skill_ids: Vec<String>,
    pub time_zone: String,
    pub starts_at: i64,
    pub ends_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShiftBreakTiming {
    pub starts_at: i64,
    pub ends_at: i64,
    pub break_minutes: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<NaiveDate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_minute: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_minute: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_day_offset: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned_breaks: Option<Vec<PlanningBreak>>,
}

impl ShiftBreakTiming {
    pub fn from_shift(shift: &PlanningShift) -> Self {
        Self {
            starts_at: shift.starts_at,
            ends_at: shift.ends_at,
            break_minutes: shift.break_minutes,
            date: Some(shift.date),
            start_minute: Some(shift.start_minute),
            end_minute: Some(shift.end_minute),
            end_day_offset: Some(shift.end_day_offset),
            time_zone: Some(shift.time_zone.clone()),
            planned_breaks: shift.planned_breaks.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MinuteInterval {
    pub start: i64,
    pub end: i64,
}

pub fn team_shift_interval(shift: &ShiftBreakTiming) -> Result<MinuteInterval, DomainError> {
    if shift.ends_at <= shift.starts_at {
        return Err(DomainError::new("invalid_instant", "Les instants du créneau sont invalides."));
    }
    Ok(MinuteInterval { start: shift.starts_at.div_euclid(60_000), end: shift.ends_at.div_euclid(60_000) })
}

fn add_days(date: NaiveDate, days: i32) -> Result<NaiveDate, DomainError> {
    date.checked_add_signed(Duration::days(days as i64))
        .ok_or_else(|| DomainError::new("invalid_shift_date", "La date du service est invalide."))
}

fn breaks_or_empty(timing: &ShiftBreakTiming) -> Vec<PlanningBreak> {
    timing.planned_breaks.clone().unwrap_or_default()
}

pub fn validate_shift_breaks(timing: &ShiftBreakTiming) -> Result<(), DomainError> {
    let Some(planned_breaks) = &timing.planned_breaks else {
        return Ok(());
    };
    if planned_breaks.is_empty() {
        return Ok(());
    }
    let (Some(start_minute), Some(end_minute), Some(end_day_offset)) =
        (timing.start_minute, timing.end_minute, timing.end_day_offset)
    else {
        return Err(DomainError::new(
            "invalid_planned_break",
            "Les pauses positionnées nécessitent la date, les horaires et le fuseau du service.",
        ));
    };
    validate_planned_breaks(BreakTiming {
        start_minute,
        end_minute,
        end_day_offset,
        break_minutes: timing.break_minutes,
        planned_breaks: Some(planned_breaks),
    })
}

pub fn planned_break_intervals(shift: &ShiftBreakTiming) -> Result<Vec<MinuteInterval>, DomainError> {
    let planned = breaks_or_empty(shift);
    if planned.is_empty() {
        return Ok(vec![]);
    }
    let (Some(date), Some(time_zone), Some(_), Some(_), Some(_)) =
        (shift.date, shift.time_zone.as_deref(), shift.start_minute, shift.end_minute, shift.end_day_offset)
    else {
        return Err(DomainError::new(
            "invalid_planned_break",
            "Les pauses positionnées nécessitent la date, les horaires et le fuseau du service.",
        ));
    };
    validate_shift_breaks(shift)?;
    let interval = team_shift_interval(shift)?;
    let mut pauses: Vec<MinuteInterval> = Vec::new();
    for pause in planned {
        let start = resolve_civil_time(add_days(date, pause.day_offset)?, pause.start_minute, time_zone)
            .map_err(|e| DomainError::new("invalid_planned_break", format!("Pause invalide : {}", e.message)))?
            .instant
            .div_euclid(60_000);
        pauses.push(MinuteInterval { start, end: start + pause.duration_minutes as i64 });
    }
    pauses.sort_by_key(|p| p.start);
    if pauses
        .iter()
        .enumerate()
        .any(|(i, p)| p.start < interval.start || p.end > interval.end || (i > 0 && pauses[i - 1].end > p.start))
    {
        return Err(DomainError::new(
            "invalid_planned_break",
            "Les pauses doivent rester dans le service et ne pas se chevaucher en durée réelle, changement d’heure compris.",
        ));
    }
    Ok(pauses)
}

pub fn team_shift_working_intervals(shift: &ShiftBreakTiming) -> Result<Vec<MinuteInterval>, DomainError> {
    let interval = team_shift_interval(shift)?;
    let mut out = Vec::new();
    let mut cursor = interval.start;
    for pause in planned_break_intervals(shift)? {
        if pause.start > cursor {
            out.push(MinuteInterval { start: cursor, end: pause.start });
        }
        cursor = cursor.max(pause.end);
    }
    if cursor < interval.end {
        out.push(MinuteInterval { start: cursor, end: interval.end });
    }
    Ok(out)
}

pub fn team_shift_minutes(shift: &ShiftBreakTiming) -> Result<i32, DomainError> {
    let interval = team_shift_interval(shift)?;
    let elapsed = interval.end - interval.start;
    if shift.break_minutes < 0 || (shift.break_minutes as i64) >= elapsed {
        return Err(DomainError::new(
            "invalid_shift_duration",
            format!(
                "Le créneau{} doit conserver une durée réelle travaillée positive. Réduisez la pause ou modifiez les horaires : la pause doit être plus courte que la durée écoulée, changement d’heure compris.",
                shift.date.map(|d| format!(" du {d}")).unwrap_or_default()
            ),
        ));
    }
    if shift.planned_breaks.is_some() {
        planned_break_intervals(shift)?;
    }
    Ok((elapsed - shift.break_minutes as i64) as i32)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DstAdjustmentKind {
    Start,
    End,
    Break,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningDstAdjustment {
    pub kind: DstAdjustmentKind,
    pub civil_minute: i32,
    pub adjustment: CivilTimeAdjustment,
    pub placed_minute: i32,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningShiftDstInput {
    pub date: NaiveDate,
    pub time_zone: String,
    pub start_minute: i32,
    pub end_minute: i32,
    pub end_day_offset: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned_breaks: Option<Vec<PlanningBreak>>,
}

pub fn local_civil_minute(instant: i64, time_zone: &str) -> Result<i32, DomainError> {
    civil_minute_of(instant, time_zone)
}
pub fn placed_civil_minute(resolution: &ResolvedTime, civil_minute: i32, time_zone: &str) -> Result<i32, DomainError> {
    if resolution.adjustment == Some(CivilTimeAdjustment::FirstOccurrence) {
        Ok(civil_minute)
    } else {
        civil_minute_of(resolution.instant, time_zone)
    }
}
fn dst_hhmm(minute: i32) -> String {
    format!("{:02}:{:02}", minute.div_euclid(60), minute.rem_euclid(60))
}

pub fn planning_shift_dst_adjustments(input: &PlanningShiftDstInput) -> Vec<PlanningDstAdjustment> {
    let mut out = Vec::new();
    let mut check = |kind: DstAdjustmentKind, date: NaiveDate, minute: i32| {
        if let Ok(res) = resolve_civil_time(date, minute, &input.time_zone)
            && let Some(adjustment) = res.adjustment
            && let Ok(placed) = placed_civil_minute(&res, minute, &input.time_zone)
        {
            out.push(PlanningDstAdjustment { kind, civil_minute: minute, adjustment, placed_minute: placed });
        }
    };
    check(DstAdjustmentKind::Start, input.date, input.start_minute);
    if let Ok(d) = add_days(input.date, input.end_day_offset) {
        check(DstAdjustmentKind::End, d, input.end_minute);
    }
    for pause in input.planned_breaks.clone().unwrap_or_default() {
        if let Ok(d) = add_days(input.date, pause.day_offset) {
            check(DstAdjustmentKind::Break, d, pause.start_minute);
        }
    }
    out
}
pub fn dst_adjustments_for_shift(shift: &PlanningShift) -> Vec<PlanningDstAdjustment> {
    planning_shift_dst_adjustments(&PlanningShiftDstInput {
        date: shift.date,
        time_zone: shift.time_zone.clone(),
        start_minute: shift.start_minute,
        end_minute: shift.end_minute,
        end_day_offset: shift.end_day_offset,
        planned_breaks: shift.planned_breaks.clone(),
    })
}
pub fn planning_dst_adjustment_message(a: &PlanningDstAdjustment) -> String {
    let (subject, verb) = match a.kind {
        DstAdjustmentKind::Start => ("le début", "placé"),
        DstAdjustmentKind::End => ("la fin", "placée"),
        DstAdjustmentKind::Break => ("la pause", "placée"),
    };
    if a.adjustment == CivilTimeAdjustment::FirstOccurrence {
        format!(
            "Changement d’heure : {subject} de {} est {verb} sur la première occurrence de cette heure.",
            dst_hhmm(a.civil_minute)
        )
    } else {
        format!(
            "Changement d’heure : {subject} de {} est {verb} à {}.",
            dst_hhmm(a.civil_minute),
            dst_hhmm(a.placed_minute)
        )
    }
}
pub fn coverage_dst_message(
    position_label: &str,
    slot_label: &str,
    bound: &str,
    adjustment: CivilTimeAdjustment,
    civil_minute: i32,
    placed_minute: i32,
) -> String {
    let verb = if bound == "start" { "commence" } else { "finit" };
    let placement = if adjustment == CivilTimeAdjustment::FirstOccurrence {
        "placée sur la première occurrence".to_string()
    } else {
        format!("placée à {}", dst_hhmm(placed_minute))
    };
    format!(
        "Changement d’heure : la plage requise de {position_label} · {slot_label} {verb} à {}, {placement}.",
        dst_hhmm(civil_minute)
    )
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Availability {
    Holiday,
    NotScheduled,
}

pub fn planned_service_availability(
    member: &PlanningMember,
    date: NaiveDate,
    start_minute: i32,
    respect_holidays: bool,
    mode: PlanningMode,
) -> Option<Availability> {
    if respect_holidays && member.holidays.contains(&date) {
        return Some(Availability::Holiday);
    }
    if mode == PlanningMode::Office {
        let half = if start_minute < 720 {
            crate::presence::PresenceHalf::Morning
        } else {
            crate::presence::PresenceHalf::Afternoon
        };
        if !crate::presence::is_scheduled_half(member.schedule.as_deref(), date, half) {
            return Some(Availability::NotScheduled);
        }
    }
    None
}

pub fn belongs_to_planning_team(member: &PlanningMember, team_id: &str, date: NaiveDate) -> bool {
    if member.primary_team_id.as_deref() == Some(team_id) {
        return true;
    }
    member.memberships.iter().any(|m| {
        m.team_id == team_id
            && team_membership_overlaps(
                &m.period,
                &crate::membership::ReferencePeriod { start: date.to_string(), end: date.to_string() },
            )
            .unwrap_or(false)
    })
}

pub fn validate_planning_range(start: NaiveDate, end: NaiveDate, today: Option<NaiveDate>) -> Result<(), DomainError> {
    if end < start || (end - start).num_days() > 61 {
        return Err(DomainError::new("invalid_range", "Choisissez une période de 1 à 62 jours."));
    }
    if let Some(today) = today
        && start <= today
    {
        return Err(DomainError::new(
            "past_planning",
            "Un nouveau planning commence au plus tôt demain ; le passé et la journée en cours sont conservés.",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratePlanningInput {
    pub team_id: String,
    pub start: NaiveDate,
    pub end: NaiveDate,
    pub settings: TeamPlanningSettings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revisions: Option<Vec<TeamPlanningRevision>>,
    pub members: Vec<PlanningMember>,
    pub assignments: Vec<PlanningCycleAssignment>,
}

pub fn generate_team_planning(input: &GeneratePlanningInput) -> Result<Vec<PlanningShift>, DomainError> {
    validate_planning_range(input.start, input.end, None)?;
    let mut shifts = Vec::new();
    let latest: HashMap<_, _> = input.members.iter().map(|m| (&m.id, m)).collect();
    let mut seen: HashSet<String> = HashSet::new();
    for member in &input.members {
        if !seen.insert(member.id.clone()) {
            continue;
        }
        let member = latest[&member.id];
        let mut date = input.start;
        while date <= input.end {
            let settings = if let Some(revisions) = &input.revisions {
                planning_settings_at(revisions, date)?
            } else {
                &input.settings
            };
            if belongs_to_planning_team(member, &input.team_id, date)
                && !(settings.respect_holidays && member.holidays.contains(&date))
            {
                let assignments: Vec<_> = input
                    .assignments
                    .iter()
                    .filter(|a| a.user_id == member.id && a.start_date <= date && a.end_date.is_none_or(|e| e >= date))
                    .collect();
                if assignments.len() > 1 {
                    return Err(DomainError::new(
                        "overlapping_assignments",
                        "Deux affectations de cycle se chevauchent pour une personne.",
                    ));
                }
                let assignment = assignments.first();
                let position_code = assignment
                    .map(|a| a.position_code.clone())
                    .unwrap_or_else(|| settings.positions.first().map(|p| p.code.clone()).unwrap_or_default());
                let Some(position) = settings.positions.iter().find(|p| p.code == position_code) else {
                    return Err(DomainError::new(
                        "unknown_position",
                        "Un poste affecté n’existe plus. Mettez à jour ses affectations.",
                    ));
                };
                let mut slots: Vec<&PlanningSlot> = Vec::new();
                if settings.mode == crate::planning_settings::PlanningMode::Office {
                    for slot in &settings.slots {
                        let half = if slot.start_minute < 720 {
                            crate::presence::PresenceHalf::Morning
                        } else {
                            crate::presence::PresenceHalf::Afternoon
                        };
                        if crate::presence::is_scheduled_half(member.schedule.as_deref(), date, half) {
                            slots.push(slot);
                        }
                    }
                } else {
                    let Some(assignment) = assignment else {
                        return Err(DomainError::new(
                            "missing_assignment",
                            "Affectez chaque membre de l’équipe à un cycle pour cette période avant de générer.",
                        ));
                    };
                    let cycle = planning_cycle(settings, assignment.cycle_code.as_deref())?;
                    if !(0..=83).contains(&assignment.offset) {
                        return Err(DomainError::new(
                            "invalid_cycle_offset",
                            "Le décalage du cycle doit être un entier de 0 à 83 jours.",
                        ));
                    }
                    if cycle.days.is_empty() {
                        return Err(DomainError::new(
                            "invalid_settings",
                            "Le cycle doit contenir au moins une journée.",
                        ));
                    }
                    let index = ((date - cycle.anchor_date).num_days() as i32 + assignment.offset)
                        .rem_euclid(cycle.days.len() as i32) as usize;
                    let code = &cycle.days[index];
                    slots = settings.slots.iter().filter(|s| code.as_deref() == Some(s.code.as_str())).collect();
                }
                for slot in slots {
                    let starts_at = resolve_civil_time(date, slot.start_minute, &settings.timezone)?.instant;
                    let ends_at =
                        resolve_civil_time(add_days(date, slot.end_day_offset)?, slot.end_minute, &settings.timezone)?
                            .instant;
                    let shift = PlanningShift {
                        id: format!("{}:{}:{}", member.id, date, slot.code),
                        team_id: input.team_id.clone(),
                        user_id: member.id.clone(),
                        date,
                        slot_code: slot.code.clone(),
                        position_code: position_code.clone(),
                        start_minute: slot.start_minute,
                        end_minute: slot.end_minute,
                        end_day_offset: slot.end_day_offset,
                        break_minutes: slot.break_minutes,
                        planned_breaks: slot.planned_breaks.clone(),
                        required_skill_ids: position.skill_ids.clone(),
                        time_zone: settings.timezone.clone(),
                        starts_at,
                        ends_at,
                    };
                    team_shift_minutes(&ShiftBreakTiming::from_shift(&shift))?;
                    shifts.push(shift);
                }
            }
            if date == input.end {
                break;
            }
            date += Duration::days(1);
        }
    }
    Ok(shifts)
}

pub fn working_time_shift(
    shift: &PlanningShift,
    worked_minutes: i32,
) -> Result<crate::working_time::WorkingTimeShift, DomainError> {
    let timing = ShiftBreakTiming::from_shift(shift);
    let interval = team_shift_interval(&timing)?;
    let breaks = planned_break_intervals(&timing)?
        .into_iter()
        .map(|i| crate::working_time::WorkingTimeBreak { start: i.start, end: i.end })
        .collect::<Vec<_>>();
    Ok(crate::working_time::WorkingTimeShift {
        id: shift.id.clone(),
        date: shift.date,
        start: interval.start,
        end: interval.end,
        worked_minutes,
        break_minutes: shift.break_minutes,
        breaks: if breaks.is_empty() { None } else { Some(breaks) },
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShiftAbsence {
    Confirmed,
    Pending,
}

pub fn planning_shift_absence(
    shift: &PlanningShift,
    requests: &[PresenceRequest],
) -> Result<Option<ShiftAbsence>, DomainError> {
    if requests.is_empty() {
        return Ok(None);
    }
    let interval = team_shift_interval(&ShiftBreakTiming::from_shift(shift))?;
    let mut pending = false;
    if !(0..=1).contains(&shift.end_day_offset) {
        return Err(DomainError::new("invalid_slot", "Fin du service invalide."));
    }
    for offset in 0..=shift.end_day_offset {
        let date = add_days(shift.date, offset)?;
        for (half, start_minute, end_minute) in
            [(crate::presence::PresenceHalf::Morning, 0, 720), (crate::presence::PresenceHalf::Afternoon, 720, 0)]
        {
            let start = civil_time_to_instant(date, start_minute, &shift.time_zone)?.div_euclid(60_000);
            let end_date = if half == crate::presence::PresenceHalf::Morning { date } else { add_days(date, 1)? };
            let end = civil_time_to_instant(end_date, end_minute, &shift.time_zone)?.div_euclid(60_000);
            if interval.start >= end || interval.end <= start {
                continue;
            }
            for request in requests {
                if crate::presence::request_covers_half_str(request, date, half) {
                    if matches!(request.status.as_str(), "APPROVED" | "CANCELLATION_PENDING" | "SHORTEN_PENDING") {
                        return Ok(Some(ShiftAbsence::Confirmed));
                    }
                    if matches!(request.status.as_str(), "PENDING" | "CHANGES_REQUESTED") {
                        pending = true;
                    }
                }
            }
        }
    }
    Ok(pending.then_some(ShiftAbsence::Pending))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }
    fn timing(date: &str, sm: i32, em: i32, off: i32, br: i32, breaks: Option<Vec<PlanningBreak>>) -> ShiftBreakTiming {
        let starts_at = civil_time_to_instant(d(date), sm, "Europe/Paris").unwrap();
        let ends_at = civil_time_to_instant(d(date) + Duration::days(off as i64), em, "Europe/Paris").unwrap();
        ShiftBreakTiming {
            starts_at,
            ends_at,
            break_minutes: br,
            date: Some(d(date)),
            start_minute: Some(sm),
            end_minute: Some(em),
            end_day_offset: Some(off),
            time_zone: Some("Europe/Paris".into()),
            planned_breaks: breaks,
        }
    }
    #[test]
    fn nights_dst() {
        assert_eq!(team_shift_minutes(&timing("2026-03-28", 1320, 360, 1, 0, None)).unwrap(), 420);
        assert_eq!(team_shift_minutes(&timing("2026-10-24", 1320, 360, 1, 0, None)).unwrap(), 540);
        assert_eq!(
            team_shift_minutes(&timing("2030-03-31", 90, 210, 0, 90, None)).unwrap_err().code,
            "invalid_shift_duration"
        );
    }
    #[test]
    fn breaks_and_working_intervals() {
        let t = timing(
            "2030-01-07",
            540,
            1020,
            0,
            30,
            Some(vec![PlanningBreak { start_minute: 720, day_offset: 0, duration_minutes: 30 }]),
        );
        assert_eq!(team_shift_minutes(&t).unwrap(), 450);
        let iv = team_shift_working_intervals(&t).unwrap();
        assert_eq!(iv.len(), 2);
        assert_eq!(iv[1].start - iv[0].end, 30);
        let bad = timing(
            "2030-01-07",
            540,
            1020,
            0,
            20,
            Some(vec![PlanningBreak { start_minute: 720, day_offset: 0, duration_minutes: 30 }]),
        );
        assert_eq!(team_shift_minutes(&bad).unwrap_err().code, "invalid_planned_break");
    }
    #[test]
    fn cycle_generation() {
        let mut settings = crate::planning_settings::default_team_planning_settings(d("2030-01-07"), None);
        settings.mode = crate::planning_settings::PlanningMode::Cycle;
        settings.respect_holidays = false;
        settings.slots = vec![PlanningSlot {
            code: "N".into(),
            label: "Nuit".into(),
            start_minute: 1320,
            end_minute: 360,
            end_day_offset: 1,
            break_minutes: 0,
            planned_breaks: None,
        }];
        settings.positions = vec![PlanningPosition {
            code: "P".into(),
            label: "Poste".into(),
            skill_ids: vec!["skill".into()],
            minimum_by_slot: BTreeMap::from([("N".into(), 1)]),
        }];
        settings.cycle = PlanningCycle { anchor_date: d("2030-01-07"), days: vec![Some("N".into()), None] };
        let member = PlanningMember {
            id: "person".into(),
            primary_team_id: Some("team".into()),
            memberships: vec![],
            schedule: Some(crate::duration::default_schedule()),
            holidays: BTreeSet::new(),
            requests: vec![],
            skill_ids: vec!["skill".into()],
            skill_validity: None,
        };
        let rows = generate_team_planning(&GeneratePlanningInput {
            team_id: "team".into(),
            start: d("2030-01-07"),
            end: d("2030-01-10"),
            settings,
            revisions: None,
            members: vec![member],
            assignments: vec![PlanningCycleAssignment {
                user_id: "person".into(),
                start_date: d("2030-01-07"),
                end_date: None,
                offset: 1,
                position_code: "P".into(),
                cycle_code: None,
            }],
        })
        .unwrap();
        assert_eq!(rows.iter().map(|r| r.date).collect::<Vec<_>>(), vec![d("2030-01-08"), d("2030-01-10")]);
    }
}

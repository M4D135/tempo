use crate::DomainError;
use crate::coverage::skill_valid_for_period;

use crate::notice::{ChangeNoticeInput, NoticeShift, change_notice_issues};
use crate::planning::{
    Availability, PlanningMember, PlanningShift, ShiftAbsence, ShiftBreakTiming, belongs_to_planning_team,
    dst_adjustments_for_shift, planned_service_availability, planning_dst_adjustment_message, planning_shift_absence,
    team_shift_interval, team_shift_minutes, team_shift_working_intervals,
};
use crate::planning_settings::{
    PlanningMode, TeamPlanningRevision, TeamPlanningSettings, coverage_override_applies, coverage_window,
    planning_settings_at,
};

use crate::shift_time::{CivilTimeAdjustment, civil_minute_of, resolve_civil_time};
use crate::working_time::{WorkingTimeIssueInput, working_time_issues, working_time_rules};
use chrono::{Datelike, Duration, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlanningIssueLevel {
    Block,
    Warn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningIssue {
    pub code: String,
    pub level: PlanningIssueLevel,
    pub message: String,
    pub date: NaiveDate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shift_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_publication: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningCoverage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_minute: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_minute: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_day_offset: Option<i32>,
    pub date: NaiveDate,
    pub slot_code: String,
    pub position_code: String,
    pub required: i32,
    pub assigned: i64,
    pub available: i64,
    pub tentative: i64,
    pub confirmed_below: bool,
    pub below: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningSimulation {
    pub issues: Vec<PlanningIssue>,
    pub coverage: Vec<PlanningCoverage>,
    pub can_publish: bool,
    pub total_minutes: i64,
    pub shift_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningChangeNotice {
    pub previous: Vec<PlanningShift>,
    pub published_dates: Vec<NaiveDate>,
    pub now: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulateTeamPlanningInput {
    pub team_id: String,
    pub start: NaiveDate,
    pub end: NaiveDate,
    pub settings: TeamPlanningSettings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revisions: Option<Vec<TeamPlanningRevision>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage_dates: Option<HashSet<NaiveDate>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub as_of: Option<i64>,
    pub shifts: Vec<PlanningShift>,
    pub members: Vec<PlanningMember>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub neighbouring_shifts: Option<Vec<PlanningShift>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_notice: Option<PlanningChangeNotice>,
}

fn clamp_date(d: NaiveDate, start: NaiveDate, end: NaiveDate) -> NaiveDate {
    d.max(start).min(end)
}
fn add_days(d: NaiveDate, n: i32) -> Result<NaiveDate, DomainError> {
    d.checked_add_signed(Duration::days(n as i64))
        .ok_or_else(|| DomainError::new("invalid_shift_date", "La date du service est invalide."))
}
fn iso_weekday(d: NaiveDate) -> i32 {
    d.weekday().num_days_from_monday() as i32 + 1
}
fn monday_of(d: NaiveDate) -> NaiveDate {
    d - Duration::days((iso_weekday(d) - 1) as i64)
}
fn each_day(start: NaiveDate, end: NaiveDate) -> Vec<NaiveDate> {
    start.iter_days().take_while(|d| *d <= end).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AvailabilityState {
    Available,
    Pending,
    Unavailable,
}

fn hhmm(minute: i32) -> String {
    format!("{:02} h {:02}", minute.div_euclid(60), minute.rem_euclid(60))
}

fn minimum_shift_coverage(
    shifts: &[&PlanningShift],
    availability: &HashMap<String, AvailabilityState>,
    required_start: i64,
    required_end: i64,
) -> (i64, i64) {
    #[derive(Clone)]
    struct Change {
        user_id: String,
        certain: bool,
        delta: i64,
    }
    let mut changes: BTreeMap<i64, Vec<Change>> = BTreeMap::new();
    changes.entry(required_start).or_default();
    changes.entry(required_end).or_default();
    for shift in shifts {
        let state = availability.get(&shift.id).copied();
        if !matches!(state, Some(AvailabilityState::Available) | Some(AvailabilityState::Pending)) {
            continue;
        }
        let Ok(intervals) = team_shift_working_intervals(&ShiftBreakTiming::from_shift(shift)) else {
            continue;
        };
        for interval in intervals {
            let start = required_start.max(interval.start);
            let end = required_end.min(interval.end);
            if end <= start {
                continue;
            }
            for (at, delta) in [(start, 1i64), (end, -1i64)] {
                changes.entry(at).or_default().push(Change {
                    user_id: shift.user_id.clone(),
                    certain: state == Some(AvailabilityState::Available),
                    delta,
                });
            }
        }
    }
    let boundaries: Vec<i64> = changes.keys().copied().collect();
    let mut certain: HashMap<String, i64> = HashMap::new();
    let mut possible: HashMap<String, i64> = HashMap::new();
    let mut available: i64 = i64::MAX;
    let mut with_reservations: i64 = i64::MAX;
    for &at in boundaries.iter().take(boundaries.len().saturating_sub(1)) {
        let Some(events) = changes.get(&at) else {
            continue;
        };
        for event in events {
            for (counts, apply) in [(&mut possible, true), (&mut certain, event.certain)] {
                if !apply {
                    continue;
                }
                let count = counts.get(&event.user_id).copied().unwrap_or(0) + event.delta;
                if count == 0 {
                    counts.remove(&event.user_id);
                } else {
                    counts.insert(event.user_id.clone(), count);
                }
            }
        }
        available = available.min(certain.len() as i64);
        with_reservations = with_reservations.min(possible.len() as i64);
    }
    if available == i64::MAX {
        available = 0;
    }
    if with_reservations == i64::MAX {
        with_reservations = 0;
    }
    (available, with_reservations.saturating_sub(available))
}

pub fn simulate_team_planning(input: &SimulateTeamPlanningInput) -> Result<PlanningSimulation, DomainError> {
    if input.start.year() < 1
        || input.end.year() > 9999
        || input.end < input.start
        || (input.end - input.start).num_days() > 61
    {
        return Err(DomainError::new("invalid_range", "Choisissez une période de 1 à 62 jours."));
    }
    let settings_for = |date: NaiveDate| -> Result<&TeamPlanningSettings, DomainError> {
        if let Some(revisions) = &input.revisions { planning_settings_at(revisions, date) } else { Ok(&input.settings) }
    };
    let schedule = each_day(input.start, input.end).into_iter().map(settings_for).collect::<Result<Vec<_>, _>>()?;
    let clamped_settings =
        |date| schedule[(clamp_date(date, input.start, input.end) - input.start).num_days() as usize];
    let as_of = input.as_of.map(|ms| ms.div_euclid(60_000)).unwrap_or(i64::MIN / 4);
    let mut issues: Vec<PlanningIssue> = Vec::new();
    let mut members: HashMap<&str, &PlanningMember> = HashMap::new();
    for member in &input.members {
        members.insert(member.id.as_str(), member);
    }
    let mut seen = HashSet::new();
    let user_ids: Vec<&str> = input.shifts.iter().map(|s| s.user_id.as_str()).filter(|id| seen.insert(*id)).collect();
    let mut all: Vec<&PlanningShift> = input.shifts.iter().collect();
    if let Some(neighbours) = &input.neighbouring_shifts {
        for shift in neighbours {
            if seen.contains(shift.user_id.as_str()) {
                all.push(shift);
            }
        }
    }
    let mut minutes_by_shift: HashMap<String, i32> = HashMap::new();
    let mut availability: HashMap<String, AvailabilityState> = HashMap::new();
    for shift in &all {
        match team_shift_minutes(&ShiftBreakTiming::from_shift(shift)) {
            Ok(minutes) => {
                minutes_by_shift.insert(shift.id.clone(), minutes);
            }
            Err(error) => {
                issues.push(PlanningIssue {
                    code: error.code.to_string(),
                    level: PlanningIssueLevel::Block,
                    message: format!(
                        "{} Ce créneau est exclu du volume et de la couverture tant qu’il n’est pas corrigé.",
                        error.message
                    ),
                    date: shift.date,
                    user_id: Some(shift.user_id.clone()),
                    shift_id: Some(shift.id.clone()),
                    slot_code: None,
                    position_code: None,
                    coverage_id: None,
                    first_publication: None,
                });
                availability.insert(shift.id.clone(), AvailabilityState::Unavailable);
            }
        }
    }
    for shift in &input.shifts {
        if !minutes_by_shift.contains_key(&shift.id) {
            continue;
        }
        let member = members.get(shift.user_id.as_str()).copied();
        let settings = settings_for(shift.date)?;
        let mut unavailable = false;
        let mut absence_pending = false;
        let mut push = |code: &str, message: String, level: PlanningIssueLevel| {
            if level == PlanningIssueLevel::Block {
                unavailable = true;
            }
            issues.push(PlanningIssue {
                code: code.to_string(),
                level,
                message,
                date: shift.date,
                user_id: Some(shift.user_id.clone()),
                shift_id: Some(shift.id.clone()),
                slot_code: None,
                position_code: None,
                coverage_id: None,
                first_publication: None,
            });
        };
        let configured_position = settings.positions.iter().find(|p| p.code == shift.position_code);
        if !settings.slots.iter().any(|s| s.code == shift.slot_code) || configured_position.is_none() {
            push("unknown_slot", "Le poste ou le créneau de ce service n’existe plus dans les paramètres du brouillon. Choisissez-en un avant publication.".to_string(), PlanningIssueLevel::Block);
        }
        let next_day_member = shift.end_day_offset > 0 && shift.end_minute > 0;
        if member.is_none()
            || !belongs_to_planning_team(member.unwrap(), &input.team_id, shift.date)
            || (next_day_member && !belongs_to_planning_team(member.unwrap(), &input.team_id, add_days(shift.date, 1)?))
        {
            push(
                "outside_membership",
                "La personne n’est pas rattachée à l’équipe sur tout le créneau.".to_string(),
                PlanningIssueLevel::Block,
            );
        }
        if let Some(member) = member {
            let skill_end = if next_day_member { add_days(shift.date, shift.end_day_offset)? } else { shift.date };
            let mut skill_ids: Vec<&str> = shift.required_skill_ids.iter().map(|s| s.as_str()).collect();
            if let Some(pos) = configured_position {
                skill_ids.extend(pos.skill_ids.iter().map(|s| s.as_str()));
            }
            let missing = skill_ids.iter().any(|id| {
                !member.skill_ids.iter().any(|s| s == id)
                    || match member.skill_validity.as_ref().and_then(|map| map.get(*id)) {
                        Some(value) => !skill_valid_for_period(value, &shift.date.to_string(), &skill_end.to_string()),
                        None => false,
                    }
            });
            if missing {
                push(
                    "missing_skill",
                    "Une compétence requise manque ou n’est pas valable sur toute la durée du service.".to_string(),
                    PlanningIssueLevel::Block,
                );
            }
            let mode = settings.mode;
            match planned_service_availability(member, shift.date, shift.start_minute, settings.respect_holidays, mode)
            {
                Some(Availability::Holiday) => push(
                    "holiday",
                    "Ce créneau est placé sur un jour férié non travaillé pour cette personne.".to_string(),
                    PlanningIssueLevel::Block,
                ),
                Some(Availability::NotScheduled) => push(
                    "not_scheduled",
                    "Ce créneau ne correspond pas au rythme individuel de cette personne.".to_string(),
                    PlanningIssueLevel::Block,
                ),
                None => {}
            }
            let absence = planning_shift_absence(shift, &member.requests)?;
            absence_pending = absence == Some(ShiftAbsence::Pending);
            match absence {
                Some(ShiftAbsence::Confirmed) => push(
                    "confirmed_absence",
                    "Une absence confirmée chevauche ce créneau.".to_string(),
                    PlanningIssueLevel::Block,
                ),
                Some(ShiftAbsence::Pending) => push(
                    "pending_absence",
                    "Une demande d’absence en attente pourrait libérer ce créneau.".to_string(),
                    PlanningIssueLevel::Warn,
                ),
                None => {}
            }
        }
        for adjustment in dst_adjustments_for_shift(shift) {
            push("dst_adjustment", planning_dst_adjustment_message(&adjustment), PlanningIssueLevel::Warn);
        }
        availability.insert(
            shift.id.clone(),
            if unavailable {
                AvailabilityState::Unavailable
            } else if absence_pending {
                AvailabilityState::Pending
            } else {
                AvailabilityState::Available
            },
        );
    }
    let draft_ids: HashSet<&str> = input.shifts.iter().map(|s| s.id.as_str()).collect();
    for user_id in &user_ids {
        let mut shifts: Vec<&PlanningShift> =
            all.iter().copied().filter(|s| s.user_id == *user_id && minutes_by_shift.contains_key(&s.id)).collect();
        let mut intervals: HashMap<String, crate::planning::MinuteInterval> = HashMap::new();
        for shift in &shifts {
            if let Ok(interval) = team_shift_interval(&ShiftBreakTiming::from_shift(shift)) {
                intervals.insert(shift.id.clone(), interval);
            }
        }
        shifts.retain(|s| intervals.contains_key(&s.id));
        shifts.sort_by_key(|s| intervals[&s.id].start);
        for (index, shift) in shifts.iter().enumerate() {
            let settings = clamped_settings(shift.date);
            let interval = intervals[&shift.id];
            for previous in (0..index).rev() {
                let prior = shifts[previous];
                let prior_interval = intervals[&prior.id];
                if !draft_ids.contains(shift.id.as_str()) && !draft_ids.contains(prior.id.as_str()) {
                    continue;
                }
                if interval.start < prior_interval.end {
                    issues.push(PlanningIssue {
                        code: "overlap".to_string(),
                        level: PlanningIssueLevel::Block,
                        message: "Deux créneaux de cette personne se chevauchent.".to_string(),
                        date: shift.date,
                        user_id: Some(shift.user_id.clone()),
                        shift_id: Some(if draft_ids.contains(shift.id.as_str()) {
                            shift.id.clone()
                        } else {
                            prior.id.clone()
                        }),
                        slot_code: None,
                        position_code: None,
                        coverage_id: None,
                        first_publication: None,
                    });
                    availability.insert(shift.id.clone(), AvailabilityState::Unavailable);
                    availability.insert(prior.id.clone(), AvailabilityState::Unavailable);
                } else if previous == index.saturating_sub(1)
                    && !(matches!(settings.mode, PlanningMode::Office) && shift.date == prior.date)
                    && interval.start - prior_interval.end < settings.min_rest_minutes as i64
                {
                    issues.push(PlanningIssue {
                        code: "rest".to_string(),
                        level: if settings.rest_severity == Some(crate::planning_settings::PlanningSeverity::Block) {
                            PlanningIssueLevel::Block
                        } else {
                            PlanningIssueLevel::Warn
                        },
                        message: "Le repos entre deux journées est inférieur au seuil configuré.".to_string(),
                        date: shift.date,
                        user_id: Some(shift.user_id.clone()),
                        shift_id: None,
                        slot_code: None,
                        position_code: None,
                        coverage_id: None,
                        first_publication: None,
                    });
                }
            }
        }
        let mut weeks: BTreeMap<NaiveDate, i64> = BTreeMap::new();
        for shift in &shifts {
            *weeks.entry(monday_of(shift.date)).or_insert(0) += minutes_by_shift[&shift.id] as i64;
        }
        let mut focus_by_week: BTreeMap<NaiveDate, Vec<&PlanningShift>> = BTreeMap::new();
        for shift in &input.shifts {
            if shift.user_id == *user_id {
                focus_by_week.entry(monday_of(shift.date)).or_default().push(shift);
            }
        }
        for (week, minutes) in weeks {
            let Some(focus) = focus_by_week.get(&week) else {
                continue;
            };
            if focus.is_empty() {
                continue;
            }
            let mut limit = i64::MAX;
            let mut blocking = false;
            for shift in focus {
                let settings = settings_for(shift.date)?;
                limit = limit.min(settings.max_week_minutes as i64);
                if settings.weekly_hours_severity == Some(crate::planning_settings::PlanningSeverity::Block)
                    && minutes > settings.max_week_minutes as i64
                {
                    blocking = true;
                }
            }
            if minutes > limit {
                issues.push(PlanningIssue { code: "weekly_hours".to_string(), level: if blocking { PlanningIssueLevel::Block } else { PlanningIssueLevel::Warn }, message: "Le volume planifié dépasse le plafond hebdomadaire configuré (nuit rattachée à sa date de début).".to_string(), date: week, user_id: Some(user_id.to_string()), shift_id: None, slot_code: None, position_code: None, coverage_id: None, first_publication: None });
            }
        }
        let focus_ids: HashSet<String> = draft_ids.iter().map(|s| s.to_string()).collect();
        let working_shifts = shifts
            .iter()
            .map(|s| crate::planning::working_time_shift(s, minutes_by_shift[&s.id]))
            .collect::<Result<Vec<_>, _>>()?;
        let wt_issues = working_time_issues(WorkingTimeIssueInput {
            shifts: &working_shifts,
            focus_ids,
            rules_at: Box::new(move |date| working_time_rules(&clamped_settings(date).working_time)),
            time_zone_at: Box::new(move |date| clamped_settings(date).timezone.clone()),
        });
        for issue in wt_issues {
            issues.push(PlanningIssue {
                code: match issue.code {
                    crate::working_time::WorkingTimeIssueCode::DayHours => "day_hours".to_string(),
                    crate::working_time::WorkingTimeIssueCode::ConsecutiveDays => "consecutive_days".to_string(),
                    crate::working_time::WorkingTimeIssueCode::WeeklyRest => "weekly_rest".to_string(),
                    crate::working_time::WorkingTimeIssueCode::Break => "break".to_string(),
                    crate::working_time::WorkingTimeIssueCode::AverageWeeklyHours => "average_weekly_hours".to_string(),
                },
                level: match issue.level {
                    crate::working_time::Level::Block => PlanningIssueLevel::Block,
                    crate::working_time::Level::Warn => PlanningIssueLevel::Warn,
                },
                message: issue.message,
                date: issue.date,
                user_id: Some(user_id.to_string()),
                shift_id: issue.shift_id,
                slot_code: None,
                position_code: None,
                coverage_id: None,
                first_publication: None,
            });
        }
    }
    if let Some(change_notice) = &input.change_notice {
        let previous: Vec<NoticeShift> = change_notice
            .previous
            .iter()
            .map(|s| NoticeShift {
                id: s.id.clone(),
                user_id: s.user_id.clone(),
                date: s.date,
                starts_at: s.starts_at,
                ends_at: s.ends_at,
                break_minutes: s.break_minutes,
            })
            .collect();
        let next: Vec<NoticeShift> = input
            .shifts
            .iter()
            .map(|s| NoticeShift {
                id: s.id.clone(),
                user_id: s.user_id.clone(),
                date: s.date,
                starts_at: s.starts_at,
                ends_at: s.ends_at,
                break_minutes: s.break_minutes,
            })
            .collect();
        let published_dates: HashSet<NaiveDate> = change_notice.published_dates.iter().copied().collect();
        let notice_issues = change_notice_issues(ChangeNoticeInput {
            previous: &previous,
            next: &next,
            published_dates,
            now: change_notice.now,
            notice_days_at: Box::new(move |date| {
                working_time_rules(&clamped_settings(date).working_time).change_notice_days
            }),
            time_zone_at: Box::new(move |date| clamped_settings(date).timezone.clone()),
        })?;
        for issue in notice_issues {
            issues.push(PlanningIssue {
                code: "short_notice".to_string(),
                level: if issue.level == "block" { PlanningIssueLevel::Block } else { PlanningIssueLevel::Warn },
                message: issue.message,
                date: issue.date,
                user_id: Some(issue.user_id),
                shift_id: issue.shift_id,
                slot_code: None,
                position_code: None,
                coverage_id: None,
                first_publication: issue.first_publication,
            });
        }
    }
    let mut coverage: Vec<PlanningCoverage> = Vec::new();
    for date in each_day(input.start, input.end) {
        if let Some(coverage_dates) = &input.coverage_dates
            && !coverage_dates.contains(&date)
        {
            continue;
        }
        let settings = settings_for(date)?;
        let effective_members: Vec<&PlanningMember> =
            input.members.iter().filter(|m| belongs_to_planning_team(m, &input.team_id, date)).collect();
        let default_day_active = settings.coverage_weekdays.contains(&(iso_weekday(date)))
            && !(settings.respect_holidays
                && !effective_members.is_empty()
                && effective_members.iter().all(|m| m.holidays.contains(&date)));
        for position in &settings.positions {
            for slot in &settings.slots {
                let overrides: Vec<&crate::planning_settings::PlanningCoverageOverride> = settings
                    .coverage_overrides
                    .as_deref()
                    .unwrap_or(&[])
                    .iter()
                    .filter(|o| {
                        o.slot_code == slot.code
                            && o.position_code == position.code
                            && coverage_override_applies(o, date)
                    })
                    .collect();
                let windows: Vec<Option<&crate::planning_settings::PlanningCoverageOverride>> = if !overrides.is_empty()
                {
                    overrides.into_iter().map(Some).collect()
                } else if default_day_active {
                    vec![None]
                } else {
                    Vec::new()
                };
                for override_ in windows {
                    let required = override_
                        .map(|o| o.required)
                        .unwrap_or_else(|| position.minimum_by_slot.get(&slot.code).copied().unwrap_or(0));
                    if required == 0 {
                        continue;
                    }
                    let window = coverage_window(slot, override_);
                    let start_resolution = resolve_civil_time(
                        add_days(date, window.start_day_offset)?,
                        window.start_minute,
                        &settings.timezone,
                    )?;
                    let end_resolution = resolve_civil_time(
                        add_days(date, window.end_day_offset)?,
                        window.end_minute,
                        &settings.timezone,
                    )?;
                    let required_start = as_of.max(start_resolution.instant.div_euclid(60_000));
                    let required_end = end_resolution.instant.div_euclid(60_000);
                    if required_end <= required_start {
                        continue;
                    }
                    for (resolution, bound, civil_minute) in
                        [(start_resolution, "start", window.start_minute), (end_resolution, "end", window.end_minute)]
                    {
                        if let Some(adjustment) = resolution.adjustment {
                            let placed = if adjustment == CivilTimeAdjustment::FirstOccurrence {
                                civil_minute
                            } else {
                                civil_minute_of(resolution.instant, &settings.timezone)?
                            };
                            issues.push(PlanningIssue {
                                code: "dst_adjustment".to_string(),
                                level: PlanningIssueLevel::Warn,
                                message: crate::planning::coverage_dst_message(
                                    &position.label,
                                    &slot.label,
                                    bound,
                                    adjustment,
                                    civil_minute,
                                    placed,
                                ),
                                date,
                                user_id: None,
                                shift_id: None,
                                slot_code: Some(slot.code.clone()),
                                position_code: Some(position.code.clone()),
                                coverage_id: override_.map(|o| o.id.clone()),
                                first_publication: None,
                            });
                        }
                    }
                    let mut candidate_shifts: Vec<&PlanningShift> = Vec::new();
                    for shift in &input.shifts {
                        if shift.team_id != input.team_id
                            || shift.position_code != position.code
                            || shift.slot_code != slot.code
                        {
                            continue;
                        }
                        if shift.date == date {
                            candidate_shifts.push(shift);
                            continue;
                        }
                        if !minutes_by_shift.contains_key(&shift.id) {
                            continue;
                        }
                        if let Ok(interval) = team_shift_interval(&ShiftBreakTiming::from_shift(shift))
                            && interval.start < required_end
                            && interval.end > required_start
                        {
                            candidate_shifts.push(shift);
                        }
                    }
                    let (available, tentative) =
                        minimum_shift_coverage(&candidate_shifts, &availability, required_start, required_end);
                    let summary = PlanningCoverage {
                        coverage_id: override_.map(|o| o.id.clone()),
                        start_minute: override_.map(|_| window.start_minute),
                        end_minute: override_.map(|_| window.end_minute),
                        end_day_offset: override_.map(|_| window.end_day_offset),
                        date,
                        slot_code: slot.code.clone(),
                        position_code: position.code.clone(),
                        required,
                        assigned: candidate_shifts.len() as i64,
                        available,
                        tentative,
                        confirmed_below: available + tentative < required as i64,
                        below: available < required as i64,
                    };
                    let below = summary.below;
                    let confirmed_below = summary.confirmed_below;
                    coverage.push(summary);
                    if below {
                        let period = if override_.is_some() {
                            format!(
                                " · {}–{}{}",
                                hhmm(window.start_minute),
                                hhmm(window.end_minute),
                                if window.end_day_offset != 0 { " (+1 j)" } else { "" }
                            )
                        } else {
                            String::new()
                        };
                        issues.push(PlanningIssue {
                            code: if confirmed_below {
                                "coverage_confirmed".to_string()
                            } else {
                                "coverage_pending".to_string()
                            },
                            level: if confirmed_below
                                && matches!(
                                    settings.coverage_mode,
                                    crate::planning_settings::PlanningCoverageMode::Block
                                ) {
                                PlanningIssueLevel::Block
                            } else {
                                PlanningIssueLevel::Warn
                            },
                            message: format!(
                                "{} · {}{period} : {available} disponible{} pour {required} requis{}.",
                                position.label,
                                slot.label,
                                if available > 1 { "s" } else { "" },
                                if tentative > 0 { format!(" ({tentative} sous réserve)") } else { String::new() }
                            ),
                            date,
                            user_id: None,
                            shift_id: None,
                            slot_code: Some(slot.code.clone()),
                            position_code: Some(position.code.clone()),
                            coverage_id: override_.map(|o| o.id.clone()),
                            first_publication: None,
                        });
                    }
                }
            }
        }
    }
    let total_minutes: i64 = input.shifts.iter().filter_map(|s| minutes_by_shift.get(&s.id)).map(|v| *v as i64).sum();
    Ok(PlanningSimulation {
        can_publish: !issues.iter().any(|i| i.level == PlanningIssueLevel::Block),
        issues,
        coverage,
        total_minutes,
        shift_count: input.shifts.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::duration::default_schedule;
    use crate::planning_settings::default_team_planning_settings;
    use crate::shift_time::civil_time_to_instant;
    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }
    fn member(id: &str) -> PlanningMember {
        PlanningMember {
            id: id.into(),
            primary_team_id: Some("team".into()),
            memberships: vec![],
            schedule: Some(default_schedule()),
            holidays: Default::default(),
            requests: vec![],
            skill_ids: vec!["skill".into()],
            skill_validity: None,
        }
    }
    fn shift(id: &str, date: NaiveDate, start: i32, end: i32) -> PlanningShift {
        let tz = "Europe/Paris";
        PlanningShift {
            id: id.into(),
            team_id: "team".into(),
            user_id: "person".into(),
            date,
            slot_code: "AM".into(),
            position_code: "GENERAL".into(),
            start_minute: start,
            end_minute: end,
            end_day_offset: 0,
            break_minutes: 0,
            planned_breaks: None,
            required_skill_ids: vec![],
            time_zone: tz.into(),
            starts_at: civil_time_to_instant(date, start, tz).unwrap(),
            ends_at: civil_time_to_instant(date, end, tz).unwrap(),
        }
    }
    fn base(shifts: Vec<PlanningShift>) -> SimulateTeamPlanningInput {
        SimulateTeamPlanningInput {
            team_id: "team".into(),
            start: d("2030-01-07"),
            end: d("2030-01-07"),
            settings: default_team_planning_settings(d("2030-01-07"), None),
            revisions: None,
            coverage_dates: None,
            as_of: None,
            shifts,
            members: vec![member("person")],
            neighbouring_shifts: None,
            change_notice: None,
        }
    }
    #[test]
    fn valid_shift_covers() {
        let result = simulate_team_planning(&base(vec![shift("s", d("2030-01-07"), 540, 720)])).unwrap();
        assert!(result.can_publish);
        assert_eq!(result.total_minutes, 180);
        assert_eq!(result.coverage[0].available, 1);
    }
    #[test]
    fn empty_coverage_blocks_when_required() {
        let mut input = base(vec![]);
        input.settings.coverage_mode = crate::planning_settings::PlanningCoverageMode::Block;
        let result = simulate_team_planning(&input).unwrap();
        assert!(!result.can_publish);
        assert!(result.issues.iter().any(|i| i.code == "coverage_confirmed"));
    }
    #[test]
    fn invalid_duration_excluded() {
        let mut bad = shift("bad", d("2030-01-07"), 540, 720);
        bad.break_minutes = 180;
        let result = simulate_team_planning(&base(vec![bad])).unwrap();
        assert!(!result.can_publish);
        assert_eq!(result.total_minutes, 0);
        assert!(result.issues.iter().any(|i| i.code == "invalid_shift_duration"));
    }
    #[test]
    fn overlap_detected() {
        let result = simulate_team_planning(&base(vec![
            shift("a", d("2030-01-07"), 540, 720),
            shift("b", d("2030-01-07"), 660, 840),
        ]))
        .unwrap();
        assert!(result.issues.iter().any(|i| i.code == "overlap"));
    }
    #[test]
    fn range_rejected() {
        let mut input = base(vec![]);
        input.end = input.start + Duration::days(62);
        assert_eq!(simulate_team_planning(&input).unwrap_err().code, "invalid_range");
    }

    #[test]
    fn coverage_is_clipped_to_remaining_time() {
        let start = d("2030-01-07");
        let mut input = base(vec![shift("later", start, 600, 720)]);
        let result = simulate_team_planning(&input).unwrap();
        assert_eq!(result.coverage[0].available, 0);
        input.as_of = Some(input.shifts[0].starts_at);
        let result = simulate_team_planning(&input).unwrap();
        assert_eq!(result.coverage[0].available, 1);
        input.as_of = Some(input.shifts[0].ends_at);
        assert!(simulate_team_planning(&input).unwrap().coverage.iter().all(|c| c.slot_code != "AM"));
    }
}

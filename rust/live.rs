use crate::DomainError;
use crate::attendance::{
    AttendanceKind, AttendancePoint, AttendanceRawPoint, analyze_attendance, attendance_work_date,
};
use crate::membership::{TeamMembershipPeriod, team_membership_overlaps};
use crate::presence::{PresenceHalf, PresenceRequest, request_covers_half_str};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TeamNowState {
    Working,
    Break,
    Out,
    Expected,
    PlannedAbsence,
    Rest,
    Unpublished,
    Disabled,
    Review,
    OtherTeam,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TeamNowSource {
    Punches,
    ApprovedCorrection,
    PublishedPlanning,
    ConfirmedLeave,
    Configuration,
    None,
}

pub const TEAM_NOW_STATES: [TeamNowState; 10] = [
    TeamNowState::Working,
    TeamNowState::Break,
    TeamNowState::Out,
    TeamNowState::Expected,
    TeamNowState::PlannedAbsence,
    TeamNowState::Rest,
    TeamNowState::Unpublished,
    TeamNowState::Disabled,
    TeamNowState::Review,
    TeamNowState::OtherTeam,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamNowPolicy {
    pub version: i64,
    pub effective_from: String,
    pub time_zone: String,
    pub attendance_enabled: bool,
    pub web_clock_enabled: bool,
    pub work_day_start_minutes: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamNowMembership {
    #[serde(flatten)]
    pub period: TeamMembershipPeriod,
    pub team_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamNowPerson {
    pub id: String,
    pub name: String,
    pub primary_team_id: Option<String>,
    pub memberships: Vec<TeamNowMembership>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamNowPunch {
    pub id: String,
    pub user_id: String,
    pub team_id: String,
    pub work_date: String,
    pub time_zone: String,
    pub kind: AttendanceKind,
    pub at: i64,
    pub recorded_at: i64,
}

impl TeamNowPunch {
    pub fn raw(&self) -> AttendanceRawPoint {
        AttendanceRawPoint { id: self.id.clone(), kind: self.kind, at: self.at, recorded_at: self.recorded_at }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamNowCorrection {
    pub id: String,
    pub user_id: String,
    pub team_id: String,
    pub work_date: String,
    pub time_zone: String,
    pub status: String,
    pub reviewed_at: Option<i64>,
    pub created_at: i64,
    pub proposed_punches: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamNowShift {
    pub user_id: String,
    pub date: String,
    pub starts_at: i64,
    pub ends_at: i64,
    pub time_zone: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamNowLastEvent {
    pub kind: AttendanceKind,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamNowPlanned {
    pub date: String,
    pub starts_at: i64,
    pub ends_at: i64,
    pub time_zone: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamNowRow {
    pub user_id: String,
    pub name: String,
    pub state: TeamNowState,
    pub source: TeamNowSource,
    pub work_date: String,
    pub time_zone: String,
    pub last_event: Option<TeamNowLastEvent>,
    pub planned: Option<TeamNowPlanned>,
    pub worked_milliseconds: Option<i64>,
    pub pending_corrections: usize,
    pub correction_dates: Vec<String>,
    pub note: String,
    pub other_team_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[derive(Default)]
pub struct TeamNowCounts {
    pub working: usize,
    #[serde(rename = "BREAK")]
    pub break_: usize,
    pub out: usize,
    pub expected: usize,
    pub planned_absence: usize,
    pub rest: usize,
    pub unpublished: usize,
    pub disabled: usize,
    pub review: usize,
    pub other_team: usize,
}

impl TeamNowCounts {
    pub fn increment(&mut self, state: TeamNowState) {
        match state {
            TeamNowState::Working => self.working += 1,
            TeamNowState::Break => self.break_ += 1,
            TeamNowState::Out => self.out += 1,
            TeamNowState::Expected => self.expected += 1,
            TeamNowState::PlannedAbsence => self.planned_absence += 1,
            TeamNowState::Rest => self.rest += 1,
            TeamNowState::Unpublished => self.unpublished += 1,
            TeamNowState::Disabled => self.disabled += 1,
            TeamNowState::Review => self.review += 1,
            TeamNowState::OtherTeam => self.other_team += 1,
        }
    }
    pub fn total(&self) -> usize {
        self.working
            + self.break_
            + self.out
            + self.expected
            + self.planned_absence
            + self.rest
            + self.unpublished
            + self.disabled
            + self.review
            + self.other_team
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamNowResult {
    pub time_zone: String,
    pub work_date: String,
    pub rows: Vec<TeamNowRow>,
    pub counts: TeamNowCounts,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamNowInput {
    pub team_id: String,
    pub now: i64,
    pub clock_enabled: bool,
    pub fallback_time_zone: String,
    pub policies: Vec<TeamNowPolicy>,
    pub people: Vec<TeamNowPerson>,
    pub punches: Vec<TeamNowPunch>,
    pub corrections: Vec<TeamNowCorrection>,
    pub shifts: Vec<TeamNowShift>,
    pub published_dates: HashSet<String>,
    pub requests: BTreeMap<String, Vec<PresenceRequest>>,
    pub managed_team_names: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamNowPolicyAt {
    pub policy: TeamNowPolicy,
    pub work_date: NaiveDate,
}

pub fn team_now_policy_at(policies: &[TeamNowPolicy], now: i64) -> Result<Option<TeamNowPolicyAt>, DomainError> {
    let mut selected = None;
    for policy in policies {
        let work_date = attendance_work_date(now, &policy.time_zone, policy.work_day_start_minutes)?;
        let effective = parse_date(&policy.effective_from)
            .ok_or_else(|| DomainError::new("invalid_policy", "Date de règle invalide."))?;
        if effective <= work_date
            && selected.as_ref().is_none_or(|s: &TeamNowPolicyAt| {
                (&policy.effective_from, policy.version) > (&s.policy.effective_from, s.policy.version)
            })
        {
            selected = Some(TeamNowPolicyAt { policy: policy.clone(), work_date });
        }
    }
    Ok(selected)
}
fn local_day(time_zone: &str, now: i64) -> Result<(NaiveDate, PresenceHalf), DomainError> {
    let date = attendance_work_date(now, time_zone, 0)?;
    let half = if crate::shift_time::civil_minute_of(now, time_zone)? < 720 {
        PresenceHalf::Morning
    } else {
        PresenceHalf::Afternoon
    };
    Ok((date, half))
}
fn parse_date(value: &str) -> Option<NaiveDate> {
    value.parse::<NaiveDate>().ok().filter(|d| d.to_string() == value && value.len() == 10)
}

fn add_days(date: NaiveDate, days: i64) -> NaiveDate {
    date.checked_add_signed(chrono::Duration::days(days)).unwrap_or(date)
}

pub fn belongs(person: &TeamNowPerson, team_id: &str, date: &str) -> bool {
    if person.primary_team_id.as_deref() == Some(team_id) {
        return true;
    }
    let Some(date) = parse_date(date) else { return false };
    person.memberships.iter().any(|m| {
        m.team_id == team_id
            && team_membership_overlaps(
                &m.period,
                &crate::membership::ReferencePeriod { start: date.to_string(), end: date.to_string() },
            )
            .unwrap_or(false)
    })
}

#[derive(Debug, Clone)]
struct Group {
    team_id: String,
    work_date: String,
    time_zone: String,
    raw: Vec<TeamNowPunch>,
    corrections: Vec<TeamNowCorrection>,
}

#[derive(Debug, Clone)]
struct AnalyzedDay {
    team_id: String,
    work_date: String,
    time_zone: String,
    approved: Option<TeamNowCorrection>,
    analysis: crate::attendance::AttendanceAnalysis,
    pending: usize,
}

pub fn build_team_attendance_now(input: &TeamNowInput) -> Result<TeamNowResult, DomainError> {
    let policy_at = team_now_policy_at(&input.policies, input.now)?;
    let time_zone =
        policy_at.as_ref().map(|p| p.policy.time_zone.clone()).unwrap_or_else(|| input.fallback_time_zone.clone());
    let today = attendance_work_date(input.now, &time_zone, 0)?.to_string();
    let work_date = policy_at.as_ref().map(|p| p.work_date.to_string()).unwrap_or_else(|| today.clone());

    let mut grouped: HashMap<String, indexmap::IndexMap<String, Group>> = HashMap::new();
    for point in &input.punches {
        let days = grouped.entry(point.user_id.clone()).or_default();
        let key = format!("{}:{}", point.team_id, point.work_date);
        days.entry(key)
            .or_insert(Group {
                team_id: point.team_id.clone(),
                work_date: point.work_date.clone(),
                time_zone: point.time_zone.clone(),
                raw: Vec::new(),
                corrections: Vec::new(),
            })
            .raw
            .push(point.clone());
    }
    for correction in &input.corrections {
        let days = grouped.entry(correction.user_id.clone()).or_default();
        let key = format!("{}:{}", correction.team_id, correction.work_date);
        days.entry(key)
            .or_insert(Group {
                team_id: correction.team_id.clone(),
                work_date: correction.work_date.clone(),
                time_zone: correction.time_zone.clone(),
                raw: Vec::new(),
                corrections: Vec::new(),
            })
            .corrections
            .push(correction.clone());
    }

    let mut shifts_by_user: HashMap<&str, Vec<&TeamNowShift>> = HashMap::new();
    for shift in &input.shifts {
        shifts_by_user.entry(shift.user_id.as_str()).or_default().push(shift);
    }

    let mut rows: Vec<TeamNowRow> = Vec::new();
    for person in &input.people {
        let mut shifts: Vec<&TeamNowShift> = shifts_by_user
            .get(person.id.as_str())
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|s| belongs(person, &input.team_id, &s.date))
            .collect();
        shifts.sort_by_key(|s| s.starts_at);
        let active_shift = shifts.iter().copied().find(|s| s.starts_at <= input.now && s.ends_at > input.now);
        let planned = active_shift
            .or_else(|| shifts.iter().copied().find(|s| s.date == work_date && s.ends_at > input.now))
            .or_else(|| shifts.iter().copied().rev().find(|s| s.date == work_date));

        let mut days: Vec<AnalyzedDay> = Vec::new();
        if let Some(days_map) = grouped.get(&person.id) {
            for day in days_map.values() {
                let mut approved = day
                    .corrections
                    .iter()
                    .filter(|c| c.status == "APPROVED" && c.reviewed_at.is_some())
                    .cloned()
                    .collect::<Vec<_>>();
                approved.sort_by(|a, b| {
                    b.reviewed_at
                        .unwrap_or(0)
                        .cmp(&a.reviewed_at.unwrap_or(0))
                        .then(b.created_at.cmp(&a.created_at))
                        .then(b.id.cmp(&a.id))
                });
                let approved = approved.into_iter().next();
                let raw_points: Vec<AttendanceRawPoint> = day.raw.iter().map(TeamNowPunch::raw).collect();
                let correction_value = approved
                    .as_ref()
                    .map(|a| serde_json::json!({ "proposedPunches": a.proposed_punches, "reviewedAt": a.reviewed_at }));
                let points = crate::attendance::resolve_attendance_points(&raw_points, correction_value.as_ref())?;
                let filtered: Vec<AttendancePoint> = points.into_iter().filter(|p| p.at <= input.now).collect();
                let analysis = analyze_attendance(&filtered, Some(input.now), false)?;
                days.push(AnalyzedDay {
                    team_id: day.team_id.clone(),
                    work_date: day.work_date.clone(),
                    time_zone: day.time_zone.clone(),
                    approved,
                    analysis,
                    pending: day.corrections.iter().filter(|c| c.status == "PENDING").count(),
                });
            }
        }

        let latest_global: Option<&AnalyzedDay> =
            days.iter().filter(|d| d.analysis.last_at.is_some()).rev().max_by_key(|d| d.analysis.last_at);
        let selected_days: Vec<&AnalyzedDay> = days
            .iter()
            .filter(|d| d.team_id == input.team_id && belongs(person, &input.team_id, &d.work_date))
            .collect();
        let open_here: Option<&AnalyzedDay> = selected_days
            .iter()
            .copied()
            .filter(|d| d.analysis.state != crate::attendance::AttendanceState::Outside)
            .rev()
            .max_by_key(|d| d.analysis.last_at);
        let selected = open_here.or_else(|| {
            selected_days
                .iter()
                .copied()
                .filter(|d| d.work_date == active_shift.map(|s| s.date.as_str()).unwrap_or(work_date.as_str()))
                .rev()
                .max_by_key(|d| d.analysis.last_at)
        });

        let open_here_recent = open_here
            .and_then(|d| parse_date(&d.work_date))
            .is_some_and(|d| d >= add_days(parse_date(&work_date).unwrap_or(NaiveDate::MIN), -1));
        if !belongs(person, &input.team_id, &today)
            && !(active_shift.is_some_and(|s| belongs(person, &input.team_id, &s.date)))
            && !open_here_recent
        {
            continue;
        }

        let mut row = TeamNowRow {
            user_id: person.id.clone(),
            name: person.name.clone(),
            work_date: selected
                .map(|d| d.work_date.clone())
                .or_else(|| active_shift.map(|s| s.date.clone()))
                .unwrap_or_else(|| work_date.clone()),
            time_zone: selected
                .map(|d| d.time_zone.clone())
                .or_else(|| active_shift.map(|s| s.time_zone.clone()))
                .unwrap_or_else(|| time_zone.clone()),
            state: TeamNowState::Unpublished,
            source: TeamNowSource::None,
            last_event: selected
                .and_then(|d| d.analysis.points.last().map(|p| TeamNowLastEvent { kind: p.kind, at: p.at })),
            planned: planned.map(|p| TeamNowPlanned {
                date: p.date.clone(),
                starts_at: p.starts_at,
                ends_at: p.ends_at,
                time_zone: p.time_zone.clone(),
            }),
            worked_milliseconds: selected
                .and_then(|d| if d.analysis.points.is_empty() { None } else { Some(d.analysis.worked_milliseconds) }),
            pending_corrections: selected_days.iter().map(|d| d.pending).sum(),
            correction_dates: selected_days
                .iter()
                .filter(|d| d.pending > 0)
                .map(|d| d.work_date.clone())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect::<Vec<_>>(),
            note: "Aucun planning publié pour cette journée.".to_string(),
            other_team_name: None,
        };
        row.correction_dates.sort();

        let (row_date, half) = local_day(&row.time_zone, input.now)?;
        let absent = input.requests.get(&person.id).is_some_and(|reqs| {
            reqs.iter().any(|request| {
                matches!(request.status.as_str(), "APPROVED" | "CANCELLATION_PENDING" | "SHORTEN_PENDING")
                    && request_covers_half_str(request, row_date, half)
            })
        });
        let has_current_trace = selected.is_some_and(|d| !d.analysis.points.is_empty());
        if let Some(latest) = latest_global
            && latest.team_id != input.team_id
            && latest.analysis.state != crate::attendance::AttendanceState::Outside
        {
            row.state = if parse_date(&latest.work_date).unwrap_or(NaiveDate::MIN)
                < parse_date(&work_date).unwrap_or(NaiveDate::MIN)
            {
                TeamNowState::Review
            } else {
                TeamNowState::OtherTeam
            };
            row.source =
                if latest.approved.is_some() { TeamNowSource::ApprovedCorrection } else { TeamNowSource::Punches };
            row.other_team_name = input.managed_team_names.get(&latest.team_id).cloned();
            row.note = if let Some(name) = &row.other_team_name {
                format!("Une session du {} reste ouverte dans l’équipe {}.", latest.work_date, name)
            } else {
                format!("Une session du {} reste ouverte hors de cette équipe.", latest.work_date)
            };
            row.last_event = None;
            row.worked_milliseconds = None;
        } else if let Some(open) = open_here {
            row.source =
                if open.approved.is_some() { TeamNowSource::ApprovedCorrection } else { TeamNowSource::Punches };
            let stale_day = parse_date(&open.work_date).unwrap_or(NaiveDate::MIN)
                < parse_date(&work_date).unwrap_or(NaiveDate::MIN)
                && active_shift.is_none_or(|s| s.date != open.work_date);
            if stale_day
                || !open.analysis.anomalies.is_empty()
                || latest_global.is_some_and(|l| l.team_id != input.team_id)
            {
                row.state = TeamNowState::Review;
                row.worked_milliseconds = None;
                row.note = format!("Entrée encore ouverte pour le {} ; situation à vérifier.", open.work_date);
            } else {
                row.state = if open.analysis.state == crate::attendance::AttendanceState::Break {
                    TeamNowState::Break
                } else {
                    TeamNowState::Working
                };
                row.note = if row.state == TeamNowState::Break {
                    "Une pause est ouverte dans les pointages.".to_string()
                } else {
                    "Une entrée est ouverte dans les pointages.".to_string()
                };
                if absent {
                    row.note.push_str(" Une absence confirmée couvre aussi cet instant : vérifiez la journée.");
                }
            }
        } else if has_current_trace
            && let Some(sel) = selected
            && (!absent || !sel.analysis.anomalies.is_empty())
        {
            row.source =
                if sel.approved.is_some() { TeamNowSource::ApprovedCorrection } else { TeamNowSource::Punches };
            row.state = if sel.analysis.anomalies.is_empty() { TeamNowState::Out } else { TeamNowState::Review };
            row.note = if row.state == TeamNowState::Out {
                "Une sortie est enregistrée ; aucune entrée n’est ouverte ici.".to_string()
            } else {
                "La séquence enregistrée nécessite une vérification.".to_string()
            };
        } else if absent {
            row.state = TeamNowState::PlannedAbsence;
            row.source = TeamNowSource::ConfirmedLeave;
            row.note = "Une absence confirmée couvre la demi-journée actuelle.".to_string();
        } else if !input.clock_enabled
            || !policy_at.as_ref().is_some_and(|p| p.policy.attendance_enabled && p.policy.web_clock_enabled)
        {
            row.state = TeamNowState::Disabled;
            row.source = TeamNowSource::Configuration;
            row.note = "Le pointage est désactivé pour la journée actuelle.".to_string();
        } else if active_shift.is_some() || planned.is_some() {
            row.state = TeamNowState::Expected;
            row.source = TeamNowSource::PublishedPlanning;
            row.note = if active_shift.is_some() {
                "Service prévu en cours, sans entrée enregistrée. Présence à confirmer.".to_string()
            } else if planned.is_some_and(|p| p.starts_at > input.now) {
                "Service prévu à venir ; aucune entrée enregistrée.".to_string()
            } else {
                "Service prévu terminé, sans pointage enregistré. Journée à vérifier.".to_string()
            };
        } else if input.published_dates.contains(&work_date) {
            row.state = TeamNowState::Rest;
            row.source = TeamNowSource::PublishedPlanning;
            row.note = "Aucun service attribué dans le planning publié de cette journée.".to_string();
        }
        rows.push(row);
    }

    let mut counts = TeamNowCounts::default();
    for row in &rows {
        counts.increment(row.state);
    }
    Ok(TeamNowResult { time_zone, work_date, rows, counts })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedShift {
    pub team_id: String,
    pub user_id: String,
    pub date: String,
    pub start_minute: i64,
    pub end_minute: i64,
    pub end_day_offset: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedWindow {
    pub team_id: String,
    pub start_date: String,
    pub end_date: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedPresence {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shift_index: Option<HashSet<String>>,
    pub windows: Vec<PublishedWindow>,
    pub shifts: Vec<PublishedShift>,
}

pub fn index_published_presence(planning: &PublishedPresence) -> PublishedPresence {
    let mut shift_index: HashSet<String> = HashSet::new();
    for shift in &planning.shifts {
        let Some(base) = parse_date(&shift.date) else { continue };
        for day in 0..=shift.end_day_offset.min(1) {
            let date = add_days(base, day).to_string();
            for half in [PresenceHalf::Morning, PresenceHalf::Afternoon] {
                let from = day * 1440 + if half == PresenceHalf::Morning { 0 } else { 720 };
                if shift.start_minute < from + 720 && shift.end_minute + shift.end_day_offset * 1440 > from {
                    shift_index.insert(format!(
                        "{}:{}:{}:{}",
                        shift.team_id,
                        shift.user_id,
                        date,
                        if half == PresenceHalf::Morning { "MORNING" } else { "AFTERNOON" }
                    ));
                }
            }
        }
    }
    PublishedPresence {
        shift_index: Some(shift_index),
        windows: planning.windows.clone(),
        shifts: planning.shifts.clone(),
    }
}

pub fn published_scheduled_half(
    planning: Option<&PublishedPresence>,
    team_ids: &HashSet<String>,
    user_id: &str,
    date: &str,
    half: PresenceHalf,
) -> Option<bool> {
    let planning = planning?;
    let from = if half == PresenceHalf::Morning { 0 } else { 720 };
    let to = if half == PresenceHalf::Morning { 720 } else { 1440 };
    let half_key = if half == PresenceHalf::Morning { "MORNING" } else { "AFTERNOON" };
    let present = if let Some(index) = &planning.shift_index {
        team_ids.iter().any(|team_id| index.contains(&format!("{team_id}:{user_id}:{date}:{half_key}")))
    } else {
        planning.shifts.iter().any(|shift| {
            if shift.user_id != user_id || !team_ids.contains(&shift.team_id) {
                return false;
            }
            let day_offset = if shift.date == date {
                Some(0)
            } else if parse_date(&shift.date).is_some_and(|d| add_days(d, 1).to_string() == date) {
                Some(1440)
            } else {
                None
            };
            day_offset.is_some_and(|offset| {
                shift.start_minute < offset + to && shift.end_minute + shift.end_day_offset * 1440 > offset + from
            })
        })
    };
    if present {
        return Some(true);
    }
    if !team_ids.is_empty()
        && team_ids.iter().all(|team_id| {
            planning
                .windows
                .iter()
                .any(|w| w.team_id == *team_id && w.start_date.as_str() <= date && w.end_date.as_str() >= date)
        })
    {
        return Some(false);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attendance::AttendanceKind;
    use crate::duration::Part;

    fn ms(s: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis()
    }
    fn base() -> TeamNowInput {
        TeamNowInput {
            team_id: "team".into(),
            now: ms("2030-01-07T10:00:00Z"),
            clock_enabled: true,
            fallback_time_zone: "Europe/Paris".into(),
            policies: vec![TeamNowPolicy {
                version: 1,
                effective_from: "2029-01-01".into(),
                time_zone: "Europe/Paris".into(),
                attendance_enabled: true,
                web_clock_enabled: true,
                work_day_start_minutes: 0,
            }],
            people: vec![TeamNowPerson {
                id: "p".into(),
                name: "Personne synthétique".into(),
                primary_team_id: Some("team".into()),
                memberships: vec![],
            }],
            punches: vec![],
            corrections: vec![],
            shifts: vec![TeamNowShift {
                user_id: "p".into(),
                date: "2030-01-07".into(),
                starts_at: ms("2030-01-07T08:00:00Z"),
                ends_at: ms("2030-01-07T16:00:00Z"),
                time_zone: "Europe/Paris".into(),
            }],
            published_dates: HashSet::from(["2030-01-07".into()]),
            requests: BTreeMap::new(),
            managed_team_names: BTreeMap::from([("team".into(), "Équipe".into())]),
        }
    }
    fn row(input: TeamNowInput) -> TeamNowRow {
        build_team_attendance_now(&input).unwrap().rows.into_iter().next().unwrap()
    }
    fn punch(kind: AttendanceKind, instant: &str, id: Option<&str>) -> TeamNowPunch {
        TeamNowPunch {
            id: id
                .unwrap_or(match kind {
                    AttendanceKind::In => "IN",
                    AttendanceKind::BreakStart => "BREAK_START",
                    AttendanceKind::BreakEnd => "BREAK_END",
                    AttendanceKind::Out => "OUT",
                })
                .into(),
            user_id: "p".into(),
            team_id: "team".into(),
            work_date: instant[..10].into(),
            time_zone: "Europe/Paris".into(),
            kind,
            at: ms(instant),
            recorded_at: ms(instant),
        }
    }

    #[test]
    fn expected_and_rest_and_disabled() {
        assert_eq!(row(base()).state, TeamNowState::Expected);
        let mut input = base();
        input.shifts.clear();
        input.published_dates.clear();
        assert_eq!(row(input).state, TeamNowState::Unpublished);
        let mut input = base();
        input.shifts.clear();
        assert_eq!(row(input).state, TeamNowState::Rest);
        let mut input = base();
        input.policies.clear();
        assert_eq!(row(input).state, TeamNowState::Disabled);
    }

    #[test]
    fn working_break_out() {
        let mut input = base();
        input.punches = vec![punch(AttendanceKind::In, "2030-01-07T08:00:00Z", None)];
        let r = row(input);
        assert_eq!(r.state, TeamNowState::Working);
        assert_eq!(r.worked_milliseconds, Some(120 * 60_000));
        let mut input = base();
        input.punches = vec![
            punch(AttendanceKind::In, "2030-01-07T08:00:00Z", None),
            punch(AttendanceKind::BreakStart, "2030-01-07T09:00:00Z", None),
        ];
        assert_eq!(row(input).state, TeamNowState::Break);
        let mut input = base();
        input.punches = vec![
            punch(AttendanceKind::In, "2030-01-07T08:00:00Z", None),
            punch(AttendanceKind::Out, "2030-01-07T09:00:00Z", None),
        ];
        assert_eq!(row(input).state, TeamNowState::Out);
    }

    #[test]
    fn absence_half_and_pending_ignored() {
        let mut input = base();
        input.requests.insert(
            "p".into(),
            vec![PresenceRequest {
                start_date: "2030-01-07".into(),
                end_date: "2030-01-07".into(),
                start_part: Part::Afternoon,
                end_part: Part::Afternoon,
                status: "CANCELLATION_PENDING".into(),
            }],
        );
        assert_eq!(row(input.clone()).state, TeamNowState::Expected);
        input.now = ms("2030-01-07T11:00:00Z");
        assert_eq!(row(input.clone()).state, TeamNowState::PlannedAbsence);
        input.requests.get_mut("p").unwrap()[0].status = "PENDING".into();
        assert_eq!(row(input).state, TeamNowState::Expected);
    }

    #[test]
    fn night_shift_keeps_work_date() {
        let mut input = base();
        input.now = ms("2030-10-27T02:30:00Z");
        input.shifts = vec![TeamNowShift {
            user_id: "p".into(),
            date: "2030-10-26".into(),
            starts_at: ms("2030-10-26T20:00:00Z"),
            ends_at: ms("2030-10-27T05:00:00Z"),
            time_zone: "Europe/Paris".into(),
        }];
        input.punches = vec![TeamNowPunch {
            work_date: "2030-10-26".into(),
            ..punch(AttendanceKind::In, "2030-10-26T20:00:00Z", None)
        }];
        let r = row(input);
        assert_eq!(r.state, TeamNowState::Working);
        assert_eq!(r.work_date, "2030-10-26");
        assert_eq!(r.worked_milliseconds, Some(390 * 60_000));
    }

    #[test]
    fn stale_entry_review_and_other_team() {
        let mut input = base();
        input.punches = vec![punch(AttendanceKind::In, "2030-01-04T08:00:00Z", None)];
        let r = row(input);
        assert_eq!(r.state, TeamNowState::Review);
        assert_eq!(r.worked_milliseconds, None);
        let mut input = base();
        input.punches = vec![
            punch(AttendanceKind::In, "2030-01-07T08:00:00Z", None),
            TeamNowPunch { team_id: "private".into(), ..punch(AttendanceKind::In, "2030-01-07T09:00:00Z", None) },
        ];
        let r = row(input);
        assert_eq!(r.state, TeamNowState::OtherTeam);
        assert!(!serde_json::to_string(&r).unwrap().contains("private"));
    }

    #[test]
    fn count_only_pending_corrections_without_revealing_other_teams() {
        let mut input = base();
        for (i, (team, status)) in
            [("team", "PENDING"), ("team", "PENDING"), ("team", "REJECTED"), ("other", "PENDING")]
                .into_iter()
                .enumerate()
        {
            input.corrections.push(TeamNowCorrection {
                id: i.to_string(),
                user_id: "p".into(),
                team_id: team.into(),
                work_date: "2030-01-07".into(),
                time_zone: "Europe/Paris".into(),
                status: status.into(),
                reviewed_at: None,
                created_at: input.now - 300,
                proposed_punches: serde_json::Value::Null,
            });
        }
        let r = row(input);
        assert_eq!(r.pending_corrections, 2);
        assert_eq!(r.correction_dates, ["2030-01-07"]);
    }

    #[test]
    fn approved_correction() {
        let mut input = base();
        let entry = punch(AttendanceKind::In, "2030-01-07T08:00:00Z", None);
        input.punches = vec![entry.clone()];
        input.corrections = vec![TeamNowCorrection {
            id: "c".into(),
            user_id: "p".into(),
            team_id: "team".into(),
            work_date: "2030-01-07".into(),
            time_zone: "Europe/Paris".into(),
            status: "APPROVED".into(),
            reviewed_at: Some(input.now - 1),
            created_at: input.now - 2,
            proposed_punches: serde_json::json!({"points":[{"kind":"IN","at":entry.at},{"kind":"OUT","at":ms("2030-01-07T09:00:00Z")}],"sourcePunchIds":[entry.id]}),
        }];
        let r = row(input);
        assert_eq!(r.state, TeamNowState::Out);
        assert_eq!(r.source, TeamNowSource::ApprovedCorrection);
    }

    #[test]
    fn published_presence_night() {
        let planning = PublishedPresence {
            shift_index: None,
            windows: vec![PublishedWindow {
                team_id: "night".into(),
                start_date: "2026-09-05".into(),
                end_date: "2026-09-08".into(),
            }],
            shifts: vec![PublishedShift {
                team_id: "night".into(),
                user_id: "a".into(),
                date: "2026-09-05".into(),
                start_minute: 1320,
                end_minute: 360,
                end_day_offset: 1,
            }],
        };
        let teams: HashSet<String> = HashSet::from(["night".into()]);
        assert_eq!(
            published_scheduled_half(Some(&planning), &teams, "a", "2026-09-05", PresenceHalf::Morning),
            Some(false)
        );
        assert_eq!(
            published_scheduled_half(Some(&planning), &teams, "a", "2026-09-05", PresenceHalf::Afternoon),
            Some(true)
        );
        assert_eq!(
            published_scheduled_half(Some(&planning), &teams, "a", "2026-09-06", PresenceHalf::Morning),
            Some(true)
        );
        assert_eq!(published_scheduled_half(Some(&planning), &teams, "a", "2026-09-09", PresenceHalf::Morning), None);
        let indexed = index_published_presence(&planning);
        assert_eq!(
            published_scheduled_half(Some(&indexed), &teams, "a", "2026-09-06", PresenceHalf::Morning),
            Some(true)
        );
        assert_eq!(
            published_scheduled_half(Some(&indexed), &teams, "a", "2026-09-06", PresenceHalf::Afternoon),
            Some(false)
        );
    }

    #[test]
    fn counts_sum() {
        let mut input = base();
        input.people.push(TeamNowPerson {
            id: "q".into(),
            name: "Autre".into(),
            primary_team_id: Some("team".into()),
            memberships: vec![],
        });
        let result = build_team_attendance_now(&input).unwrap();
        assert_eq!(result.counts.total(), result.rows.len());
    }
}

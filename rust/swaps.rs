use crate::DomainError;
use crate::coverage::skill_valid_for_period;
use crate::notice::{NoticeSubject, change_notice_message, within_change_notice};
use crate::planning::{
    PlanningBreak, PlanningMember, PlanningShift, ShiftBreakTiming, belongs_to_planning_team,
    planned_service_availability, planning_shift_absence, team_shift_interval, team_shift_minutes, working_time_shift,
};
use crate::planning_settings::PlanningMode;
use crate::presence::{PresenceHalf, PresenceRequest, request_covers_half_str};
use crate::working_time::{Level, WorkingTimeIssueCode, WorkingTimeSettings, working_time_issues, working_time_rules};
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

pub const EQUITY_NIGHT_MINIMUM_MINUTES: i64 = 180;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeShift {
    pub id: String,
    pub team_id: String,
    pub user_id: String,
    pub date: NaiveDate,
    pub start_minute: i32,
    pub end_minute: i32,
    pub end_day_offset: i32,
    pub break_minutes: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned_breaks: Option<Vec<PlanningBreak>>,
    pub starts_at: i64,
    pub ends_at: i64,
    pub time_zone: String,
    pub required_skill_ids: Vec<String>,
    pub active: bool,
    pub published: bool,
    pub version: i64,
}

impl ExchangeShift {
    pub fn to_planning_shift(&self) -> PlanningShift {
        PlanningShift {
            id: self.id.clone(),
            team_id: self.team_id.clone(),
            user_id: self.user_id.clone(),
            date: self.date,
            slot_code: String::new(),
            position_code: String::new(),
            start_minute: self.start_minute,
            end_minute: self.end_minute,
            end_day_offset: self.end_day_offset,
            break_minutes: self.break_minutes,
            planned_breaks: self.planned_breaks.clone(),
            required_skill_ids: self.required_skill_ids.clone(),
            time_zone: self.time_zone.clone(),
            starts_at: self.starts_at,
            ends_at: self.ends_at,
        }
    }
    pub fn to_timing(&self) -> ShiftBreakTiming {
        ShiftBreakTiming::from_shift(&self.to_planning_shift())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeMember {
    #[serde(flatten)]
    pub member: PlanningMember,
    pub active: bool,
}

impl ExchangeMember {
    pub fn id(&self) -> &str {
        &self.member.id
    }
    pub fn skill_ids(&self) -> &[String] {
        &self.member.skill_ids
    }
    pub fn requests(&self) -> &[PresenceRequest] {
        &self.member.requests
    }
    pub fn holidays(&self) -> &BTreeSet<NaiveDate> {
        &self.member.holidays
    }
    pub fn skill_validity(&self) -> Option<&BTreeMap<String, serde_json::Value>> {
        self.member.skill_validity.as_ref()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ExchangeSeverity {
    Warn,
    Block,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeRules {
    #[serde(flatten)]
    pub working_time: WorkingTimeSettings,
    pub min_rest_minutes: i32,
    pub max_week_minutes: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<PlanningMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub respect_holidays: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rest_severity: Option<ExchangeSeverity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly_hours_severity: Option<ExchangeSeverity>,
}

impl ExchangeRules {
    pub fn from_working_time(working_time: WorkingTimeSettings, min_rest_minutes: i32, max_week_minutes: i32) -> Self {
        Self {
            working_time,
            min_rest_minutes,
            max_week_minutes,
            mode: None,
            respect_holidays: None,
            rest_severity: None,
            weekly_hours_severity: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExchangeIssueCode {
    Unpublished,
    Started,
    InactiveUser,
    OutsideTeam,
    MissingSkill,
    Absence,
    PendingAbsence,
    NotScheduled,
    Overlap,
    Rest,
    WeeklyLimit,
    ShortNotice,
    DayHours,
    ConsecutiveDays,
    WeeklyRest,
    Break,
    AverageWeeklyHours,
}

impl From<WorkingTimeIssueCode> for ExchangeIssueCode {
    fn from(code: WorkingTimeIssueCode) -> Self {
        match code {
            WorkingTimeIssueCode::DayHours => Self::DayHours,
            WorkingTimeIssueCode::ConsecutiveDays => Self::ConsecutiveDays,
            WorkingTimeIssueCode::WeeklyRest => Self::WeeklyRest,
            WorkingTimeIssueCode::Break => Self::Break,
            WorkingTimeIssueCode::AverageWeeklyHours => Self::AverageWeeklyHours,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeIssue {
    pub code: ExchangeIssueCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<Level>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacementExplanation {
    pub eligible: bool,
    pub issues: Vec<ExchangeIssue>,
    pub week_minutes_after: i32,
}

fn published(shift: &ExchangeShift) -> bool {
    shift.active && shift.published
}

fn week_start(date: NaiveDate) -> NaiveDate {
    date - chrono::Duration::days(date.weekday().num_days_from_monday() as i64)
}

fn working_dates(shift: &ExchangeShift) -> Vec<NaiveDate> {
    let end = if shift.end_day_offset > 0 && shift.end_minute > 0 {
        shift.date.checked_add_signed(chrono::Duration::days(shift.end_day_offset as i64)).unwrap_or(shift.date)
    } else {
        shift.date
    };
    let mut out = Vec::new();
    let mut d = shift.date;
    while d <= end {
        out.push(d);
        match d.checked_add_signed(chrono::Duration::days(1)) {
            Some(n) => d = n,
            None => break,
        }
    }
    out
}

struct CivilInterval {
    start: i64,
    end: i64,
}
fn civil_interval(date: NaiveDate, start_minute: i32, end_minute: i32, end_day_offset: i32) -> CivilInterval {
    let ordinal = date.num_days_from_ce() as i64;
    CivilInterval {
        start: ordinal * 1440 + start_minute as i64,
        end: (ordinal + end_day_offset as i64) * 1440 + end_minute as i64,
    }
}
fn shift_civil_interval(shift: &ExchangeShift) -> CivilInterval {
    civil_interval(shift.date, shift.start_minute, shift.end_minute, shift.end_day_offset)
}

fn dedup_by_id(shifts: &[ExchangeShift]) -> Vec<&ExchangeShift> {
    shifts.iter().map(|s| (&s.id, s)).collect::<indexmap::IndexMap<_, _>>().into_values().collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainShiftReplacementInput {
    pub shift: ExchangeShift,
    pub candidate: ExchangeMember,
    pub assignments: Vec<ExchangeShift>,
    pub rules: ExchangeRules,
    pub now: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub excluded_shift_ids: Vec<String>,
    #[serde(default = "default_change_notice")]
    pub change_notice: bool,
}

fn default_change_notice() -> bool {
    true
}

pub fn explain_shift_replacement(input: &ExplainShiftReplacementInput) -> Result<ReplacementExplanation, DomainError> {
    let shift = &input.shift;
    let candidate = &input.candidate;
    let rules = &input.rules;
    let mut issues: Vec<ExchangeIssue> = Vec::new();
    let mut add = |code: ExchangeIssueCode, message: &str, warn: bool| {
        if !issues.iter().any(|i| i.code == code) {
            issues.push(ExchangeIssue {
                code,
                message: message.to_string(),
                level: if warn { Some(Level::Warn) } else { None },
            });
        }
    };
    let interval = team_shift_interval(&shift.to_timing())?;
    let now_minutes = input.now.div_euclid(60_000);
    let civil = shift_civil_interval(shift);
    if !published(shift) {
        add(ExchangeIssueCode::Unpublished, "Ce créneau n’est plus publié et actif.", false);
    }
    if interval.start <= now_minutes {
        add(ExchangeIssueCode::Started, "Ce créneau a déjà commencé.", false);
    }
    if !candidate.active {
        add(ExchangeIssueCode::InactiveUser, "Ce compte n’est plus actif.", false);
    }
    let dates = working_dates(shift);
    if !dates.iter().all(|d| belongs_to_planning_team(&candidate.member, &shift.team_id, *d)) {
        add(ExchangeIssueCode::OutsideTeam, "Le rattachement à l’équipe ne couvre pas tout le créneau.", false);
    }
    let last_date = dates.last().copied().unwrap_or(shift.date);
    if shift.required_skill_ids.iter().any(|id| {
        !candidate.skill_ids().contains(id)
            || !skill_valid_for_period(
                candidate.skill_validity().and_then(|m| m.get(id)).unwrap_or(&serde_json::Value::Null),
                &shift.date.to_string(),
                &last_date.to_string(),
            )
    }) {
        add(ExchangeIssueCode::MissingSkill, "Une compétence requise sur ce poste manque.", false);
    }
    if planned_service_availability(
        &candidate.member,
        shift.date,
        shift.start_minute,
        rules.respect_holidays.unwrap_or(false),
        rules.mode.unwrap_or(PlanningMode::Cycle),
    )
    .is_some()
    {
        add(
            ExchangeIssueCode::NotScheduled,
            "Ce créneau n’est pas travaillé selon le rythme ou les fériés de cette personne.",
            false,
        );
    }
    for date in &dates {
        for (half, h_start, h_end, h_off) in
            [(PresenceHalf::Morning, 0i32, 720i32, 0i32), (PresenceHalf::Afternoon, 720, 0, 1)]
        {
            let half_interval = civil_interval(*date, h_start, h_end, h_off);
            if civil.start >= half_interval.end || civil.end <= half_interval.start {
                continue;
            }
            for request in candidate.requests() {
                if !request_covers_half_str(request, *date, half) {
                    continue;
                }
                match request.status.as_str() {
                    "APPROVED" | "CANCELLATION_PENDING" | "SHORTEN_PENDING" => {
                        add(ExchangeIssueCode::Absence, "Une absence pré-validée couvre ce créneau.", false);
                    }
                    "PENDING" | "CHANGES_REQUESTED" => {
                        add(
                            ExchangeIssueCode::PendingAbsence,
                            "Une demande d’absence doit être décidée avant cet échange.",
                            false,
                        );
                    }
                    _ => {}
                }
            }
        }
    }
    let mut excluded: HashSet<&str> = HashSet::new();
    excluded.insert(shift.id.as_str());
    for id in &input.excluded_shift_ids {
        excluded.insert(id.as_str());
    }
    let other_assignments: Vec<&ExchangeShift> = dedup_by_id(&input.assignments)
        .into_iter()
        .filter(|a| a.user_id == candidate.id() && published(a) && !excluded.contains(a.id.as_str()))
        .collect();
    for other in &other_assignments {
        let other_interval = team_shift_interval(&other.to_timing())?;
        if interval.start < other_interval.end && interval.end > other_interval.start {
            add(ExchangeIssueCode::Overlap, "Un autre créneau publié chevauche ces horaires.", false);
        } else {
            let gap = if interval.start >= other_interval.end {
                interval.start - other_interval.end
            } else {
                other_interval.start - interval.end
            };
            let same_office_day = rules.mode == Some(PlanningMode::Office)
                && other.team_id == shift.team_id
                && other.date == shift.date
                && shift.end_day_offset == 0
                && other.end_day_offset == 0;
            if !same_office_day && gap < rules.min_rest_minutes as i64 {
                add(
                    ExchangeIssueCode::Rest,
                    "Le repos entre deux créneaux serait inférieur au minimum de l’équipe.",
                    rules.rest_severity == Some(ExchangeSeverity::Warn),
                );
            }
        }
    }
    let week = week_start(shift.date);
    let mut week_minutes_after = team_shift_minutes(&shift.to_timing())?;
    for other in &other_assignments {
        if week_start(other.date) == week {
            week_minutes_after += team_shift_minutes(&other.to_timing())?;
        }
    }
    if rules.max_week_minutes > 0 && week_minutes_after > rules.max_week_minutes {
        add(
            ExchangeIssueCode::WeeklyLimit,
            "La charge prévue dépasserait le plafond hebdomadaire de l’équipe.",
            rules.weekly_hours_severity == Some(ExchangeSeverity::Warn),
        );
    }
    let working_time = working_time_rules(&rules.working_time);
    let mut wt_shifts = Vec::with_capacity(other_assignments.len() + 1);
    for item in other_assignments.iter().chain(std::iter::once(&shift)) {
        let worked = team_shift_minutes(&item.to_timing())?;
        wt_shifts.push(working_time_shift(&item.to_planning_shift(), worked)?);
    }
    let mut focus_ids: HashSet<String> = HashSet::new();
    focus_ids.insert(shift.id.clone());
    let wt_issues = working_time_issues(crate::working_time::WorkingTimeIssueInput {
        shifts: &wt_shifts,
        focus_ids,
        rules_at: Box::new(|_| working_time.clone()),
        time_zone_at: Box::new(move |_| shift.time_zone.clone()),
    });
    for issue in wt_issues {
        add(issue.code.into(), &issue.message, issue.level == Level::Warn);
    }
    if input.change_notice
        && within_change_notice(shift.starts_at, input.now, working_time.change_notice_days, &shift.time_zone)?
    {
        add(
            ExchangeIssueCode::ShortNotice,
            &change_notice_message(working_time.change_notice_days, NoticeSubject::Replacement),
            true,
        );
    }
    Ok(ReplacementExplanation {
        eligible: !issues.iter().any(|i| i.level != Some(Level::Warn)),
        issues,
        week_minutes_after,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainShiftSwapInput {
    pub offered: ExchangeShift,
    pub requested: ExchangeShift,
    pub requester: ExchangeMember,
    pub recipient: ExchangeMember,
    pub assignments: Vec<ExchangeShift>,
    pub rules: ExchangeRules,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_rules: Option<ExchangeRules>,
    pub now: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShiftSwapExplanation {
    pub eligible: bool,
    pub same_team: bool,
    pub distinct: bool,
    pub owned: bool,
    pub requester: ReplacementExplanation,
    pub recipient: ReplacementExplanation,
}

pub fn explain_shift_swap(input: &ExplainShiftSwapInput) -> Result<ShiftSwapExplanation, DomainError> {
    let same_team = input.offered.team_id == input.requested.team_id;
    let distinct = input.offered.id != input.requested.id && input.requester.id() != input.recipient.id();
    let owned = input.offered.user_id == input.requester.id() && input.requested.user_id == input.recipient.id();
    let excluded = vec![input.offered.id.clone(), input.requested.id.clone()];
    let requester = explain_shift_replacement(&ExplainShiftReplacementInput {
        shift: input.requested.clone(),
        candidate: input.requester.clone(),
        assignments: input.assignments.clone(),
        rules: input.requested_rules.clone().unwrap_or_else(|| input.rules.clone()),
        now: input.now,
        excluded_shift_ids: excluded.clone(),
        change_notice: false,
    })?;
    let recipient = explain_shift_replacement(&ExplainShiftReplacementInput {
        shift: input.offered.clone(),
        candidate: input.recipient.clone(),
        assignments: input.assignments.clone(),
        rules: input.rules.clone(),
        now: input.now,
        excluded_shift_ids: excluded,
        change_notice: false,
    })?;
    Ok(ShiftSwapExplanation {
        eligible: same_team && distinct && owned && requester.eligible && recipient.eligible,
        same_team,
        distinct,
        owned,
        requester,
        recipient,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ShiftSwapStatus {
    PeerPending,
    ManagerPending,
    Approved,
    Declined,
    Cancelled,
    Stale,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShiftSwapAction {
    PeerAccept,
    PeerDecline,
    PeerRetract,
    ManagerApprove,
    ManagerDecline,
    Cancel,
}

pub fn next_shift_swap_status(
    status: ShiftSwapStatus,
    action: ShiftSwapAction,
) -> Result<ShiftSwapStatus, DomainError> {
    let next = match (status, action) {
        (ShiftSwapStatus::PeerPending, ShiftSwapAction::PeerAccept) => ShiftSwapStatus::ManagerPending,
        (ShiftSwapStatus::PeerPending, ShiftSwapAction::PeerDecline) => ShiftSwapStatus::Declined,
        (ShiftSwapStatus::ManagerPending, ShiftSwapAction::ManagerApprove) => ShiftSwapStatus::Approved,
        (ShiftSwapStatus::ManagerPending, ShiftSwapAction::ManagerDecline) => ShiftSwapStatus::Declined,
        (ShiftSwapStatus::ManagerPending, ShiftSwapAction::PeerRetract) => ShiftSwapStatus::Declined,
        (ShiftSwapStatus::PeerPending, ShiftSwapAction::Cancel)
        | (ShiftSwapStatus::ManagerPending, ShiftSwapAction::Cancel) => ShiftSwapStatus::Cancelled,
        _ => {
            return Err(DomainError::new(
                "invalid_shift_swap_transition",
                "Cette réponse n’est plus possible pour cet échange.",
            ));
        }
    };
    Ok(next)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SwapInvalidationReason {
    Started,
    Modified,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwapRecord {
    pub organization_id: String,
    pub team_id: String,
    pub requester_id: String,
    pub recipient_id: String,
    pub offered_shift_version: i64,
    pub requested_shift_version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwapShiftSnapshot {
    pub team_id: String,
    pub user_id: String,
    pub active: bool,
    pub published: bool,
    pub version: i64,
    pub starts_at: i64,
    pub organization_id: String,
}

impl From<&ExchangeShift> for SwapShiftSnapshot {
    fn from(s: &ExchangeShift) -> Self {
        Self {
            team_id: s.team_id.clone(),
            user_id: s.user_id.clone(),
            active: s.active,
            published: s.published,
            version: s.version,
            starts_at: s.starts_at,
            organization_id: String::new(),
        }
    }
}

pub fn swap_invalidation_reason(
    swap: &SwapRecord,
    offered: &SwapShiftSnapshot,
    requested: &SwapShiftSnapshot,
    now: i64,
) -> Option<SwapInvalidationReason> {
    if [offered, requested]
        .iter()
        .any(|s| s.organization_id != swap.organization_id || s.team_id != swap.team_id || !s.active || !s.published)
        || offered.version != swap.offered_shift_version
        || requested.version != swap.requested_shift_version
        || offered.user_id != swap.requester_id
        || requested.user_id != swap.recipient_id
    {
        return Some(SwapInvalidationReason::Modified);
    }
    if offered.starts_at.min(requested.starts_at) <= now { Some(SwapInvalidationReason::Started) } else { None }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShiftEquitySummary {
    pub user_id: String,
    pub shifts: usize,
    pub minutes: i32,
    pub nights: usize,
    pub weekends: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizeShiftEquityInput {
    pub assignments: Vec<ExchangeShift>,
    pub user_ids: Vec<String>,
    pub start: NaiveDate,
    pub end: NaiveDate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_by_user: Option<HashMap<String, NaiveDate>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requests_by_user: Option<HashMap<String, Vec<PresenceRequest>>>,
}

pub fn summarize_shift_equity(input: &SummarizeShiftEquityInput) -> Result<Vec<ShiftEquitySummary>, DomainError> {
    let mut unique_users: Vec<String> = Vec::new();
    for id in &input.user_ids {
        if !unique_users.contains(id) {
            unique_users.push(id.clone());
        }
    }
    let deduped = dedup_by_id(&input.assignments);
    let mut out = Vec::new();
    for user_id in unique_users {
        let start = input.start_by_user.as_ref().and_then(|m| m.get(&user_id)).copied().unwrap_or(input.start);
        let requests: Vec<PresenceRequest> =
            input.requests_by_user.as_ref().and_then(|m| m.get(&user_id)).cloned().unwrap_or_default();
        let shifts: Vec<&ExchangeShift> = deduped
            .iter()
            .copied()
            .filter(|s| s.user_id == user_id && published(s) && s.date >= start && s.date <= input.end)
            .collect();
        let mut count = 0;
        let mut nights = 0usize;
        let mut weekends = 0usize;
        let mut minutes: i32 = 0;
        for shift in &shifts {
            if !requests.is_empty()
                && planning_shift_absence(&shift.to_planning_shift(), &requests)?
                    == Some(crate::planning::ShiftAbsence::Confirmed)
            {
                continue;
            }
            count += 1;
            let interval = shift_civil_interval(shift);
            let dates = working_dates(shift);
            if dates.iter().any(|d| d.weekday().num_days_from_monday() >= 5) {
                weekends += 1;
            }
            let mut night_minutes: i64 = 0;
            let mut day = shift.date.checked_sub_signed(chrono::Duration::days(1)).unwrap_or(shift.date);
            let last_night_day = shift
                .date
                .checked_add_signed(chrono::Duration::days(shift.end_day_offset as i64))
                .unwrap_or(shift.date);
            loop {
                let night = civil_interval(day, 22 * 60, 6 * 60, 1);
                night_minutes += (interval.end.min(night.end) - interval.start.max(night.start)).max(0);
                if day >= last_night_day {
                    break;
                }
                match day.checked_add_signed(chrono::Duration::days(1)) {
                    Some(n) => day = n,
                    None => break,
                }
            }
            if night_minutes >= EQUITY_NIGHT_MINIMUM_MINUTES {
                nights += 1;
            }
            minutes += team_shift_minutes(&shift.to_timing())?;
        }
        out.push(ShiftEquitySummary { user_id, shifts: count, minutes, nights, weekends });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::duration::default_schedule;

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }
    fn ms(iso: &str) -> i64 {
        chrono::NaiveDateTime::parse_from_str(iso, "%Y-%m-%dT%H:%M:%S%.fZ").unwrap().and_utc().timestamp_millis()
    }
    fn member(id: &str, overrides: impl FnOnce(&mut ExchangeMember)) -> ExchangeMember {
        let mut m = ExchangeMember {
            member: PlanningMember {
                id: id.to_string(),
                primary_team_id: Some("team".into()),
                memberships: vec![],
                schedule: Some(default_schedule()),
                holidays: BTreeSet::new(),
                requests: vec![],
                skill_ids: vec!["skill".into()],
                skill_validity: None,
            },
            active: true,
        };
        overrides(&mut m);
        m
    }
    fn shift(overrides: impl FnOnce(&mut ExchangeShift)) -> ExchangeShift {
        let mut s = ExchangeShift {
            id: "a-shift".into(),
            team_id: "team".into(),
            user_id: "a".into(),
            date: d("2030-01-07"),
            start_minute: 480,
            end_minute: 960,
            end_day_offset: 0,
            break_minutes: 30,
            planned_breaks: None,
            starts_at: ms("2030-01-07T08:00:00Z"),
            ends_at: ms("2030-01-07T16:00:00Z"),
            time_zone: "UTC".into(),
            required_skill_ids: vec!["skill".into()],
            active: true,
            published: true,
            version: 1,
        };
        overrides(&mut s);
        s
    }
    fn rules() -> ExchangeRules {
        ExchangeRules::from_working_time(WorkingTimeSettings::default(), 660, 2880)
    }
    fn explain(
        candidate: ExchangeMember,
        shift: ExchangeShift,
        assignments: Vec<ExchangeShift>,
        rules: ExchangeRules,
    ) -> ReplacementExplanation {
        explain_shift_replacement(&ExplainShiftReplacementInput {
            shift,
            candidate,
            assignments,
            rules,
            now: ms("2029-12-30T12:00:00Z"),
            excluded_shift_ids: vec![],
            change_notice: true,
        })
        .unwrap()
    }
    fn codes(r: &ReplacementExplanation) -> Vec<ExchangeIssueCode> {
        r.issues.iter().map(|i| i.code).collect()
    }

    #[test]
    fn short_notice_requires_a_reason_but_does_not_block() {
        let result = explain_shift_replacement(&ExplainShiftReplacementInput {
            shift: shift(|_| {}),
            candidate: member("b", |_| {}),
            assignments: vec![],
            rules: rules(),
            now: ms("2030-01-01T12:00:00Z"),
            excluded_shift_ids: vec![],
            change_notice: true,
        })
        .unwrap();
        assert_eq!(codes(&result), [ExchangeIssueCode::ShortNotice]);
        assert!(result.eligible);
        assert_eq!(result.issues[0].level, Some(Level::Warn));
    }
    #[test]
    fn autorise_detenteur_actif() {
        let r = explain(member("b", |_| {}), shift(|_| {}), vec![], rules());
        assert_eq!(r, ReplacementExplanation { eligible: true, issues: vec![], week_minutes_after: 450 });
    }

    #[test]
    fn refuse_inactif_non_publie_commence() {
        assert!(
            codes(&explain(member("b", |_| {}), shift(|m| m.active = false), vec![], rules()))
                .contains(&ExchangeIssueCode::Unpublished)
        );
        assert!(
            codes(&explain(member("b", |m| m.active = false), shift(|_| {}), vec![], rules()))
                .contains(&ExchangeIssueCode::InactiveUser)
        );
        let started = explain_shift_replacement(&ExplainShiftReplacementInput {
            shift: shift(|_| {}),
            candidate: member("b", |_| {}),
            assignments: vec![],
            rules: rules(),
            now: ms("2030-01-07T08:00:00Z"),
            excluded_shift_ids: vec![],
            change_notice: true,
        })
        .unwrap();
        assert!(codes(&started).contains(&ExchangeIssueCode::Started));
    }

    #[test]
    fn nuit_rattachement_et_competence() {
        let night = shift(|m| {
            m.start_minute = 1320;
            m.end_minute = 360;
            m.end_day_offset = 1;
            m.starts_at = ms("2030-01-07T22:00:00Z");
            m.ends_at = ms("2030-01-08T06:00:00Z");
        });
        let temporary = member("b", |m| {
            m.member.primary_team_id = None;
            m.member.memberships = vec![crate::membership::TeamMembership {
                period: crate::membership::TeamMembershipPeriod {
                    start_date: Some(d("2030-01-07")),
                    end_date: Some(d("2030-01-07")),
                },
                team_id: "team".into(),
            }];
        });
        assert!(
            codes(&explain(temporary.clone(), night.clone(), vec![], rules()))
                .contains(&ExchangeIssueCode::OutsideTeam)
        );
        assert!(
            codes(&explain(member("b", |m| m.member.skill_ids = vec![]), shift(|_| {}), vec![], rules()))
                .contains(&ExchangeIssueCode::MissingSkill)
        );
        let mut ok = temporary;
        ok.member.memberships[0].period.end_date = Some(d("2030-01-08"));
        assert!(explain(ok, night, vec![], rules()).eligible);
    }

    #[test]
    fn absence_nuit_distingue_confirmee_et_attente() {
        for (status, expected) in [
            ("APPROVED", ExchangeIssueCode::Absence),
            ("CANCELLATION_PENDING", ExchangeIssueCode::Absence),
            ("SHORTEN_PENDING", ExchangeIssueCode::Absence),
            ("PENDING", ExchangeIssueCode::PendingAbsence),
            ("CHANGES_REQUESTED", ExchangeIssueCode::PendingAbsence),
        ] {
            let candidate = member("b", |m| {
                m.member.requests = vec![PresenceRequest {
                    start_date: d("2030-01-08").to_string(),
                    end_date: d("2030-01-08").to_string(),
                    start_part: crate::duration::Part::Morning,
                    end_part: crate::duration::Part::Morning,
                    status: status.into(),
                }];
            });
            let night = shift(|m| {
                m.start_minute = 1320;
                m.end_minute = 360;
                m.end_day_offset = 1;
                m.starts_at = ms("2030-01-07T22:00:00Z");
                m.ends_at = ms("2030-01-08T06:00:00Z");
            });
            let r = explain(candidate, night, vec![], rules());
            assert_eq!(codes(&r), vec![expected], "{status}");
            assert!(!r.eligible);
        }
    }

    #[test]
    fn chevauchement_et_repos_doublon_ignores() {
        let other = shift(|m| {
            m.id = "other".into();
            m.team_id = "other-team".into();
            m.user_id = "b".into();
        });
        assert!(
            codes(&explain(member("b", |_| {}), shift(|_| {}), vec![other.clone()], rules()))
                .contains(&ExchangeIssueCode::Overlap)
        );
        let mut draft = other;
        draft.active = false;
        assert!(explain(member("b", |_| {}), shift(|_| {}), vec![draft], rules()).eligible);
        let previous = shift(|m| {
            m.id = "previous".into();
            m.user_id = "b".into();
            m.date = d("2030-01-06");
            m.start_minute = 1080;
            m.end_minute = 0;
            m.end_day_offset = 1;
            m.starts_at = ms("2030-01-06T18:00:00Z");
            m.ends_at = ms("2030-01-07T00:00:00Z");
        });
        assert_eq!(
            codes(&explain(member("b", |_| {}), shift(|_| {}), vec![previous.clone(), previous], rules())),
            vec![ExchangeIssueCode::Rest]
        );
    }

    #[test]
    fn plafond_hebdo_minutes_nettes() {
        let other = shift(|m| {
            m.id = "other".into();
            m.user_id = "b".into();
            m.date = d("2030-01-09");
            m.starts_at = ms("2030-01-09T08:00:00Z");
            m.ends_at = ms("2030-01-09T16:00:00Z");
        });
        let mut r_rules = rules();
        r_rules.max_week_minutes = 899;
        let r = explain(member("b", |_| {}), shift(|_| {}), vec![other.clone(), other], r_rules);
        assert_eq!(r.week_minutes_after, 900);
        assert_eq!(codes(&r), vec![ExchangeIssueCode::WeeklyLimit]);
    }

    #[test]
    fn bureau_midi_ignore_cycle_non() {
        let morning = shift(|m| {
            m.start_minute = 540;
            m.end_minute = 720;
            m.break_minutes = 0;
            m.starts_at = ms("2030-01-07T09:00:00Z");
            m.ends_at = ms("2030-01-07T12:00:00Z");
        });
        let afternoon = shift(|m| {
            m.id = "afternoon".into();
            m.user_id = "b".into();
            m.start_minute = 780;
            m.end_minute = 1020;
            m.break_minutes = 0;
            m.starts_at = ms("2030-01-07T13:00:00Z");
            m.ends_at = ms("2030-01-07T17:00:00Z");
        });
        let mut office = rules();
        office.mode = Some(PlanningMode::Office);
        assert!(explain(member("b", |_| {}), morning.clone(), vec![afternoon.clone()], office).eligible);
        let mut cycle = rules();
        cycle.mode = Some(PlanningMode::Cycle);
        assert!(
            codes(&explain(member("b", |_| {}), morning, vec![afternoon], cycle)).contains(&ExchangeIssueCode::Rest)
        );
    }

    #[test]
    fn echange_double_accord() {
        let offered = shift(|_| {});
        let requested = shift(|m| {
            m.id = "b-shift".into();
            m.user_id = "b".into();
            m.date = d("2030-01-09");
            m.starts_at = ms("2030-01-09T08:00:00Z");
            m.ends_at = ms("2030-01-09T16:00:00Z");
        });
        let input = ExplainShiftSwapInput {
            offered: offered.clone(),
            requested: requested.clone(),
            requester: member("a", |_| {}),
            recipient: member("b", |_| {}),
            assignments: vec![offered, requested],
            rules: rules(),
            requested_rules: None,
            now: ms("2030-01-01T12:00:00Z"),
        };
        let r = explain_shift_swap(&input).unwrap();
        assert!(r.eligible && r.requester.week_minutes_after == 450 && r.recipient.week_minutes_after == 450);
        let mut bad = input;
        bad.recipient = member("a", |_| {});
        assert!(!explain_shift_swap(&bad).unwrap().distinct);
    }

    #[test]
    fn transitions_statut() {
        assert_eq!(
            next_shift_swap_status(ShiftSwapStatus::PeerPending, ShiftSwapAction::PeerAccept).unwrap(),
            ShiftSwapStatus::ManagerPending
        );
        assert_eq!(
            next_shift_swap_status(ShiftSwapStatus::ManagerPending, ShiftSwapAction::ManagerApprove).unwrap(),
            ShiftSwapStatus::Approved
        );
        assert!(next_shift_swap_status(ShiftSwapStatus::PeerPending, ShiftSwapAction::ManagerApprove).is_err());
        assert!(next_shift_swap_status(ShiftSwapStatus::Approved, ShiftSwapAction::Cancel).is_err());
        assert_eq!(
            next_shift_swap_status(ShiftSwapStatus::ManagerPending, ShiftSwapAction::PeerRetract).unwrap(),
            ShiftSwapStatus::Declined
        );
        assert!(next_shift_swap_status(ShiftSwapStatus::Stale, ShiftSwapAction::PeerAccept).is_err());
    }

    #[test]
    fn invalidation_proposition() {
        let swap = SwapRecord {
            organization_id: "org".into(),
            team_id: "team".into(),
            requester_id: "a".into(),
            recipient_id: "b".into(),
            offered_shift_version: 1,
            requested_shift_version: 1,
        };
        let offered = SwapShiftSnapshot {
            team_id: "team".into(),
            user_id: "a".into(),
            active: true,
            published: true,
            version: 1,
            starts_at: ms("2030-01-07T08:00:00Z"),
            organization_id: "org".into(),
        };
        let requested = SwapShiftSnapshot {
            team_id: "team".into(),
            user_id: "b".into(),
            active: true,
            published: true,
            version: 1,
            starts_at: ms("2030-01-08T08:00:00Z"),
            organization_id: "org".into(),
        };
        assert_eq!(swap_invalidation_reason(&swap, &offered, &requested, ms("2030-01-07T07:59:59.999Z")), None);
        assert_eq!(
            swap_invalidation_reason(&swap, &offered, &requested, ms("2030-01-07T08:00:00Z")),
            Some(SwapInvalidationReason::Started)
        );
        let mut changed = offered.clone();
        changed.version = 2;
        assert_eq!(
            swap_invalidation_reason(&swap, &changed, &requested, ms("2030-01-01T12:00:00Z")),
            Some(SwapInvalidationReason::Modified)
        );
    }

    #[test]
    fn equite_nuits_weekend_absences() {
        let morning = shift(|m| {
            m.id = "morning".into();
            m.start_minute = 300;
            m.end_minute = 780;
            m.starts_at = ms("2030-01-07T05:00:00Z");
            m.ends_at = ms("2030-01-07T13:00:00Z");
        });
        let late = shift(|m| {
            m.id = "late".into();
            m.date = d("2030-01-08");
            m.start_minute = 1260;
            m.end_minute = 300;
            m.end_day_offset = 1;
            m.starts_at = ms("2030-01-08T21:00:00Z");
            m.ends_at = ms("2030-01-09T05:00:00Z");
        });
        let covered = shift(|m| {
            m.id = "covered".into();
            m.date = d("2030-01-10");
            m.start_minute = 1320;
            m.end_minute = 360;
            m.end_day_offset = 1;
            m.starts_at = ms("2030-01-10T22:00:00Z");
            m.ends_at = ms("2030-01-11T06:00:00Z");
        });
        let early = shift(|m| {
            m.id = "early".into();
            m.date = d("2030-01-03");
            m.start_minute = 1320;
            m.end_minute = 360;
            m.end_day_offset = 1;
            m.starts_at = ms("2030-01-03T22:00:00Z");
            m.ends_at = ms("2030-01-04T06:00:00Z");
        });
        let mut requests_by_user = HashMap::new();
        requests_by_user.insert(
            "a".to_string(),
            vec![PresenceRequest {
                start_date: "2030-01-10".into(),
                end_date: "2030-01-11".into(),
                start_part: crate::duration::Part::Full,
                end_part: crate::duration::Part::Full,
                status: "APPROVED".into(),
            }],
        );
        let mut start_by_user = HashMap::new();
        start_by_user.insert("a".to_string(), d("2030-01-07"));
        let result = summarize_shift_equity(&SummarizeShiftEquityInput {
            assignments: vec![morning, late, covered, early],
            user_ids: vec!["a".into()],
            start: d("2030-01-01"),
            end: d("2030-01-20"),
            start_by_user: Some(start_by_user),
            requests_by_user: Some(requests_by_user),
        })
        .unwrap();
        assert_eq!(
            result,
            vec![ShiftEquitySummary { user_id: "a".into(), shifts: 2, minutes: 900, nights: 1, weekends: 0 }]
        );

        let friday_night = shift(|m| {
            m.date = d("2030-01-11");
            m.start_minute = 1320;
            m.end_minute = 360;
            m.end_day_offset = 1;
            m.starts_at = ms("2030-01-11T22:00:00Z");
            m.ends_at = ms("2030-01-12T06:00:00Z");
        });
        let mut draft = friday_night.clone();
        draft.id = "draft".into();
        draft.active = false;
        let past = shift(|m| {
            m.id = "past".into();
            m.date = d("2029-12-31");
        });
        let result = summarize_shift_equity(&SummarizeShiftEquityInput {
            assignments: vec![friday_night.clone(), friday_night, draft, past],
            user_ids: vec!["a".into(), "b".into(), "a".into()],
            start: d("2030-01-07"),
            end: d("2030-01-20"),
            start_by_user: None,
            requests_by_user: None,
        })
        .unwrap();
        assert_eq!(
            result,
            vec![
                ShiftEquitySummary { user_id: "a".into(), shifts: 1, minutes: 450, nights: 1, weekends: 1 },
                ShiftEquitySummary { user_id: "b".into(), shifts: 0, minutes: 0, nights: 0, weekends: 0 },
            ]
        );
    }
}

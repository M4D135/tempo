use crate::coverage::{CoverageMode, ThresholdType, minimum_required_for_team_slot, skill_valid_on};
use crate::duration::{Part, ScheduleDay};
use crate::live::{PublishedPresence, published_scheduled_half};
use crate::membership::{TeamMembershipPeriod, team_membership_overlaps};
use crate::presence::{
    CalendarPresenceState, ClassifyCalendarPresenceInput, PresenceHalf, PresenceRequest,
    classify_calendar_presence_half,
};
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageMembership {
    #[serde(flatten)]
    pub period: TeamMembershipPeriod,
    pub team_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageMember {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_team_id: Option<String>,
    pub memberships: Vec<PilotageMembership>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<Vec<ScheduleDay>>,
    pub requests: Vec<PresenceRequest>,
    pub holidays: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_planning: Option<PublishedPresence>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PilotageCoverageMode {
    Off,
    Warn,
    Block,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PilotageThresholdType {
    Absolute,
    Percent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageTeam {
    pub id: String,
    pub name: String,
    pub coverage_mode: PilotageCoverageMode,
    pub coverage_threshold_type: PilotageThresholdType,
    pub minimum_available: f64,
    pub minimum_available_percent: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageCoverageHalf {
    pub scheduled: usize,
    pub available: usize,
    pub tentative: usize,
    pub away: usize,
    pub required: usize,
    pub below: bool,
    pub confirmed_below: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageRiskSlot {
    pub team_id: String,
    pub date: String,
    pub half: PresenceHalf,
    #[serde(flatten)]
    pub summary: PilotageCoverageHalf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageMemberHalves {
    pub morning: CalendarPresenceState,
    pub afternoon: CalendarPresenceState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotagePresenceDay {
    pub date: String,
    pub weekday: u32,
    pub scheduled: usize,
    pub present: usize,
    pub tentative: usize,
    pub away: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageTeamDay {
    pub date: String,
    pub morning: PilotageCoverageHalf,
    pub afternoon: PilotageCoverageHalf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageTeamDays {
    pub team_id: String,
    pub days: Vec<PilotageTeamDay>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageWindow {
    pub dates: Vec<String>,
    pub member_halves: BTreeMap<String, Vec<PilotageMemberHalves>>,
    pub presence_days: Vec<PilotagePresenceDay>,
    pub team_days: Vec<PilotageTeamDays>,
    pub risk_slots: Vec<PilotageRiskSlot>,
}

fn parse_date(value: &str) -> Option<NaiveDate> {
    value.parse::<NaiveDate>().ok().filter(|d| d.to_string() == value && value.len() == 10)
}

fn each_day(start: &str, end: &str) -> Vec<String> {
    let (Some(a), Some(b)) = (parse_date(start), parse_date(end)) else { return Vec::new() };
    if b < a {
        return Vec::new();
    }
    a.iter_days().take_while(|d| *d <= b).map(|d| d.to_string()).collect()
}

fn dedup_members<'a, T>(members: &'a [T], id: impl Fn(&'a T) -> &'a str) -> Vec<&'a T> {
    members.iter().map(|m| (id(m), m)).collect::<indexmap::IndexMap<_, _>>().into_values().collect()
}

pub fn belongs_to_pilotage_scope(member: &PilotageMember, team_ids: &HashSet<String>, date: &str) -> bool {
    if let Some(p) = &member.primary_team_id
        && team_ids.contains(p)
    {
        return true;
    }
    member.memberships.iter().any(|m| {
        team_ids.contains(&m.team_id)
            && team_membership_overlaps(
                &m.period,
                &crate::membership::ReferencePeriod { start: date.to_string(), end: date.to_string() },
            )
            .unwrap_or(false)
    })
}

pub fn classify_pilotage_half(
    member: &PilotageMember,
    team_ids: &HashSet<String>,
    date: &str,
    half: PresenceHalf,
) -> CalendarPresenceState {
    if !belongs_to_pilotage_scope(member, team_ids, date) {
        return CalendarPresenceState::OutsideMembership;
    }
    let scoped: HashSet<String> = team_ids
        .iter()
        .filter(|t| belongs_to_pilotage_scope(member, &HashSet::from([(*t).clone()]), date))
        .cloned()
        .collect();
    let Some(d) = parse_date(date) else { return CalendarPresenceState::OutsideMembership };
    classify_calendar_presence_half(&ClassifyCalendarPresenceInput {
        active_start: d,
        active_end: d,
        schedule: member.schedule.as_deref(),
        requests: &member.requests,
        date: d,
        half,
        non_working: Some(member.holidays.contains(date)),
        scheduled: published_scheduled_half(member.published_planning.as_ref(), &scoped, &member.id, date, half),
    })
}

pub fn summarize_pilotage_team_half(input: &SummarizePilotageTeamHalfInput<'_>) -> PilotageCoverageHalf {
    let team_ids: HashSet<String> = HashSet::from([input.team.id.clone()]);
    let mut available = 0usize;
    let mut tentative = 0usize;
    let mut away = 0usize;
    for member in dedup_members(input.members, |m| m.id.as_str()) {
        match classify_pilotage_half(member, &team_ids, input.date, input.half) {
            CalendarPresenceState::Present => available += 1,
            CalendarPresenceState::Tentative => tentative += 1,
            CalendarPresenceState::Away => away += 1,
            _ => {}
        }
    }
    let scheduled = available + tentative + away;
    let required = if input.team.coverage_mode == PilotageCoverageMode::Off {
        0
    } else {
        minimum_required_for_team_slot(
            &crate::coverage::CoverageTeam {
                name: input.team.name.clone(),
                minimum_available: input.team.minimum_available,
                threshold_type: Some(match input.team.coverage_threshold_type {
                    PilotageThresholdType::Absolute => ThresholdType::Absolute,
                    PilotageThresholdType::Percent => ThresholdType::Percent,
                }),
                minimum_available_percent: Some(input.team.minimum_available_percent),
                mode: match input.team.coverage_mode {
                    PilotageCoverageMode::Off => CoverageMode::Off,
                    PilotageCoverageMode::Warn => CoverageMode::Warn,
                    PilotageCoverageMode::Block => CoverageMode::Block,
                },
            },
            scheduled,
        )
    };
    PilotageCoverageHalf {
        scheduled,
        available,
        tentative,
        away,
        required,
        below: scheduled > 0 && required > 0 && available < required,
        confirmed_below: scheduled > 0 && required > 0 && available + tentative < required,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizePilotageTeamHalfInput<'a> {
    pub team: &'a PilotageTeam,
    pub members: &'a [PilotageMember],
    pub date: &'a str,
    pub half: PresenceHalf,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputePilotageWindowInput<'a> {
    pub teams: &'a [PilotageTeam],
    pub members: &'a [PilotageMember],
    pub start: &'a str,
    pub end: &'a str,
}

pub fn compute_pilotage_window(input: &ComputePilotageWindowInput<'_>) -> PilotageWindow {
    let dates = each_day(input.start, input.end);
    let team_ids: HashSet<String> = input.teams.iter().map(|t| t.id.clone()).collect();
    let members = dedup_members(input.members, |m| m.id.as_str());
    let mut member_halves: BTreeMap<String, Vec<PilotageMemberHalves>> = BTreeMap::new();
    for member in &members {
        member_halves.insert(
            member.id.clone(),
            dates
                .iter()
                .map(|date| PilotageMemberHalves {
                    morning: classify_pilotage_half(member, &team_ids, date, PresenceHalf::Morning),
                    afternoon: classify_pilotage_half(member, &team_ids, date, PresenceHalf::Afternoon),
                })
                .collect(),
        );
    }
    let presence_days = dates
        .iter()
        .map(|date| {
            let mut present = 0;
            let mut tentative = 0;
            let mut away = 0;
            for halves in member_halves.values() {
                let idx = dates.iter().position(|d| d == date).unwrap_or(0);
                let states = [halves[idx].morning, halves[idx].afternoon];
                if states.contains(&CalendarPresenceState::Away) {
                    away += 1;
                } else if states.contains(&CalendarPresenceState::Tentative) {
                    tentative += 1;
                } else if states.contains(&CalendarPresenceState::Present) {
                    present += 1;
                }
            }
            PilotagePresenceDay {
                date: date.clone(),
                weekday: parse_date(date).map_or(0, |d| d.weekday().number_from_monday()),
                scheduled: present + tentative + away,
                present,
                tentative,
                away,
            }
        })
        .collect();
    let team_days: Vec<PilotageTeamDays> = input
        .teams
        .iter()
        .map(|team| PilotageTeamDays {
            team_id: team.id.clone(),
            days: dates
                .iter()
                .map(|date| PilotageTeamDay {
                    date: date.clone(),
                    morning: summarize_pilotage_team_half(&SummarizePilotageTeamHalfInput {
                        team,
                        members: input.members,
                        date,
                        half: PresenceHalf::Morning,
                    }),
                    afternoon: summarize_pilotage_team_half(&SummarizePilotageTeamHalfInput {
                        team,
                        members: input.members,
                        date,
                        half: PresenceHalf::Afternoon,
                    }),
                })
                .collect(),
        })
        .collect();
    let mut risk_slots: Vec<PilotageRiskSlot> = Vec::new();
    for td in &team_days {
        for day in &td.days {
            for (half, summary) in [(PresenceHalf::Morning, &day.morning), (PresenceHalf::Afternoon, &day.afternoon)] {
                if summary.below {
                    risk_slots.push(PilotageRiskSlot {
                        team_id: td.team_id.clone(),
                        date: day.date.clone(),
                        half,
                        summary: summary.clone(),
                    });
                }
            }
        }
    }
    risk_slots
        .sort_by(|a, b| a.date.cmp(&b.date).then_with(|| a.half.cmp(&b.half)).then_with(|| a.team_id.cmp(&b.team_id)));
    PilotageWindow { dates, member_halves, presence_days, team_days, risk_slots }
}

// ── Compétences ──

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PilotageSkillMode {
    Off,
    Warn,
    Block,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageSkill {
    pub id: String,
    pub name: String,
    pub criticality: i64,
    pub active: bool,
    pub mode: PilotageSkillMode,
    pub minimum_available: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub validity: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageSkillMember {
    #[serde(flatten)]
    pub member: PilotageMember,
    pub skills: Vec<PilotageSkill>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageSkillRiskSlot {
    pub skill_id: String,
    pub skill_name: String,
    pub date: String,
    pub half: PresenceHalf,
    pub team_ids: Vec<String>,
    pub required: i64,
    pub available: usize,
    pub tentative: usize,
    pub confirmed_below: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PilotageSkillWindow {
    pub evaluated_skills: usize,
    pub evaluated_halves: usize,
    pub slots: Vec<PilotageSkillRiskSlot>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputePilotageSkillWindowInput<'a> {
    pub team_ids: &'a [String],
    pub members: &'a [PilotageSkillMember],
    pub start: &'a str,
    pub end: &'a str,
}

pub fn compute_pilotage_skill_window(input: &ComputePilotageSkillWindowInput<'_>) -> PilotageSkillWindow {
    let dates = each_day(input.start, input.end);
    let team_ids: HashSet<String> = input.team_ids.iter().cloned().collect();
    let members: Vec<&PilotageSkillMember> = dedup_members(input.members, |m| m.member.id.as_str())
        .into_iter()
        .filter(|m| dates.iter().any(|d| belongs_to_pilotage_scope(&m.member, &team_ids, d)))
        .collect();
    let mut skills: BTreeMap<String, (PilotageSkill, Vec<&PilotageSkillMember>)> = BTreeMap::new();
    for member in &members {
        for skill in dedup_members(&member.skills, |s| s.id.as_str()) {
            if !skill.active
                || skill.criticality != 3
                || skill.mode == PilotageSkillMode::Off
                || skill.minimum_available <= 0
            {
                continue;
            }
            skills.entry(skill.id.clone()).or_insert_with(|| (skill.clone(), Vec::new())).1.push(*member);
        }
    }
    let mut evaluated_halves = 0usize;
    let mut slots = Vec::new();
    for date in &dates {
        for half in [PresenceHalf::Morning, PresenceHalf::Afternoon] {
            let states: HashMap<&str, CalendarPresenceState> = members
                .iter()
                .map(|m| (m.member.id.as_str(), classify_pilotage_half(&m.member, &team_ids, date, half)))
                .collect();
            if !states.values().any(|s| {
                matches!(
                    s,
                    CalendarPresenceState::Present | CalendarPresenceState::Tentative | CalendarPresenceState::Away
                )
            }) {
                continue;
            }
            for (skill, holders) in skills.values() {
                let scoped: Vec<&&PilotageSkillMember> =
                    holders.iter().filter(|h| belongs_to_pilotage_scope(&h.member, &team_ids, date)).collect();
                if scoped.is_empty() {
                    continue;
                }
                evaluated_halves += 1;
                let qualified: Vec<&&PilotageSkillMember> = scoped
                    .iter()
                    .copied()
                    .filter(|h| {
                        let v = h.skills.iter().find(|s| s.id == skill.id).and_then(|s| s.validity.clone());
                        skill_valid_on(&v.unwrap_or(serde_json::Value::Null), date)
                    })
                    .collect();
                let available = qualified
                    .iter()
                    .filter(|h| states.get(h.member.id.as_str()) == Some(&CalendarPresenceState::Present))
                    .count();
                let tentative = qualified
                    .iter()
                    .filter(|h| states.get(h.member.id.as_str()) == Some(&CalendarPresenceState::Tentative))
                    .count();
                if (available as i64) >= skill.minimum_available {
                    continue;
                }
                let mut slot_teams: Vec<String> = team_ids
                    .iter()
                    .filter(|t| {
                        scoped
                            .iter()
                            .any(|h| belongs_to_pilotage_scope(&h.member, &HashSet::from([(*t).clone()]), date))
                    })
                    .cloned()
                    .collect();
                slot_teams.sort();
                slots.push(PilotageSkillRiskSlot {
                    skill_id: skill.id.clone(),
                    skill_name: skill.name.clone(),
                    date: date.clone(),
                    half,
                    team_ids: slot_teams,
                    required: skill.minimum_available,
                    available,
                    tentative,
                    confirmed_below: ((available + tentative) as i64) < skill.minimum_available,
                });
            }
        }
    }
    slots.sort_by(|a, b| {
        a.date
            .cmp(&b.date)
            .then_with(|| a.half.cmp(&b.half))
            .then_with(|| a.skill_name.cmp(&b.skill_name))
            .then_with(|| a.skill_id.cmp(&b.skill_id))
    });
    PilotageSkillWindow { evaluated_skills: skills.len(), evaluated_halves, slots }
}

// ── Rest planning ──

pub const REST_PLANNING_ENGINE_VERSION: &str = "1.0.0";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RestPlanningConfig {
    pub lookback_days: i64,
    pub horizons: Vec<i64>,
    pub significant_break_min_days: f64,
    pub short_break_max_days: f64,
    pub minimum_history_days: i64,
    pub adjacent_non_working_cap_days: i64,
}

impl Default for RestPlanningConfig {
    fn default() -> Self {
        Self {
            lookback_days: 365,
            horizons: [30, 60, 90].to_vec(),
            significant_break_min_days: 3.0,
            short_break_max_days: 1.0,
            minimum_history_days: 90,
            adjacent_non_working_cap_days: 21,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestLeaveInput {
    pub start_date: String,
    pub end_date: String,
    pub start_part: Part,
    pub end_part: Part,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingRestLeaveKind {
    Request,
    Cancellation,
    Shortening,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRestLeaveInput {
    #[serde(flatten)]
    pub leave: RestLeaveInput,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<PendingRestLeaveKind>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestBalanceInput {
    pub entitled: f64,
    pub consumed: f64,
    pub reserved: f64,
    pub available: f64,
    pub account_count: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RestScheduleSource {
    Configured,
    Default,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestPlanningInput {
    pub today: String,
    pub approved_leaves: Vec<RestLeaveInput>,
    pub pending_leaves: Vec<PendingRestLeaveInput>,
    pub schedule: Vec<ScheduleDay>,
    pub holidays: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance: Option<RestBalanceInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_from: Option<String>,
    pub schedule_source: RestScheduleSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<RestPlanningConfig>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RestPlanningConfidence {
    Insufficient,
    Limited,
    Good,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RestPlanningState {
    DataInsufficient,
    NoApprovedBreak,
    ShortBreaksOnly,
    ContinuousBreakPlanned,
    Planned,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FragmentationPattern {
    None,
    ShortOnly,
    Mixed,
    Continuous,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestBreak {
    pub leave_start: String,
    pub leave_end: String,
    pub calendar_start: String,
    pub calendar_end: String,
    pub leave_days: f64,
    pub calendar_days: i64,
    pub adjacent_non_working_days: i64,
    pub significant: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HorizonPlanning {
    pub days: i64,
    pub approved_days: f64,
    pub break_count: usize,
    pub longest_break_days: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RestPlanningRuleCode {
    DataInsufficient,
    DataWindow,
    ScheduleDefault,
    PartTimeConfigured,
    LastSignificantBreak,
    NoSignificantBreakInWindow,
    NextApprovedBreak,
    #[serde(rename = "NO_APPROVED_BREAK_90D")]
    NoApprovedBreak90d,
    ShortBreaksOnly,
    ContinuousBreakPlanned,
    MixedBreakPattern,
    PendingSeparate,
    BalanceFacts,
    BalanceMissing,
    InvalidSourceRecords,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RestPlanningRuleDimension {
    Data,
    Rhythm,
    History,
    Planning,
    Pending,
    Balance,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RestPlanningRuleTone {
    Neutral,
    Info,
    Positive,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestPlanningRule {
    pub code: RestPlanningRuleCode,
    pub dimension: RestPlanningRuleDimension,
    pub tone: RestPlanningRuleTone,
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestPlanningDataQuality {
    pub observed_from: Option<String>,
    pub observed_days: i64,
    pub history_coverage_ratio: f64,
    pub schedule_source: RestScheduleSource,
    pub schedule_days_per_week: f64,
    pub balance_available: bool,
    pub valid_approved_records: usize,
    pub invalid_records: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestPlanningResult {
    pub engine_version: String,
    pub state: RestPlanningState,
    pub confidence: RestPlanningConfidence,
    pub config: RestPlanningConfig,
    pub data_quality: RestPlanningDataQuality,
    pub last_significant_break: Option<RestSignificantBreak>,
    pub next_approved_break: Option<RestNextBreak>,
    pub horizons: Vec<HorizonPlanning>,
    pub fragmentation: RestFragmentation,
    pub pending: RestPending,
    pub balance: Option<RestBalanceInput>,
    pub rules: Vec<RestPlanningRule>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestSignificantBreak {
    #[serde(flatten)]
    pub brk: RestBreak,
    pub days_since_end: i64,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestNextBreak {
    #[serde(flatten)]
    pub brk: RestBreak,
    pub days_until_start: i64,
    pub ongoing: bool,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestFragmentation {
    pub pattern: FragmentationPattern,
    pub break_count_90: usize,
    pub short_break_count_90: usize,
    pub significant_break_count_90: usize,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestPending {
    pub request_count_90: usize,
    pub new_request_count_90: usize,
    pub modification_count_90: usize,
    pub cancellation_count_90: usize,
    pub shortening_count_90: usize,
    pub requested_days_90: f64,
    pub next_start: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RestPrivacyLevel {
    Public,
    Masked,
    Sensitive,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestLeaveTypeInput {
    pub active: bool,
    pub counts_as_rest: bool,
    pub privacy_level: RestPrivacyLevel,
}

pub fn is_eligible_rest_leave_type(input: &RestLeaveTypeInput) -> bool {
    input.active && input.counts_as_rest && input.privacy_level == RestPrivacyLevel::Public
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestPlanningChannel {
    pub approved: bool,
    pub pending_kind: Option<PendingRestLeaveKind>,
}

pub fn rest_planning_channels_for_status(status: &str) -> RestPlanningChannel {
    match status {
        "APPROVED" => RestPlanningChannel { approved: true, pending_kind: None },
        "CANCELLATION_PENDING" => {
            RestPlanningChannel { approved: true, pending_kind: Some(PendingRestLeaveKind::Cancellation) }
        }
        "SHORTEN_PENDING" => {
            RestPlanningChannel { approved: true, pending_kind: Some(PendingRestLeaveKind::Shortening) }
        }
        "PENDING" | "CHANGES_REQUESTED" => {
            RestPlanningChannel { approved: false, pending_kind: Some(PendingRestLeaveKind::Request) }
        }
        _ => RestPlanningChannel { approved: false, pending_kind: None },
    }
}

fn resolved_config(partial: Option<&RestPlanningConfig>) -> RestPlanningConfig {
    let mut cfg = partial.cloned().unwrap_or_default();
    cfg.horizons.extend([30, 60, 90]);
    cfg.horizons.sort_unstable();
    cfg.horizons.dedup();
    cfg.horizons.retain(|d| *d > 0);
    cfg.lookback_days = cfg.lookback_days.max(30);
    cfg.minimum_history_days = cfg.minimum_history_days.max(1);
    cfg.adjacent_non_working_cap_days = cfg.adjacent_non_working_cap_days.clamp(1, 62);
    let half = |v: f64| ((v * 2.).round() / 2.).max(0.5);
    cfg.significant_break_min_days = half(cfg.significant_break_min_days);
    cfg.short_break_max_days = half(cfg.short_break_max_days);
    cfg
}
fn add_days(iso: &str, days: i64) -> String {
    parse_date(iso).map_or_else(|| iso.to_string(), |d| (d + chrono::Duration::days(days)).to_string())
}
fn diff_days(a: &str, b: &str) -> i64 {
    parse_date(b).and_then(|y| parse_date(a).map(|x| (y - x).num_days())).unwrap_or(0)
}
fn fmt_fr(v: f64) -> String {
    let s = format!("{v:.1}");
    s.trim_end_matches('0').trim_end_matches('.').replace('.', ",")
}
fn working_parts(date: &str, by_weekday: &BTreeMap<u32, ScheduleDay>, holidays: &BTreeSet<String>) -> Vec<Part> {
    if holidays.contains(date) {
        return Vec::new();
    }
    let Some(d) = parse_date(date).and_then(|d| by_weekday.get(&d.weekday().number_from_monday())) else {
        return Vec::new();
    };
    if !d.working {
        return Vec::new();
    }
    let mut out = Vec::new();
    if d.morning_working {
        out.push(Part::Morning);
    }
    if d.afternoon_working {
        out.push(Part::Afternoon);
    }
    out
}
fn is_valid_leave(l: &RestLeaveInput) -> bool {
    let (Some(s), Some(e)) = (parse_date(&l.start_date), parse_date(&l.end_date)) else { return false };
    if e < s {
        return false;
    }
    if s == e {
        return matches!(
            (l.start_part, l.end_part),
            (Part::Full, Part::Full) | (Part::Morning, Part::Morning) | (Part::Afternoon, Part::Afternoon)
        );
    }
    l.start_part != Part::Morning && l.end_part != Part::Afternoon
}
fn wanted_parts(l: &RestLeaveInput, date: &str) -> Vec<Part> {
    if l.start_date == l.end_date {
        return match l.start_part {
            Part::Morning => vec![Part::Morning],
            Part::Afternoon => vec![Part::Afternoon],
            _ => vec![Part::Morning, Part::Afternoon],
        };
    }
    let mut parts = vec![Part::Morning, Part::Afternoon];
    if date == l.start_date && l.start_part == Part::Afternoon {
        parts.remove(0);
    }
    if date == l.end_date && l.end_part == Part::Morning {
        parts.pop();
    }
    parts
}
fn expand_leaves(
    leaves: &[RestLeaveInput],
    range_start: &str,
    range_end: &str,
    by_weekday: &BTreeMap<u32, ScheduleDay>,
    holidays: &BTreeSet<String>,
) -> (HashSet<String>, usize, usize) {
    let mut keys = HashSet::new();
    let mut valid = 0usize;
    let mut invalid = 0usize;
    for l in leaves {
        if !is_valid_leave(l) {
            invalid += 1;
            continue;
        }
        valid += 1;
        if l.end_date.as_str() < range_start || l.start_date.as_str() > range_end {
            continue;
        }
        for date in each_day(l.start_date.as_str().max(range_start), l.end_date.as_str().min(range_end)) {
            let scheduled = working_parts(&date, by_weekday, holidays);
            for part in wanted_parts(l, &date) {
                if scheduled.contains(&part) {
                    keys.insert(format!("{date}#{part:?}"));
                }
            }
        }
    }
    (keys, valid, invalid)
}
#[derive(Clone)]
struct Slot {
    key: String,
    date: String,
    part: Part,
}
fn build_breaks(
    slots: &[Slot],
    absent: &HashSet<String>,
    by_weekday: &BTreeMap<u32, ScheduleDay>,
    holidays: &BTreeSet<String>,
    cfg: &RestPlanningConfig,
) -> Vec<RestBreak> {
    slots
        .split(|s| !absent.contains(&s.key))
        .filter(|g| !g.is_empty())
        .map(|g| {
            let first = &g[0];
            let last = &g[g.len() - 1];
            let first_parts = working_parts(&first.date, by_weekday, holidays);
            let last_parts = working_parts(&last.date, by_weekday, holidays);
            let mut cal_start = first.date.clone();
            if first_parts.first() == Some(&first.part) {
                for _ in 0..cfg.adjacent_non_working_cap_days {
                    let prev = add_days(&cal_start, -1);
                    if !working_parts(&prev, by_weekday, holidays).is_empty() {
                        break;
                    }
                    cal_start = prev;
                }
            }
            let mut cal_end = last.date.clone();
            if last_parts.last() == Some(&last.part) {
                for _ in 0..cfg.adjacent_non_working_cap_days {
                    let next = add_days(&cal_end, 1);
                    if !working_parts(&next, by_weekday, holidays).is_empty() {
                        break;
                    }
                    cal_end = next;
                }
            }
            let leave_days = g.len() as f64 * 0.5;
            let leave_date_count: HashSet<&str> = g.iter().map(|s| s.date.as_str()).collect();
            let calendar_days = diff_days(&cal_start, &cal_end) + 1;
            RestBreak {
                leave_start: first.date.clone(),
                leave_end: last.date.clone(),
                calendar_start: cal_start,
                calendar_end: cal_end,
                leave_days,
                calendar_days,
                adjacent_non_working_days: (calendar_days - leave_date_count.len() as i64).max(0),
                significant: leave_days >= cfg.significant_break_min_days,
            }
        })
        .collect()
}
pub fn compute_rest_planning(input: &RestPlanningInput) -> Result<RestPlanningResult, crate::DomainError> {
    if parse_date(&input.today).is_none() {
        return Err(crate::DomainError::new("invalid_date", "Date de référence invalide."));
    }
    let cfg = resolved_config(input.config.as_ref());
    let max_horizon = *cfg.horizons.iter().max().unwrap_or(&90);
    if max_horizon > 3652059 || cfg.lookback_days > 3652059 {
        return Err(crate::DomainError::new("invalid_date", "Période de calcul invalide."));
    }
    let range_start = add_days(&input.today, -cfg.lookback_days - cfg.adjacent_non_working_cap_days);
    let range_end = add_days(&input.today, max_horizon + cfg.adjacent_non_working_cap_days);
    let by_weekday: BTreeMap<u32, ScheduleDay> = input.schedule.iter().map(|d| (d.weekday, *d)).collect();
    let slots: Vec<Slot> = each_day(&range_start, &range_end)
        .into_iter()
        .flat_map(|date| {
            working_parts(&date, &by_weekday, &input.holidays).into_iter().map(move |part| Slot {
                key: format!("{date}#{part:?}"),
                date: date.clone(),
                part,
            })
        })
        .collect();
    let (approved_keys, valid_approved, invalid_approved) =
        expand_leaves(&input.approved_leaves, &range_start, &range_end, &by_weekday, &input.holidays);
    let valid_pending: Vec<&PendingRestLeaveInput> =
        input.pending_leaves.iter().filter(|p| is_valid_leave(&p.leave)).collect();
    let pending_requests: Vec<RestLeaveInput> = valid_pending
        .iter()
        .filter(|p| p.kind.unwrap_or(PendingRestLeaveKind::Request) == PendingRestLeaveKind::Request)
        .map(|p| p.leave.clone())
        .collect();
    let (pending_keys, _, _) = expand_leaves(
        &pending_requests,
        &input.today,
        &add_days(&input.today, max_horizon),
        &by_weekday,
        &input.holidays,
    );
    let breaks = build_breaks(&slots, &approved_keys, &by_weekday, &input.holidays, &cfg);
    let horizons: Vec<HorizonPlanning> = cfg
        .horizons
        .iter()
        .map(|days| {
            let end = add_days(&input.today, *days);
            let mut approved_slot_count = 0usize;
            let mut current = 0usize;
            let mut longest = 0usize;
            let mut break_count = 0usize;
            for slot in &slots {
                if slot.date < input.today || slot.date > end {
                    continue;
                }
                if approved_keys.contains(&slot.key) {
                    approved_slot_count += 1;
                    if current == 0 {
                        break_count += 1;
                    }
                    current += 1;
                    longest = longest.max(current);
                } else {
                    current = 0;
                }
            }
            HorizonPlanning {
                days: *days,
                approved_days: approved_slot_count as f64 * 0.5,
                break_count,
                longest_break_days: longest as f64 * 0.5,
            }
        })
        .collect();
    let horizon90 = horizons.iter().find(|h| h.days == 90).expect("90 days is a required horizon");
    let end90 = add_days(&input.today, 90);
    let mut completed: Vec<&RestBreak> =
        breaks.iter().filter(|b| b.significant && b.calendar_end < input.today).collect();
    completed.sort_by(|a, b| b.calendar_end.cmp(&a.calendar_end));
    let last_significant_break = completed
        .first()
        .map(|b| RestSignificantBreak { brk: (*b).clone(), days_since_end: diff_days(&b.calendar_end, &input.today) });
    let mut upcoming: Vec<&RestBreak> = breaks.iter().filter(|b| b.calendar_end >= input.today).collect();
    upcoming.sort_by(|a, b| a.calendar_start.cmp(&b.calendar_start));
    let next_approved_break = upcoming.first().map(|b| RestNextBreak {
        brk: (*b).clone(),
        days_until_start: diff_days(&input.today, &b.leave_start).max(0),
        ongoing: b.calendar_start <= input.today,
    });
    let future90: Vec<&RestBreak> =
        breaks.iter().filter(|b| b.leave_end >= input.today && b.leave_start <= end90).collect();
    let short90 = future90.iter().filter(|b| b.leave_days <= cfg.short_break_max_days).count();
    let sig90 = future90.iter().filter(|b| b.significant).count();
    let pattern = if future90.is_empty() {
        FragmentationPattern::None
    } else if sig90 == 0 {
        FragmentationPattern::ShortOnly
    } else if short90 == 0 {
        FragmentationPattern::Continuous
    } else {
        FragmentationPattern::Mixed
    };
    let pending90: Vec<&&PendingRestLeaveInput> =
        valid_pending.iter().filter(|p| p.leave.end_date >= input.today && p.leave.start_date <= end90).collect();
    let pending_slot_count90 =
        pending_keys.iter().filter(|k| k[..10] >= input.today[..] && k[..10] <= end90[..]).count();
    let new_count = pending90
        .iter()
        .filter(|p| p.kind.unwrap_or(PendingRestLeaveKind::Request) == PendingRestLeaveKind::Request)
        .count();
    let canc = pending90.iter().filter(|p| p.kind == Some(PendingRestLeaveKind::Cancellation)).count();
    let short = pending90.iter().filter(|p| p.kind == Some(PendingRestLeaveKind::Shortening)).count();
    let observed_days = input
        .observed_from
        .as_ref()
        .filter(|o| parse_date(o).is_some() && o.as_str() <= input.today.as_str())
        .map_or(0, |o| (diff_days(o, &input.today) + 1).min(cfg.lookback_days));
    let schedule_days_per_week: f64 = by_weekday
        .values()
        .map(|d| if d.working { (d.morning_working as i32 + d.afternoon_working as i32) as f64 * 0.5 } else { 0.0 })
        .sum();
    let invalid_records = invalid_approved + (input.pending_leaves.len() - valid_pending.len());
    let confidence = if observed_days < cfg.minimum_history_days || schedule_days_per_week == 0.0 {
        RestPlanningConfidence::Insufficient
    } else if observed_days < cfg.lookback_days
        || input.schedule_source == RestScheduleSource::Default
        || input.balance.is_none()
        || invalid_records > 0
    {
        RestPlanningConfidence::Limited
    } else {
        RestPlanningConfidence::Good
    };
    let state = if confidence == RestPlanningConfidence::Insufficient {
        RestPlanningState::DataInsufficient
    } else if horizon90.approved_days == 0.0 && next_approved_break.is_none() {
        RestPlanningState::NoApprovedBreak
    } else if pattern == FragmentationPattern::ShortOnly {
        RestPlanningState::ShortBreaksOnly
    } else if pattern == FragmentationPattern::Continuous {
        RestPlanningState::ContinuousBreakPlanned
    } else {
        RestPlanningState::Planned
    };
    let mut rules = Vec::new();
    let mut rule =
        |code, dimension, tone, title, detail| rules.push(RestPlanningRule { code, dimension, tone, title, detail });
    if confidence == RestPlanningConfidence::Insufficient {
        rule(
            RestPlanningRuleCode::DataInsufficient,
            RestPlanningRuleDimension::Data,
            RestPlanningRuleTone::Unknown,
            "Historique encore trop court".into(),
            format!(
                "{observed_days} jour{} observé{} ; {} sont nécessaires pour qualifier le planning.",
                if observed_days > 1 { "s" } else { "" },
                if observed_days > 1 { "s" } else { "" },
                cfg.minimum_history_days
            ),
        );
    } else {
        rule(
            RestPlanningRuleCode::DataWindow,
            RestPlanningRuleDimension::Data,
            RestPlanningRuleTone::Neutral,
            "Fenêtre de données connue".into(),
            format!("{observed_days} jours observés sur une cible de {}.", cfg.lookback_days),
        );
    }
    if input.schedule_source == RestScheduleSource::Default {
        rule(
            RestPlanningRuleCode::ScheduleDefault,
            RestPlanningRuleDimension::Rhythm,
            RestPlanningRuleTone::Unknown,
            "Rythme standard utilisé".into(),
            "Le rythme lundi–vendredi est appliqué faute de planning individuel configuré.".into(),
        );
    } else if schedule_days_per_week < 5.0 {
        rule(
            RestPlanningRuleCode::PartTimeConfigured,
            RestPlanningRuleDimension::Rhythm,
            RestPlanningRuleTone::Info,
            "Rythme individuel pris en compte".into(),
            format!("{} jours équivalents travaillés par semaine.", fmt_fr(schedule_days_per_week)),
        );
    }
    if let Some(last) = &last_significant_break {
        rule(
            RestPlanningRuleCode::LastSignificantBreak,
            RestPlanningRuleDimension::History,
            RestPlanningRuleTone::Neutral,
            "Dernière coupure continue retrouvée".into(),
            format!(
                "{} jours posés, {} jours civils avec les jours non travaillés adjacents.",
                fmt_fr(last.brk.leave_days),
                last.brk.calendar_days
            ),
        );
    } else {
        rule(
            RestPlanningRuleCode::NoSignificantBreakInWindow,
            RestPlanningRuleDimension::History,
            if confidence == RestPlanningConfidence::Insufficient {
                RestPlanningRuleTone::Unknown
            } else {
                RestPlanningRuleTone::Neutral
            },
            "Pas de coupure continue retrouvée".into(),
            format!(
                "Aucune coupure d’au moins {} jours posés dans la fenêtre connue.",
                fmt_fr(cfg.significant_break_min_days)
            ),
        );
    }
    if let Some(next) = &next_approved_break {
        rule(
            RestPlanningRuleCode::NextApprovedBreak,
            RestPlanningRuleDimension::Planning,
            RestPlanningRuleTone::Info,
            if next.ongoing { "Coupure approuvée en cours" } else { "Prochaine coupure approuvée" }.into(),
            format!("{} jours posés à partir du {}.", fmt_fr(next.brk.leave_days), next.brk.leave_start),
        );
    } else {
        rule(
            RestPlanningRuleCode::NoApprovedBreak90d,
            RestPlanningRuleDimension::Planning,
            RestPlanningRuleTone::Neutral,
            "Aucune coupure approuvée à 90 jours".into(),
            "C’est un constat de planning, pas une alerte ni une décision automatique.".into(),
        );
    }
    match pattern {
        FragmentationPattern::ShortOnly => rule(
            RestPlanningRuleCode::ShortBreaksOnly,
            RestPlanningRuleDimension::Planning,
            RestPlanningRuleTone::Neutral,
            "Pauses courtes uniquement".into(),
            format!(
                "{} coupure{} approuvée{}, toutes sous {} jours posés.",
                future90.len(),
                if future90.len() > 1 { "s" } else { "" },
                if future90.len() > 1 { "s" } else { "" },
                fmt_fr(cfg.significant_break_min_days)
            ),
        ),
        FragmentationPattern::Continuous => rule(
            RestPlanningRuleCode::ContinuousBreakPlanned,
            RestPlanningRuleDimension::Planning,
            RestPlanningRuleTone::Info,
            "Coupure continue planifiée".into(),
            format!(
                "{} coupure{} d’au moins {} jours approuvée{} à 90 jours.",
                sig90,
                if sig90 > 1 { "s" } else { "" },
                fmt_fr(cfg.significant_break_min_days),
                if sig90 > 1 { "s" } else { "" }
            ),
        ),
        FragmentationPattern::Mixed => rule(
            RestPlanningRuleCode::MixedBreakPattern,
            RestPlanningRuleDimension::Planning,
            RestPlanningRuleTone::Info,
            "Planning mixte".into(),
            "Le planning combine coupure continue et pauses courtes.".into(),
        ),
        _ => {}
    }
    if !pending90.is_empty() {
        let mut parts = Vec::new();
        if new_count > 0 {
            parts.push(format!(
                "{new_count} nouvelle{} demande{}",
                if new_count > 1 { "s" } else { "" },
                if new_count > 1 { "s" } else { "" }
            ));
        }
        if canc + short > 0 {
            parts.push(format!("{} modification{}", canc + short, if canc + short > 1 { "s" } else { "" }));
        }
        rule(
            RestPlanningRuleCode::PendingSeparate,
            RestPlanningRuleDimension::Pending,
            RestPlanningRuleTone::Neutral,
            "Demandes en attente séparées".into(),
            format!(
                "{} à décider. Les modifications ne retirent pas l’absence approuvée tant qu’elles ne sont pas acceptées.",
                parts.join(" et ")
            ),
        );
    }
    if let Some(b) = &input.balance {
        rule(
            RestPlanningRuleCode::BalanceFacts,
            RestPlanningRuleDimension::Balance,
            RestPlanningRuleTone::Neutral,
            "Soldes disponibles".into(),
            format!("{} j disponibles et {} j réservés.", fmt_fr(b.available), fmt_fr(b.reserved)),
        );
    } else {
        rule(
            RestPlanningRuleCode::BalanceMissing,
            RestPlanningRuleDimension::Balance,
            RestPlanningRuleTone::Unknown,
            "Solde non disponible".into(),
            "La dimension solde n’est pas interprétée tant qu’aucun compte éligible n’est disponible.".into(),
        );
    }
    if invalid_records > 0 {
        rule(
            RestPlanningRuleCode::InvalidSourceRecords,
            RestPlanningRuleDimension::Data,
            RestPlanningRuleTone::Unknown,
            "Données source à vérifier".into(),
            format!(
                "{invalid_records} enregistrement{} invalide{} ignoré{}.",
                if invalid_records > 1 { "s" } else { "" },
                if invalid_records > 1 { "s" } else { "" },
                if invalid_records > 1 { "s" } else { "" }
            ),
        );
    }
    Ok(RestPlanningResult {
        engine_version: REST_PLANNING_ENGINE_VERSION.to_string(),
        state,
        confidence,
        config: cfg.clone(),
        data_quality: RestPlanningDataQuality {
            observed_from: input.observed_from.clone(),
            observed_days,
            history_coverage_ratio: (observed_days as f64 / cfg.lookback_days as f64).min(1.0),
            schedule_source: input.schedule_source,
            schedule_days_per_week,
            balance_available: input.balance.is_some(),
            valid_approved_records: valid_approved,
            invalid_records,
        },
        last_significant_break,
        next_approved_break,
        horizons,
        fragmentation: RestFragmentation {
            pattern,
            break_count_90: future90.len(),
            short_break_count_90: short90,
            significant_break_count_90: sig90,
        },
        pending: RestPending {
            request_count_90: pending90.len(),
            new_request_count_90: new_count,
            modification_count_90: canc + short,
            cancellation_count_90: canc,
            shortening_count_90: short,
            requested_days_90: pending_slot_count90 as f64 * 0.5,
            next_start: pending90.iter().map(|p| p.leave.start_date.clone()).min(),
        },
        balance: input.balance.clone(),
        rules,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::duration::default_schedule;
    fn team() -> PilotageTeam {
        PilotageTeam {
            id: "team-a".into(),
            name: "Équipe A".into(),
            coverage_mode: PilotageCoverageMode::Warn,
            coverage_threshold_type: PilotageThresholdType::Absolute,
            minimum_available: 2.0,
            minimum_available_percent: 0.0,
        }
    }
    fn member(id: &str, overrides: impl FnOnce(&mut PilotageMember)) -> PilotageMember {
        let mut m = PilotageMember {
            id: id.into(),
            primary_team_id: Some("team-a".into()),
            memberships: vec![],
            schedule: Some(default_schedule()),
            requests: vec![],
            holidays: BTreeSet::new(),
            published_planning: None,
        };
        overrides(&mut m);
        m
    }
    fn absence(status: &str, date: &str) -> PresenceRequest {
        PresenceRequest {
            start_date: date.into(),
            end_date: date.into(),
            start_part: Part::Full,
            end_part: Part::Full,
            status: status.into(),
        }
    }
    #[test]
    fn tentative_ne_double() {
        let members = vec![
            member("a", |_| {}),
            member("b", |_| {}),
            member("c", |m| m.requests = vec![absence("PENDING", "2026-09-07")]),
        ];
        let r = summarize_pilotage_team_half(&SummarizePilotageTeamHalfInput {
            team: &team(),
            members: &members,
            date: "2026-09-07",
            half: PresenceHalf::Morning,
        });
        assert_eq!((r.scheduled, r.available, r.tentative, r.below, r.confirmed_below), (3, 2, 1, false, false));
    }
    #[test]
    fn confirme_vs_tentatif() {
        let p = summarize_pilotage_team_half(&SummarizePilotageTeamHalfInput {
            team: &team(),
            members: &[member("a", |_| {}), member("b", |m| m.requests = vec![absence("PENDING", "2026-09-07")])],
            date: "2026-09-07",
            half: PresenceHalf::Morning,
        });
        assert!(p.below && !p.confirmed_below);
        let a = summarize_pilotage_team_half(&SummarizePilotageTeamHalfInput {
            team: &team(),
            members: &[member("a", |_| {}), member("b", |m| m.requests = vec![absence("APPROVED", "2026-09-07")])],
            date: "2026-09-07",
            half: PresenceHalf::Morning,
        });
        assert!(a.below && a.confirmed_below);
    }
    #[test]
    fn rattachement_date_inclusif() {
        let future = member("future", |m| {
            m.primary_team_id = Some("outside".into());
            m.memberships = vec![PilotageMembership {
                period: TeamMembershipPeriod {
                    start_date: Some(NaiveDate::from_ymd_opt(2026, 9, 8).unwrap()),
                    end_date: Some(NaiveDate::from_ymd_opt(2026, 9, 9).unwrap()),
                },
                team_id: "team-a".into(),
            }];
        });
        let members = vec![member("a", |_| {}), future];
        assert_eq!(
            summarize_pilotage_team_half(&SummarizePilotageTeamHalfInput {
                team: &team(),
                members: &members,
                date: "2026-09-07",
                half: PresenceHalf::Morning
            })
            .scheduled,
            1
        );
        assert_eq!(
            summarize_pilotage_team_half(&SummarizePilotageTeamHalfInput {
                team: &team(),
                members: &members,
                date: "2026-09-08",
                half: PresenceHalf::Morning
            })
            .scheduled,
            2
        );
    }
    #[test]
    fn fenetre_risque() {
        let members = vec![
            member("a", |_| {}),
            member("b", |m| m.requests = vec![absence("PENDING", "2026-09-08"), absence("APPROVED", "2026-09-09")]),
        ];
        let w = compute_pilotage_window(&ComputePilotageWindowInput {
            teams: &[team()],
            members: &members,
            start: "2026-09-07",
            end: "2026-09-20",
        });
        assert_eq!(w.dates.len(), 14);
        assert_eq!(
            w.risk_slots.iter().map(|s| (s.date.as_str(), s.summary.confirmed_below)).collect::<Vec<_>>(),
            vec![("2026-09-08", false), ("2026-09-08", false), ("2026-09-09", true), ("2026-09-09", true)]
        );
    }
    #[test]
    fn fenetre_vide() {
        let w = compute_pilotage_window(&ComputePilotageWindowInput {
            teams: &[],
            members: &[],
            start: "2026-09-07",
            end: "2026-09-07",
        });
        assert!(w.risk_slots.is_empty() && w.team_days.is_empty() && w.presence_days[0].scheduled == 0);
    }
    fn skill_member(id: &str, skills: Vec<PilotageSkill>, requests: Vec<PresenceRequest>) -> PilotageSkillMember {
        PilotageSkillMember {
            member: PilotageMember {
                id: id.into(),
                primary_team_id: Some("team-a".into()),
                memberships: vec![],
                schedule: Some(default_schedule()),
                requests,
                holidays: BTreeSet::new(),
                published_planning: None,
            },
            skills,
        }
    }
    fn critical() -> PilotageSkill {
        PilotageSkill {
            id: "critical".into(),
            name: "Astreinte".into(),
            criticality: 3,
            active: true,
            mode: PilotageSkillMode::Warn,
            minimum_available: 1,
            validity: None,
        }
    }
    #[test]
    fn skill_detenteur_absent() {
        let r = compute_pilotage_skill_window(&ComputePilotageSkillWindowInput {
            team_ids: &["team-a".to_string()],
            members: &[
                skill_member("h", vec![critical()], vec![absence("APPROVED", "2026-09-07")]),
                skill_member("o", vec![], vec![]),
            ],
            start: "2026-09-07",
            end: "2026-09-07",
        });
        assert_eq!(r.slots.len(), 2);
        assert_eq!(r.slots[0].available, 0);
        assert!(r.slots[0].confirmed_below);
    }
    #[test]
    fn skill_validite_expire() {
        let mut s = critical();
        s.validity = Some(serde_json::json!([{ "startsOn": null, "endsOn": "2026-09-07" }]));
        let r = compute_pilotage_skill_window(&ComputePilotageSkillWindowInput {
            team_ids: &["team-a".to_string()],
            members: &[skill_member("h", vec![s], vec![])],
            start: "2026-09-07",
            end: "2026-09-08",
        });
        assert_eq!(r.slots.iter().map(|x| x.date.as_str()).collect::<Vec<_>>(), vec!["2026-09-08", "2026-09-08"]);
    }
    fn rest_input(overrides: impl FnOnce(&mut RestPlanningInput)) -> RestPlanningInput {
        let mut i = RestPlanningInput {
            today: "2026-07-28".into(),
            approved_leaves: vec![],
            pending_leaves: vec![],
            schedule: default_schedule(),
            holidays: BTreeSet::new(),
            balance: Some(RestBalanceInput {
                entitled: 25.0,
                consumed: 8.0,
                reserved: 2.0,
                available: 15.0,
                account_count: 1,
            }),
            observed_from: Some("2025-07-28".into()),
            schedule_source: RestScheduleSource::Configured,
            config: None,
        };
        overrides(&mut i);
        i
    }
    fn leave(start: &str, end: &str) -> RestLeaveInput {
        RestLeaveInput { start_date: start.into(), end_date: end.into(), start_part: Part::Full, end_part: Part::Full }
    }
    #[test]
    fn rest_eligibilite_et_canaux() {
        assert!(is_eligible_rest_leave_type(&RestLeaveTypeInput {
            active: true,
            counts_as_rest: true,
            privacy_level: RestPrivacyLevel::Public
        }));
        assert!(!is_eligible_rest_leave_type(&RestLeaveTypeInput {
            active: true,
            counts_as_rest: true,
            privacy_level: RestPrivacyLevel::Masked
        }));
        assert_eq!(
            rest_planning_channels_for_status("CANCELLATION_PENDING").pending_kind,
            Some(PendingRestLeaveKind::Cancellation)
        );
    }
    #[test]
    fn rest_coupure_significative_weekend() {
        let r = compute_rest_planning(&rest_input(|i| i.approved_leaves = vec![leave("2026-07-17", "2026-07-21")]))
            .unwrap();
        assert_eq!(
            r.last_significant_break.as_ref().map(|b| (b.brk.calendar_days, b.brk.leave_days, b.days_since_end)),
            Some((5, 3.0, 7))
        );
    }
    #[test]
    fn rest_pending_separe() {
        let r = compute_rest_planning(&rest_input(|i| {
            i.pending_leaves = vec![PendingRestLeaveInput { leave: leave("2026-08-03", "2026-08-05"), kind: None }]
        }))
        .unwrap();
        assert_eq!(r.horizons[2].approved_days, 0.0);
        assert_eq!((r.pending.request_count_90, r.pending.requested_days_90), (1, 3.0));
        assert_eq!(r.state, RestPlanningState::NoApprovedBreak);
    }
    #[test]
    fn rest_historique_insuffisant() {
        let r = compute_rest_planning(&rest_input(|i| i.observed_from = Some("2026-07-01".into()))).unwrap();
        assert_eq!(r.confidence, RestPlanningConfidence::Insufficient);
        assert_eq!(r.rules[0].code, RestPlanningRuleCode::DataInsufficient);
    }
}

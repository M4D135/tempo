use crate::{
    DomainError,
    equity::{PlanningCapacityInput, planning_capacity_minutes},
    planning::{PlanningCycleAssignment, PlanningMember, PlanningShift, ShiftBreakTiming, team_shift_minutes},
    planning_settings::{TeamPlanningRevision, planning_settings_at},
    simulation::{PlanningIssue, PlanningIssueLevel, SimulateTeamPlanningInput, simulate_team_planning},
};
use chrono::NaiveDate;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Candidate {
    #[serde(flatten)]
    pub member: PlanningMember,
    pub name: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacementInput {
    pub team_id: String,
    pub start: NaiveDate,
    pub end: NaiveDate,
    pub shift: PlanningShift,
    pub shifts: Vec<PlanningShift>,
    pub members: Vec<Candidate>,
    pub revisions: Vec<TeamPlanningRevision>,
    pub neighbouring_shifts: Vec<PlanningShift>,
    #[serde(default)]
    pub assignments: Vec<PlanningCycleAssignment>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplacementIssue {
    pub code: String,
    pub level: PlanningIssueLevel,
    pub message: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacementSuggestion {
    pub user_id: String,
    pub name: String,
    pub eligible: bool,
    pub issues: Vec<ReplacementIssue>,
    pub planned_minutes: Option<i32>,
    pub capacity_minutes: Option<f64>,
    pub load_ratio: Option<f64>,
}

fn issue_key(i: &PlanningIssue) -> (&str, bool, NaiveDate, Option<&str>, Option<&str>, Option<&str>, &str) {
    (
        &i.code,
        i.level == PlanningIssueLevel::Block,
        i.date,
        i.shift_id.as_deref(),
        i.slot_code.as_deref(),
        i.position_code.as_deref(),
        &i.message,
    )
}

fn name_key(s: &str) -> String {
    s.to_lowercase().nfd().filter(|c| !is_combining_mark(*c)).collect()
}

/// Comparer les constats avant et après. Les motifs privés des demandes ne sortent jamais du calcul.
pub fn suggest_draft_shift_replacements(input: &ReplacementInput) -> Result<Vec<ReplacementSuggestion>, DomainError> {
    let settings = planning_settings_at(&input.revisions, input.start)?;
    let mut rows = Vec::new();
    for Candidate { member, name } in input.members.iter().filter(|c| c.member.id != input.shift.user_id) {
        let own = input.shifts.iter().filter(|s| s.id != input.shift.id && s.user_id == member.id).cloned().collect();
        let mut simulation = SimulateTeamPlanningInput {
            team_id: input.team_id.clone(),
            start: input.start,
            end: input.end,
            settings: settings.clone(),
            revisions: Some(input.revisions.clone()),
            members: vec![member.clone()],
            shifts: own,
            coverage_dates: Some(HashSet::new()),
            as_of: None,
            change_notice: None,
            neighbouring_shifts: Some(
                input.neighbouring_shifts.iter().filter(|s| s.user_id == member.id).cloned().collect(),
            ),
        };
        let about_member = |i: &&PlanningIssue| i.user_id.as_ref() == Some(&member.id);
        let before = simulate_team_planning(&simulation)?;
        let known = before.issues.iter().filter(about_member).map(issue_key).collect::<HashSet<_>>();
        simulation.shifts.push(PlanningShift { user_id: member.id.clone(), ..input.shift.clone() });
        let after = simulate_team_planning(&simulation)?;
        let mut issues = IndexMap::new();
        let mut eligible = true;
        for i in after.issues.iter().filter(about_member).filter(|i| !known.contains(&issue_key(i))) {
            eligible &= i.level != PlanningIssueLevel::Block;
            issues
                .insert(&i.code, ReplacementIssue { code: i.code.clone(), level: i.level, message: i.message.clone() });
        }
        let planned_minutes = simulation
            .shifts
            .iter()
            .try_fold(0i32, |sum, s| sum.checked_add(team_shift_minutes(&ShiftBreakTiming::from_shift(s)).ok()?));
        let capacity_minutes = planning_capacity_minutes(&PlanningCapacityInput {
            team_id: input.team_id.clone(),
            start: input.start,
            end: input.end,
            member: member.clone(),
            assignments: input.assignments.clone(),
            revisions: input.revisions.clone(),
        })?;
        let load_ratio = planned_minutes.zip(capacity_minutes.filter(|c| *c > 0.0)).map(|(m, c)| f64::from(m) / c);
        rows.push(ReplacementSuggestion {
            user_id: member.id.clone(),
            name: name.clone(),
            eligible,
            issues: issues.into_values().collect(),
            planned_minutes,
            capacity_minutes,
            load_ratio,
        });
    }
    rows.sort_by(|a, b| {
        b.eligible
            .cmp(&a.eligible)
            .then(a.issues.len().cmp(&b.issues.len()))
            .then_with(|| a.load_ratio.unwrap_or(f64::INFINITY).total_cmp(&b.load_ratio.unwrap_or(f64::INFINITY)))
            .then_with(|| name_key(&a.name).cmp(&name_key(&b.name)))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(rows)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        duration::{Part, default_schedule},
        planning::{GeneratePlanningInput, generate_team_planning},
        planning_settings::default_team_planning_settings,
        presence::PresenceRequest,
    };
    use chrono::Duration;
    fn candidate(id: &str) -> Candidate {
        Candidate {
            name: id.into(),
            member: PlanningMember {
                id: id.into(),
                primary_team_id: Some("team".into()),
                memberships: vec![],
                schedule: Some(default_schedule()),
                holidays: Default::default(),
                requests: vec![],
                skill_ids: vec![],
                skill_validity: None,
            },
        }
    }
    fn week() -> ReplacementInput {
        let start = NaiveDate::from_ymd_opt(2030, 4, 8).unwrap();
        let end = start + Duration::days(4);
        let settings = default_team_planning_settings(start, None);
        let shifts = generate_team_planning(&GeneratePlanningInput {
            team_id: "team".into(),
            start,
            end,
            settings: settings.clone(),
            revisions: None,
            members: vec![candidate("a").member],
            assignments: vec![],
        })
        .unwrap();
        ReplacementInput {
            team_id: "team".into(),
            start,
            end,
            shift: shifts[0].clone(),
            shifts,
            members: vec![candidate("a"), candidate("b")],
            revisions: vec![TeamPlanningRevision { version: 1, effective_from: start, settings }],
            neighbouring_shifts: vec![],
            assignments: vec![],
        }
    }
    fn give(i: &mut ReplacementInput, n: usize, user: &str) {
        i.shifts.push(PlanningShift { id: format!("{user}-{n}"), user_id: user.into(), ..i.shifts[n].clone() });
    }
    #[test]
    fn unrelated_absence_is_not_a_new_conflict() {
        let mut i = week();
        give(&mut i, 4, "b");
        let day = i.shifts[4].date.to_string();
        i.members[1].member.requests.push(PresenceRequest {
            start_date: day.clone(),
            end_date: day,
            start_part: Part::Morning,
            end_part: Part::Afternoon,
            status: "APPROVED".into(),
        });
        let result = suggest_draft_shift_replacements(&i).unwrap();
        assert_eq!(result.len(), 1);
        assert!(result[0].eligible && result[0].issues.is_empty());
    }
    #[test]
    fn relative_load_overrides_absolute_minutes() {
        let mut i = week();
        i.members[1].member.schedule = Some(
            default_schedule()
                .into_iter()
                .map(|mut day| {
                    day.working = day.weekday <= 2;
                    day.morning_working = day.working;
                    day.afternoon_working = false;
                    day
                })
                .collect(),
        );
        i.members.push(candidate("c"));
        give(&mut i, 2, "b");
        for n in 2..=4 {
            give(&mut i, n, "c");
        }
        let result = suggest_draft_shift_replacements(&i).unwrap();
        assert_eq!(result[0].user_id, "c");
        assert!(result[1].planned_minutes < result[0].planned_minutes);
        assert_eq!(result[1].load_ratio, Some(1.0));
    }
    #[test]
    fn missing_skill_or_overlap_prevents_replacement() {
        let mut i = week();
        i.shift.required_skill_ids.push("skill".into());
        let result = suggest_draft_shift_replacements(&i).unwrap();
        assert!(result[0].issues.iter().any(|e| e.code == "missing_skill"));
        i.shift.required_skill_ids.clear();
        i.neighbouring_shifts.push(PlanningShift {
            id: "other".into(),
            team_id: "other".into(),
            user_id: "b".into(),
            ..i.shift.clone()
        });
        assert!(!suggest_draft_shift_replacements(&i).unwrap()[0].eligible);
    }
}

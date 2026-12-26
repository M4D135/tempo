use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};

use crate::DomainError;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TeamSetupStep {
    Tools,
    Schedule,
    Rotations,
    Attendance,
    Review,
}

pub const TEAM_SETUP_STEPS: [(TeamSetupStep, &str); 5] = [
    (TeamSetupStep::Tools, "Outils"),
    (TeamSetupStep::Schedule, "Horaires"),
    (TeamSetupStep::Rotations, "Affectations"),
    (TeamSetupStep::Attendance, "Badgeuse"),
    (TeamSetupStep::Review, "Vérification"),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SetupStatus {
    Ready,
    Attention,
    Off,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupCheck {
    pub step: TeamSetupStep,
    pub status: SetupStatus,
    pub label: String,
    pub detail: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TeamPlanningMode {
    Office,
    Cycle,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPlanningPosition {
    pub code: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPlanningSlot {
    pub code: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPlanningCycle {
    pub code: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NamedCycle {
    pub code: String,
    #[serde(flatten)]
    pub cycle: TeamPlanningCycle,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPlanningSettings {
    pub mode: TeamPlanningMode,
    pub timezone: String,
    pub slots: Vec<TeamPlanningSlot>,
    pub positions: Vec<TeamPlanningPosition>,
    pub cycle: TeamPlanningCycle,
    pub named_cycles: Vec<NamedCycle>,
}

impl TeamPlanningSettings {
    pub fn default_settings(date: NaiveDate, timezone: &str) -> Self {
        Self {
            mode: TeamPlanningMode::Office,
            timezone: timezone.to_string(),
            slots: vec![],
            positions: vec![TeamPlanningPosition { code: "standard".to_string() }],
            cycle: TeamPlanningCycle { code: Some(date.format("%Y-%m-%d").to_string()) },
            named_cycles: vec![],
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPlanningRevision {
    pub version: i64,
    pub effective_from: NaiveDate,
    pub settings: TeamPlanningSettings,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendancePolicy {
    pub version: i64,
    pub effective_from: NaiveDate,
    pub attendance_enabled: bool,
    pub web_clock_enabled: bool,
    pub time_zone: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupMember {
    pub id: String,
    pub has_work_schedule: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupAssignment {
    pub user_id: String,
    pub start_date: NaiveDate,
    pub end_date: Option<NaiveDate>,
    pub cycle_code: Option<Option<String>>,
    pub position_code: String,
}

impl SetupAssignment {
    pub fn with_cycle(
        user_id: impl Into<String>,
        start: NaiveDate,
        end: Option<NaiveDate>,
        position: impl Into<String>,
    ) -> Self {
        Self {
            user_id: user_id.into(),
            start_date: start,
            end_date: end,
            cycle_code: None,
            position_code: position.into(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeatureFlags {
    pub attendance: bool,
    pub attendance_web: bool,
    pub team_planning: bool,
}

impl FeatureFlags {
    pub fn active_count(&self) -> usize {
        [self.attendance, self.attendance_web, self.team_planning].iter().filter(|b| **b).count()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamSetupInput {
    pub date: NaiveDate,
    pub features: FeatureFlags,
    pub members: Vec<SetupMember>,
    pub revisions: Vec<TeamPlanningRevision>,
    pub assignments: Vec<SetupAssignment>,
    pub policies: Vec<AttendancePolicy>,
    pub has_published_window: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamSetupAssessment {
    pub date: NaiveDate,
    pub checks: Vec<SetupCheck>,
    pub missing: Vec<SetupCheck>,
    pub settings: Option<TeamPlanningSettings>,
    pub policy: Option<AttendancePolicy>,
}

pub fn is_valid_iso_date(date: NaiveDate) -> bool {
    date.year() >= 0 && date.year() <= 9999
}

pub fn assert_iso_date(date: NaiveDate) -> Result<NaiveDate, DomainError> {
    if is_valid_iso_date(date) {
        Ok(date)
    } else {
        Err(DomainError::new("invalid_date", format!("Date civile invalide : {}", date)))
    }
}

pub fn latest_dated_revision<T>(
    items: &[T],
    date: NaiveDate,
    effective_from: impl Fn(&T) -> NaiveDate,
    version: impl Fn(&T) -> i64,
) -> Option<&T> {
    let mut best: Option<&T> = None;
    for item in items {
        if effective_from(item) <= date
            && best.is_none_or(|b| {
                effective_from(b) < effective_from(item)
                    || (effective_from(b) == effective_from(item) && version(b) < version(item))
            })
        {
            best = Some(item);
        }
    }
    best
}

pub fn planning_cycle(settings: &TeamPlanningSettings, cycle_code: &Option<String>) -> Result<(), DomainError> {
    if cycle_code.is_none() {
        return Ok(());
    }
    let code = cycle_code.as_deref().unwrap_or_default();
    if settings.named_cycles.iter().any(|c| c.code == code) || settings.cycle.code.as_deref() == Some(code) {
        Ok(())
    } else {
        Err(DomainError::new("unknown_cycle", format!("Cycle inconnu : {code}")))
    }
}

pub fn assess_team_setup(input: &TeamSetupInput) -> Result<TeamSetupAssessment, DomainError> {
    assert_iso_date(input.date)?;
    let revision = latest_dated_revision(
        &input.revisions,
        input.date,
        |r: &TeamPlanningRevision| r.effective_from,
        |r: &TeamPlanningRevision| r.version,
    );
    let policy = latest_dated_revision(
        &input.policies,
        input.date,
        |p: &AttendancePolicy| p.effective_from,
        |p: &AttendancePolicy| p.version,
    );
    let settings = revision.map(|r| r.settings.clone());
    let mut checks: Vec<SetupCheck> = Vec::new();
    checks.push(SetupCheck {
        step: TeamSetupStep::Tools,
        status: SetupStatus::Ready,
        label: "Outils choisis".into(),
        detail: format!(
            "{} fonctionnalités actives selon les choix de l’entreprise et de l’équipe.",
            input.features.active_count()
        ),
    });
    let planning = input.features.team_planning;
    let office_missing = input.members.iter().filter(|m| !m.has_work_schedule).count();
    if !planning {
        checks.push(SetupCheck {
            step: TeamSetupStep::Schedule,
            status: SetupStatus::Off,
            label: "Planning désactivé".into(),
            detail: "Aucun horaire à configurer pour les outils actuellement choisis.".into(),
        });
    } else if settings.is_none() {
        checks.push(SetupCheck {
            step: TeamSetupStep::Schedule,
            status: SetupStatus::Attention,
            label: "Horaires à définir".into(),
            detail: format!(
                "Aucune révision ne s’applique au {}. Un réglage programmé plus tard ne couvre pas cette date.",
                input.date
            ),
        });
    } else {
        let s = settings.as_ref().unwrap();
        let mut detail = format!(
            "Révision {} · {} · {} créneaux · {} postes.",
            revision.unwrap().version,
            s.timezone,
            s.slots.len(),
            s.positions.len()
        );
        if s.mode == TeamPlanningMode::Office && office_missing > 0 {
            detail.push_str(&format!(
                " {office_missing} personne(s) utilisent la semaine par défaut, du lundi au vendredi."
            ));
        }
        checks.push(SetupCheck {
            step: TeamSetupStep::Schedule,
            status: SetupStatus::Ready,
            label: if s.mode == TeamPlanningMode::Office { "Horaires de bureau" } else { "Organisation en cycles" }
                .into(),
            detail,
        });
    }
    let missing_assignments = if settings.as_ref().map(|s| s.mode) == Some(TeamPlanningMode::Cycle) {
        let s = settings.as_ref().unwrap();
        input
            .members
            .iter()
            .filter(|member| {
                let assignments: Vec<&SetupAssignment> = input
                    .assignments
                    .iter()
                    .filter(|r| {
                        r.user_id == member.id
                            && r.start_date <= input.date
                            && r.end_date.is_none_or(|e| e >= input.date)
                    })
                    .collect();
                if assignments.len() != 1 || !s.positions.iter().any(|p| p.code == assignments[0].position_code) {
                    return true;
                }
                planning_cycle(s, &assignments[0].cycle_code.clone().unwrap_or(None)).is_err()
            })
            .count()
    } else {
        0
    };
    if !planning {
        checks.push(SetupCheck {
            step: TeamSetupStep::Rotations,
            status: SetupStatus::Off,
            label: "Affectations de cycle facultatives".into(),
            detail: "Le planning est désactivé pour cette équipe.".into(),
        });
    } else if input.members.is_empty() {
        checks.push(SetupCheck {
            step: TeamSetupStep::Rotations,
            status: SetupStatus::Attention,
            label: "Aucun membre actif à cette date".into(),
            detail: "Rattachez les collaborateurs à l’équipe avant de préparer leurs horaires.".into(),
        });
    } else if settings.is_none() {
        checks.push(SetupCheck {
            step: TeamSetupStep::Rotations,
            status: SetupStatus::Attention,
            label: "Définir les horaires en premier".into(),
            detail: "Les affectations seront vérifiées dès qu’une organisation s’applique à cette date.".into(),
        });
    } else if let Some(s) = settings.as_ref() {
        checks.push(SetupCheck {
            step: TeamSetupStep::Rotations,
            status: if missing_assignments > 0 { SetupStatus::Attention } else { SetupStatus::Ready },
            label: format!("{} membre(s) à cette date", input.members.len()),
            detail: if s.mode == TeamPlanningMode::Office { "Les horaires de bureau suivent la semaine de travail de chacun ; aucun groupe de rotation requis.".into() } else if missing_assignments > 0 { format!("{missing_assignments} personne(s) sans affectation de cycle et poste valide. Utilisez les groupes ou une affectation individuelle dans Horaires.") } else { "Chaque personne dispose d’une affectation de cycle et d’un poste valides à cette date.".into() },
        });
    }
    let clock = input.features.attendance && input.features.attendance_web;
    if !clock {
        checks.push(SetupCheck {
            step: TeamSetupStep::Attendance,
            status: SetupStatus::Off,
            label: "Badgeuse désactivée".into(),
            detail: "Le choix des outils ne permet pas de nouvelle entrée depuis la badgeuse web.".into(),
        });
    } else if policy.is_none() {
        checks.push(SetupCheck {
            step: TeamSetupStep::Attendance,
            status: SetupStatus::Attention,
            label: "Règle de pointage à créer".into(),
            detail: format!("Aucune règle datée ne s’applique au {}.", input.date),
        });
    } else {
        let p = policy.unwrap();
        let ok = p.attendance_enabled && p.web_clock_enabled;
        checks.push(SetupCheck {
            step: TeamSetupStep::Attendance,
            status: if ok { SetupStatus::Ready } else { SetupStatus::Attention },
            label: if ok { "Badgeuse paramétrée" } else { "Activation de la badgeuse à vérifier" }.into(),
            detail: format!(
                "Révision {} · {}.{}",
                p.version,
                p.time_zone,
                if ok { "" } else { " Le module est choisi, mais la règle datée empêche les nouvelles entrées." }
            ),
        });
    }
    if !planning {
        checks.push(SetupCheck {
            step: TeamSetupStep::Review,
            status: SetupStatus::Off,
            label: "Pas de publication de planning requise".into(),
            detail: "Les autres outils peuvent fonctionner sans planning.".into(),
        });
    } else {
        checks.push(SetupCheck { step: TeamSetupStep::Review, status: if input.has_published_window { SetupStatus::Ready } else { SetupStatus::Attention }, label: if input.has_published_window { "Planning publié à cette date" } else { "Planning à préparer et publier" }.into(), detail: if input.has_published_window { "La période est publiée. Consultez sa simulation pour repérer les changements de disponibilité ou de couverture.".into() } else { "Générez un brouillon, vérifiez sa couverture et publiez-le depuis le planning.".into() } });
    }
    if !planning && clock && input.members.is_empty() {
        checks[2] = SetupCheck {
            step: TeamSetupStep::Rotations,
            status: SetupStatus::Attention,
            label: "Aucun membre actif à cette date".into(),
            detail: "Rattachez les collaborateurs à cette équipe pour leur donner accès à sa badgeuse.".into(),
        };
    }
    let missing: Vec<SetupCheck> = checks.iter().filter(|c| c.status == SetupStatus::Attention).cloned().collect();
    Ok(TeamSetupAssessment { date: input.date, checks, missing, settings, policy: policy.cloned() })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignedTeamRuleScope {
    pub actor_id: String,
    pub manager_id: Option<String>,
    pub editor_user_ids: Vec<String>,
}

impl AssignedTeamRuleScope {
    pub fn new(actor_id: impl Into<String>, manager_id: Option<String>, editor_user_ids: Vec<String>) -> Self {
        Self { actor_id: actor_id.into(), manager_id, editor_user_ids }
    }
}

pub fn can_manage_assigned_team_rule(scope: &AssignedTeamRuleScope) -> bool {
    scope.manager_id.as_deref() == Some(scope.actor_id.as_str())
        || scope.editor_user_ids.iter().any(|id| id == &scope.actor_id)
}

pub fn can_manage_assigned_team_rule_ids(actor_id: &str, manager_id: Option<&str>, editor_user_ids: &[String]) -> bool {
    can_manage_assigned_team_rule(&AssignedTeamRuleScope::new(
        actor_id,
        manager_id.map(|s| s.to_string()),
        editor_user_ids.to_vec(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    fn base_input() -> TeamSetupInput {
        let date = d("2030-05-06");
        TeamSetupInput {
            date,
            features: FeatureFlags { attendance: true, attendance_web: true, team_planning: true },
            members: vec![SetupMember { id: "person".into(), has_work_schedule: true }],
            revisions: vec![TeamPlanningRevision {
                version: 1,
                effective_from: date,
                settings: TeamPlanningSettings::default_settings(date, "Europe/Paris"),
            }],
            assignments: vec![],
            policies: vec![AttendancePolicy {
                version: 1,
                effective_from: date,
                attendance_enabled: true,
                web_clock_enabled: true,
                time_zone: "Europe/Paris".into(),
            }],
            has_published_window: true,
        }
    }

    #[test]
    fn future_revisions_not_applicable() {
        let mut data = base_input();
        data.revisions[0].effective_from = d("2030-05-07");
        data.policies[0].effective_from = d("2030-05-07");
        let state = assess_team_setup(&data).unwrap();
        assert!(state.settings.is_none() && state.policy.is_none());
        assert!(state.missing.iter().any(|c| c.step == TeamSetupStep::Schedule));
        assert!(state.missing.iter().any(|c| c.step == TeamSetupStep::Attendance));
        assert!(assess_team_setup(&TeamSetupInput { date: d("2030-05-07"), ..data }).unwrap().missing.is_empty());
    }

    #[test]
    fn clock_only_needs_no_planning_or_rotation() {
        let mut data = base_input();
        data.features.team_planning = false;
        data.revisions = vec![];
        data.has_published_window = false;
        assert!(assess_team_setup(&data).unwrap().missing.is_empty());
        let mut no_member = data.clone();
        no_member.members = vec![];
        let missing = assess_team_setup(&no_member).unwrap().missing;
        assert!(missing.iter().any(|c| c.step == TeamSetupStep::Rotations));
    }

    #[test]
    fn office_follows_individual_week() {
        let data = base_input();
        assert!(assess_team_setup(&data).unwrap().missing.is_empty());
        let mut no_schedule = data.clone();
        no_schedule.members[0].has_work_schedule = false;
        assert!(assess_team_setup(&no_schedule).unwrap().missing.is_empty());
        let check = assess_team_setup(&no_schedule)
            .unwrap()
            .checks
            .into_iter()
            .find(|c| c.step == TeamSetupStep::Schedule)
            .unwrap();
        assert!(check.detail.contains("semaine par défaut"));
    }

    #[test]
    fn cycle_checks_code_position_and_inclusive_bounds() {
        let mut data = base_input();
        let mut settings = data.revisions[0].settings.clone();
        settings.mode = TeamPlanningMode::Cycle;
        settings.named_cycles = vec![NamedCycle { code: "nuit".into(), cycle: settings.cycle.clone() }];
        data.revisions[0].settings = settings.clone();
        let mut assignment =
            SetupAssignment::with_cycle("person", data.date, Some(data.date), settings.positions[0].code.clone());
        assignment.cycle_code = Some(Some("nuit".into()));
        data.assignments = vec![assignment];
        assert!(assess_team_setup(&data).unwrap().missing.is_empty());
        data.assignments[0].cycle_code = Some(Some("supprime".into()));
        assert!(assess_team_setup(&data).unwrap().missing.iter().any(|c| c.step == TeamSetupStep::Rotations));
        data.assignments[0].cycle_code = Some(None);
        assert!(assess_team_setup(&data).unwrap().missing.is_empty());
        let later = TeamSetupInput { date: d("2030-05-07"), ..data.clone() };
        assert!(assess_team_setup(&later).unwrap().missing.iter().any(|c| c.step == TeamSetupStep::Rotations));
        data.assignments.push(data.assignments[0].clone());
        assert!(assess_team_setup(&data).unwrap().missing.iter().any(|c| c.step == TeamSetupStep::Rotations));
    }

    #[test]
    fn distinguishes_authorized_active_and_published() {
        let mut data = base_input();
        data.policies[0].web_clock_enabled = false;
        data.has_published_window = false;
        let steps: Vec<_> = assess_team_setup(&data).unwrap().missing.iter().map(|c| c.step).collect();
        assert_eq!(steps, [TeamSetupStep::Attendance, TeamSetupStep::Review]);
        data.features.attendance_web = false;
        let steps: Vec<_> = assess_team_setup(&data).unwrap().missing.iter().map(|c| c.step).collect();
        assert_eq!(steps, [TeamSetupStep::Review]);
    }

    #[test]
    fn rule_scope_manager_deputy_and_other() {
        assert!(can_manage_assigned_team_rule(&AssignedTeamRuleScope::new("manager", Some("manager".into()), vec![])));
        assert!(can_manage_assigned_team_rule(&AssignedTeamRuleScope::new(
            "deputy",
            Some("manager".into()),
            vec!["deputy".into()]
        )));
        assert!(!can_manage_assigned_team_rule(&AssignedTeamRuleScope::new(
            "other-manager",
            Some("manager".into()),
            vec!["deputy".into()]
        )));
        assert!(!can_manage_assigned_team_rule(&AssignedTeamRuleScope::new("anyone", None, vec![])));
    }
}

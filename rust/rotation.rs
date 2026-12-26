use crate::DomainError;
use crate::membership::TeamMembershipPeriod;
use crate::planning::team_shift_minutes;
use crate::planning_settings::{
    BreakTiming, PlanningMode, PlanningSlot, TeamPlanningRevision, TeamPlanningSettings, planning_cycle,
    planning_settings_at, validate_planned_breaks,
};
use crate::shift_time::{civil_time_to_instant, resolve_civil_time};
use chrono::{Duration, NaiveDate};
use serde::{Deserialize, Serialize};

use std::collections::BTreeMap;
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveTeamRotationGroupInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_version: Option<i32>,
    pub name: String,
    pub user_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedRotationGroup {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_version: Option<i32>,
    pub name: String,
    pub normalized_name: String,
    pub user_ids: Vec<String>,
    pub active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApplyTeamRotationGroupInput {
    pub group_id: String,
    pub expected_version: i32,
    pub config_version: i32,
    pub start_date: NaiveDate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_date: Option<NaiveDate>,
    pub first_cycle_day: i32,
    pub position_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle_code: Option<String>,
}

fn invalid_group() -> DomainError {
    DomainError::new(
        "invalid_rotation_group",
        "Choisissez un nom de 1 à 60 caractères et au maximum 500 personnes. Rechargez un groupe avant de le modifier.",
    )
}
fn valid_id(value: &str) -> bool {
    !value.trim().is_empty() && value.trim().encode_utf16().count() <= 100
}
fn trim_valid(value: &str, max: usize) -> Option<String> {
    let t = value.trim();
    if t.is_empty() || t.encode_utf16().count() > max { None } else { Some(t.to_string()) }
}

pub fn normalize_rotation_group(input: SaveTeamRotationGroupInput) -> Result<NormalizedRotationGroup, DomainError> {
    let name = trim_valid(&input.name, 60).ok_or_else(invalid_group)?;
    if input.user_ids.len() > 500 || input.user_ids.iter().any(|id| !valid_id(id)) {
        return Err(invalid_group());
    }
    if let Some(id) = &input.id
        && (!valid_id(id) || input.expected_version.is_none_or(|v| v < 1))
    {
        return Err(invalid_group());
    }
    if input.expected_version.is_some_and(|v| v < 1) {
        return Err(invalid_group());
    }
    let normalized_name: String = name.to_lowercase().nfc().collect();
    if normalized_name.encode_utf16().count() > 60 {
        return Err(DomainError::new("invalid_rotation_group", "Choisissez un nom de groupe plus court."));
    }
    let mut user_ids: Vec<String> = input.user_ids.into_iter().map(|id| id.trim().to_string()).collect();
    user_ids.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    user_ids.dedup();
    Ok(NormalizedRotationGroup {
        id: input.id.map(|id| id.trim().to_string()),
        expected_version: input.expected_version,
        name,
        normalized_name,
        user_ids,
        active: input.active.unwrap_or(true),
    })
}

pub fn normalize_rotation_application(
    input: ApplyTeamRotationGroupInput,
) -> Result<ApplyTeamRotationGroupInput, DomainError> {
    let invalid = || {
        DomainError::new(
            "invalid_rotation_application",
            "Vérifiez les dates, le poste et le premier jour de cycle. Rechargez les versions du groupe et des horaires.",
        )
    };
    if !valid_id(&input.group_id)
        || input.expected_version < 1
        || input.config_version < 1
        || !(1..=84).contains(&input.first_cycle_day)
        || trim_valid(&input.position_code, 30).is_none()
        || input.cycle_code.as_deref().is_some_and(|code| {
            trim_valid(code, 30).is_none()
                || !code.trim().chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        })
        || input.end_date.is_some_and(|end| end < input.start_date)
    {
        return Err(invalid());
    }
    Ok(ApplyTeamRotationGroupInput {
        cycle_code: input.cycle_code.map(|s| s.trim().into()),
        group_id: input.group_id.trim().to_string(),
        position_code: input.position_code.trim().to_string(),
        ..input
    })
}

pub fn rotation_offset_for_first_day(
    anchor_date: NaiveDate,
    start_date: NaiveDate,
    first_cycle_day: i32,
    cycle_length: i32,
) -> Result<i32, DomainError> {
    if !(1..=84).contains(&cycle_length) || !(1..=cycle_length).contains(&first_cycle_day) {
        return Err(DomainError::new(
            "invalid_cycle_day",
            "Choisissez un jour existant dans le cycle applicable à la date de début.",
        ));
    }
    let value = first_cycle_day - 1 - (start_date - anchor_date).num_days() as i32;
    Ok(value.rem_euclid(cycle_length))
}

pub fn rotation_application_offset(
    input: &ApplyTeamRotationGroupInput,
    revisions: &[TeamPlanningRevision],
    today: NaiveDate,
) -> Result<i32, DomainError> {
    if input.start_date <= today {
        return Err(DomainError::new(
            "past_rotation_application",
            "Une nouvelle affectation de groupe commence au plus tôt demain. Les journées commencées sont conservées.",
        ));
    }
    let settings = planning_settings_at(revisions, input.start_date)?;
    let mut dates: Vec<NaiveDate> = Vec::new();
    for revision in revisions {
        if revision.effective_from > input.start_date
            && input.end_date.is_none_or(|end| revision.effective_from <= end)
            && !dates.contains(&revision.effective_from)
        {
            dates.push(revision.effective_from);
        }
    }
    dates.sort();
    let mut effective = vec![settings];
    for date in dates {
        effective.push(planning_settings_at(revisions, date)?);
    }
    if effective.iter().any(|config| config.mode != PlanningMode::Cycle) {
        return Err(DomainError::new(
            "rotation_requires_cycle",
            "Choisissez une période entièrement configurée en cycles pour appliquer ce groupe.",
        ));
    }
    if effective.iter().any(|config| !config.positions.iter().any(|p| p.code == input.position_code)) {
        return Err(DomainError::new(
            "unknown_position",
            "Le poste doit exister dans les révisions applicables à toute la période.",
        ));
    }
    let cycles: Vec<_> =
        effective.iter().map(|config| planning_cycle(config, input.cycle_code.as_deref())).collect::<Result<_, _>>()?;
    let offset = rotation_offset_for_first_day(
        cycles[0].anchor_date,
        input.start_date,
        input.first_cycle_day,
        cycles[0].days.len() as i32,
    )?;
    if cycles.iter().any(|cycle| offset as usize >= cycle.days.len()) {
        return Err(DomainError::new(
            "invalid_cycle_offset",
            "Le décalage choisi ne correspond pas au cycle dans une révision future. Séparez les périodes d’affectation.",
        ));
    }
    Ok(offset)
}

pub struct RotationMembershipInput<'a> {
    pub primary_team_id: Option<&'a str>,
    pub memberships: &'a [(TeamMembershipPeriod, String)],
}

pub fn rotation_membership_covers(
    input: &RotationMembershipInput<'_>,
    team_id: &str,
    start_date: NaiveDate,
    end_date: Option<NaiveDate>,
) -> bool {
    if input.primary_team_id == Some(team_id) {
        return true;
    }
    let mut periods: Vec<&TeamMembershipPeriod> =
        input.memberships.iter().filter(|(_, id)| id == team_id).map(|(period, _)| period).collect();
    periods.sort_by_key(|period| period.start_date);
    let mut cursor = start_date;
    for period in periods {
        if let Some(end) = period.end_date
            && end < cursor
        {
            continue;
        }
        if period.start_date.is_some_and(|start| start > cursor) {
            return false;
        }
        if period.end_date.is_none() || end_date.is_some_and(|end| period.end_date.is_some_and(|e| e >= end)) {
            return true;
        }
        let Some(end) = period.end_date else { return true };
        if end == NaiveDate::from_ymd_opt(9999, 12, 31).unwrap() {
            return false;
        }
        let Some(next) = end.checked_add_signed(Duration::days(1)) else { return false };
        cursor = next;
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TeamSetupStep {
    Tools,
    Schedule,
    Rotations,
    Attendance,
    Review,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SetupStatus {
    Ready,
    Attention,
    Off,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupCheck {
    pub step: TeamSetupStep,
    pub status: SetupStatus,
    pub label: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct FeatureFlags {
    pub team_planning: bool,
    pub attendance: bool,
    pub attendance_web: bool,
    #[serde(flatten)]
    pub other: BTreeMap<String, bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupMember {
    pub id: String,
    pub has_work_schedule: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupAssignment {
    pub user_id: String,
    pub start_date: NaiveDate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_date: Option<NaiveDate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle_code: Option<String>,
    pub position_code: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupPolicy {
    pub version: i32,
    pub effective_from: NaiveDate,
    pub attendance_enabled: bool,
    pub web_clock_enabled: bool,
    pub time_zone: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamSetupInput {
    pub date: NaiveDate,
    pub features: FeatureFlags,
    pub members: Vec<SetupMember>,
    pub revisions: Vec<TeamPlanningRevision>,
    pub assignments: Vec<SetupAssignment>,
    pub policies: Vec<SetupPolicy>,
    pub has_published_window: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamSetupResult {
    pub date: NaiveDate,
    pub checks: Vec<SetupCheck>,
    pub missing: Vec<SetupCheck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<TeamPlanningSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<SetupPolicy>,
}

fn latest<T: Clone>(
    items: &[T],
    date: NaiveDate,
    effective: impl Fn(&T) -> NaiveDate,
    version: impl Fn(&T) -> i32,
) -> Option<T> {
    let mut selected: Option<&T> = None;
    for item in items {
        if effective(item) > date {
            continue;
        }
        if selected.is_none_or(|current| {
            effective(item) > effective(current)
                || (effective(item) == effective(current) && version(item) > version(current))
        }) {
            selected = Some(item);
        }
    }
    selected.cloned()
}

pub fn team_setup_steps() -> Vec<(TeamSetupStep, &'static str)> {
    vec![
        (TeamSetupStep::Tools, "Outils"),
        (TeamSetupStep::Schedule, "Horaires"),
        (TeamSetupStep::Rotations, "Affectations"),
        (TeamSetupStep::Attendance, "Badgeuse"),
        (TeamSetupStep::Review, "Vérification"),
    ]
}

pub fn assess_team_setup(input: TeamSetupInput) -> Result<TeamSetupResult, DomainError> {
    let revision = latest(&input.revisions, input.date, |r| r.effective_from, |r| r.version);
    let policy = latest(&input.policies, input.date, |p| p.effective_from, |p| p.version);
    let settings = revision.as_ref().map(|r| &r.settings);
    let planning = input.features.team_planning;
    let office_missing = input.members.iter().filter(|m| !m.has_work_schedule).count();
    let mut checks = vec![SetupCheck {
        step: TeamSetupStep::Tools,
        status: SetupStatus::Ready,
        label: "Outils choisis".into(),
        detail: format!(
            "{} fonctionnalités actives selon les choix de l’entreprise et de l’équipe.",
            [input.features.team_planning, input.features.attendance, input.features.attendance_web]
                .iter()
                .chain(input.features.other.values())
                .filter(|v| **v)
                .count()
        ),
    }];
    checks.push(if !planning {
        SetupCheck {
            step: TeamSetupStep::Schedule,
            status: SetupStatus::Off,
            label: "Planning désactivé".into(),
            detail: "Aucun horaire à configurer pour les outils actuellement choisis.".into(),
        }
    } else if let Some(revision) = &revision {
        let detail = format!(
            "Révision {} · {} · {} créneaux · {} postes.{}",
            revision.version,
            revision.settings.timezone,
            revision.settings.slots.len(),
            revision.settings.positions.len(),
            if revision.settings.mode == PlanningMode::Office && office_missing > 0 {
                format!(" {office_missing} personne(s) utilisent la semaine par défaut, du lundi au vendredi.")
            } else {
                String::new()
            }
        );
        SetupCheck {
            step: TeamSetupStep::Schedule,
            status: SetupStatus::Ready,
            label: if revision.settings.mode == PlanningMode::Office {
                "Horaires de bureau"
            } else {
                "Organisation en cycles"
            }
            .into(),
            detail,
        }
    } else {
        SetupCheck {
            step: TeamSetupStep::Schedule,
            status: SetupStatus::Attention,
            label: "Horaires à définir".into(),
            detail: format!(
                "Aucune révision ne s’applique au {}. Un réglage programmé plus tard ne couvre pas cette date.",
                input.date
            ),
        }
    });
    let missing_assignments = match settings {
        Some(settings) if settings.mode == PlanningMode::Cycle => input
            .members
            .iter()
            .filter(|member| {
                let rows: Vec<_> = input
                    .assignments
                    .iter()
                    .filter(|row| {
                        row.user_id == member.id
                            && row.start_date <= input.date
                            && row.end_date.is_none_or(|end| end >= input.date)
                    })
                    .collect();
                if rows.len() != 1 || !settings.positions.iter().any(|p| p.code == rows[0].position_code) {
                    return true;
                }
                planning_cycle(settings, rows[0].cycle_code.as_deref()).is_err()
            })
            .count(),
        _ => 0,
    };
    checks.push(if !planning {
        SetupCheck {
            step: TeamSetupStep::Rotations,
            status: SetupStatus::Off,
            label: "Affectations de cycle facultatives".into(),
            detail: "Le planning est désactivé pour cette équipe.".into(),
        }
    } else if input.members.is_empty() {
        SetupCheck {
            step: TeamSetupStep::Rotations,
            status: SetupStatus::Attention,
            label: "Aucun membre actif à cette date".into(),
            detail: "Rattachez les collaborateurs à l’équipe avant de préparer leurs horaires.".into(),
        }
    } else if let Some(settings)=settings {
        SetupCheck {
            step: TeamSetupStep::Rotations,
            status: if missing_assignments > 0 { SetupStatus::Attention } else { SetupStatus::Ready },
            label: format!("{} membre(s) à cette date", input.members.len()),
            detail: if settings.mode == PlanningMode::Office {
                "Les horaires de bureau suivent la semaine de travail de chacun ; aucun groupe de rotation requis.".into()
            } else if missing_assignments > 0 {
                format!("{missing_assignments} personne(s) sans affectation de cycle et poste valide. Utilisez les groupes ou une affectation individuelle dans Horaires.")
            } else {
                "Chaque personne dispose d’une affectation de cycle et d’un poste valides à cette date.".into()
            },
        }
    } else {
        SetupCheck {
            step: TeamSetupStep::Rotations,
            status: SetupStatus::Attention,
            label: "Définir les horaires en premier".into(),
            detail: "Les affectations seront vérifiées dès qu’une organisation s’applique à cette date.".into(),
        }
    });
    let clock = input.features.attendance && input.features.attendance_web;
    checks.push(if !clock {
        SetupCheck {
            step: TeamSetupStep::Attendance,
            status: SetupStatus::Off,
            label: "Badgeuse désactivée".into(),
            detail: "Le choix des outils ne permet pas de nouvelle entrée depuis la badgeuse web.".into(),
        }
    } else if let Some(policy) = &policy {
        let ready = policy.attendance_enabled && policy.web_clock_enabled;
        SetupCheck {
            step: TeamSetupStep::Attendance,
            status: if ready { SetupStatus::Ready } else { SetupStatus::Attention },
            label: if ready { "Badgeuse paramétrée" } else { "Activation de la badgeuse à vérifier" }.into(),
            detail: format!(
                "Révision {} · {}.{}",
                policy.version,
                policy.time_zone,
                if ready {
                    ""
                } else {
                    " Le module est choisi, mais la règle datée empêche les nouvelles entrées."
                }
            ),
        }
    } else {
        SetupCheck {
            step: TeamSetupStep::Attendance,
            status: SetupStatus::Attention,
            label: "Règle de pointage à créer".into(),
            detail: format!("Aucune règle datée ne s’applique au {}.", input.date),
        }
    });
    checks.push(if !planning {
        SetupCheck {
            step: TeamSetupStep::Review,
            status: SetupStatus::Off,
            label: "Pas de publication de planning requise".into(),
            detail: "Les autres outils peuvent fonctionner sans planning.".into(),
        }
    } else {
        SetupCheck {
            step: TeamSetupStep::Review,
            status: if input.has_published_window { SetupStatus::Ready } else { SetupStatus::Attention },
            label: if input.has_published_window { "Planning publié à cette date" } else { "Planning à préparer et publier" }.into(),
            detail: if input.has_published_window {
                "La période est publiée. Consultez sa simulation pour repérer les changements de disponibilité ou de couverture.".into()
            } else {
                "Générez un brouillon, vérifiez sa couverture et publiez-le depuis le planning.".into()
            },
        }
    });
    if !planning && clock && input.members.is_empty() {
        checks[2] = SetupCheck {
            step: TeamSetupStep::Rotations,
            status: SetupStatus::Attention,
            label: "Aucun membre actif à cette date".into(),
            detail: "Rattachez les collaborateurs à cette équipe pour leur donner accès à sa badgeuse.".into(),
        };
    }
    let missing = checks.iter().filter(|check| check.status == SetupStatus::Attention).cloned().collect();
    Ok(TeamSetupResult { date: input.date, checks, missing, settings: revision.map(|r| r.settings), policy })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftShiftTiming {
    pub start_minute: i32,
    pub end_minute: i32,
    pub end_day_offset: i32,
    pub break_minutes: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned_breaks: Option<Vec<crate::planning_settings::PlanningBreak>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedDraftShiftTiming {
    pub start_minute: i32,
    pub end_minute: i32,
    pub end_day_offset: i32,
    pub break_minutes: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned_breaks: Option<Vec<crate::planning_settings::PlanningBreak>>,
    pub time_zone: String,
    pub starts_at: i64,
    pub ends_at: i64,
}

fn same_planned_breaks(
    a: Option<&[crate::planning_settings::PlanningBreak]>,
    b: Option<&[crate::planning_settings::PlanningBreak]>,
) -> bool {
    if a.map_or(0, |v| v.len()) == 0 && b.map_or(0, |v| v.len()) == 0 {
        return true;
    }
    let (Some(a), Some(b)) = (a, b) else { return false };
    a.len() == b.len()
        && a.iter().zip(b).all(|(x, y)| {
            x.start_minute == y.start_minute && x.day_offset == y.day_offset && x.duration_minutes == y.duration_minutes
        })
}

pub fn resolve_draft_shift_timing(
    settings: &TeamPlanningSettings,
    slot: &PlanningSlot,
    date: NaiveDate,
    value: Option<DraftShiftTiming>,
) -> Result<ResolvedDraftShiftTiming, DomainError> {
    let timing = value.unwrap_or_else(|| draft_shift_timing_from_slot(slot));
    let invalid = || {
        DomainError::new(
            "invalid_shift_timing",
            "Saisissez des heures valides et une pause entière entre 0 et 240 minutes.",
        )
    };
    if !(0..=1439).contains(&timing.start_minute)
        || !(0..=1439).contains(&timing.end_minute)
        || !matches!(timing.end_day_offset, 0 | 1)
        || !(0..=240).contains(&timing.break_minutes)
        || timing.planned_breaks.as_ref().is_some_and(|pauses| {
            pauses.len() > 12
                || pauses.iter().any(|b| {
                    !(0..1440).contains(&b.start_minute)
                        || !(0..=1).contains(&b.day_offset)
                        || !(1..=240).contains(&b.duration_minutes)
                })
        })
    {
        return Err(invalid());
    }
    let length = timing.end_minute + timing.end_day_offset * 1440 - timing.start_minute;
    if length <= 0 || length > 1440 {
        return Err(DomainError::new(
            "invalid_shift_timing",
            "La fin doit suivre le début, sur un service de 24 heures au maximum.",
        ));
    }
    if settings.mode == PlanningMode::Office
        && (timing.end_day_offset != 0
            || (if slot.start_minute < 720 {
                timing.start_minute >= 720 || timing.end_minute > 720
            } else {
                timing.start_minute < 720
            }))
    {
        return Err(DomainError::new(
            "office_half",
            "En bureau, gardez ce service dans la demi-journée du créneau choisi (frontière à midi).",
        ));
    }
    validate_planned_breaks(BreakTiming {
        start_minute: timing.start_minute,
        end_minute: timing.end_minute,
        end_day_offset: timing.end_day_offset,
        break_minutes: timing.break_minutes,
        planned_breaks: timing.planned_breaks.as_deref(),
    })?;
    let identical = timing.start_minute == slot.start_minute
        && timing.end_minute == slot.end_minute
        && timing.end_day_offset == slot.end_day_offset
        && timing.break_minutes == slot.break_minutes
        && same_planned_breaks(timing.planned_breaks.as_deref(), slot.planned_breaks.as_deref());
    let end_date = date.checked_add_signed(Duration::days(timing.end_day_offset as i64)).ok_or_else(invalid)?;
    let starts_at = if identical {
        resolve_civil_time(date, timing.start_minute, &settings.timezone)?.instant
    } else {
        civil_time_to_instant(date, timing.start_minute, &settings.timezone)?
    };
    let ends_at = if identical {
        resolve_civil_time(end_date, timing.end_minute, &settings.timezone)?.instant
    } else {
        civil_time_to_instant(end_date, timing.end_minute, &settings.timezone)?
    };
    let timing_for_minutes = crate::planning::ShiftBreakTiming {
        starts_at,
        ends_at,
        break_minutes: timing.break_minutes,
        date: Some(date),
        start_minute: Some(timing.start_minute),
        end_minute: Some(timing.end_minute),
        end_day_offset: Some(timing.end_day_offset),
        time_zone: Some(settings.timezone.clone()),
        planned_breaks: timing.planned_breaks.clone(),
    };
    team_shift_minutes(&timing_for_minutes)?;
    Ok(ResolvedDraftShiftTiming {
        start_minute: timing.start_minute,
        end_minute: timing.end_minute,
        end_day_offset: timing.end_day_offset,
        break_minutes: timing.break_minutes,
        planned_breaks: timing.planned_breaks,
        time_zone: settings.timezone.clone(),
        starts_at,
        ends_at,
    })
}

pub fn draft_shift_timing_from_slot(slot: &PlanningSlot) -> DraftShiftTiming {
    DraftShiftTiming {
        start_minute: slot.start_minute,
        end_minute: slot.end_minute,
        end_day_offset: slot.end_day_offset,
        break_minutes: slot.break_minutes,
        planned_breaks: slot.planned_breaks.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planning_settings::default_team_planning_settings;

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }
    fn revision() -> TeamPlanningRevision {
        let mut settings = default_team_planning_settings(d("2030-01-07"), None);
        settings.mode = PlanningMode::Cycle;
        settings.respect_holidays = false;
        settings.cycle = crate::planning_settings::PlanningCycle {
            anchor_date: d("2030-01-07"),
            days: vec![Some("AM".into()), Some("PM".into()), None],
        };
        TeamPlanningRevision { version: 1, effective_from: d("2030-01-01"), settings }
    }

    #[test]
    fn group_normalization() {
        let group = normalize_rotation_group(SaveTeamRotationGroupInput {
            id: None,
            expected_version: None,
            name: " Groupe A ".into(),
            user_ids: vec!["z".into(), "a".into(), "a".into()],
            active: None,
        })
        .unwrap();
        assert_eq!(group.name, "Groupe A");
        assert_eq!(group.normalized_name, "groupe a");
        assert_eq!(group.user_ids, vec!["a".to_string(), "z".to_string()]);
        assert!(group.active);
        assert!(
            normalize_rotation_group(SaveTeamRotationGroupInput {
                id: Some("g".into()),
                expected_version: None,
                name: "A".into(),
                user_ids: vec![],
                active: None,
            })
            .is_err()
        );
    }

    #[test]
    fn offset_and_application() {
        assert_eq!(rotation_offset_for_first_day(d("2030-01-07"), d("2030-01-10"), 2, 3).unwrap(), 1);
        assert_eq!(rotation_offset_for_first_day(d("2030-01-07"), d("2030-01-02"), 1, 3).unwrap(), 2);
        let input = ApplyTeamRotationGroupInput {
            group_id: "g".into(),
            expected_version: 1,
            config_version: 1,
            start_date: d("2030-01-10"),
            end_date: Some(d("2030-01-12")),
            first_cycle_day: 2,
            position_code: "GENERAL".into(),
            cycle_code: None,
        };
        assert_eq!(rotation_application_offset(&input, &[revision()], d("2030-01-09")).unwrap(), 1);
        assert!(rotation_application_offset(&input, &[revision()], d("2030-01-10")).is_err());
    }

    #[test]
    fn membership_contiguous_coverage() {
        let input = RotationMembershipInput {
            primary_team_id: None,
            memberships: &[
                (
                    TeamMembershipPeriod { start_date: Some(d("2030-01-10")), end_date: Some(d("2030-01-11")) },
                    "t".into(),
                ),
                (
                    TeamMembershipPeriod { start_date: Some(d("2030-01-12")), end_date: Some(d("2030-01-20")) },
                    "t".into(),
                ),
            ],
        };
        assert!(rotation_membership_covers(&input, "t", d("2030-01-10"), Some(d("2030-01-20"))));
        assert!(!rotation_membership_covers(&input, "t", d("2030-01-10"), Some(d("2030-01-21"))));
    }

    #[test]
    fn setup_office_ready_and_cycle_attention() {
        let settings = default_team_planning_settings(d("2030-01-07"), None);
        let input = TeamSetupInput {
            date: d("2030-01-10"),
            features: FeatureFlags {
                team_planning: true,
                attendance: false,
                attendance_web: false,
                other: BTreeMap::new(),
            },
            members: vec![SetupMember { id: "a".into(), has_work_schedule: true }],
            revisions: vec![TeamPlanningRevision { version: 1, effective_from: d("2030-01-01"), settings }],
            assignments: vec![],
            policies: vec![],
            has_published_window: true,
        };
        let result = assess_team_setup(input).unwrap();
        assert_eq!(result.checks[1].status, SetupStatus::Ready);
        assert_eq!(result.checks[4].status, SetupStatus::Ready);
        assert!(result.missing.is_empty());
    }

    #[test]
    fn draft_timing_dst_identical_and_custom() {
        let mut settings = default_team_planning_settings(d("2026-10-24"), None);
        settings.mode = PlanningMode::Cycle;
        settings.respect_holidays = false;
        settings.slots = vec![crate::planning_settings::PlanningSlot {
            code: "N".into(),
            label: "Nuit".into(),
            start_minute: 1260,
            end_minute: 300,
            end_day_offset: 1,
            break_minutes: 30,
            planned_breaks: Some(vec![crate::planning_settings::PlanningBreak {
                start_minute: 120,
                day_offset: 1,
                duration_minutes: 30,
            }]),
        }];
        let slot = settings.slots[0].clone();
        assert!(resolve_draft_shift_timing(&settings, &slot, d("2026-10-24"), None).is_ok());
        assert_eq!(
            resolve_draft_shift_timing(
                &settings,
                &slot,
                d("2026-10-25"),
                Some(DraftShiftTiming {
                    start_minute: 150,
                    end_minute: 360,
                    end_day_offset: 0,
                    break_minutes: 0,
                    planned_breaks: None
                })
            )
            .unwrap_err()
            .code,
            "ambiguous_shift_time"
        );
    }
}

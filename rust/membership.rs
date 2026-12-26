use crate::DomainError;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TeamMembershipKind {
    None,
    Primary,
    Secondary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMembershipPeriod {
    pub start_date: Option<NaiveDate>,
    pub end_date: Option<NaiveDate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipPeriodInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_date: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferencePeriod {
    pub start: String,
    pub end: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMembership {
    #[serde(flatten)]
    pub period: TeamMembershipPeriod,
    pub team_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UniqueTeamIdsInput {
    pub primary_team_id: Option<String>,
    pub memberships: Vec<TeamMembership>,
    pub period: ReferencePeriod,
}

fn parse_membership_date(value: &str, code: &'static str, message: &'static str) -> Result<NaiveDate, DomainError> {
    value
        .parse::<NaiveDate>()
        .ok()
        .filter(|d| d.to_string() == value && value.len() == 10)
        .ok_or_else(|| DomainError::new(code, message))
}

fn normalize_optional(value: Option<&str>) -> Option<String> {
    value.and_then(|v| {
        let t = v.trim();
        if t.is_empty() { None } else { Some(t.to_string()) }
    })
}

pub fn normalize_team_membership_period(input: MembershipPeriodInput) -> Result<TeamMembershipPeriod, DomainError> {
    let start_s = normalize_optional(input.start_date.as_deref());
    let end_s = normalize_optional(input.end_date.as_deref());
    let start_date = match start_s.as_deref() {
        Some(v) => Some(parse_membership_date(
            v,
            "invalid_membership_start",
            "La date de début de rattachement est invalide.",
        )?),
        None => None,
    };
    let end_date = match end_s.as_deref() {
        Some(v) => {
            Some(parse_membership_date(v, "invalid_membership_end", "La date de fin de rattachement est invalide.")?)
        }
        None => None,
    };
    if let (Some(s), Some(e)) = (start_date, end_date)
        && e < s
    {
        return Err(DomainError::new(
            "invalid_membership_period",
            "La fin du rattachement doit être postérieure ou égale au début.",
        ));
    }
    Ok(TeamMembershipPeriod { start_date, end_date })
}

pub fn team_membership_overlaps(
    membership: &TeamMembershipPeriod,
    period: &ReferencePeriod,
) -> Result<bool, DomainError> {
    let start =
        parse_membership_date(&period.start, "invalid_reference_period", "La période de référence est invalide.")
            .map_err(|_| DomainError::new("invalid_reference_period", "La période de référence est invalide."))?;
    let end = parse_membership_date(&period.end, "invalid_reference_period", "La période de référence est invalide.")
        .map_err(|_| DomainError::new("invalid_reference_period", "La période de référence est invalide."))?;
    if end < start {
        return Err(DomainError::new("invalid_reference_period", "La période de référence est invalide."));
    }
    Ok((membership.start_date.is_none() || membership.start_date <= Some(end))
        && (membership.end_date.is_none() || membership.end_date >= Some(start)))
}

pub fn unique_team_ids_for_period(input: UniqueTeamIdsInput) -> Result<Vec<String>, DomainError> {
    let mut ids: Vec<String> = Vec::new();
    if let Some(p) = &input.primary_team_id
        && !p.is_empty()
    {
        ids.push(p.clone());
    }
    for membership in &input.memberships {
        if Some(&membership.team_id) == input.primary_team_id.as_ref() {
            continue;
        }
        if team_membership_overlaps(&membership.period, &input.period)? && !ids.contains(&membership.team_id) {
            ids.push(membership.team_id.clone());
        }
    }
    Ok(ids)
}

pub fn count_unique_team_member_ids(primary_member_ids: &[String], secondary_member_ids: &[String]) -> usize {
    primary_member_ids.iter().chain(secondary_member_ids).collect::<std::collections::HashSet<_>>().len()
}

pub fn merge_unique_team_members<T>(primary_members: &[T], secondary_members: &[T]) -> Vec<T>
where
    T: Clone + Identifiable,
{
    let mut out: Vec<T> = Vec::new();
    let mut seen: Vec<&str> = Vec::new();
    for m in primary_members.iter().chain(secondary_members.iter()) {
        if seen.contains(&m.id()) {
            if let Some(pos) = out.iter().position(|x| x.id() == m.id()) {
                out[pos] = m.clone();
            }
        } else {
            seen.push(m.id());
            out.push(m.clone());
        }
    }
    out
}

pub trait Identifiable {
    fn id(&self) -> &str;
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignedTeamRuleScope {
    pub actor_id: String,
    pub manager_id: Option<String>,
    pub editor_user_ids: Vec<String>,
}

pub fn can_manage_assigned_team_rule(scope: &AssignedTeamRuleScope) -> bool {
    scope.manager_id.as_deref() == Some(scope.actor_id.as_str()) || scope.editor_user_ids.contains(&scope.actor_id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TeamRuleEditorRole {
    Owner,
    Deputy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamRuleEditorAssignment {
    pub user_id: String,
    pub role: TeamRuleEditorRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TeamRuleEditorSelection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deputy_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TeamRuleEditorAssignmentsResult {
    Ok { assignments: Vec<TeamRuleEditorAssignment> },
    Err { error: String },
}

impl TeamRuleEditorAssignmentsResult {
    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Ok { .. })
    }
    pub fn assignments(&self) -> &[TeamRuleEditorAssignment] {
        match self {
            Self::Ok { assignments } => assignments,
            Self::Err { .. } => &[],
        }
    }
    pub fn error(&self) -> Option<&str> {
        match self {
            Self::Err { error } => Some(error.as_str()),
            Self::Ok { .. } => None,
        }
    }
}

pub fn build_team_rule_editor_assignments(selection: TeamRuleEditorSelection) -> TeamRuleEditorAssignmentsResult {
    let owner_id = normalize_optional(selection.owner_id.as_deref());
    let deputy_id = normalize_optional(selection.deputy_id.as_deref());
    if let (Some(o), Some(d)) = (&owner_id, &deputy_id)
        && o == d
    {
        return TeamRuleEditorAssignmentsResult::Err {
            error: "Le référent et le suppléant de continuité doivent être deux personnes différentes.".to_string(),
        };
    }
    let mut assignments = Vec::new();
    if let Some(o) = owner_id {
        assignments.push(TeamRuleEditorAssignment { user_id: o, role: TeamRuleEditorRole::Owner });
    }
    if let Some(d) = deputy_id {
        assignments.push(TeamRuleEditorAssignment { user_id: d, role: TeamRuleEditorRole::Deputy });
    }
    TeamRuleEditorAssignmentsResult::Ok { assignments }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }
    fn period(start: Option<NaiveDate>, end: Option<NaiveDate>) -> TeamMembershipPeriod {
        TeamMembershipPeriod { start_date: start, end_date: end }
    }
    fn input(start: Option<&str>, end: Option<&str>) -> MembershipPeriodInput {
        MembershipPeriodInput { start_date: start.map(|s| s.to_string()), end_date: end.map(|s| s.to_string()) }
    }
    fn ref_period(start: &str, end: &str) -> ReferencePeriod {
        ReferencePeriod { start: start.to_string(), end: end.to_string() }
    }

    #[test]
    fn normalize_empty_and_valid() {
        assert_eq!(normalize_team_membership_period(input(Some(""), None)).unwrap(), period(None, None));
        assert_eq!(
            normalize_team_membership_period(input(Some("2026-02-01"), Some("2026-02-28"))).unwrap(),
            period(Some(d("2026-02-01")), Some(d("2026-02-28")))
        );
        assert_eq!(
            normalize_team_membership_period(input(Some("2026-02-01"), Some("2026-02-01"))).unwrap().end_date,
            Some(d("2026-02-01"))
        );
    }

    #[test]
    fn normalize_rejects_inverted_and_invalid() {
        assert_eq!(
            normalize_team_membership_period(input(Some("2026-03-01"), Some("2026-02-28"))).unwrap_err().code,
            "invalid_membership_period"
        );
        assert_eq!(
            normalize_team_membership_period(input(Some("2026-02-30"), None)).unwrap_err().code,
            "invalid_membership_start"
        );
        assert_eq!(
            normalize_team_membership_period(input(None, Some("2026-02-30"))).unwrap_err().code,
            "invalid_membership_end"
        );
        assert_eq!(
            normalize_team_membership_period(input(Some("2026-2-01"), None)).unwrap_err().code,
            "invalid_membership_start"
        );
        assert_eq!(
            normalize_team_membership_period(input(Some("  2026-02-01  "), None)).unwrap().start_date,
            Some(d("2026-02-01"))
        );
    }

    #[test]
    fn overlaps_inclusive_bounds_and_unbounded() {
        let m = period(Some(d("2026-03-10")), Some(d("2026-03-20")));
        assert!(team_membership_overlaps(&m, &ref_period("2026-03-01", "2026-03-10")).unwrap());
        assert!(team_membership_overlaps(&m, &ref_period("2026-03-20", "2026-03-31")).unwrap());
        assert!(!team_membership_overlaps(&m, &ref_period("2026-03-21", "2026-03-31")).unwrap());
        assert!(!team_membership_overlaps(&m, &ref_period("2026-03-01", "2026-03-09")).unwrap());
        assert!(team_membership_overlaps(&period(None, None), &ref_period("2026-01-01", "2026-01-02")).unwrap());
        assert!(
            team_membership_overlaps(&period(None, Some(d("2026-01-01"))), &ref_period("2026-01-01", "2026-01-02"))
                .unwrap()
        );
        assert!(
            !team_membership_overlaps(&period(None, Some(d("2025-12-31"))), &ref_period("2026-01-01", "2026-01-02"))
                .unwrap()
        );
        assert!(
            team_membership_overlaps(&period(Some(d("2026-01-02")), None), &ref_period("2026-01-01", "2026-01-02"))
                .unwrap()
        );
    }

    #[test]
    fn overlaps_rejects_invalid_reference() {
        let m = period(None, None);
        assert_eq!(
            team_membership_overlaps(&m, &ref_period("2026-02-02", "2026-02-01")).unwrap_err().code,
            "invalid_reference_period"
        );
        assert_eq!(
            team_membership_overlaps(&m, &ref_period("bad", "2026-02-01")).unwrap_err().code,
            "invalid_reference_period"
        );
    }

    #[test]
    fn unique_ids_dedupes_primary_and_filters() {
        let res = unique_team_ids_for_period(UniqueTeamIdsInput {
            primary_team_id: Some("support".into()),
            memberships: vec![
                TeamMembership { period: period(None, None), team_id: "support".into() },
                TeamMembership {
                    period: period(Some(d("2026-01-01")), Some(d("2026-12-31"))),
                    team_id: "cyber".into(),
                },
                TeamMembership { period: period(None, Some(d("2025-12-31"))), team_id: "archive".into() },
                TeamMembership {
                    period: period(Some(d("2026-01-01")), Some(d("2026-12-31"))),
                    team_id: "cyber".into(),
                },
            ],
            period: ref_period("2026-08-03", "2026-08-07"),
        })
        .unwrap();
        assert_eq!(res, vec!["support".to_string(), "cyber".to_string()]);
        let none = unique_team_ids_for_period(UniqueTeamIdsInput {
            primary_team_id: None,
            memberships: vec![],
            period: ref_period("2026-01-01", "2026-01-01"),
        })
        .unwrap();
        assert!(none.is_empty());
    }

    #[test]
    fn count_unique() {
        assert_eq!(
            count_unique_team_member_ids(
                &["alice".into(), "bob".into()],
                &["bob".into(), "charlie".into(), "charlie".into()]
            ),
            3
        );
        assert_eq!(count_unique_team_member_ids(&[], &[]), 0);
        assert_eq!(count_unique_team_member_ids(&["a".into(), "a".into()], &[]), 1);
    }

    #[derive(Clone, Debug, PartialEq)]
    struct Member {
        id: String,
        source: String,
    }
    impl Identifiable for Member {
        fn id(&self) -> &str {
            &self.id
        }
    }

    #[test]
    fn merge_unique_keeps_last_and_order() {
        let merged = merge_unique_team_members(
            &[
                Member { id: "alice".into(), source: "principal".into() },
                Member { id: "bob".into(), source: "principal".into() },
            ],
            &[
                Member { id: "bob".into(), source: "secondaire".into() },
                Member { id: "charlie".into(), source: "secondaire".into() },
            ],
        );
        assert_eq!(
            merged,
            vec![
                Member { id: "alice".into(), source: "principal".into() },
                Member { id: "bob".into(), source: "secondaire".into() },
                Member { id: "charlie".into(), source: "secondaire".into() },
            ]
        );
    }

    #[test]
    fn scope_authorizes_manager_and_editors_only() {
        assert!(can_manage_assigned_team_rule(&AssignedTeamRuleScope {
            actor_id: "manager".into(),
            manager_id: Some("manager".into()),
            editor_user_ids: vec![]
        }));
        assert!(can_manage_assigned_team_rule(&AssignedTeamRuleScope {
            actor_id: "deputy".into(),
            manager_id: Some("manager".into()),
            editor_user_ids: vec!["deputy".into()]
        }));
        assert!(!can_manage_assigned_team_rule(&AssignedTeamRuleScope {
            actor_id: "other-manager".into(),
            manager_id: Some("manager".into()),
            editor_user_ids: vec!["deputy".into()]
        }));
        assert!(!can_manage_assigned_team_rule(&AssignedTeamRuleScope {
            actor_id: "x".into(),
            manager_id: None,
            editor_user_ids: vec![]
        }));
    }

    #[test]
    fn editor_assignments_build_and_normalize() {
        assert_eq!(
            build_team_rule_editor_assignments(TeamRuleEditorSelection {
                owner_id: Some("nicolas".into()),
                deputy_id: Some("damien".into())
            }),
            TeamRuleEditorAssignmentsResult::Ok {
                assignments: vec![
                    TeamRuleEditorAssignment { user_id: "nicolas".into(), role: TeamRuleEditorRole::Owner },
                    TeamRuleEditorAssignment { user_id: "damien".into(), role: TeamRuleEditorRole::Deputy },
                ]
            }
        );
        assert_eq!(
            build_team_rule_editor_assignments(TeamRuleEditorSelection {
                owner_id: Some("  nicolas  ".into()),
                deputy_id: Some("   ".into())
            }),
            TeamRuleEditorAssignmentsResult::Ok {
                assignments: vec![TeamRuleEditorAssignment {
                    user_id: "nicolas".into(),
                    role: TeamRuleEditorRole::Owner
                },]
            }
        );
        assert_eq!(
            build_team_rule_editor_assignments(TeamRuleEditorSelection::default()),
            TeamRuleEditorAssignmentsResult::Ok { assignments: vec![] }
        );
    }

    #[test]
    fn editor_assignments_reject_same_person() {
        let res = build_team_rule_editor_assignments(TeamRuleEditorSelection {
            owner_id: Some("nicolas".into()),
            deputy_id: Some(" nicolas ".into()),
        });
        assert_eq!(
            res.error(),
            Some("Le référent et le suppléant de continuité doivent être deux personnes différentes.")
        );
    }

    #[test]
    fn enums_serde_screaming() {
        assert_eq!(serde_json::to_string(&TeamMembershipKind::Primary).unwrap(), "\"PRIMARY\"");
        assert_eq!(serde_json::to_string(&TeamRuleEditorRole::Deputy).unwrap(), "\"DEPUTY\"");
    }
}

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Role {
    Employee,
    Manager,
    Admin,
    Auditor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum UserStatus {
    Active,
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApproverCandidate {
    pub id: String,
    pub manager_id: Option<String>,
    pub role: Role,
    pub status: UserStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveDelegation {
    pub delegator_id: String,
    pub delegate_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedStep {
    pub sequence: u32,
    pub approver_user_id: String,
    pub delegated_from_user_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildChainInput {
    pub requester_id: String,
    pub users: BTreeMap<String, ApproverCandidate>,
    pub admin_ids: Vec<String>,
    #[serde(default)]
    pub team_manager_ids: Vec<String>,
    pub delegations: Vec<ActiveDelegation>,
    pub charged_days: f64,
    pub extra_approval_threshold_days: Option<f64>,
}

pub fn build_approval_chain(input: BuildChainInput) -> Result<Vec<PlannedStep>, crate::DomainError> {
    let requester = input
        .users
        .get(&input.requester_id)
        .ok_or_else(|| crate::DomainError::new("unknown_requester", "Demandeur inconnu."))?;
    let usable =
        |id: &String| input.users.get(id).filter(|u| u.status == UserStatus::Active && u.id != input.requester_id);
    let fallback =
        |used: &HashSet<String>| input.admin_ids.iter().find(|id| usable(id).is_some() && !used.contains(*id));
    let manager = requester.manager_id.as_ref().and_then(usable);
    let mut chosen = Vec::new();
    let mut used = HashSet::new();
    // Une délégation ne se propage jamais au-delà du premier destinataire.
    let mut add = |candidate: &String, used: &mut HashSet<String>| {
        if usable(candidate).is_none() || !used.insert(candidate.clone()) {
            return;
        }
        let delegate = input
            .delegations
            .iter()
            .find(|d| d.delegator_id == *candidate)
            .map(|d| &d.delegate_id)
            .filter(|id| *id != candidate && usable(id).is_some());
        if let Some(id) = delegate
            && !used.insert(id.clone())
        {
            return;
        }
        chosen.push(PlannedStep {
            sequence: chosen.len() as u32 + 1,
            approver_user_id: delegate.unwrap_or(candidate).clone(),
            delegated_from_user_id: delegate.map(|_| candidate.clone()),
        });
    };
    for id in manager.map(|m| &m.id).into_iter().chain(&input.team_manager_ids) {
        add(id, &mut used);
    }
    if used.is_empty() {
        let admin = fallback(&used).ok_or_else(|| {
            crate::DomainError::new("no_approver", "Aucun approbateur disponible pour cette demande.")
        })?;
        add(admin, &mut used);
    }
    if input.extra_approval_threshold_days.is_some_and(|limit| input.charged_days > limit) {
        let second = manager
            .and_then(|m| m.manager_id.as_ref())
            .and_then(usable)
            .map(|u| &u.id)
            .filter(|id| !used.contains(*id))
            .or_else(|| fallback(&used));
        if let Some(id) = second {
            add(id, &mut used);
        }
    }
    Ok(chosen)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cand(id: &str, manager_id: Option<&str>, role: Role) -> ApproverCandidate {
        ApproverCandidate {
            id: id.to_owned(),
            manager_id: manager_id.map(str::to_owned),
            role,
            status: UserStatus::Active,
        }
    }

    fn make_input(
        requester_id: &str,
        list: Vec<ApproverCandidate>,
        admin_ids: Vec<&str>,
        team_manager_ids: Vec<&str>,
        delegations: Vec<ActiveDelegation>,
        charged_days: f64,
        threshold: Option<f64>,
    ) -> BuildChainInput {
        BuildChainInput {
            requester_id: requester_id.to_owned(),
            users: list.into_iter().map(|u| (u.id.clone(), u)).collect(),
            admin_ids: admin_ids.into_iter().map(str::to_owned).collect(),
            team_manager_ids: team_manager_ids.into_iter().map(str::to_owned).collect(),
            delegations,
            charged_days,
            extra_approval_threshold_days: threshold,
        }
    }

    #[test]
    fn manager_direct() {
        let chain = build_approval_chain(make_input(
            "emp",
            vec![
                cand("emp", Some("mgr"), Role::Employee),
                cand("mgr", Some("dir"), Role::Manager),
                cand("adm", None, Role::Admin),
            ],
            vec!["adm"],
            vec![],
            vec![],
            2.0,
            None,
        ))
        .unwrap();
        assert_eq!(
            chain,
            vec![PlannedStep { sequence: 1, approver_user_id: "mgr".to_owned(), delegated_from_user_id: None }]
        );
    }

    #[test]
    fn sans_manager_bascule_admin() {
        let chain = build_approval_chain(make_input(
            "emp",
            vec![cand("emp", None, Role::Employee), cand("adm", None, Role::Admin)],
            vec!["adm"],
            vec![],
            vec![],
            2.0,
            None,
        ))
        .unwrap();
        assert_eq!(chain[0].approver_user_id, "adm");
    }

    #[test]
    fn manager_ne_s_auto_approuve_pas() {
        let chain = build_approval_chain(make_input(
            "mgr",
            vec![
                cand("mgr", Some("dir"), Role::Manager),
                cand("dir", None, Role::Manager),
                cand("adm", None, Role::Admin),
            ],
            vec!["adm"],
            vec![],
            vec![],
            2.0,
            None,
        ))
        .unwrap();
        assert_eq!(chain[0].approver_user_id, "dir");
    }

    #[test]
    fn manager_dont_le_manager_est_lui_meme() {
        let chain = build_approval_chain(make_input(
            "mgr",
            vec![cand("mgr", Some("mgr"), Role::Manager), cand("adm", None, Role::Admin)],
            vec!["adm"],
            vec![],
            vec![],
            2.0,
            None,
        ))
        .unwrap();
        assert_eq!(chain[0].approver_user_id, "adm");
    }

    #[test]
    fn manager_desactive_ignore() {
        let mut mgr = cand("mgr", None, Role::Manager);
        mgr.status = UserStatus::Disabled;
        let chain = build_approval_chain(make_input(
            "emp",
            vec![cand("emp", Some("mgr"), Role::Employee), mgr, cand("adm", None, Role::Admin)],
            vec!["adm"],
            vec![],
            vec![],
            2.0,
            None,
        ))
        .unwrap();
        assert_eq!(chain[0].approver_user_id, "adm");
    }

    #[test]
    fn delegation_appliquee_et_tracee() {
        let chain = build_approval_chain(make_input(
            "emp",
            vec![
                cand("emp", Some("mgr"), Role::Employee),
                cand("mgr", None, Role::Manager),
                cand("del", None, Role::Manager),
            ],
            vec![],
            vec![],
            vec![ActiveDelegation { delegator_id: "mgr".to_owned(), delegate_id: "del".to_owned() }],
            2.0,
            None,
        ))
        .unwrap();
        assert_eq!(chain[0].approver_user_id, "del");
        assert_eq!(chain[0].delegated_from_user_id.as_deref(), Some("mgr"));
    }

    #[test]
    fn delegation_vers_demandeur_ignoree() {
        let chain = build_approval_chain(make_input(
            "emp",
            vec![cand("emp", Some("mgr"), Role::Employee), cand("mgr", None, Role::Manager)],
            vec![],
            vec![],
            vec![ActiveDelegation { delegator_id: "mgr".to_owned(), delegate_id: "emp".to_owned() }],
            2.0,
            None,
        ))
        .unwrap();
        assert_eq!(chain[0].approver_user_id, "mgr");
        assert_eq!(chain[0].delegated_from_user_id, None);
    }

    #[test]
    fn managers_equipe_sans_doublonner() {
        let chain = build_approval_chain(make_input(
            "emp",
            vec![
                cand("emp", Some("mgr"), Role::Employee),
                cand("mgr", None, Role::Manager),
                cand("secondary-manager", None, Role::Manager),
            ],
            vec![],
            vec!["mgr", "secondary-manager", "secondary-manager"],
            vec![],
            2.0,
            None,
        ))
        .unwrap();
        let ids: Vec<&str> = chain.iter().map(|s| s.approver_user_id.as_str()).collect();
        assert_eq!(ids, vec!["mgr", "secondary-manager"]);
        let seq: Vec<u32> = chain.iter().map(|s| s.sequence).collect();
        assert_eq!(seq, vec![1, 2]);
    }

    #[test]
    fn au_dela_seuil_etape_n_plus_2() {
        let chain = build_approval_chain(make_input(
            "emp",
            vec![
                cand("emp", Some("mgr"), Role::Employee),
                cand("mgr", Some("dir"), Role::Manager),
                cand("dir", None, Role::Manager),
                cand("adm", None, Role::Admin),
            ],
            vec!["adm"],
            vec![],
            vec![],
            12.0,
            Some(10.0),
        ))
        .unwrap();
        let ids: Vec<&str> = chain.iter().map(|s| s.approver_user_id.as_str()).collect();
        assert_eq!(ids, vec!["mgr", "dir"]);
        assert_eq!(chain[1].sequence, 2);
    }

    #[test]
    fn sous_le_seuil_une_seule_etape() {
        let chain = build_approval_chain(make_input(
            "emp",
            vec![
                cand("emp", Some("mgr"), Role::Employee),
                cand("mgr", Some("dir"), Role::Manager),
                cand("dir", None, Role::Manager),
            ],
            vec![],
            vec![],
            vec![],
            10.0,
            Some(10.0),
        ))
        .unwrap();
        assert_eq!(chain.len(), 1);
    }

    #[test]
    fn aucun_approbateur_erreur() {
        let result = build_approval_chain(make_input(
            "solo",
            vec![cand("solo", None, Role::Admin)],
            vec!["solo"],
            vec![],
            vec![],
            2.0,
            None,
        ));
        assert!(result.is_err());
    }

    #[test]
    fn demandeur_inconnu() {
        let result = build_approval_chain(make_input("ghost", vec![], vec![], vec![], vec![], 2.0, None));
        assert!(result.is_err());
    }
}

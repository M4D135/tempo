use crate::DomainError;
use chrono::{DateTime, SecondsFormat};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Feature {
    pub key: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    pub group: &'static str,
    pub parent_key: Option<&'static str>,
    pub team_scoped: bool,
    pub default_enabled: bool,
}
pub static CATALOG: &[Feature] = &[
    Feature {
        key: "leave_requests",
        label: "Demandes de congés",
        description: "Créer et soumettre des demandes ; les dossiers engagés restent consultables et traitables.",
        group: "Congés",
        parent_key: None,
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "leave_assistance",
        label: "Aide au choix des dates",
        description: "Disponibilités et propositions de dates pendant la préparation d’une demande.",
        group: "Congés",
        parent_key: Some("leave_requests"),
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "handovers",
        label: "Passations et relais",
        description: "Solliciter un collègue et partager les consignes de passation.",
        group: "Congés",
        parent_key: Some("leave_requests"),
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "balance_adjustments",
        label: "Demandes de correction de solde",
        description: "Demander une correction justifiée ; les décisions en attente restent traitables.",
        group: "Soldes",
        parent_key: None,
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "balance_projection",
        label: "Projection des soldes",
        description: "Consulter l’évolution prévisionnelle des droits. Le registre des soldes reste conservé.",
        group: "Soldes",
        parent_key: None,
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "team_planning",
        label: "Planning et cycles",
        description: "Préparer et publier les horaires d’équipe. Le planning déjà publié reste disponible.",
        group: "Planning",
        parent_key: None,
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "rotation_groups",
        label: "Groupes de rotation",
        description: "Enregistrer les groupes et appliquer leurs cycles à plusieurs personnes.",
        group: "Planning",
        parent_key: Some("team_planning"),
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "shift_swaps",
        label: "Échanges et remplacements",
        description: "Proposer des échanges et préparer les remplacements de service.",
        group: "Planning",
        parent_key: Some("team_planning"),
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "shift_equity",
        label: "Équilibre des horaires",
        description: "Comparer la répartition des nuits, week-ends et volumes planifiés.",
        group: "Planning",
        parent_key: Some("team_planning"),
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "shift_handovers",
        label: "Cahier de relève",
        description: "Partager les consignes, incidents et suites à donner entre services, avec une lecture confirmée par version.",
        group: "Planning",
        parent_key: Some("team_planning"),
        team_scoped: true,
        default_enabled: false,
    },
    Feature {
        key: "attendance",
        label: "Pointage",
        description: "Utiliser le suivi du temps. Les présences ouvertes peuvent toujours être terminées.",
        group: "Pointage",
        parent_key: None,
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "attendance_web",
        label: "Badgeuse web",
        description: "Commencer une présence depuis Tempo, selon les règles de pointage datées de l’équipe.",
        group: "Pointage",
        parent_key: Some("attendance"),
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "attendance_corrections",
        label: "Corrections de pointage",
        description: "Proposer une correction de chronologie ; les traces d’origine restent conservées.",
        group: "Pointage",
        parent_key: Some("attendance"),
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "attendance_review",
        label: "Vérification du pointage",
        description: "Examiner les écarts et valider les journées, sans les qualifier automatiquement d’absences.",
        group: "Pointage",
        parent_key: Some("attendance"),
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "team_events",
        label: "Événements d’équipe",
        description: "Créer des événements collectifs et leurs rappels.",
        group: "Calendrier",
        parent_key: None,
        team_scoped: true,
        default_enabled: true,
    },
    Feature {
        key: "calendar_subscriptions",
        label: "Abonnements calendrier",
        description: "Consulter les calendriers Tempo dans un agenda compatible.",
        group: "Calendrier",
        parent_key: None,
        team_scoped: false,
        default_enabled: true,
    },
    Feature {
        key: "school_holidays",
        label: "Vacances scolaires",
        description: "Afficher les périodes scolaires de la zone configurée pour l’entreprise.",
        group: "Calendrier",
        parent_key: None,
        team_scoped: false,
        default_enabled: false,
    },
    Feature {
        key: "messaging",
        label: "Messagerie interne",
        description: "Envoyer des messages privés. Les conversations existantes restent consultables.",
        group: "Communication",
        parent_key: None,
        team_scoped: false,
        default_enabled: true,
    },
    Feature {
        key: "daily_messages",
        label: "Messages du jour",
        description: "Afficher les bandeaux configurés pour chaque équipe.",
        group: "Communication",
        parent_key: None,
        team_scoped: true,
        default_enabled: false,
    },
    Feature {
        key: "birthdays",
        label: "Anniversaires",
        description: "Afficher les célébrations selon les préférences de confidentialité de chacun.",
        group: "Ambiances",
        parent_key: None,
        team_scoped: false,
        default_enabled: true,
    },
    Feature {
        key: "seasonal_ambience",
        label: "Décors saisonniers",
        description: "Afficher les ambiances et décorations configurées pour l’entreprise.",
        group: "Ambiances",
        parent_key: None,
        team_scoped: false,
        default_enabled: true,
    },
    Feature {
        key: "exports",
        label: "Exports",
        description: "Produire les fichiers autorisés par les droits de la personne connectée.",
        group: "Pilotage",
        parent_key: None,
        team_scoped: false,
        default_enabled: true,
    },
    Feature {
        key: "skills_watch",
        label: "Veille des compétences",
        description: "Repérer les compétences critiques à sécuriser dans les équipes du périmètre.",
        group: "Pilotage",
        parent_key: None,
        team_scoped: true,
        default_enabled: true,
    },
];

pub type Flags = BTreeMap<&'static str, bool>;
pub fn changes(value: &Value, team: bool) -> Result<BTreeMap<&'static str, Option<bool>>, DomainError> {
    let error = |msg| DomainError::new("invalid_features", msg);
    let obj = value.as_object().ok_or_else(|| error("Choisissez les fonctionnalités à modifier."))?;
    if obj.is_empty() || obj.len() > CATALOG.len() {
        return Err(error("Choisissez au moins une fonctionnalité du catalogue."));
    }
    obj.iter()
        .map(|(key, v)| {
            let feature = CATALOG
                .iter()
                .find(|f| f.key == key && (v.is_boolean() || v.is_null()))
                .ok_or_else(|| error("Une fonctionnalité ou sa valeur est inconnue. Rechargez la page."))?;
            if team && !feature.team_scoped {
                return Err(DomainError::new(
                    "organization_feature",
                    "Cette fonctionnalité se règle uniquement pour l’entreprise.",
                ));
            }
            Ok((feature.key, v.as_bool()))
        })
        .collect()
}
#[derive(Default)]
pub struct Settings {
    pub values: Value,
    pub disabled_at: Value,
    pub version: i32,
}
#[derive(Default)]
pub struct Snapshot {
    pub organization: Settings,
    pub legacy: Value,
    pub team: Settings,
    pub team_id: Option<String>,
}
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub enabled: Flags,
    pub configured_enabled: Flags,
    pub disabled_since: BTreeMap<&'static str, Option<String>>,
    pub version: i32,
    pub organization_version: i32,
    pub team_id: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    #[serde(flatten)]
    pub feature: &'static Feature,
    pub initial_enabled: bool,
    pub configured: Option<bool>,
    pub inherited: bool,
    pub effective: bool,
    pub organization_enabled: bool,
    pub blocked_by: Option<&'static str>,
    pub source: &'static str,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Configuration {
    pub state: State,
    pub features: Vec<Row>,
    pub organization_enabled: Flags,
}

impl Settings {
    pub fn flag(&self, key: &str) -> Option<bool> {
        self.values.get(key).map(|v| v.as_bool() == Some(true))
    }
    fn since(&self, key: &str) -> Option<String> {
        DateTime::parse_from_rfc3339(self.disabled_at.get(key)?.as_str()?)
            .ok()
            .map(|d| d.to_utc().to_rfc3339_opts(SecondsFormat::Millis, true))
    }
}
pub fn messaging(organization: Value, defaults: &Value, legacy: bool) -> bool {
    Settings { values: organization, ..Default::default() }
        .flag("messaging")
        .or_else(|| defaults.get("messaging").and_then(Value::as_bool))
        .unwrap_or(legacy)
}
pub fn resolve(input: &Snapshot) -> Configuration {
    let org = &input.organization;
    let team = input.team_id.as_ref().is_some_and(|id| !id.is_empty());
    let mut state = State {
        version: if team { input.team.version } else { org.version },
        organization_version: org.version,
        team_id: input.team_id.clone(),
        ..State::default()
    };
    let mut organization_enabled = Flags::new();
    let mut features = Vec::with_capacity(CATALOG.len());
    for feature in CATALOG {
        let k = feature.key;
        let old = input.legacy.get(k).and_then(Value::as_bool);
        let initial_enabled = old.unwrap_or(feature.default_enabled);
        let forced = org.flag(k);
        let company = forced.unwrap_or(initial_enabled);
        let local = if team && feature.team_scoped { input.team.flag(k) } else { None };
        let configured = if team { local } else { forced };
        let own = company && local != Some(false);
        let parent = feature.parent_key.filter(|p| state.enabled.get(p) != Some(&true));
        let effective = own && parent.is_none();
        let mut dates = Vec::new();
        if !company {
            dates.push(forced.and_then(|_| org.since(k)));
        }
        if local == Some(false) {
            dates.push(input.team.since(k));
        }
        if let Some(p) = parent {
            dates.push(state.disabled_since.get(p).cloned().flatten());
        }
        state.disabled_since.insert(k, dates.into_iter().min().flatten());
        state.enabled.insert(k, effective);
        state.configured_enabled.insert(k, own);
        organization_enabled.insert(k, company);
        features.push(Row {
            feature,
            initial_enabled,
            configured,
            inherited: configured.is_none(),
            effective,
            organization_enabled: company,
            blocked_by: if !company { Some(k) } else { parent },
            source: if local.is_some() {
                "TEAM"
            } else if forced.is_some() {
                "ORGANIZATION"
            } else if old.is_some() {
                "LEGACY"
            } else {
                "DEFAULT"
            },
        });
    }
    Configuration { state, features, organization_enabled }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn disabled_parent_and_scope() {
        let mut input = Snapshot { team_id: Some("equipe".into()), ..Snapshot::default() };
        input.organization.values = json!({"leave_requests":false,"messaging":"oui"});
        input.organization.disabled_at = json!({"leave_requests":"2026-03-10T01:00:00+01:00"});
        input.team.values = json!({"leave_assistance":true,"messaging":true});
        let out = resolve(&input);
        assert!(out.state.configured_enabled["leave_assistance"]);
        assert!(!out.state.enabled["leave_assistance"]);
        assert_eq!(out.state.disabled_since["leave_assistance"].as_deref(), Some("2026-03-10T00:00:00.000Z"));
        assert!(!out.state.enabled["messaging"]);
        assert!(!messaging(input.organization.values, &Value::Null, true));
        assert!(changes(&json!({"messaging":true}), true).is_err());
        assert_eq!(changes(&json!({"leave_requests":null}), true).unwrap()["leave_requests"], None);
    }
}

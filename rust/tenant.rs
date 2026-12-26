use crate::DomainError;
use chrono::DateTime;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use url::Url;

pub const RESET_VALIDITY_SECONDS: i64 = 900;
pub const RESET_PROOF_MAX_AGE_MS: i64 = 5_000;
pub const DEV_IDENTITY_MAPPING_FORMAT: &str = "tempo-dev-identity-mapping-v1";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TempoEnvironment {
    Dev,
    Prod,
    Staging,
}

impl TempoEnvironment {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Dev => "dev",
            Self::Prod => "prod",
            Self::Staging => "staging",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ResetIdentityEffect {
    Local,
    Client,
    Host,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ResetPhase {
    Prepared,
    Expired,
    Cancelled,
    DatabaseResetUploadsPending,
    Completed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ResetReadiness {
    Ready,
    Disabled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum LeavePrivacyLevel {
    Public,
    Masked,
    Sensitive,
}

fn opaque(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn parse_instant_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value).ok().map(|d| d.timestamp_millis())
}

fn database_target_error(message: impl Into<String>) -> DomainError {
    DomainError::new("database_target", message.into())
}

fn reset_error(code: &'static str, message: impl Into<String>) -> DomainError {
    DomainError::new(code, message.into())
}

fn reset_target_error(message: impl Into<String>) -> DomainError {
    DomainError::new("reset_target", message.into())
}

fn percent_decode(value: &str) -> Option<String> {
    percent_encoding::percent_decode_str(value).decode_utf8().ok().map(|s| s.into_owned())
}

fn host_from_url(url: &Url) -> String {
    url.host_str().unwrap_or_default().trim_matches(|c| c == '[' || c == ']').to_string()
}

fn local_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

// dev-identity-mapping
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DevIdentityUser {
    pub user_id: String,
    pub user_created_at: String,
    pub subject_id: String,
    pub subject_version: i32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DevIdentityMapping {
    pub format: String,
    pub exported_at: String,
    pub organization_id: String,
    pub organization_slug: String,
    pub users: Vec<DevIdentityUser>,
}

impl DevIdentityMapping {
    pub fn validate(&self) -> Result<(), DomainError> {
        let err = |m: &str| DomainError::new("dev_identity_mapping", m);
        if self.format != DEV_IDENTITY_MAPPING_FORMAT {
            return Err(err("Format de correspondance DEV invalide."));
        }
        if parse_instant_ms(&self.exported_at).is_none() {
            return Err(err("Date d’export invalide."));
        }
        if !opaque(&self.organization_id) {
            return Err(err("Identifiant d’organisation non opaque."));
        }
        if self.organization_slug.is_empty() || self.organization_slug.len() > 200 {
            return Err(err("Slug d’organisation invalide."));
        }
        if self.users.is_empty() || self.users.len() > 1000 {
            return Err(err("Le lot doit contenir entre 1 et 1000 comptes."));
        }
        let mut user_ids = std::collections::BTreeSet::new();
        let mut subject_ids = std::collections::BTreeSet::new();
        for u in &self.users {
            if !opaque(&u.user_id) || !opaque(&u.subject_id) {
                return Err(err("Identifiant non opaque."));
            }
            if parse_instant_ms(&u.user_created_at).is_none() {
                return Err(err("Date de création d’utilisateur invalide."));
            }
            if !(1..=2_147_483_647).contains(&u.subject_version) {
                return Err(err("Version de sujet invalide."));
            }
            if !user_ids.insert(u.user_id.as_str()) || !subject_ids.insert(u.subject_id.as_str()) {
                return Err(err("Correspondance dupliquée."));
            }
        }
        Ok(())
    }
}

// environment-reset / database-target / prisma-command-target shared target
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ResetPhysicalTarget {
    pub database_name: String,
    pub database_oid: String,
    pub server_address: String,
    pub server_port: u16,
    pub environment: TempoEnvironment,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetTargetInfo {
    pub environment: TempoEnvironment,
    pub database_name: String,
    pub organization_id: String,
    pub organization_label: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetRetainedAdmin {
    pub id: String,
    pub login: String,
    pub display_name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetCounts {
    pub users: i64,
    pub activity: i64,
    pub files: Option<i64>,
    pub identity_subjects: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetInspection {
    pub readiness: ResetReadiness,
    pub disabled_reason: Option<String>,
    pub target: ResetTargetInfo,
    pub retained_admin: ResetRetainedAdmin,
    pub counts: ResetCounts,
    pub identity_effect: ResetIdentityEffect,
    pub plan_digest: String,
    pub first_confirmation: String,
    pub validity_seconds: i64,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetOperation {
    pub request_id: String,
    pub status: ResetPhase,
    pub actor_id: String,
    pub organization_id: String,
    pub target: ResetPhysicalTarget,
    pub plan_digest: String,
    pub schema_digest: String,
    pub release: String,
    pub expires_at: String,
    pub completed_at: Option<String>,
    pub identity_effect: ResetIdentityEffect,
    pub restore_receipt_sha256: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedResetBackup {
    pub operation_id: String,
    pub request_id: String,
    pub environment: String,
    pub database: String,
    pub database_oid: String,
    pub organization_id: String,
    pub actor_id: String,
    pub release: String,
    pub schema_digest: String,
    pub plan_digest: String,
    pub database_dump_sha256: String,
    pub uploads_sha256: String,
    pub restore_receipt_sha256: String,
    pub verified_at: String,
    pub retention_until: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetExecutionInput {
    pub request_id: String,
    pub nonce: String,
    pub confirmation: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetUrlTarget {
    pub database_name: String,
    pub host: String,
    pub port: u16,
    pub environment: TempoEnvironment,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseTarget {
    pub hostname: String,
    pub database_name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrismaCommandTarget {
    pub command: String,
    pub hostname: String,
    pub database_name: String,
}

pub fn reset_digest(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

pub fn digest_equals(a: &str, b: &str) -> bool {
    if !is_sha256_hex(a) || !is_sha256_hex(b) {
        return false;
    }
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

pub fn reset_confirm_token(environment: &str, database_name: &str) -> String {
    format!("{environment}:{database_name}")
}

pub fn reset_second_confirmation(target: &ResetPhysicalTarget) -> String {
    format!("REINITIALISER {}", reset_confirm_token(target.environment.as_str(), &target.database_name))
}

pub fn reset_url_target(url: &str, environment: &str) -> Result<ResetUrlTarget, DomainError> {
    let parsed = Url::parse(url).map_err(|_| reset_target_error("Cible PostgreSQL invalide."))?;
    let host = host_from_url(&parsed);
    let raw_name = parsed.path().strip_prefix('/').unwrap_or_default();
    let database_name = percent_decode(raw_name).ok_or_else(|| reset_target_error("Nom de base invalide."))?;
    let env_ok = matches!(environment, "dev" | "staging" | "prod");
    if !(parsed.scheme() == "postgres" || parsed.scheme() == "postgresql")
        || !local_host(&host)
        || !parsed.query().map(|q| q.is_empty()).unwrap_or(true)
        || parsed.fragment().is_some()
        || database_name.is_empty()
        || !database_name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        || !env_ok
    {
        return Err(reset_target_error("Cible locale explicite sans option URI requise."));
    }
    let expected = format!("tempo_{environment}");
    let dev_test = environment == "dev" && database_name.starts_with("tempo_") && database_name.ends_with("_test");
    if database_name != expected && !dev_test {
        return Err(reset_target_error("La base ne correspond pas à l’environnement serveur."));
    }
    let env = match environment {
        "dev" => TempoEnvironment::Dev,
        "staging" => TempoEnvironment::Staging,
        _ => TempoEnvironment::Prod,
    };
    Ok(ResetUrlTarget { database_name, host, port: parsed.port().unwrap_or(5432), environment: env })
}

pub fn assert_reset_backup(backup: &VerifiedResetBackup, op: &ResetOperation, now_ms: i64) -> Result<(), DomainError> {
    let err = || reset_error("reset_backup", "La sauvegarde restaurée ne correspond pas exactement à cette opération.");
    let verified = parse_instant_ms(&backup.verified_at);
    let retention = parse_instant_ms(&backup.retention_until);
    let ok = backup.operation_id == op.request_id
        && backup.request_id == op.request_id
        && backup.environment == op.target.environment.as_str()
        && backup.database == op.target.database_name
        && backup.database_oid == op.target.database_oid
        && backup.organization_id == op.organization_id
        && backup.actor_id == op.actor_id
        && backup.release == op.release
        && backup.schema_digest == op.schema_digest
        && backup.plan_digest == op.plan_digest
        && is_sha256_hex(&backup.database_dump_sha256)
        && is_sha256_hex(&backup.uploads_sha256)
        && is_sha256_hex(&backup.restore_receipt_sha256)
        && matches!(verified, Some(v) if v <= now_ms && v >= now_ms - RESET_VALIDITY_SECONDS * 1000)
        && matches!((verified, retention), (Some(v), Some(r)) if r >= v + 90 * 86_400_000);
    if ok { Ok(()) } else { Err(err()) }
}

pub fn assert_reset_proof_fresh(verified_at_ms: i64, now_ms: i64) -> Result<(), DomainError> {
    if verified_at_ms > now_ms || now_ms.saturating_sub(verified_at_ms) > RESET_PROOF_MAX_AGE_MS {
        Err(reset_error("reset_proof", "Preuve trop ancienne après attente des verrous."))
    } else {
        Ok(())
    }
}

pub fn tempo_environment(value: Option<&str>) -> Result<TempoEnvironment, DomainError> {
    let normalized = value.unwrap_or("").trim().to_ascii_lowercase();
    let normalized = if normalized.is_empty() { "dev".to_string() } else { normalized };
    match normalized.as_str() {
        "dev" => Ok(TempoEnvironment::Dev),
        "prod" => Ok(TempoEnvironment::Prod),
        "staging" => Ok(TempoEnvironment::Staging),
        _ => Err(database_target_error("TEMPO_ENV doit valoir « dev », « prod » ou « staging ».")),
    }
}

pub fn database_target(database_url: &str) -> Result<DatabaseTarget, DomainError> {
    let parsed = Url::parse(database_url).map_err(|_| database_target_error("DATABASE_URL est invalide."))?;
    if parsed.scheme() != "postgres" && parsed.scheme() != "postgresql" {
        return Err(database_target_error("DATABASE_URL doit cibler PostgreSQL."));
    }
    if parsed.host().is_none()
        || parsed
            .query_pairs()
            .any(|(key, _)| matches!(key.as_ref(), "host" | "hostaddr" | "dbname" | "database" | "port"))
    {
        return Err(database_target_error("Cible PostgreSQL ambiguë."));
    }
    let raw = parsed.path().trim_start_matches('/');
    let database_name = percent_decode(raw).unwrap_or_default();
    if database_name.is_empty() {
        return Err(database_target_error("DATABASE_URL doit contenir un nom de base."));
    }
    Ok(DatabaseTarget { hostname: host_from_url(&parsed), database_name })
}

pub fn assert_environment_database(
    database_url: &str,
    environment_value: Option<&str>,
) -> Result<TempoEnvironment, DomainError> {
    let environment = tempo_environment(environment_value)?;
    let target = database_target(database_url)?;
    let is_dev = target.database_name == "tempo"
        || target.database_name == "tempo_dev"
        || target.database_name.ends_with("_test");
    match environment {
        TempoEnvironment::Dev if !is_dev => {
            return Err(database_target_error("Cible refusée : TEMPO_ENV=dev exige tempo, tempo_dev ou *_test."));
        }
        TempoEnvironment::Staging if target.database_name != "tempo_staging" => {
            return Err(database_target_error("Cible refusée : TEMPO_ENV=staging exige la base tempo_staging."));
        }
        TempoEnvironment::Prod if target.database_name != "tempo_prod" => {
            return Err(database_target_error("Cible refusée : TEMPO_ENV=prod exige la base tempo_prod."));
        }
        _ => {}
    }
    Ok(environment)
}

pub fn assert_destructive_development_database(
    database_url: &str,
    environment_value: Option<&str>,
) -> Result<(), DomainError> {
    let environment = assert_environment_database(database_url, environment_value)?;
    let target = database_target(database_url)?;
    if !matches!(environment, TempoEnvironment::Dev | TempoEnvironment::Staging) || !local_host(&target.hostname) {
        return Err(database_target_error(
            "Seed destructif refusé : cible dev locale tempo, tempo_dev ou *_test requise.",
        ));
    }
    Ok(())
}

fn prisma_refused(reason: &str) -> DomainError {
    database_target_error(format!("Prisma destructif refusé : {reason}"))
}

pub fn assert_prisma_command_target(
    args: &[&str],
    env: &[(&str, &str)],
) -> Result<Option<PrismaCommandTarget>, DomainError> {
    let get = |k: &str| env.iter().find(|(key, _)| *key == k).map(|(_, v)| *v);
    let value_options = ["--config", "--schema", "--telemetry-information", "--name", "-n", "--url"];
    let connection_options = [
        "schema",
        "connection_limit",
        "connect_timeout",
        "pool_timeout",
        "sslmode",
        "pgbouncer",
        "statement_cache_size",
        "socket_timeout",
    ];
    let mut positionals: Vec<&str> = Vec::new();
    let mut options = true;
    let mut help = false;
    let mut override_url = false;
    let mut idx = 0;
    while idx < args.len() {
        let token = args[idx];
        if options && token == "--" {
            options = false;
            idx += 1;
            continue;
        }
        if options && token.starts_with('-') {
            let option = token.split('=').next().unwrap_or(token);
            if matches!(token, "--help" | "-h" | "--version" | "-v") {
                help = true;
            }
            if option == "--url" {
                override_url = true;
            }
            if value_options.contains(&option) && !token.contains('=') {
                idx += 1;
            }
            idx += 1;
            continue;
        }
        if positionals.len() < 2 {
            positionals.push(token);
        } else if positionals.first() == Some(&"migrate") {
            options = false;
        }
        idx += 1;
    }
    let command = positionals.join(" ");
    if !matches!(command.as_str(), "migrate reset" | "migrate dev" | "db push") || help {
        return Ok(None);
    }
    if override_url {
        return Err(prisma_refused("retirez --url et définissez la cible dans DATABASE_URL."));
    }
    if get("TEMPO_ENV").map(|v| v.trim().to_ascii_lowercase()).as_deref() != Some("dev") {
        return Err(prisma_refused(
            "définissez explicitement TEMPO_ENV=dev pour travailler sur une base locale *_test.",
        ));
    }
    let url = match get("DATABASE_URL") {
        Some(v) if !v.is_empty() => v,
        _ => return Err(prisma_refused("définissez DATABASE_URL vers une base locale *_test.")),
    };
    let parsed = match Url::parse(url) {
        Ok(u) => u,
        Err(_) => {
            return Err(prisma_refused(
                "DATABASE_URL doit être une URL PostgreSQL valide vers une base locale *_test.",
            ));
        }
    };
    let database_name = percent_decode(parsed.path().trim_start_matches('/')).unwrap_or_default();
    let hostname = host_from_url(&parsed);
    let name_ok = database_name.len() >= 6
        && database_name.as_bytes().first().is_some_and(|b| b.is_ascii_lowercase())
        && database_name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && database_name.ends_with("_test");
    if !(parsed.scheme() == "postgres" || parsed.scheme() == "postgresql") || !local_host(&hostname) || !name_ok {
        return Err(prisma_refused(
            "choisissez une base PostgreSQL locale nommée *_test ; tempo, tempo_dev, staging et production sont protégés.",
        ));
    }
    if parsed.query_pairs().any(|(k, _)| !connection_options.contains(&k.as_ref())) {
        return Err(prisma_refused(
            "retirez les paramètres de connexion non autorisés ; l’hôte et la base doivent figurer uniquement dans DATABASE_URL.",
        ));
    }
    Ok(Some(PrismaCommandTarget { command, hostname, database_name }))
}

// tenant-template
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultLeaveTypeDefinition {
    pub code: String,
    pub label: String,
    pub icon: String,
    pub color: String,
    pub description: String,
    pub requires_balance: bool,
    pub counts_as_rest: bool,
    pub privacy_level: LeavePrivacyLevel,
    pub sort_order: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FullTimeScheduleDay {
    pub weekday: u8,
    pub working: bool,
    pub morning_working: bool,
    pub afternoon_working: bool,
}

pub fn full_time_schedule_days() -> Vec<FullTimeScheduleDay> {
    (1..=7u8)
        .map(|weekday| {
            let working = weekday <= 5;
            FullTimeScheduleDay { weekday, working, morning_working: working, afternoon_working: working }
        })
        .collect()
}

pub fn default_leave_types() -> Vec<DefaultLeaveTypeDefinition> {
    let t = |code: &str,
             label: &str,
             icon: &str,
             color: &str,
             description: &str,
             requires_balance: bool,
             counts_as_rest: bool,
             privacy_level: LeavePrivacyLevel,
             sort_order: i32| {
        DefaultLeaveTypeDefinition {
            code: code.into(),
            label: label.into(),
            icon: icon.into(),
            color: color.into(),
            description: description.into(),
            requires_balance,
            counts_as_rest,
            privacy_level,
            sort_order,
        }
    };
    vec![
        t("CP", "Congés payés", "sun", "#5457D6", "Congés annuels", true, true, LeavePrivacyLevel::Public, 1),
        t("RTT", "RTT", "clock", "#0EA5A0", "Réduction du temps de travail", true, true, LeavePrivacyLevel::Public, 2),
        t(
            "RECUP",
            "Récupération",
            "rotate-ccw",
            "#7C5CE0",
            "Heures ou jours à récupérer",
            true,
            true,
            LeavePrivacyLevel::Public,
            3,
        ),
        t(
            "CSS",
            "Congé sans solde",
            "pause",
            "#8B8FA3",
            "Absence non rémunérée",
            false,
            false,
            LeavePrivacyLevel::Public,
            4,
        ),
        t("MAL", "Maladie", "heart-pulse", "#E05C6E", "Arrêt maladie", false, false, LeavePrivacyLevel::Sensitive, 5),
        t(
            "FAM",
            "Événement familial",
            "users",
            "#D68A2E",
            "Mariage, naissance, deuil…",
            false,
            false,
            LeavePrivacyLevel::Masked,
            6,
        ),
        t(
            "FORM",
            "Formation",
            "graduation-cap",
            "#2F7FD0",
            "Formation professionnelle",
            false,
            false,
            LeavePrivacyLevel::Public,
            7,
        ),
        t(
            "AUTRE",
            "Autre absence",
            "circle-ellipsis",
            "#6B7180",
            "Autre motif",
            false,
            false,
            LeavePrivacyLevel::Masked,
            8,
        ),
    ]
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultLeavePolicy {
    pub name: String,
    pub balance_required: bool,
    pub allow_negative: bool,
    pub negative_limit: i32,
    pub reserve_on_submit: bool,
    pub minimum_notice_days: i32,
    pub maximum_consecutive_days: Option<i32>,
    pub extra_approval_threshold_days: Option<i32>,
    pub require_comment: bool,
}

pub fn default_leave_policy(leave_type: &DefaultLeaveTypeDefinition) -> DefaultLeavePolicy {
    DefaultLeavePolicy {
        name: format!("Politique {}", leave_type.label),
        balance_required: leave_type.requires_balance,
        allow_negative: leave_type.code == "RTT",
        negative_limit: if leave_type.code == "RTT" { 1 } else { 0 },
        reserve_on_submit: leave_type.requires_balance,
        minimum_notice_days: if leave_type.code == "CSS" { 14 } else { 0 },
        maximum_consecutive_days: if leave_type.code == "RTT" { Some(5) } else { None },
        extra_approval_threshold_days: if leave_type.code == "CP" { Some(10) } else { None },
        require_comment: false,
    }
}

pub fn initial_balances() -> Vec<(&'static str, i32)> {
    vec![("CP", 25), ("RTT", 10), ("RECUP", 0)]
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultDailyMessageDefinition {
    pub text: String,
    pub origin: String,
    pub culture: String,
    pub country: Option<String>,
    pub theme: String,
    pub tone: String,
    pub author: Option<String>,
    pub source: String,
}

pub const DEFAULT_DAILY_MESSAGES_ENABLED: bool = false;

pub fn default_daily_messages() -> Vec<DefaultDailyMessageDefinition> {
    let m = |text: &str,
             origin: &str,
             culture: &str,
             country: Option<&str>,
             theme: &str,
             tone: &str,
             author: Option<&str>,
             source: &str| {
        DefaultDailyMessageDefinition {
            text: text.into(),
            origin: origin.into(),
            culture: culture.into(),
            country: country.map(str::to_string),
            theme: theme.into(),
            tone: tone.into(),
            author: author.map(str::to_string),
            source: source.into(),
        }
    };
    vec![
        m(
            "Petit à petit, l’oiseau fait son nid.",
            "Proverbe traditionnel",
            "Francophone",
            Some("France"),
            "Persévérance",
            "Sagesse",
            None,
            "Tradition orale",
        ),
        m(
            "Après la pluie, le beau temps.",
            "Proverbe traditionnel",
            "Francophone",
            Some("France"),
            "Optimisme",
            "Sagesse",
            None,
            "Tradition orale",
        ),
        m(
            "Même les singes tombent des arbres.",
            "Proverbe traditionnel",
            "Japonaise",
            Some("Japon"),
            "Humilité",
            "Sagesse",
            None,
            "Tradition orale",
        ),
        m(
            "Un voyage de mille lieues commence par un premier pas.",
            "Proverbe traditionnel",
            "Chinoise",
            Some("Chine"),
            "Élan",
            "Sagesse",
            None,
            "Tradition orale",
        ),
        m(
            "Tous ont une langue, peu ont des oreilles.",
            "Proverbe bamiléké",
            "Bamiléké",
            Some("Cameroun"),
            "Écoute",
            "Sagesse",
            None,
            "Tradition orale",
        ),
        m(
            "La réunion aurait pu être un e-mail. L’apéro, beaucoup moins.",
            "Création originale",
            "Bureau",
            None,
            "Équipe",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Le café ne résout pas tout. Mais il rend le diagnostic plus poli.",
            "Création originale",
            "Bureau",
            None,
            "Quotidien",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Le télétravail prouve qu’on peut être impeccable en chemise. Pour le reste, le dossier est classé confidentiel.",
            "Création originale",
            "Bureau",
            None,
            "Télétravail",
            "Humour adulte",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Qui avance sans se presser arrive souvent plus loin.",
            "Proverbe traditionnel paraphrasé",
            "Francophone",
            Some("France"),
            "Persévérance",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Une porte fermée invite parfois à chercher une fenêtre.",
            "Sagesse populaire paraphrasée",
            "Francophone",
            Some("France"),
            "Adaptation",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Le bon moment pour commencer était hier ; le suivant, c’est maintenant.",
            "Création originale",
            "Francophone",
            Some("France"),
            "Élan",
            "Motivation",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "À plusieurs, les petites forces deviennent grandes.",
            "Sagesse populaire paraphrasée",
            "Francophone",
            Some("France"),
            "Coopération",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Mieux vaut regarder où poser le pied que regretter le fossé.",
            "Proverbe traditionnel paraphrasé",
            "Francophone",
            Some("France"),
            "Prudence",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "La pratique transforme l’hésitation en savoir-faire.",
            "Création originale",
            "Francophone",
            Some("France"),
            "Apprentissage",
            "Encouragement",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Chaque chose trouve son heure, surtout quand on lui en laisse une.",
            "Création originale",
            "Francophone",
            Some("France"),
            "Patience",
            "Réflexion",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Un mot aimable voyage souvent plus loin que prévu.",
            "Sagesse populaire paraphrasée",
            "Francophone",
            Some("France"),
            "Bienveillance",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Tomber sept fois n’empêche pas de se relever une huitième.",
            "Proverbe traditionnel paraphrasé",
            "Japonaise",
            Some("Japon"),
            "Résilience",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Une petite amélioration quotidienne finit par déplacer une montagne.",
            "Création originale",
            "Japonaise",
            Some("Japon"),
            "Progrès",
            "Motivation",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Le bambou plie dans la tempête et retrouve sa place ensuite.",
            "Sagesse populaire paraphrasée",
            "Japonaise",
            Some("Japon"),
            "Adaptation",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Avant de remplir une tasse, il faut parfois la vider.",
            "Sagesse zen paraphrasée",
            "Japonaise",
            Some("Japon"),
            "Ouverture",
            "Réflexion",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Le silence bien placé peut répondre mieux qu’un long discours.",
            "Sagesse populaire paraphrasée",
            "Japonaise",
            Some("Japon"),
            "Écoute",
            "Réflexion",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Même le maître garde quelque chose à apprendre.",
            "Sagesse populaire paraphrasée",
            "Japonaise",
            Some("Japon"),
            "Humilité",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "La meilleure récolte commence par une graine bien choisie.",
            "Sagesse populaire paraphrasée",
            "Chinoise",
            Some("Chine"),
            "Préparation",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Qui déplace une montagne commence par les petites pierres.",
            "Proverbe traditionnel paraphrasé",
            "Chinoise",
            Some("Chine"),
            "Persévérance",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Un problème clairement nommé est déjà moins lourd.",
            "Création originale",
            "Chinoise",
            Some("Chine"),
            "Clarté",
            "Réflexion",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "L’eau patiente finit par façonner la pierre.",
            "Sagesse populaire paraphrasée",
            "Chinoise",
            Some("Chine"),
            "Patience",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Qui pose une question hésite un instant ; qui ne la pose jamais hésite plus longtemps.",
            "Proverbe traditionnel paraphrasé",
            "Chinoise",
            Some("Chine"),
            "Curiosité",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Voir loin n’empêche pas de soigner le pas suivant.",
            "Création originale",
            "Chinoise",
            Some("Chine"),
            "Vision",
            "Encouragement",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Un seul doigt ne ramasse pas toute la farine.",
            "Proverbe traditionnel paraphrasé",
            "Camerounaise",
            Some("Cameroun"),
            "Coopération",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Une parole blessante court plus vite que celui qui voudrait la rattraper.",
            "Sagesse beti paraphrasée",
            "Beti",
            Some("Cameroun"),
            "Respect",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Celui qui prépare plusieurs pistes ne rentre pas toujours les mains vides.",
            "Sagesse bamoun paraphrasée",
            "Bamoun",
            Some("Cameroun"),
            "Préparation",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Quand le chemin revient deux fois au même arbre, il est temps de revoir la direction.",
            "Sagesse beti paraphrasée",
            "Beti",
            Some("Cameroun"),
            "Orientation",
            "Réflexion",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "La main qui partage rend la table plus grande.",
            "Création originale",
            "Afrique centrale",
            Some("Cameroun"),
            "Partage",
            "Chaleureux",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Tous parlent ; l’écoute reste le vrai talent.",
            "Sagesse bamiléké paraphrasée",
            "Bamiléké",
            Some("Cameroun"),
            "Écoute",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Goutte après goutte, le récipient finit par se remplir.",
            "Proverbe traditionnel paraphrasé",
            "Indienne",
            Some("Inde"),
            "Persévérance",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "La patience ouvre des portes que la force laisse fermées.",
            "Sagesse populaire paraphrasée",
            "Indienne",
            Some("Inde"),
            "Patience",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "L’arbre chargé de fruits incline davantage ses branches.",
            "Proverbe traditionnel paraphrasé",
            "Indienne",
            Some("Inde"),
            "Humilité",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Une lampe peut en allumer mille sans perdre sa lumière.",
            "Sagesse bouddhiste paraphrasée",
            "Bouddhiste",
            None,
            "Transmission",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "La patience garde la clé du soulagement.",
            "Proverbe traditionnel paraphrasé",
            "Arabe",
            None,
            "Patience",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Demande conseil à l’expérience avant de demander la route à la vitesse.",
            "Création originale",
            "Maghrébine",
            Some("Maroc"),
            "Expérience",
            "Réflexion",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Une main seule ne peut pas applaudir.",
            "Proverbe traditionnel paraphrasé",
            "Maghrébine",
            Some("Maroc"),
            "Coopération",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Un voisin proche aide parfois plus vite qu’un parent lointain.",
            "Proverbe traditionnel paraphrasé",
            "Maghrébine",
            Some("Algérie"),
            "Entraide",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Un sourire offert ne coûte rien et change pourtant la pièce.",
            "Création originale",
            "Arabe",
            None,
            "Bienveillance",
            "Chaleureux",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Qui va doucement avance sûrement et plus longtemps.",
            "Proverbe traditionnel paraphrasé",
            "Italienne",
            Some("Italie"),
            "Régularité",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Face au mauvais temps, garder un visage ouvert aide déjà.",
            "Proverbe traditionnel paraphrasé",
            "Espagnole",
            Some("Espagne"),
            "Optimisme",
            "Encouragement",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "La répétition transforme peu à peu l’effort en maîtrise.",
            "Proverbe traditionnel paraphrasé",
            "Allemande",
            Some("Allemagne"),
            "Apprentissage",
            "Sagesse",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Un rire partagé raccourcit les longues journées.",
            "Sagesse populaire paraphrasée",
            "Irlandaise",
            Some("Irlande"),
            "Bonne humeur",
            "Chaleureux",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Une société grandit quand elle plante des arbres pour les suivants.",
            "Sagesse populaire paraphrasée",
            "Grecque",
            Some("Grèce"),
            "Transmission",
            "Réflexion",
            None,
            "Tradition orale paraphrasée",
        ),
        m(
            "Chaque marée finit par changer.",
            "Création originale",
            "Portugaise",
            Some("Portugal"),
            "Espoir",
            "Poétique",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "La joie partagée trouve toujours plus de place.",
            "Création originale",
            "Brésilienne",
            Some("Brésil"),
            "Bonne humeur",
            "Chaleureux",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "On avance mieux quand chacun apporte sa couleur.",
            "Création originale",
            "Mexicaine",
            Some("Mexique"),
            "Diversité",
            "Encouragement",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Ce n’est pas le froid qui décide de la chaleur d’une équipe.",
            "Création originale",
            "Québécoise",
            Some("Canada"),
            "Équipe",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Le sommet se gagne pas après pas, jamais par raccourci.",
            "Création originale",
            "Andine",
            Some("Pérou"),
            "Persévérance",
            "Motivation",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Un bon plan laisse toujours une place à l’imprévu.",
            "Création originale",
            "Universelle",
            None,
            "Organisation",
            "Réflexion",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Une bonne réunion se reconnaît à ce qu’elle finit avant la suivante.",
            "Création originale",
            "Bureau",
            None,
            "Réunion",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Le bouton « répondre à tous » mérite parfois une nuit de réflexion.",
            "Création originale",
            "Bureau",
            None,
            "Communication",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Le planning n’a pas d’émotions, mais il apprécie qu’on le prévienne.",
            "Création originale",
            "Bureau",
            None,
            "Organisation",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Le café prépare le terrain ; l’équipe fait le reste.",
            "Création originale",
            "Bureau",
            None,
            "Équipe",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Un problème partagé devient au minimum un problème mieux documenté.",
            "Création originale",
            "Bureau",
            None,
            "Coopération",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Le vendredi n’est pas une méthode de gestion de projet.",
            "Création originale",
            "Bureau",
            None,
            "Projet",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "La meilleure notification est parfois celle qu’on n’a pas besoin d’envoyer.",
            "Création originale",
            "Bureau",
            None,
            "Concentration",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Un tableau clair évite beaucoup de romans en messagerie.",
            "Création originale",
            "Bureau",
            None,
            "Clarté",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Le mot « urgent » gagne à rester une ressource rare.",
            "Création originale",
            "Bureau",
            None,
            "Priorités",
            "Humour",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Les bonnes idées arrivent souvent après que quelqu’un a osé poser la question.",
            "Création originale",
            "Bureau",
            None,
            "Curiosité",
            "Encouragement",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "L’âge adulte, c’est déplacer une réunion pour pouvoir en déplacer une autre.",
            "Création originale",
            "Bureau",
            None,
            "Réunion",
            "Humour adulte",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Le professionnalisme, c’est couper le micro avant le commentaire spontané.",
            "Création originale",
            "Bureau",
            None,
            "Visioconférence",
            "Humour adulte",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "On reconnaît l’expérience à la vitesse du clic sur « quitter la réunion ».",
            "Création originale",
            "Bureau",
            None,
            "Visioconférence",
            "Humour adulte",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Sous la ligne de la webcam, le dress code devient une affaire privée.",
            "Création originale",
            "Bureau",
            None,
            "Télétravail",
            "Humour adulte",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Après 18 heures, certaines décisions gagnent à être accompagnées d’olives.",
            "Création originale",
            "Bureau",
            None,
            "Convivialité",
            "Humour adulte",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "L’apéro ne remplace pas le compte rendu ; il améliore parfois sa relecture.",
            "Création originale",
            "Bureau",
            None,
            "Convivialité",
            "Humour adulte",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "La maturité consiste à sauvegarder avant de dire : « ça devrait marcher ».",
            "Création originale",
            "Bureau",
            None,
            "Expérience",
            "Humour adulte",
            Some("Tempo"),
            "Création originale",
        ),
        m(
            "Un mot de passe fort ne protège pas des messages envoyés trop tard.",
            "Création originale",
            "Bureau",
            None,
            "Communication",
            "Humour adulte",
            Some("Tempo"),
            "Création originale",
        ),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_mapping() -> DevIdentityMapping {
        DevIdentityMapping {
            format: DEV_IDENTITY_MAPPING_FORMAT.into(),
            exported_at: "2026-10-23T00:00:00.000Z".into(),
            organization_id: "opaque-org".into(),
            organization_slug: "organization".into(),
            users: vec![DevIdentityUser {
                user_id: "opaque-user".into(),
                user_created_at: "2026-01-01T00:00:00.000Z".into(),
                subject_id: "opaque-subject".into(),
                subject_version: 1,
            }],
        }
    }

    #[test]
    fn dev_identity_mapping_valid_and_limits() {
        assert!(sample_mapping().validate().is_ok());
        let mut m = sample_mapping();
        m.users[0].subject_version = 0;
        assert!(m.validate().is_err());
        let mut m = sample_mapping();
        m.users[0].user_id = "user@example.test".into();
        assert!(m.validate().is_err());
        let mut m = sample_mapping();
        m.users.clear();
        assert!(m.validate().is_err());
    }

    #[test]
    fn dev_identity_mapping_duplicates() {
        let mut m = sample_mapping();
        m.users.push(m.users[0].clone());
        assert!(m.validate().is_err());
    }

    #[test]
    fn reset_digest_and_equality() {
        let d = reset_digest("x");
        assert_eq!(d.len(), 64);
        assert!(digest_equals(&d, &d));
        assert!(!digest_equals(&d, &reset_digest("y")));
        assert!(!digest_equals("zz", &d));
    }

    #[test]
    fn reset_url_target_rules() {
        assert!(reset_url_target("postgresql://127.0.0.1:5432/tempo_dev", "dev").is_ok());
        assert!(reset_url_target("postgresql://127.0.0.1/tempo_dev_test", "dev").is_ok());
        assert!(reset_url_target("postgresql://127.0.0.1/tempo_prod", "dev").is_err());
        assert!(reset_url_target("postgresql://192.168.1.1/tempo_dev", "dev").is_err());
        assert!(reset_url_target("postgresql://127.0.0.1/tempo_dev?x=1", "dev").is_err());
    }

    #[test]
    fn reset_proof_freshness() {
        assert!(assert_reset_proof_fresh(1000, 6000).is_ok());
        assert!(assert_reset_proof_fresh(1000, 6001).is_err());
        assert!(assert_reset_proof_fresh(2000, 1000).is_err());
    }

    #[test]
    fn database_target_rules() {
        assert_eq!(tempo_environment(None).unwrap(), TempoEnvironment::Dev);
        assert!(assert_environment_database("postgresql://127.0.0.1/tempo", None).is_ok());
        assert!(assert_environment_database("postgresql://127.0.0.1/tempo_dev", Some("prod")).is_err());
        assert!(assert_environment_database("postgresql://127.0.0.1/tempo_prod", Some("prod")).is_ok());
        assert!(assert_environment_database("postgresql://127.0.0.1/tempo_staging", Some("staging")).is_ok());
        assert!(database_target("mysql://localhost/tempo").is_err());
        assert!(assert_destructive_development_database("postgresql://192.168.1.1/tempo_dev", Some("dev")).is_err());
        assert!(assert_destructive_development_database("postgresql://localhost/tempo_dev", Some("dev")).is_ok());
    }

    #[test]
    fn prisma_guard() {
        let env = [("TEMPO_ENV", "dev"), ("DATABASE_URL", "postgresql://127.0.0.1:54330/tempo_guard_test")];
        let r = assert_prisma_command_target(&["migrate", "reset", "--force"], &env).unwrap().unwrap();
        assert_eq!(r.database_name, "tempo_guard_test");
        assert!(
            assert_prisma_command_target(
                &["migrate", "reset"],
                &[("TEMPO_ENV", "prod"), ("DATABASE_URL", "postgresql://127.0.0.1/tempo_guard_test")]
            )
            .is_err()
        );
        assert!(
            assert_prisma_command_target(
                &["migrate", "reset"],
                &[("TEMPO_ENV", "dev"), ("DATABASE_URL", "postgresql://127.0.0.1/tempo_prod")]
            )
            .is_err()
        );
        assert!(assert_prisma_command_target(&["migrate", "deploy"], &[]).unwrap().is_none());
        assert!(assert_prisma_command_target(&["db", "push", "--url", "x"], &env).is_err());
        assert!(
            assert_prisma_command_target(
                &["migrate", "dev", "--name", "--help"],
                &[("TEMPO_ENV", "prod"), ("DATABASE_URL", "postgresql://127.0.0.1/tempo_guard_test")]
            )
            .is_err()
        );
    }

    #[test]
    fn tenant_template_policies() {
        assert_eq!(default_leave_types().len(), 8);
        let types = default_leave_types();
        let rtt = &types[1];
        let p = default_leave_policy(rtt);
        assert!(p.allow_negative && p.negative_limit == 1 && p.maximum_consecutive_days == Some(5));
        assert_eq!(default_leave_policy(&types[0]).extra_approval_threshold_days, Some(10));
        assert_eq!(default_leave_policy(&types[3]).minimum_notice_days, 14);
        assert_eq!(initial_balances(), vec![("CP", 25), ("RTT", 10), ("RECUP", 0)]);
        const {
            assert!(!DEFAULT_DAILY_MESSAGES_ENABLED);
        }
        assert_eq!(full_time_schedule_days().len(), 7);
        assert!(!default_daily_messages().is_empty());
    }
}

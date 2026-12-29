use crate::DomainError;
use crate::shift_time::resolve_civil_time;
use chrono::{DateTime, Datelike, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const JOB_TIME_ZONE: &str = "Europe/Paris";
pub const JOB_RUN_RETENTION_DAYS: u32 = 90;
pub const JOB_ITEM_FAILURES: &str = "item_failures";
pub const START_TOLERANCE_MS: i64 = 60_000;
pub const INTERRUPTED_MARGIN_MS: i64 = 10 * 60_000;
pub const OPERATIONS_MINIMUM_DAYS: u32 = 365;
pub const GLOBAL_AUDIT_DAYS: u32 = 365;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum JobName {
    ShiftSwapExpiry,
    DependencyAudit,
    Logrotate,
    Accrual,
    AttendanceReminders,
    Backup,
    BackupOffsite,
    Closeout,
    EmailOutbox,
    OffboardingSweep,
    Projection,
    Recharge,
    Reminders,
    RestoreTest,
    Retention,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobSchedule {
    pub unit: String,
    pub label: String,
    pub on_calendar: String,
    pub script: Option<String>,
    pub grace_minutes: u32,
    pub timeout_minutes: u32,
}

fn sched(
    unit: &str,
    label: &str,
    on_calendar: &str,
    script: Option<&str>,
    grace_minutes: u32,
    timeout_minutes: u32,
) -> JobSchedule {
    JobSchedule {
        unit: unit.to_string(),
        label: label.to_string(),
        on_calendar: on_calendar.to_string(),
        script: script.map(str::to_string),
        grace_minutes,
        timeout_minutes,
    }
}

pub fn job_schedules() -> BTreeMap<JobName, JobSchedule> {
    let mut m = BTreeMap::new();
    m.insert(
        JobName::ShiftSwapExpiry,
        sched(
            "tempo-shift-swap-expiry",
            "Expiration des échanges de planning",
            "*:0/5",
            Some("shift-swap-expiry"),
            30,
            4,
        ),
    );
    m.insert(
        JobName::DependencyAudit,
        sched("tempo-dependency-audit", "Audit des dépendances", "Mon *-*-* 07:15:00 Europe/Paris", None, 120, 10),
    );
    m.insert(JobName::Logrotate, sched("tempo-logrotate", "Rotation des journaux", "*:0/15", None, 30, 2));
    m.insert(
        JobName::Accrual,
        sched(
            "tempo-accrual",
            "Acquisition mensuelle des droits",
            "*-*-01 01:30:00 Europe/Paris",
            Some("accrual"),
            120,
            30,
        ),
    );
    m.insert(
        JobName::AttendanceReminders,
        sched("tempo-attendance-reminders", "Rappels de pointage", "*:0/5", Some("attendance-reminders"), 30, 4),
    );
    m.insert(
        JobName::Backup,
        sched(
            "tempo-backup",
            "Sauvegarde des bases toutes les six heures",
            "*-*-* 00,06,12,18:30:00 Europe/Paris",
            None,
            120,
            60,
        ),
    );
    m.insert(
        JobName::BackupOffsite,
        sched("tempo-backup-offsite", "Copie hors site des sauvegardes", "*-*-* 05:30:00 Europe/Paris", None, 120, 60),
    );
    m.insert(
        JobName::Closeout,
        sched(
            "tempo-closeout",
            "Clôture annuelle des soldes",
            "*-*-* 04:05:00 Europe/Paris",
            Some("close-year"),
            120,
            30,
        ),
    );
    m.insert(
        JobName::EmailOutbox,
        sched("tempo-email-outbox", "Envoi des courriels en attente", "*:0/5", Some("email-outbox"), 30, 25),
    );
    m.insert(
        JobName::OffboardingSweep,
        sched(
            "tempo-offboarding-sweep",
            "Balayage des départs",
            "*-*-* 03:45:00 Europe/Paris",
            Some("offboarding-sweep"),
            120,
            30,
        ),
    );
    m.insert(
        JobName::Projection,
        sched(
            "tempo-projection",
            "Projection mensuelle des soldes",
            "*-*-01 02:10:00 Europe/Paris",
            Some("projection"),
            120,
            30,
        ),
    );
    m.insert(
        JobName::Recharge,
        sched(
            "tempo-recharge",
            "Exécutions des programmes de recharge",
            "*-*-* 01:45:00 Europe/Paris",
            Some("recharge"),
            120,
            30,
        ),
    );
    m.insert(
        JobName::Reminders,
        sched("tempo-reminders", "Rappels quotidiens", "*-*-* 08:00:00 Europe/Paris", Some("reminders"), 120, 30),
    );
    m.insert(
        JobName::RestoreTest,
        sched(
            "tempo-restore-test",
            "Test hebdomadaire de restauration",
            "Sun *-*-* 04:30:00 Europe/Paris",
            None,
            120,
            30,
        ),
    );
    m.insert(
        JobName::Retention,
        sched("tempo-retention", "Purge de rétention", "*-*-* 04:30:00 Europe/Paris", Some("retention"), 120, 30),
    );
    m
}

pub fn tracked_jobs() -> Vec<JobName> {
    vec![
        JobName::Accrual,
        JobName::AttendanceReminders,
        JobName::Closeout,
        JobName::EmailOutbox,
        JobName::OffboardingSweep,
        JobName::Projection,
        JobName::Recharge,
        JobName::Reminders,
        JobName::Retention,
        JobName::ShiftSwapExpiry,
    ]
}

pub fn default_off_jobs() -> Vec<JobName> {
    vec![JobName::Recharge]
}

pub fn is_tracked_job(value: &str) -> bool {
    tracked_jobs().iter().any(|j| job_name_str(*j) == value)
}

pub fn job_name_str(job: JobName) -> &'static str {
    match job {
        JobName::ShiftSwapExpiry => "shift-swap-expiry",
        JobName::DependencyAudit => "dependency-audit",
        JobName::Logrotate => "logrotate",
        JobName::Accrual => "accrual",
        JobName::AttendanceReminders => "attendance-reminders",
        JobName::Backup => "backup",
        JobName::BackupOffsite => "backup-offsite",
        JobName::Closeout => "closeout",
        JobName::EmailOutbox => "email-outbox",
        JobName::OffboardingSweep => "offboarding-sweep",
        JobName::Projection => "projection",
        JobName::Recharge => "recharge",
        JobName::Reminders => "reminders",
        JobName::RestoreTest => "restore-test",
        JobName::Retention => "retention",
    }
}

pub fn parse_job_name(value: &str) -> Option<JobName> {
    match value {
        "shift-swap-expiry" => Some(JobName::ShiftSwapExpiry),
        "dependency-audit" => Some(JobName::DependencyAudit),
        "logrotate" => Some(JobName::Logrotate),
        "accrual" => Some(JobName::Accrual),
        "attendance-reminders" => Some(JobName::AttendanceReminders),
        "backup" => Some(JobName::Backup),
        "backup-offsite" => Some(JobName::BackupOffsite),
        "closeout" => Some(JobName::Closeout),
        "email-outbox" => Some(JobName::EmailOutbox),
        "offboarding-sweep" => Some(JobName::OffboardingSweep),
        "projection" => Some(JobName::Projection),
        "recharge" => Some(JobName::Recharge),
        "reminders" => Some(JobName::Reminders),
        "restore-test" => Some(JobName::RestoreTest),
        "retention" => Some(JobName::Retention),
        _ => None,
    }
}

pub fn schedule_for(job: JobName) -> JobSchedule {
    job_schedules().remove(&job).expect("schedule exists")
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobCadence {
    pub kind: JobCadenceKind,
    pub minutes: Option<u32>,
    pub month: Option<u32>,
    pub day: Option<u32>,
    pub iso_weekday: Option<u32>,
    pub minute_of_day: Option<i32>,
    pub additional_minutes: Vec<i32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum JobCadenceKind {
    Every,
    Calendar,
}

fn cadence_error(expr: &str) -> DomainError {
    DomainError::new("unsupported_cadence", format!("Cadence non prise en charge : {expr}"))
}

pub fn parse_on_calendar(expression: &str) -> Result<JobCadence, DomainError> {
    if let Some(rest) = expression.strip_prefix("*:0/") {
        if rest.len() <= 2
            && rest.bytes().all(|b| b.is_ascii_digit())
            && let Ok(minutes) = rest.parse::<u32>()
            && minutes >= 1
            && 60 % minutes == 0
        {
            return Ok(JobCadence {
                kind: JobCadenceKind::Every,
                minutes: Some(minutes),
                month: None,
                day: None,
                iso_weekday: None,
                minute_of_day: None,
                additional_minutes: Vec::new(),
            });
        }
        return Err(cadence_error(expression));
    }
    // [Weekday ]*-MM-DD HH(:MM)*:MM:00 Europe/Paris
    let parts: Vec<&str> = expression.split(' ').collect();
    let (weekday, month_day, hour_minute) = match parts.as_slice() {
        [md, hm, tz] if *tz == "Europe/Paris" => (None, *md, *hm),
        [wd, md, hm, tz] if *tz == "Europe/Paris" => (Some(*wd), *md, *hm),
        _ => return Err(cadence_error(expression)),
    };
    let iso_weekday = match weekday {
        Some("Mon") => Some(1),
        Some("Tue") => Some(2),
        Some("Wed") => Some(3),
        Some("Thu") => Some(4),
        Some("Fri") => Some(5),
        Some("Sat") => Some(6),
        Some("Sun") => Some(7),
        Some(_) => return Err(cadence_error(expression)),
        None => None,
    };
    let md_parts: Vec<&str> = month_day.split('-').collect();
    if md_parts.len() != 3 || md_parts[0] != "*" {
        return Err(cadence_error(expression));
    }
    let parse_field = |f: &str| -> Option<Option<u32>> {
        if f == "*" {
            Some(None)
        } else if f.len() == 2 && f.bytes().all(|b| b.is_ascii_digit()) {
            f.parse::<u32>().ok().map(Some)
        } else {
            None
        }
    };
    let month = parse_field(md_parts[1]).ok_or_else(|| cadence_error(expression))?;
    let day = parse_field(md_parts[2]).ok_or_else(|| cadence_error(expression))?;
    let hm_parts: Vec<&str> = hour_minute.split(':').collect();
    if hm_parts.len() != 3 || hm_parts[2] != "00" {
        return Err(cadence_error(expression));
    }
    let hours: Vec<u32> = hm_parts[0]
        .split(',')
        .map(|h| if h.len() == 2 && h.bytes().all(|b| b.is_ascii_digit()) { h.parse::<u32>().ok() } else { None })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| cadence_error(expression))?;
    let minute = if hm_parts[1].len() == 2 && hm_parts[1].bytes().all(|b| b.is_ascii_digit()) {
        hm_parts[1].parse::<u32>().map_err(|_| cadence_error(expression))?
    } else {
        return Err(cadence_error(expression));
    };
    let mut hours = hours;
    hours.sort_unstable();
    hours.dedup();
    if month.is_some_and(|m| !(1..=12).contains(&m))
        || day.is_some_and(|d| !(1..=28).contains(&d))
        || hours.iter().any(|h| *h > 23)
        || minute > 59
    {
        return Err(cadence_error(expression));
    }
    let first = hours[0] as i32 * 60 + minute as i32;
    Ok(JobCadence {
        kind: JobCadenceKind::Calendar,
        minutes: None,
        month,
        day,
        iso_weekday,
        minute_of_day: Some(first),
        additional_minutes: hours[1..].iter().map(|h| *h as i32 * 60 + minute as i32).collect(),
    })
}

pub fn today_iso_in_paris(at_ms: i64) -> Result<NaiveDate, DomainError> {
    let tz: chrono_tz::Tz = JOB_TIME_ZONE
        .parse()
        .map_err(|_| DomainError::new("invalid_shift_timezone", "Fuseau Europe/Paris invalide."))?;
    let dt = DateTime::<Utc>::from_timestamp_millis(at_ms)
        .ok_or_else(|| DomainError::new("invalid_date", "Instant invalide."))?
        .with_timezone(&tz);
    Ok(dt.date_naive())
}

pub fn previous_occurrence(cadence: &JobCadence, at_ms: i64) -> Result<i64, DomainError> {
    if cadence.kind == JobCadenceKind::Every {
        let step = (cadence.minutes.unwrap_or(0) as i64) * 60_000;
        return Ok(at_ms.div_euclid(step) * step);
    }
    let mut date = today_iso_in_paris(at_ms)?;
    for _ in 0..=400 {
        if cadence.month.is_some_and(|m| date.month() != m)
            || cadence.day.is_some_and(|d| date.day() != d)
            || cadence.iso_weekday.is_some_and(|w| date.weekday().number_from_monday() != w)
        {
            date = date
                .pred_opt()
                .ok_or_else(|| DomainError::new("no_occurrence", "Aucune occurrence dans les 400 derniers jours."))?;
            continue;
        }
        let mut minutes: Vec<i32> = Vec::with_capacity(1 + cadence.additional_minutes.len());
        if let Some(m) = cadence.minute_of_day {
            minutes.push(m);
        }
        minutes.extend(cadence.additional_minutes.iter().copied());
        minutes.sort_unstable_by(|a, b| b.cmp(a));
        for minute in minutes {
            let resolved = resolve_civil_time(date, minute, JOB_TIME_ZONE)?;
            if matches!(resolved.adjustment, Some(crate::shift_time::CivilTimeAdjustment::AfterGap)) {
                continue;
            }
            if resolved.instant <= at_ms {
                return Ok(resolved.instant);
            }
        }
        date = date
            .pred_opt()
            .ok_or_else(|| DomainError::new("no_occurrence", "Aucune occurrence dans les 400 derniers jours."))?;
    }
    Err(DomainError::new("no_occurrence", "Aucune occurrence dans les 400 derniers jours."))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum JobRunState {
    Running,
    Succeeded,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRunLatest {
    pub status: JobRunState,
    pub started_at: i64,
    pub error_code: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct JobRunSnapshot {
    pub latest: Option<JobRunLatest>,
    pub failing_since: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum JobAlert {
    #[serde(rename = "failed")]
    Failed { job: JobName, since: i64, last_attempt_at: i64, error_code: Option<String> },
    #[serde(rename = "interrupted")]
    Interrupted { job: JobName, since: i64 },
    #[serde(rename = "late")]
    Late { job: JobName, expected_at: i64, last_started_at: Option<i64> },
}

pub struct JobHealthInput<'a> {
    pub now: i64,
    pub monitoring_since: Option<i64>,
    pub runs: &'a BTreeMap<JobName, JobRunSnapshot>,
    pub disabled_jobs: &'a [JobName],
}

pub fn assess_job_health(input: &JobHealthInput) -> Result<Vec<JobAlert>, DomainError> {
    let Some(monitoring_since) = input.monitoring_since else {
        return Ok(Vec::new());
    };
    let mut problems = Vec::new();
    let mut lateness = Vec::new();
    for job in tracked_jobs() {
        let schedule = schedule_for(job);
        let snapshot = input.runs.get(&job);
        let latest = snapshot.and_then(|s| s.latest.as_ref());
        if latest.is_some_and(|l| l.status == JobRunState::Failed) {
            let l = latest.unwrap();
            problems.push(JobAlert::Failed {
                job,
                since: snapshot.and_then(|s| s.failing_since).unwrap_or(l.started_at),
                last_attempt_at: l.started_at,
                error_code: l.error_code.clone(),
            });
            continue;
        }
        if latest.is_some_and(|l| l.status == JobRunState::Running) {
            let l = latest.unwrap();
            if input.now - l.started_at > schedule.timeout_minutes as i64 * 60_000 + INTERRUPTED_MARGIN_MS {
                problems.push(JobAlert::Interrupted { job, since: l.started_at });
            }
            continue;
        }
        if input.disabled_jobs.contains(&job) {
            continue;
        }
        let expected_at = previous_occurrence(
            &parse_on_calendar(&schedule.on_calendar)?,
            input.now - schedule.grace_minutes as i64 * 60_000,
        )?;
        if expected_at < monitoring_since {
            continue;
        }
        if latest.is_some_and(|l| l.started_at >= expected_at - START_TOLERANCE_MS) {
            continue;
        }
        lateness.push(JobAlert::Late { job, expected_at, last_started_at: latest.map(|l| l.started_at) });
    }
    problems.extend(lateness);
    Ok(problems)
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobAlertText {
    pub job: JobName,
    pub severity: JobAlertSeverity,
    pub title: String,
    pub detail: String,
    pub action: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum JobAlertSeverity {
    Danger,
    Warning,
}

pub fn describe_job_alert<F: Fn(i64) -> String>(alert: &JobAlert, format_instant: F) -> JobAlertText {
    let job = match alert {
        JobAlert::Failed { job, .. } | JobAlert::Interrupted { job, .. } | JobAlert::Late { job, .. } => *job,
    };
    let schedule = schedule_for(job);
    let task = format!("Tâche « {} »", schedule.label);
    let service = format!("{}.service", schedule.unit);
    let restart = format!(
        "Consultez ~/apps/tempo/shared/log/{}.log et l’état de l’unité (systemctl --user status {}), corrigez la cause, puis relancez-la (systemctl --user start {}).",
        schedule.unit, service, service
    );
    match alert {
        JobAlert::Failed { since, last_attempt_at, error_code, .. } => JobAlertText {
            job,
            severity: JobAlertSeverity::Danger,
            title: format!("{task} : en échec"),
            detail: format!(
                "En échec depuis le {} ; dernière tentative le {}{}",
                format_instant(*since),
                format_instant(*last_attempt_at),
                error_code.as_deref().map(|c| format!(" (code {c})")).unwrap_or_default()
            ),
            action: restart,
        },
        JobAlert::Interrupted { since, .. } => JobAlertText {
            job,
            severity: JobAlertSeverity::Danger,
            title: format!("{task} : interrompue"),
            detail: format!(
                "Démarrée le {}, elle ne s’est jamais terminée : le processus a probablement été arrêté.",
                format_instant(*since)
            ),
            action: restart,
        },
        JobAlert::Late { expected_at, last_started_at, .. } => JobAlertText {
            job,
            severity: JobAlertSeverity::Warning,
            title: format!("{task} : pas exécutée à l’heure prévue"),
            detail: format!(
                "Prévue le {}, elle n’a pas tourné {}.",
                format_instant(*expected_at),
                match last_started_at {
                    Some(t) => format!("depuis le {}", format_instant(*t)),
                    None => "depuis le début du suivi".to_string(),
                }
            ),
            action: format!(
                "Vérifiez que son minuteur est actif (systemctl --user list-timers 'tempo-*') et que le serveur n’a pas été arrêté, puis lancez-la à la main si besoin (systemctl --user start {}).",
                service
            ),
        },
    }
}

pub fn parse_disabled_jobs(value: Option<&str>) -> Result<Vec<JobName>, DomainError> {
    let Some(value) = value.filter(|v| !v.trim().is_empty()) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for name in value.split(',') {
        let job = parse_job_name(name.trim())
            .filter(|j| is_tracked_job(job_name_str(*j)))
            .ok_or_else(|| DomainError::new("invalid_disabled_jobs", "TEMPO_DISABLED_JOBS invalide."))?;
        if !out.contains(&job) {
            out.push(job);
        }
    }
    Ok(out)
}

pub fn sanitize_job_summary(summary: &BTreeMap<String, serde_json::Value>) -> BTreeMap<String, f64> {
    let mut clean = BTreeMap::new();
    for (key, value) in summary {
        if clean.len() >= 20 {
            break;
        }
        let key_ok = !key.is_empty()
            && key.len() <= 40
            && key.bytes().next().is_some_and(|b| b.is_ascii_alphabetic())
            && key.bytes().all(|b| b.is_ascii_alphanumeric());
        if key_ok && let Some(n) = value.as_f64().filter(|v| v.is_finite()) {
            clean.insert(key.clone(), n);
        }
    }
    clean
}

fn code_part_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 60
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-')
}

pub fn job_error_code(name: Option<&str>, code: Option<&str>) -> String {
    let name = name.filter(|n| code_part_ok(n)).unwrap_or("Error");
    match code {
        Some(c) if code_part_ok(c) => format!("{name}:{c}"),
        _ => name.to_string(),
    }
}

pub fn scheduled_job(value: &str) -> Result<JobName, DomainError> {
    parse_job_name(value).ok_or_else(|| DomainError::new("unknown_job", "Tâche planifiée inconnue."))
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimerState {
    pub job: JobName,
    pub available: bool,
    pub enabled: bool,
    pub active: bool,
    pub state: String,
}

impl TimerState {
    pub fn status_label(&self) -> &'static str {
        match (self.available, self.enabled, self.active) {
            (false, _, _) => "Indisponible",
            (true, true, true) if self.state == "enabled-runtime" => "Planification active jusqu’au redémarrage",
            (true, true, true) => "Planification active",
            (true, false, false) => "Planification désactivée",
            _ => "État partiel — à vérifier",
        }
    }
}

pub fn parse_timer_states(output: &str) -> Vec<TimerState> {
    let rows: Vec<BTreeMap<String, String>> = output
        .trim()
        .split("\n\n")
        .filter(|block| !block.trim().is_empty())
        .map(|block| {
            block
                .lines()
                .filter_map(|line| {
                    let idx = line.find('=')?;
                    Some((line[..idx].to_string(), line[idx + 1..].to_string()))
                })
                .collect()
        })
        .collect();
    job_schedules()
        .into_iter()
        .map(|(job, schedule)| {
            let row =
                rows.iter().find(|r| r.get("Id").map(|v| v == &format!("{}.timer", schedule.unit)).unwrap_or(false));
            let unit_file_state = row.and_then(|r| r.get("UnitFileState").cloned());
            let enabled = matches!(unit_file_state.as_deref(), Some("enabled") | Some("enabled-runtime"));
            TimerState {
                job,
                enabled,
                active: row.and_then(|r| r.get("ActiveState").cloned()).as_deref() == Some("active"),
                state: unit_file_state.clone().unwrap_or_else(|| "unknown".to_string()),
                available: row.and_then(|r| r.get("LoadState").cloned()).as_deref() == Some("loaded")
                    && matches!(
                        unit_file_state.as_deref(),
                        Some("disabled") | Some("enabled") | Some("enabled-runtime")
                    ),
            }
        })
        .collect()
}

pub fn timer_command(job: &str, enabled: bool) -> Result<Vec<String>, DomainError> {
    let job = scheduled_job(job)?;
    Ok(vec![
        "--user".to_string(),
        if enabled { "enable" } else { "disable" }.to_string(),
        "--now".to_string(),
        format!("{}.timer", schedule_for(job).unit),
    ])
}

pub fn task_effect(job: JobName) -> &'static str {
    match job {
        JobName::ShiftSwapExpiry => {
            "Ferme les propositions d’échange devenues invalides ou dont le premier service a commencé, sans réaffecter les services."
        }
        JobName::Backup => {
            "Copie les trois bases et les fichiers sur ce VPS. Conservation de 30 jours ; ne protège pas contre la perte du VPS."
        }
        JobName::RestoreTest => {
            "Restaure une sauvegarde dans une base temporaire et vérifie les fichiers, sans remplacer les données servies."
        }
        JobName::BackupOffsite => {
            "Copie chiffrée vers une destination privée préalablement configurée. Non disponible dans le périmètre VPS seul."
        }
        JobName::DependencyAudit => "Vérifie les vulnérabilités des dépendances, sans mise à jour automatique.",
        JobName::Logrotate => {
            "Compresse et retire les anciens journaux techniques selon leur taille et leur conservation."
        }
        JobName::Accrual => "Crédite les droits mensuels selon les règles configurées.",
        JobName::Closeout => {
            "Vérifie chaque organisation dans son fuseau horaire. Le premier jour de son nouvel exercice, clôt le précédent et applique ses règles de report."
        }
        JobName::OffboardingSweep => "Applique les traitements prévus pour les comptes désactivés.",
        JobName::Projection => "Calcule les alertes de solde prévisionnel.",
        JobName::Recharge => {
            "Exécute les occurrences échues des programmes de recharge actifs, avec rattrapage idempotent et suspension si un droit ou le type de congé a changé."
        }
        JobName::Reminders => "Crée les rappels quotidiens.",
        JobName::AttendanceReminders => "Crée les rappels de pointage.",
        JobName::EmailOutbox => "Envoie les courriels en attente si un fournisseur SMTP est configuré.",
        JobName::Retention => "Supprime les données au-delà des durées de conservation définies dans l’administration.",
    }
}

pub fn task_cadence(job: JobName) -> &'static str {
    match job {
        JobName::ShiftSwapExpiry => "Toutes les 5 minutes",
        JobName::Backup => "Tous les jours à 00h30, 06h30, 12h30 et 18h30",
        JobName::RestoreTest => "Dimanche à 04h30",
        JobName::BackupOffsite => "Tous les jours à 05h30",
        JobName::DependencyAudit => "Lundi à 07h15",
        JobName::Logrotate => "Toutes les 15 minutes",
        JobName::Accrual => "Le 1er du mois à 01h30",
        JobName::Closeout => "Tous les jours à 04h05",
        JobName::OffboardingSweep => "Tous les jours à 03h45",
        JobName::Projection => "Le 1er du mois à 02h10",
        JobName::Recharge => "Tous les jours à 01h45",
        JobName::Reminders => "Tous les jours à 08h00",
        JobName::AttendanceReminders => "Toutes les 5 minutes",
        JobName::EmailOutbox => "Toutes les 5 minutes",
        JobName::Retention => "Tous les jours à 04h30",
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetentionConfig {
    pub notifications_days: i64,
    pub audit_days: i64,
    pub archived_requests_days: i64,
    pub messages_days: i64,
    pub account_requests_days: i64,
    pub operations_days: i64,
}

impl Default for RetentionConfig {
    fn default() -> Self {
        RetentionConfig {
            notifications_days: 365,
            audit_days: 1825,
            archived_requests_days: 730,
            messages_days: 365,
            account_requests_days: 365,
            operations_days: 1825,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetentionCutoffs {
    pub notifications_before: i64,
    pub audit_before: i64,
    pub archived_requests_before: i64,
    pub messages_before: i64,
    pub account_requests_before: i64,
    pub operations_before: i64,
}

pub fn compute_cutoffs(config: &RetentionConfig, now: i64) -> RetentionCutoffs {
    let days_to_ms = |d: i64| d * 86_400_000;
    RetentionCutoffs {
        notifications_before: now - days_to_ms(config.notifications_days),
        audit_before: now - days_to_ms(config.audit_days),
        archived_requests_before: now - days_to_ms(config.archived_requests_days),
        messages_before: now - days_to_ms(config.messages_days),
        account_requests_before: now - days_to_ms(config.account_requests_days),
        operations_before: now - days_to_ms(config.operations_days),
    }
}

pub fn retention_category_label(category: &str) -> Option<&'static str> {
    Some(match category {
        "notifications" => "Notifications",
        "auditEvents" => "Événements d’audit",
        "requests" => "Demandes archivées",
        "messages" => "Messages",
        "sessions" => "Sessions expirées",
        "accountRequests" => "Demandes de compte",
        "attendancePunches" => "Pointages",
        "attendanceApprovals" => "Journées de pointage validées",
        "attendanceCorrections" => "Corrections de pointage",
        "shiftSwaps" => "Échanges de service",
        "teamShifts" => "Services planifiés",
        "planningDrafts" => "Plannings",
        "shiftHandovers" => "Relèves",
        _ => return None,
    })
}

pub fn is_request_purgeable(status: &str, updated_at: i64, cutoff: i64) -> bool {
    matches!(status, "DRAFT" | "CANCELLED" | "REJECTED") && updated_at < cutoff
}

fn fmt_fr(n: i64) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(' ');
        }
        out.push(c);
    }
    out
}

pub fn validate_retention_config(config: &RetentionConfig) -> Vec<String> {
    let checks: [(&str, i64, i64, i64); 6] = [
        ("Notifications", config.notifications_days, 1, 3650),
        ("Journal d’audit", config.audit_days, 30, 36500),
        ("Demandes archivées", config.archived_requests_days, 30, 36500),
        ("Messages internes", config.messages_days, 1, 3650),
        ("Demandes de compte décidées", config.account_requests_days, 30, 3650),
        ("Pointages, planning, échanges et relèves", config.operations_days, OPERATIONS_MINIMUM_DAYS as i64, 36500),
    ];
    let mut errors = Vec::new();
    for (label, v, min, max) in checks {
        if !(min..=max).contains(&v) {
            let reason = if label.starts_with("Pointages") && v < min {
                " : l’article D3171-16 du Code du travail impose de garder un an les décomptes de durée du travail"
            } else {
                ""
            };
            errors.push(format!(
                "{label} : saisissez un nombre entier de jours entre {} et {} (saisi : {v}){reason}.",
                fmt_fr(min),
                fmt_fr(max)
            ));
        }
    }
    errors
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDateTime;

    fn ms(iso: &str) -> i64 {
        NaiveDateTime::parse_from_str(iso, "%Y-%m-%dT%H:%M:%S%.fZ").unwrap().and_utc().timestamp_millis()
    }

    fn ok(started_at: &str) -> JobRunSnapshot {
        JobRunSnapshot {
            latest: Some(JobRunLatest { status: JobRunState::Succeeded, started_at: ms(started_at), error_code: None }),
            failing_since: None,
        }
    }

    fn healthy() -> BTreeMap<JobName, JobRunSnapshot> {
        let mut m = BTreeMap::new();
        m.insert(JobName::Accrual, ok("2026-09-30T23:30:10Z"));
        m.insert(JobName::AttendanceReminders, ok("2026-10-05T08:00:20Z"));
        m.insert(JobName::ShiftSwapExpiry, ok("2026-10-05T08:00:20Z"));
        m.insert(JobName::Closeout, ok("2026-10-05T02:05:05Z"));
        m.insert(JobName::EmailOutbox, ok("2026-10-05T08:00:10Z"));
        m.insert(JobName::OffboardingSweep, ok("2026-10-05T01:50:00Z"));
        m.insert(JobName::Projection, ok("2026-10-01T00:10:00Z"));
        m.insert(JobName::Recharge, ok("2026-10-04T23:50:00Z"));
        m.insert(JobName::Reminders, ok("2026-10-05T06:03:00Z"));
        m.insert(JobName::Retention, ok("2026-10-05T02:30:00Z"));
        m
    }

    #[test]
    fn parse_every_and_calendar() {
        assert_eq!(parse_on_calendar("*:0/5").unwrap().minutes, Some(5));
        assert_eq!(parse_on_calendar("*:0/15").unwrap().minutes, Some(15));
        let c = parse_on_calendar("Sun *-*-* 04:30:00 Europe/Paris").unwrap();
        assert_eq!((c.iso_weekday, c.minute_of_day), (Some(7), Some(270)));
        let c = parse_on_calendar("*-*-* 00,06,12,18:30:00 Europe/Paris").unwrap();
        assert_eq!(c.minute_of_day, Some(30));
        assert_eq!(c.additional_minutes, vec![390, 750, 1110]);
        for bad in [
            "daily",
            "*:0/7",
            "*:0/0",
            "*:0/61",
            "*-*-31 01:00:00 Europe/Paris",
            "*-*-* 03:30:00",
            "*-*-* 03:30:00 UTC",
            "*-*-* 00,24:30:00 Europe/Paris",
            "*-*-* 03:30:60 Europe/Paris",
            "*-*-00 03:30:00 Europe/Paris",
            "*-*-* 24:30:00 Europe/Paris",
        ] {
            assert!(parse_on_calendar(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn closeout_checks_daily_in_paris_but_only_closes_at_the_local_boundary() {
        let job = JobName::Closeout;
        let schedule = schedule_for(job);
        assert_eq!(task_cadence(job), "Tous les jours à 04h05");
        assert_eq!(schedule.script.as_deref(), Some("close-year"));
        assert!(!default_off_jobs().contains(&job));
        let cadence = parse_on_calendar(&schedule.on_calendar).unwrap();
        let april = crate::period::Period { start_month: 4, start_day: 1 };
        let january = crate::period::Period::default();
        for (timestamp, civil_due, april_due, new_york_due) in [
            ("2027-01-01T03:05:00Z", Some(2026), None, None),
            ("2027-03-27T03:05:00Z", None, None, None),
            ("2027-03-28T02:05:00Z", None, None, None),
            ("2027-03-31T02:05:00Z", None, None, None),
            ("2027-04-01T02:05:00Z", None, Some(2026), None),
            ("2027-04-02T02:05:00Z", None, None, Some(2026)),
            ("2027-04-03T02:05:00Z", None, None, None),
            ("2027-10-31T03:05:00Z", None, None, None),
        ] {
            let at = ms(timestamp);
            assert_eq!(previous_occurrence(&cadence, at).unwrap(), at);
            assert!(previous_occurrence(&cadence, at - 1).unwrap() < at);
            let instant = DateTime::from_timestamp_millis(at).unwrap();
            let paris = instant.with_timezone(&chrono_tz::Europe::Paris).date_naive();
            let new_york = instant.with_timezone(&chrono_tz::America::New_York).date_naive();
            assert_eq!(january.closeout_year_due(paris), civil_due);
            assert_eq!(april.closeout_year_due(paris), april_due);
            assert_eq!(april.closeout_year_due(new_york), new_york_due);
        }
    }

    #[test]
    fn previous_occurrence_every_and_daily() {
        let c = parse_on_calendar("*:0/5").unwrap();
        assert_eq!(previous_occurrence(&c, ms("2026-10-05T08:04:59Z")).unwrap(), ms("2026-10-05T08:00:00Z"));
        assert_eq!(previous_occurrence(&c, ms("2026-10-05T08:05:00Z")).unwrap(), ms("2026-10-05T08:05:00Z"));
        let daily = parse_on_calendar("*-*-* 08:00:00 Europe/Paris").unwrap();
        assert_eq!(previous_occurrence(&daily, ms("2026-10-05T06:30:00Z")).unwrap(), ms("2026-10-05T06:00:00Z"));
        assert_eq!(previous_occurrence(&daily, ms("2026-10-05T05:59:00Z")).unwrap(), ms("2026-10-04T06:00:00Z"));
        assert_eq!(previous_occurrence(&daily, ms("2026-12-05T07:30:00Z")).unwrap(), ms("2026-12-05T07:00:00Z"));
    }

    #[test]
    fn previous_occurrence_weekly_monthly_and_backup() {
        assert_eq!(
            previous_occurrence(
                &parse_on_calendar("Sun *-*-* 04:30:00 Europe/Paris").unwrap(),
                ms("2026-10-07T12:00:00Z")
            )
            .unwrap(),
            ms("2026-10-04T02:30:00Z")
        );
        assert_eq!(
            previous_occurrence(
                &parse_on_calendar("*-*-01 01:30:00 Europe/Paris").unwrap(),
                ms("2026-10-05T08:30:00Z")
            )
            .unwrap(),
            ms("2026-09-30T23:30:00Z")
        );
        assert_eq!(
            previous_occurrence(&parse_on_calendar("*-*-* 04:05:00 Europe/Paris").unwrap(), ms("2027-01-01T03:05:00Z"))
                .unwrap(),
            ms("2027-01-01T03:05:00Z")
        );
        let backups = parse_on_calendar("*-*-* 00,06,12,18:30:00 Europe/Paris").unwrap();
        assert_eq!(previous_occurrence(&backups, ms("2026-10-05T10:45:00Z")).unwrap(), ms("2026-10-05T10:30:00Z"));
        assert_eq!(previous_occurrence(&backups, ms("2026-10-04T22:29:00Z")).unwrap(), ms("2026-10-04T16:30:00Z"));
        assert_eq!(previous_occurrence(&backups, ms("2026-12-05T05:30:00Z")).unwrap(), ms("2026-12-05T05:30:00Z"));
    }

    #[test]
    fn previous_occurrence_dst() {
        let sweep = parse_on_calendar("*-*-* 03:45:00 Europe/Paris").unwrap();
        assert_eq!(previous_occurrence(&sweep, ms("2027-03-28T02:00:00Z")).unwrap(), ms("2027-03-28T01:45:00Z"));
        assert_eq!(previous_occurrence(&sweep, ms("2026-10-25T03:00:00Z")).unwrap(), ms("2026-10-25T02:45:00Z"));
        let skipped = parse_on_calendar("*-*-* 02:45:00 Europe/Paris").unwrap();
        assert_eq!(previous_occurrence(&skipped, ms("2027-03-28T02:00:00Z")).unwrap(), ms("2027-03-27T01:45:00Z"));
        assert_eq!(previous_occurrence(&skipped, ms("2026-10-25T03:00:00Z")).unwrap(), ms("2026-10-25T00:45:00Z"));
    }

    #[test]
    fn schedule_table() {
        let schedules = job_schedules();
        assert_eq!(schedules.len(), 15);
        assert_eq!(tracked_jobs().len(), 10);
        for (job, schedule) in &schedules {
            assert_eq!(schedule.unit, format!("tempo-{}", job_name_str(*job)));
            assert!(parse_on_calendar(&schedule.on_calendar).is_ok());
        }
        assert_eq!(default_off_jobs(), vec![JobName::Recharge]);
        assert!(is_tracked_job("accrual") && !is_tracked_job("backup"));
    }

    #[test]
    fn health_empty_and_healthy() {
        let none = BTreeMap::new();
        assert!(
            assess_job_health(&JobHealthInput {
                now: ms("2026-10-05T08:30:00Z"),
                monitoring_since: None,
                runs: &none,
                disabled_jobs: &[]
            })
            .unwrap()
            .is_empty()
        );
        let runs = healthy();
        assert!(
            assess_job_health(&JobHealthInput {
                now: ms("2026-10-05T08:30:00Z"),
                monitoring_since: Some(ms("2025-12-01T00:00:00Z")),
                runs: &runs,
                disabled_jobs: &[]
            })
            .unwrap()
            .is_empty()
        );
    }

    #[test]
    fn health_failed_late_interrupted() {
        let mut runs = healthy();
        runs.insert(
            JobName::Accrual,
            JobRunSnapshot {
                latest: Some(JobRunLatest {
                    status: JobRunState::Failed,
                    started_at: ms("2026-10-01T00:00:00Z"),
                    error_code: Some("item_failures".into()),
                }),
                failing_since: Some(ms("2026-09-30T23:30:00Z")),
            },
        );
        let alerts = assess_job_health(&JobHealthInput {
            now: ms("2026-10-05T08:30:00Z"),
            monitoring_since: Some(ms("2025-12-01T00:00:00Z")),
            runs: &runs,
            disabled_jobs: &[],
        })
        .unwrap();
        assert_eq!(alerts.len(), 1);
        assert!(
            matches!(&alerts[0], JobAlert::Failed { job: JobName::Accrual, error_code: Some(c), .. } if c == "item_failures")
        );
        let text = describe_job_alert(&alerts[0], |t| format!("{t}"));
        assert!(text.title.contains("Acquisition mensuelle des droits"));
        assert!(text.action.contains("tempo-accrual.service"));

        let mut runs = healthy();
        runs.insert(JobName::Reminders, ok("2026-10-04T06:02:00Z"));
        let alerts = assess_job_health(&JobHealthInput {
            now: ms("2026-10-05T08:30:00Z"),
            monitoring_since: Some(ms("2025-12-01T00:00:00Z")),
            runs: &runs,
            disabled_jobs: &[],
        })
        .unwrap();
        assert_eq!(
            alerts,
            vec![JobAlert::Late {
                job: JobName::Reminders,
                expected_at: ms("2026-10-05T06:00:00Z"),
                last_started_at: Some(ms("2026-10-04T06:02:00Z"))
            }]
        );

        let mut runs = healthy();
        runs.insert(
            JobName::Accrual,
            JobRunSnapshot {
                latest: Some(JobRunLatest {
                    status: JobRunState::Running,
                    started_at: ms("2026-10-05T07:45:00Z"),
                    error_code: None,
                }),
                failing_since: None,
            },
        );
        assert!(matches!(
            assess_job_health(&JobHealthInput {
                now: ms("2026-10-05T08:30:00Z"),
                monitoring_since: Some(ms("2025-12-01T00:00:00Z")),
                runs: &runs,
                disabled_jobs: &[]
            })
            .unwrap()
            .as_slice(),
            [JobAlert::Interrupted { job: JobName::Accrual, .. }]
        ));
    }

    #[test]
    fn health_disabled_masks_late_not_failed() {
        let disabled = parse_disabled_jobs(Some("accrual,retention")).unwrap();
        let none = BTreeMap::new();
        let alerts = assess_job_health(&JobHealthInput {
            now: ms("2026-10-05T12:00:00Z"),
            monitoring_since: Some(ms("2020-01-01T00:00:00Z")),
            runs: &none,
            disabled_jobs: &disabled,
        })
        .unwrap();
        assert!(!alerts.iter().any(|a| matches!(a, JobAlert::Late { job: JobName::Accrual, .. })));
        let mut runs = BTreeMap::new();
        runs.insert(
            JobName::Accrual,
            JobRunSnapshot {
                latest: Some(JobRunLatest {
                    status: JobRunState::Failed,
                    started_at: ms("2026-10-05T12:00:00Z"),
                    error_code: Some("failure".into()),
                }),
                failing_since: None,
            },
        );
        let alerts = assess_job_health(&JobHealthInput {
            now: ms("2026-10-05T12:00:00Z"),
            monitoring_since: Some(ms("2020-01-01T00:00:00Z")),
            runs: &runs,
            disabled_jobs: &disabled,
        })
        .unwrap();
        assert!(alerts.iter().any(|a| matches!(a, JobAlert::Failed { job: JobName::Accrual, .. })));
        assert!(parse_disabled_jobs(Some("acruall")).is_err());
        assert!(parse_disabled_jobs(None).unwrap().is_empty());
    }

    #[test]
    fn summary_and_error_code() {
        let mut input = BTreeMap::new();
        input.insert("sent".to_string(), serde_json::json!(3));
        input.insert("email".to_string(), serde_json::json!("lea@example.test"));
        input.insert("ratio".to_string(), serde_json::json!(1.5));
        let clean = sanitize_job_summary(&input);
        assert_eq!(clean.get("sent"), Some(&3.0));
        assert!(!clean.contains_key("email"));
        assert_eq!(job_error_code(None, None), "Error");
        assert_eq!(
            job_error_code(Some("PrismaClientKnownRequestError"), Some("P2002")),
            "PrismaClientKnownRequestError:P2002"
        );
        assert_eq!(job_error_code(Some("Nom avec espaces"), Some("lea@example.test")), "Error");
    }

    #[test]
    fn scheduled_tasks() {
        assert_eq!(scheduled_job("backup").unwrap(), JobName::Backup);
        assert!(scheduled_job("__proto__").is_err());
        assert_eq!(timer_command("backup", true).unwrap(), vec!["--user", "enable", "--now", "tempo-backup.timer"]);
        assert!(timer_command("tempo.service", true).is_err());
        let states =
            parse_timer_states("Id=tempo-backup.timer\nLoadState=masked\nUnitFileState=masked\nActiveState=inactive");
        assert_eq!(states.len(), 15);
        assert!(states.iter().all(|s| !s.available));
        assert!(task_effect(JobName::Retention).contains("durées de conservation"));
        assert_eq!(task_cadence(JobName::Backup), "Tous les jours à 00h30, 06h30, 12h30 et 18h30");
    }

    #[test]
    fn retention_cutoffs_and_purge() {
        let now = ms("2026-08-16T12:00:00Z");
        let c = compute_cutoffs(&RetentionConfig::default(), now);
        assert_eq!(c.notifications_before, ms("2025-08-16T12:00:00Z"));
        assert_eq!(c.audit_before, ms("2021-08-17T12:00:00Z"));
        assert_eq!(c.archived_requests_before, ms("2024-08-16T12:00:00Z"));
        let custom = compute_cutoffs(&RetentionConfig { notifications_days: 0, ..Default::default() }, now);
        assert_eq!(custom.notifications_before, now);
        assert!(is_request_purgeable("REJECTED", ms("2024-12-31T00:00:00Z"), ms("2025-01-01T00:00:00Z")));
        assert!(!is_request_purgeable("APPROVED", ms("2020-01-01T00:00:00Z"), ms("2025-01-01T00:00:00Z")));
        assert!(!is_request_purgeable("DRAFT", ms("2025-06-01T00:00:00Z"), ms("2025-01-01T00:00:00Z")));
    }

    #[test]
    fn retention_validation() {
        assert!(validate_retention_config(&RetentionConfig::default()).is_empty());
        assert_eq!(
            validate_retention_config(&RetentionConfig { notifications_days: -1, ..Default::default() }).len(),
            1
        );
        assert_eq!(validate_retention_config(&RetentionConfig { audit_days: 99999, ..Default::default() }).len(), 1);
        let all_bad = validate_retention_config(&RetentionConfig {
            notifications_days: -1,
            audit_days: -1,
            archived_requests_days: -1,
            messages_days: -1,
            account_requests_days: -1,
            operations_days: -1,
        });
        assert_eq!(all_bad.len(), 6);
        assert!(validate_retention_config(&RetentionConfig { operations_days: 365, ..Default::default() }).is_empty());
        assert!(
            validate_retention_config(&RetentionConfig { operations_days: 364, ..Default::default() })[0]
                .contains("D3171-16")
        );
    }
}

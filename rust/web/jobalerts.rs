use super::*;
use crate::jobs::{self, JobName};
use chrono::Utc;
use sqlx::Row;
use std::collections::BTreeMap;
use std::env;
use std::time::Duration;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobHealthBanner {
    pub alerts: Vec<jobs::JobAlertText>,
    pub unavailable: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobFailureAlertResult {
    pub created: i64,
    pub fallback: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTasksView {
    pub available: bool,
    pub tasks: Vec<jobs::TimerState>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ScheduledTaskInput {
    pub job: String,
    pub enabled: bool,
    pub expected_enabled: bool,
    pub expected_active: bool,
    pub confirmed: bool,
}

pub fn systemd_task_control_available() -> bool {
    cfg!(target_os = "linux")
        && env::var("TEMPO_ENV").is_ok_and(|v| v == "prod")
        && env::var("TEMPO_JOB_CONTROL").is_ok_and(|v| v == "systemd")
}

fn format_instant_ms(ms: i64, zone: chrono_tz::Tz) -> String {
    match chrono::DateTime::<Utc>::from_timestamp_millis(ms) {
        Some(dt) => dt.with_timezone(&zone).format("%d/%m/%Y %H:%M").to_string(),
        None => String::new(),
    }
}

async fn latest_run(
    pool: &sqlx::PgPool,
    job: JobName,
    now: chrono::DateTime<Utc>,
) -> Result<Option<jobs::JobRunLatest>> {
    let row = sqlx::query(
        r#"SELECT status::text, "startedAt", "errorCode" FROM "JobRun" WHERE job=$1 AND "startedAt" <= $2 ORDER BY "startedAt" DESC LIMIT 1"#,
    )
    .bind(jobs::job_name_str(job))
    .bind(PgCivil(now.naive_utc()))
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let status = match row.try_get::<String, _>("status")?.as_str() {
        "RUNNING" => jobs::JobRunState::Running,
        "SUCCEEDED" => jobs::JobRunState::Succeeded,
        "FAILED" => jobs::JobRunState::Failed,
        _ => return Err(Problem::internal()),
    };
    let started_at: chrono::NaiveDateTime = row.civil("startedAt")?;
    Ok(Some(jobs::JobRunLatest {
        status,
        started_at: started_at.and_utc().timestamp_millis(),
        error_code: row.try_get::<Option<String>, _>("errorCode")?,
    }))
}

async fn snapshot_for(
    pool: &sqlx::PgPool,
    job: JobName,
    now: chrono::DateTime<Utc>,
) -> Result<Option<jobs::JobRunSnapshot>> {
    let Some(latest) = latest_run(pool, job, now).await? else {
        return Ok(None);
    };
    if latest.status != jobs::JobRunState::Failed {
        return Ok(Some(jobs::JobRunSnapshot { latest: Some(latest), failing_since: None }));
    }
    let last_success = sqlx::query_scalar::<_, PgCivil<chrono::NaiveDateTime>>(
        r#"SELECT "startedAt" FROM "JobRun" WHERE job=$1 AND status='SUCCEEDED' AND "startedAt" <= $2 ORDER BY "startedAt" DESC LIMIT 1"#,
    )
    .bind(jobs::job_name_str(job))
    .bind(PgCivil(now.naive_utc()))
    .fetch_optional(pool)
    .await?;
    let since_bound = last_success.unwrap_or(PgCivil(chrono::DateTime::UNIX_EPOCH.naive_utc()));
    let first_failure = sqlx::query_scalar::<_, PgCivil<chrono::NaiveDateTime>>(
        r#"SELECT "startedAt" FROM "JobRun" WHERE job=$1 AND status='FAILED' AND "startedAt" > $2 AND "startedAt" <= $3 ORDER BY "startedAt" ASC LIMIT 1"#,
    )
    .bind(jobs::job_name_str(job))
    .bind(since_bound)
    .bind(PgCivil(chrono::DateTime::from_timestamp_millis(latest.started_at).map(|d| d.naive_utc()).ok_or_else(Problem::internal)?))
    .fetch_optional(pool)
    .await?;
    Ok(Some(jobs::JobRunSnapshot {
        latest: Some(latest),
        failing_since: first_failure.map(|PgCivil(d)| d.and_utc().timestamp_millis()),
    }))
}

pub async fn load_job_health_banner(
    pool: &sqlx::PgPool,
    user: &User,
    now: chrono::DateTime<Utc>,
) -> Result<Option<JobHealthBanner>> {
    let is_super = sqlx::query_scalar::<_, bool>(
        r#"SELECT "isSuperAdmin" FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL"#,
    )
    .bind(&user.id)
    .bind(&user.org)
    .fetch_optional(pool)
    .await?
    .unwrap_or(false);
    if !is_super {
        return Ok(None);
    }
    let disabled: Vec<JobName> = if systemd_task_control_available() {
        match read_timer_states(pool).await {
            Ok(tasks) => tasks
                .into_iter()
                .filter(|t| t.available && !t.enabled && !t.active)
                .filter_map(|t| {
                    jobs::parse_job_name(jobs::job_name_str(t.job))
                        .filter(|j| jobs::is_tracked_job(jobs::job_name_str(*j)))
                })
                .collect::<Vec<_>>(),
            Err(_) => return Err(Problem::unavailable()),
        }
    } else {
        let mut v = jobs::default_off_jobs();
        if let Ok(raw) = env::var("TEMPO_DISABLED_JOBS") {
            v.extend(jobs::parse_disabled_jobs(Some(&raw)).map_err(|_| Problem::internal())?);
        }
        v.sort_unstable();
        v.dedup();
        v
    };
    let oldest = sqlx::query_scalar::<_, PgCivil<chrono::NaiveDateTime>>(
        r#"SELECT "startedAt" FROM "JobRun" ORDER BY "startedAt" ASC LIMIT 1"#,
    )
    .fetch_optional(pool)
    .await?;
    let Some(PgCivil(oldest)) = oldest else {
        return Ok(Some(JobHealthBanner { alerts: Vec::new(), unavailable: false }));
    };
    let mut runs: BTreeMap<JobName, jobs::JobRunSnapshot> = BTreeMap::new();
    for job in jobs::tracked_jobs() {
        if let Some(snap) = snapshot_for(pool, job, now).await? {
            runs.insert(job, snap);
        }
    }
    let alerts = match jobs::assess_job_health(&jobs::JobHealthInput {
        now: now.timestamp_millis(),
        monitoring_since: Some(oldest.and_utc().timestamp_millis()),
        runs: &runs,
        disabled_jobs: &disabled,
    }) {
        Ok(a) => a,
        Err(_) => {
            return Ok(Some(JobHealthBanner { alerts: Vec::new(), unavailable: true }));
        }
    };
    Ok(Some(JobHealthBanner {
        alerts: alerts.iter().map(|a| jobs::describe_job_alert(a, |ms| format_instant_ms(ms, user.zone))).collect(),
        unavailable: false,
    }))
}

pub async fn notify_job_failure(
    pool: &sqlx::PgPool,
    unit: &str,
    now: chrono::DateTime<Utc>,
) -> Result<JobFailureAlertResult> {
    if unit.len() <= 14
        || !unit.starts_with("tempo-")
        || !unit.ends_with(".service")
        || !unit[6..unit.len() - 8].bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(Problem::rule(StatusCode::BAD_REQUEST, "invalid_unit", "Unité de tâche planifiée invalide."));
    }
    let hour = now.format("%Y-%m-%dT%H").to_string();
    let mut tx = pool.begin().await?;
    let mut recipients = sqlx::query_as::<_,(String,String)>(
        r#"SELECT id,"organizationId" FROM "User" WHERE "isSuperAdmin" AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY id"#,
    ).fetch_all(&mut *tx).await?;
    let fallback = recipients.is_empty();
    if fallback {
        for org in
            sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Organization" ORDER BY id"#).fetch_all(&mut *tx).await?
        {
            for id in acl::holders(&mut tx, &org, "user.manage").await? {
                recipients.push((id, org.clone()));
            }
        }
    }
    let mut created = 0;
    for (uid, org) in recipients {
        if notify::notify(
            &mut tx,
            &org,
            notify::Notice {
                user_id: &uid,
                kind: "job_failure",
                title: "Une tâche planifiée de Tempo a échoué",
                body: Some(&format!(
                    "{} — consultez le journal du serveur. La tâche sera relancée à son prochain horaire.",
                    unit.trim_end_matches(".service")
                )),
                url: Some("/admin"),
                key: Some(&format!("job-failure:{unit}:{hour}")),
                ..Default::default()
            },
        )
        .await?
            == notify::NotifyResult::Created
        {
            created += 1;
        }
    }
    tx.commit().await?;
    Ok(JobFailureAlertResult { created, fallback })
}

async fn assert_operator(pool: &sqlx::PgPool, user: &User) -> Result<()> {
    let ok = sqlx::query_scalar::<_, bool>(
        r#"SELECT EXISTS(SELECT 1 FROM "User" WHERE id=$1 AND "organizationId"=$2 AND "isSuperAdmin" AND status='ACTIVE' AND "deletedAt" IS NULL)"#,
    )
    .bind(&user.id)
    .bind(&user.org)
    .fetch_one(pool)
    .await?;
    if !ok {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Ce réglage est réservé à l’administrateur de la plateforme.",
        ));
    }
    Ok(())
}

async fn systemctl(args: &[String]) -> Result<String> {
    if !systemd_task_control_available() {
        return Err(Problem::rule(
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
            "Le pilotage est disponible sur la production du VPS uniquement.",
        ));
    }
    let uid = runtime_uid();
    let Some(uid) = uid else {
        return Err(Problem::rule(
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
            "Gestionnaire de tâches indisponible.",
        ));
    };
    let runtime = format!("/run/user/{uid}");
    use tokio::io::AsyncReadExt;
    let run = async {
        let mut child = tokio::process::Command::new("/usr/bin/systemctl")
            .args(args)
            .env_clear()
            .env("XDG_RUNTIME_DIR", &runtime)
            .env("DBUS_SESSION_BUS_ADDRESS", format!("unix:path={runtime}/bus"))
            .env("LC_ALL", "C")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let mut output = String::new();
        let limit = 128 * 1024;
        let stdout = child.stdout.take().ok_or_else(|| std::io::Error::other("stdout"))?;
        stdout.take(limit + 1).read_to_string(&mut output).await?;
        if output.len() as u64 > limit || !child.wait().await?.success() {
            return Err(std::io::Error::other("systemctl"));
        }
        Ok(output)
    };
    match tokio::time::timeout(Duration::from_secs(10), run).await {
        Ok(Ok(out)) => Ok(out),
        _ => Err(Problem::rule(
            StatusCode::SERVICE_UNAVAILABLE,
            "task_control_failed",
            "Le gestionnaire de tâches n’a pas confirmé le changement. Actualisez l’état avant de réessayer.",
        )),
    }
}

#[cfg(target_os = "linux")]
fn runtime_uid() -> Option<u32> {
    Some(rustix::process::getuid().as_raw())
}
#[cfg(not(target_os = "linux"))]
fn runtime_uid() -> Option<u32> {
    None
}

pub async fn read_timer_states(_pool: &sqlx::PgPool) -> Result<Vec<jobs::TimerState>> {
    let mut args: Vec<String> = vec![
        "--user".into(),
        "show".into(),
        "--no-pager".into(),
        "--property=Id,LoadState,ActiveState,UnitFileState".into(),
    ];
    for sched in jobs::job_schedules().values() {
        args.push(format!("{}.timer", sched.unit));
    }
    Ok(jobs::parse_timer_states(&systemctl(&args).await?))
}

pub async fn get_scheduled_tasks(pool: &sqlx::PgPool, user: &User) -> Result<ScheduledTasksView> {
    assert_operator(pool, user).await?;
    if !systemd_task_control_available() {
        return Ok(ScheduledTasksView { available: false, tasks: Vec::new() });
    }
    Ok(ScheduledTasksView { available: true, tasks: read_timer_states(pool).await? })
}

pub async fn set_scheduled_task(pool: &sqlx::PgPool, user: &User, input: ScheduledTaskInput) -> Result<()> {
    assert_operator(pool, user).await?;
    let job = jobs::parse_job_name(&input.job)
        .ok_or_else(|| Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_job", "Tâche inconnue."))?;
    if input.enabled && !input.confirmed {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "confirmation_required",
            "Confirmez l’activation de cette tâche.",
        ));
    }
    if input.enabled && job == JobName::BackupOffsite {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "not_configured",
            "Les sauvegardes sont limitées au VPS.",
        ));
    }
    if !systemd_task_control_available() {
        return Err(Problem::rule(
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
            "Pilotage indisponible dans cet environnement.",
        ));
    }
    let operation_id = Uuid::new_v4().simple().to_string();
    let audit = |action: &'static str, data: Value| async move {
        notify::audit(
            &mut *pool.acquire().await?,
            &user.org,
            Some(&user.id),
            action,
            "ScheduledTask",
            jobs::job_name_str(job),
            data,
        )
        .await
    };
    audit("scheduled_task.requested", json!({"operationId":operation_id,"enabled":input.enabled})).await?;
    let change = async {
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(194805, 1)").execute(&mut *tx).await?;
        let is_operator=sqlx::query_scalar::<_,bool>(r#"SELECT "isSuperAdmin" FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL AND NOT "mustChangePassword" FOR SHARE"#).bind(&user.id).bind(&user.org).fetch_optional(&mut *tx).await?;
        if is_operator != Some(true) {
            return Err(Problem::denied("Accès réservé à la plateforme."));
        }
        let before = read_timer_states(pool).await?;
        let state = before.iter().find(|t| t.job == job).ok_or_else(Problem::internal)?;
        if !state.available {
            return Err(Problem::rule(
                StatusCode::SERVICE_UNAVAILABLE,
                "unavailable",
                "Cette tâche n’est pas installée ou reste verrouillée sur le serveur.",
            ));
        }
        if state.enabled != input.expected_enabled || state.active != input.expected_active {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "conflict",
                "L’état a changé. Actualisez la page avant de réessayer.",
            ));
        }
        let cmd = jobs::timer_command(&input.job, input.enabled).map_err(|_| Problem::internal())?;
        systemctl(&cmd).await?;
        let after = read_timer_states(pool).await?;
        let after_state = after.iter().find(|t| t.job == job).ok_or_else(Problem::internal)?;
        if after_state.enabled != input.enabled || after_state.active != input.enabled {
            return Err(Problem::rule(
                StatusCode::SERVICE_UNAVAILABLE,
                "state_mismatch",
                "Le serveur n’a pas confirmé l’état demandé.",
            ));
        }
        notify::audit(
            &mut tx,
            &user.org,
            Some(&user.id),
            "scheduled_task.changed",
            "ScheduledTask",
            jobs::job_name_str(job),
            json!({"operationId":operation_id,"enabled":after_state.enabled,"active":after_state.active}),
        )
        .await?;
        tx.commit().await?;
        Ok(())
    };
    let result =
        tokio::time::timeout(Duration::from_secs(40), change).await.unwrap_or_else(|_| Err(Problem::unavailable()));
    if result.is_err() {
        audit("scheduled_task.unconfirmed", json!({"operationId":operation_id})).await?;
    }
    result
}

use axum::{Form, response::Redirect};
use maud::html;

pub async fn failure_job(
    c: &Config,
    unit: &str,
    now: chrono::DateTime<Utc>,
) -> std::result::Result<JobFailureAlertResult, &'static str> {
    notify_job_failure(&c.pool, unit, now).await.map_err(|_| "Unité invalide ou enregistrement impossible.")
}

pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(input): Form<ScheduledTaskInput>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    set_scheduled_task(&app.config.pool, &u, input).await?;
    Ok(Redirect::to("/admin/taches"))
}

pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let status = match get_scheduled_tasks(&app.config.pool, &u).await {
        Ok(status) => Some(status),
        Err(Problem(StatusCode::SERVICE_UNAVAILABLE, "task_control_failed" | "unavailable", ..)) => None,
        Err(error) => return Err(error),
    };
    Ok(pages::layout("Tâches automatiques", tasks_page(status.as_ref()), true))
}

fn tasks_page(status: Option<&ScheduledTasksView>) -> maud::Markup {
    let schedules = jobs::job_schedules();
    html! {
        (crate::web::pages::back_to_admin())
        h1{"Tâches automatiques"}
        p{"Sauvegardes, maintenance et traitements planifiés de toute la plateforme."}
        p.tasks-explanation{"Les horaires sont indiqués en heure de Paris. Désactiver la planification empêche les prochains passages et ne coupe pas une exécution déjà en cours."}
        a.task-refresh href="/admin/taches"{"Actualiser l’état"}
        @if let Some(view) = status {
            @if view.available {
                div.task-cards {
                    @for t in &view.tasks {
                        @let label = &schedules[&t.job].label;
                        section{
                            h2{(label)}
                            p{(jobs::task_effect(t.job))}
                            p{strong{(t.status_label())}}
                            p{(jobs::task_cadence(t.job))". Un court délai peut s’ajouter."}
                            @let enable = !t.enabled && !t.active;
                            @if t.available && (t.job!=JobName::BackupOffsite || !enable){
                                form method="post" action="/admin/taches"{
                                    input type="hidden" name="job" value=(jobs::job_name_str(t.job));
                                    input type="hidden" name="enabled" value=(enable.to_string());
                                    input type="hidden" name="expectedEnabled" value=(t.enabled.to_string());
                                    input type="hidden" name="expectedActive" value=(t.active.to_string());
                                    @if enable{
                                        label{input type="checkbox" name="confirmed" value="true" required;
                                            span{"J’active « "(label)" ». Un passage manqué peut être exécuté dès l’activation."}
                                        }
                                    }@else{input type="hidden" name="confirmed" value="false";}
                                    button type="submit"{@if enable{"Activer la planification"}@else{"Désactiver la planification"}}
                                }
                            } @else { p{"Activation indisponible."} }
                        }
                    }
                }
            } @else {
                p.tasks-warning{(icons::icon("TriangleAlert"))"Le pilotage depuis cette page est réservé au VPS de production. Pour une installation en conteneurs, vérifiez l’ordonnanceur avec votre équipe d’exploitation."}
                details.task-reference{
                    summary{"Horaires de référence des tâches applicatives"}
                    p{"Ces horaires ne renseignent pas sur l’activation des tâches dans votre installation."}
                    dl{
                        @for job in jobs::tracked_jobs() {
                            dt{(&schedules[&job].label)}
                            dd{(jobs::task_cadence(job))}
                            @if job == JobName::Closeout {dd{(jobs::task_effect(job))}}
                            @if job == JobName::Recharge {dd{"Désactivée par défaut en services séparés."}}
                        }
                    }
                }
            }
        } @else {
            p.tasks-warning role="alert"{(icons::icon("TriangleAlert"))"État du serveur indisponible. Actualisez l’état avant toute modification."}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn task_controls_follow_the_timer_not_the_cadence() {
        for (load, unit, active, expected, action) in [
            ("loaded", "enabled", "active", "Planification active", Some("Désactiver")),
            ("loaded", "enabled-runtime", "active", "active jusqu’au redémarrage", Some("Désactiver")),
            ("loaded", "enabled", "inactive", "État partiel", Some("Désactiver")),
            ("loaded", "disabled", "active", "État partiel", Some("Désactiver")),
            ("loaded", "disabled", "inactive", "Planification désactivée", Some("Activer")),
            ("masked", "masked", "inactive", "Indisponible", None),
        ] {
            let raw = format!("Id=tempo-closeout.timer\nLoadState={load}\nUnitFileState={unit}\nActiveState={active}");
            let tasks = jobs::parse_timer_states(&raw).into_iter().filter(|t| t.job == JobName::Closeout).collect();
            let page = tasks_page(Some(&ScheduledTasksView { available: true, tasks })).into_string();
            assert!(page.contains(expected) && page.contains("Tous les jours à 04h05"));
            assert_eq!(page.contains("<form"), action.is_some());
            if let Some(action) = action {
                assert!(page.contains(&format!("{action} la planification")));
            }
            assert_eq!(page.contains("passage manqué"), action == Some("Activer"));
            assert_eq!(page.contains("required"), action == Some("Activer"));
        }
        let failure = tasks_page(None).into_string();
        assert!(failure.contains("État du serveur indisponible") && !failure.contains("<form"));
    }
}

//! Exécution explicite des tâches. La commande ne lance aucun minuteur.
use super::*;
use crate::jobs::{self, JobName};
use chrono::Utc;
use sqlx::PgPool;

type Outcome<T> = std::result::Result<T, &'static str>;

pub(super) async fn track(pool: &PgPool, job: JobName, work: impl Future<Output = Result<Value>>) -> Outcome<Value> {
    let name = jobs::job_name_str(job);
    let id = Uuid::new_v4().simple().to_string();
    let started = Utc::now().naive_utc();
    let inserted = sqlx::query(r#"INSERT INTO "JobRun"(id,job,"startedAt") VALUES($1,$2,$3)"#)
        .bind(&id)
        .bind(name)
        .bind(PgCivil(started))
        .execute(pool)
        .await
        .is_ok();
    if !inserted {
        eprintln!("Impossible d’enregistrer le début de la tâche {name}.");
    }
    let (summary, error) = match work.await {
        Ok(data) => {
            let failures =
                ["failed", "errors", "programs_failed"].iter().any(|k| data[*k].as_u64().unwrap_or_default() > 0);
            let metrics = serde_json::from_value(data.clone()).unwrap_or_default();
            let sanitized = jobs::sanitize_job_summary(&metrics);
            // Préserver les compteurs entiers dans le résultat et le journal.
            let fields: serde_json::Map<String, Value> =
                sanitized.keys().map(|k| (k.clone(), data[k].clone())).collect();
            (Value::Object(fields), failures.then(|| jobs::JOB_ITEM_FAILURES.to_string()))
        }
        Err(e) => (json!({}), Some(jobs::job_error_code(Some("Error"), e.3))),
    };
    let status = if error.is_none() { "SUCCEEDED" } else { "FAILED" };
    let saved = sqlx::query(
        r#"INSERT INTO "JobRun"(id,job,"startedAt","finishedAt",status,summary,"errorCode")
        VALUES($1,$2,$3,$4,$5::text::"JobRunStatus",$6,$7)
        ON CONFLICT(id) DO UPDATE SET "finishedAt"=$4,status=EXCLUDED.status,summary=$6,"errorCode"=$7
        WHERE "JobRun".job=$2 AND "JobRun".status='RUNNING'"#,
    )
    .bind(&id)
    .bind(name)
    .bind(PgCivil(started))
    .bind(PgCivil(Utc::now().naive_utc()))
    .bind(status)
    .bind(&summary)
    .bind(&error)
    .execute(pool)
    .await;
    if saved.is_err() {
        eprintln!("Impossible d’enregistrer la fin de la tâche {name}.");
    }
    if error.is_some() { Err("Traitement incomplet. Consultez le suivi des tâches.") } else { Ok(summary) }
}

pub async fn monthly_job(c: &Config) -> Outcome<(usize, usize, usize)> {
    let result = track(&c.pool, JobName::Accrual, async {
        let r = accrual::run_current_monthly_accrual(&c.pool).await?;
        Ok(json!({"posted":r.posted,"skipped":r.skipped,"failed":r.failed}))
    })
    .await?;
    let n = |k: &str| result[k].as_u64().unwrap_or_default() as usize;
    Ok((n("posted"), n("skipped"), n("failed")))
}

pub async fn retention_job(c: &Config, simulate: bool) -> Outcome<Value> {
    let work = retention::run(&c.pool, simulate);
    if simulate {
        work.await.map_err(|_| "Échec de la simulation de rétention.")
    } else {
        track(&c.pool, JobName::Retention, work).await
    }
}

pub async fn reminders_job(c: &Config, now: chrono::DateTime<Utc>) -> Outcome<Value> {
    track(&c.pool, JobName::Reminders, async {
        let r = reminders::run_all_reminders(&c.pool, now).await?;
        Ok(json!({"sent":r.sent,"errors":r.errors,"skipped":r.skipped}))
    })
    .await
}

pub async fn email_job(c: &Config) -> Outcome<Value> {
    track(&c.pool, JobName::EmailOutbox, outbox::run(c)).await
}

pub async fn attendance_reminders_job(c: &Config, now: chrono::DateTime<Utc>) -> Outcome<Value> {
    track(&c.pool, JobName::AttendanceReminders, async {
        let r = timereminder::run(&c.pool, now).await?;
        Ok(json!({"sent":r.sent,"errors":r.errors,"skipped":r.skipped}))
    })
    .await
}

pub async fn swap_expiry_job(c: &Config, now: chrono::DateTime<Utc>) -> Outcome<Value> {
    track(&c.pool, JobName::ShiftSwapExpiry, schedule::exchange::expire(&c.pool, now)).await
}
pub async fn recharge_job(c: &Config, now: chrono::DateTime<Utc>) -> Outcome<Value> {
    track(&c.pool, JobName::Recharge, recharges::current(&c.pool, now)).await
}

pub async fn offboarding_job(c: &Config) -> Outcome<Value> {
    track(&c.pool, JobName::OffboardingSweep, users::sweep(c)).await
}

pub async fn projection_job(c: &Config, now: chrono::DateTime<Utc>) -> Outcome<Value> {
    track(&c.pool, JobName::Projection, projections::alerts(c, now)).await
}

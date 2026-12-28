use super::*;
use crate::jobs::{
    GLOBAL_AUDIT_DAYS, JOB_RUN_RETENTION_DAYS, RetentionConfig as JobsRetentionConfig, compute_cutoffs,
    validate_retention_config,
};
use chrono::{DateTime, NaiveDateTime, Utc};
use serde::Serialize;
use sqlx::{PgConnection, PgPool};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetentionPurgeCounts {
    pub notifications: i64,
    pub audit_events: i64,
    pub requests: i64,
    pub messages: i64,
    pub sessions: i64,
    pub account_requests: i64,
    pub attendance_punches: i64,
    pub attendance_approvals: i64,
    pub attendance_corrections: i64,
    pub shift_swaps: i64,
    pub team_shifts: i64,
    pub planning_drafts: i64,
    pub shift_handovers: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetentionPurgeCutoffs {
    pub notifications_before: String,
    pub audit_before: String,
    pub archived_requests_before: String,
    pub messages_before: String,
    pub account_requests_before: String,
    pub operations_before_day: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetentionPurgeResult {
    pub purged: RetentionPurgeCounts,
    pub cutoffs: RetentionPurgeCutoffs,
    pub dry_run: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalRetentionPurgeResult {
    pub purged: GlobalRetentionPurged,
    pub audit_before: String,
    pub job_runs_before: String,
    pub dry_run: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalRetentionPurged {
    pub audit_events: i64,
    pub job_runs: i64,
}

fn iso(dt: NaiveDateTime) -> String {
    dt.and_utc().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn instant(ms: i64) -> Result<NaiveDateTime> {
    DateTime::from_timestamp_millis(ms).map(|d| d.naive_utc()).ok_or_else(Problem::internal)
}

async fn policy(tx: &mut PgConnection, org: &str, create: bool) -> Result<JobsRetentionConfig> {
    if create {
        sqlx::query(r#"INSERT INTO "RetentionPolicy"(id,"organizationId","updatedAt") VALUES($1,$2,now() AT TIME ZONE 'UTC') ON CONFLICT ("organizationId") DO NOTHING"#)
        .bind(Uuid::new_v4().simple().to_string()).bind(org).execute(&mut *tx).await?;
    }
    let value: Option<Value> =
        sqlx::query_scalar(r#"SELECT to_jsonb(p) FROM "RetentionPolicy" p WHERE "organizationId"=$1"#)
            .bind(org)
            .fetch_optional(tx)
            .await?;
    value.map(serde_json::from_value).transpose().map(|v| v.unwrap_or_default()).map_err(|_| Problem::internal())
}
fn check(config: &JobsRetentionConfig) -> Result<()> {
    let errors = validate_retention_config(config);
    if !errors.is_empty() {
        return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "validation", errors.join(" ")));
    }
    Ok(())
}
pub(super) async fn update_policy(
    tx: &mut sqlx::PgConnection,
    organization_id: &str,
    config: JobsRetentionConfig,
    actor_id: &str,
) -> Result<()> {
    check(&config)?;
    sqlx::query(
        r#"INSERT INTO "RetentionPolicy" ("id","organizationId","notificationsDays","auditDays","archivedRequestsDays","messagesDays","accountRequestsDays","operationsDays","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now() AT TIME ZONE 'UTC') ON CONFLICT ("organizationId") DO UPDATE SET "notificationsDays"=EXCLUDED."notificationsDays","auditDays"=EXCLUDED."auditDays","archivedRequestsDays"=EXCLUDED."archivedRequestsDays","messagesDays"=EXCLUDED."messagesDays","accountRequestsDays"=EXCLUDED."accountRequestsDays","operationsDays"=EXCLUDED."operationsDays","updatedAt"=now() AT TIME ZONE 'UTC'"#,
    )
    .bind(Uuid::new_v4().simple().to_string())
    .bind(organization_id)
    .bind(config.notifications_days)
    .bind(config.audit_days)
    .bind(config.archived_requests_days)
    .bind(config.messages_days)
    .bind(config.account_requests_days)
    .bind(config.operations_days)
    .execute(&mut *tx)
    .await?;
    notify::audit(
        tx,
        organization_id,
        Some(actor_id),
        "retention.config",
        "retention_policy",
        organization_id,
        json!(config),
    )
    .await
}

/// Les prédicats sont des littéraux SQL. Seuls changent le comptage et la suppression.
/// L’ordre des opérations respecte les relations des échanges et des relèves.
macro_rules! affected {
 ($tx:expr,$simulate:expr,$scope:literal, $($arg:expr),+)=>{{
    if $simulate{
        sqlx::query_scalar::<_,i64>(concat!("SELECT count(*) FROM ",$scope))$(.bind($arg))+.fetch_one(&mut *$tx).await?
    }else{
        let n=sqlx::query(concat!("DELETE FROM ",$scope))$(.bind($arg))+.execute(&mut *$tx).await?.rows_affected();
        i64::try_from(n).map_err(|_|Problem::internal())?
    }
 }}
}

async fn purge(tx: &mut PgConnection, org: &str, dry: bool, now: DateTime<Utc>) -> Result<RetentionPurgeResult> {
    let config = policy(tx, org, !dry).await?;
    check(&config)?;
    let c = compute_cutoffs(&config, now.timestamp_millis());
    let timezone: String =
        sqlx::query_scalar(r#"SELECT timezone FROM "Organization" WHERE id=$1"#).bind(org).fetch_one(&mut *tx).await?;
    let zone = timezone.parse::<chrono_tz::Tz>().map_err(|_| Problem::internal())?;
    let day = instant(c.operations_before)?.and_utc().with_timezone(&zone).date_naive().to_string();
    let notifications = instant(c.notifications_before)?;
    let audit = instant(c.audit_before)?;
    let requests = instant(c.archived_requests_before)?;
    let messages = instant(c.messages_before)?;
    let accounts = instant(c.account_requests_before)?;
    let counts = RetentionPurgeCounts {
        notifications: affected!(
            tx,
            dry,
            r#""Notification" n WHERE n."createdAt"<$2 AND EXISTS(SELECT FROM "User" u WHERE u.id=n."userId" AND u."organizationId"=$1)"#,
            org,
            PgCivil(notifications)
        ),
        audit_events: affected!(
            tx,
            dry,
            r#""AuditEvent" WHERE "organizationId"=$1 AND "createdAt"<$2"#,
            org,
            PgCivil(audit)
        ),
        requests: affected!(
            tx,
            dry,
            r#""LeaveRequest" WHERE "organizationId"=$1 AND status IN ('DRAFT','CANCELLED','REJECTED') AND "updatedAt"<$2"#,
            org,
            PgCivil(requests)
        ),
        messages: affected!(tx, dry, r#""Message" WHERE "organizationId"=$1 AND "sentAt"<$2"#, org, PgCivil(messages)),
        sessions: affected!(
            tx,
            dry,
            r#""Session" s WHERE s."expiresAt"<$2 AND EXISTS(SELECT FROM "User" u WHERE u.id=s."userId" AND u."organizationId"=$1)"#,
            org,
            PgCivil(now.naive_utc())
        ),
        account_requests: affected!(
            tx,
            dry,
            r#""AccountRequest" WHERE "organizationId"=$1 AND status IN ('APPROVED','REJECTED') AND coalesce("decidedAt","createdAt")<$2"#,
            org,
            PgCivil(accounts)
        ),
        shift_swaps: affected!(
            tx,
            dry,
            r#""ShiftSwapRequest" s WHERE s."organizationId"=$1 AND EXISTS(SELECT FROM "TeamShift" t WHERE t."organizationId"=$1 AND t.id IN (s."offeredShiftId",s."requestedShiftId") AND t.date<$2)"#,
            org,
            &day
        ),
        team_shifts: affected!(tx, dry, r#""TeamShift" WHERE "organizationId"=$1 AND date<$2"#, org, &day),
        planning_drafts: affected!(
            tx,
            dry,
            r#""TeamPlanningDraft" WHERE "organizationId"=$1 AND "endDate"<$2"#,
            org,
            &day
        ),
        shift_handovers: affected!(
            tx,
            dry,
            r#""ShiftHandover" WHERE "organizationId"=$1 AND "workDate"<$2"#,
            org,
            &day
        ),
        attendance_corrections: affected!(
            tx,
            dry,
            r#""AttendanceCorrection" WHERE "organizationId"=$1 AND "workDate"<$2"#,
            org,
            &day
        ),
        attendance_approvals: affected!(
            tx,
            dry,
            r#""AttendanceDayApproval" WHERE "organizationId"=$1 AND "workDate"<$2"#,
            org,
            &day
        ),
        attendance_punches: affected!(
            tx,
            dry,
            r#""AttendancePunch" WHERE "organizationId"=$1 AND "workDate"<$2"#,
            org,
            &day
        ),
    };
    let cutoffs = RetentionPurgeCutoffs {
        notifications_before: iso(notifications),
        audit_before: iso(audit),
        archived_requests_before: iso(requests),
        messages_before: iso(messages),
        account_requests_before: iso(accounts),
        operations_before_day: day,
    };
    if !dry {
        notify::audit(
            tx,
            org,
            None,
            "retention.purge",
            "retention_policy",
            org,
            json!({"purged":counts,"cutoffs":cutoffs}),
        )
        .await?;
    }
    Ok(RetentionPurgeResult { purged: counts, cutoffs, dry_run: dry })
}

async fn global(tx: &mut PgConnection, dry: bool, now: DateTime<Utc>) -> Result<GlobalRetentionPurgeResult> {
    let before = |days: u32| {
        now.naive_utc().checked_sub_signed(chrono::Duration::days(i64::from(days))).ok_or_else(Problem::internal)
    };
    let audit = before(GLOBAL_AUDIT_DAYS)?;
    let runs = before(JOB_RUN_RETENTION_DAYS)?;
    let audit_events =
        affected!(tx, dry, r#""AuditEvent" WHERE "organizationId" IS NULL AND "createdAt"<$1"#, PgCivil(audit));
    let job_runs = affected!(tx, dry, r#""JobRun" WHERE "startedAt"<$1"#, PgCivil(runs));
    Ok(GlobalRetentionPurgeResult {
        purged: GlobalRetentionPurged { audit_events, job_runs },
        audit_before: iso(audit),
        job_runs_before: iso(runs),
        dry_run: dry,
    })
}

fn total(counts: &RetentionPurgeCounts) -> i64 {
    json!(counts).as_object().into_iter().flat_map(|o| o.values()).filter_map(Value::as_i64).sum()
}
pub(super) async fn run(pool: &PgPool, dry: bool) -> Result<Value> {
    let organizations: Vec<String> =
        sqlx::query_scalar(r#"SELECT id FROM "Organization" ORDER BY id"#).fetch_all(pool).await?;
    let now = Utc::now();
    let mut purged = 0;
    for id in &organizations {
        let result =
            store::serializable(pool, &(id, dry, now), |tx, &(id, dry, now)| Box::pin(purge(tx, id, dry, now))).await?;
        purged += total(&result.purged);
    }
    let g = store::serializable(pool, &(dry, now), |tx, &(dry, now)| Box::pin(global(tx, dry, now))).await?.purged;
    Ok(
        json!({"organizations":organizations.len(),"purged":purged+g.audit_events+g.job_runs,"globalAuditEvents":g.audit_events,"jobRuns":g.job_runs}),
    )
}

use axum::{Form, response::Redirect};
use maud::html;
use serde::Deserialize;

async fn authorize(tx: &mut PgConnection, u: &User, org: &str) -> Result<()> {
    if u.org != org || !acl::effective(tx, u).await?.contains("retention.manage") {
        return Err(Problem::denied("La gestion de la rétention exige une autorisation dans votre organisation."));
    }
    Ok(())
}
const PATH: &str = "/admin/retention";
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Settings {
    organization_id: String,
    notifications_days: i64,
    audit_days: i64,
    archived_requests_days: i64,
    messages_days: i64,
    account_requests_days: i64,
    operations_days: i64,
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Settings>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    let config = JobsRetentionConfig {
        notifications_days: f.notifications_days,
        audit_days: f.audit_days,
        archived_requests_days: f.archived_requests_days,
        messages_days: f.messages_days,
        account_requests_days: f.account_requests_days,
        operations_days: f.operations_days,
    };
    store::serializable(&app.config.pool, &(u, f.organization_id, config), |tx, (u, org, config)| {
        Box::pin(async move {
            authorize(tx, u, org).await?;
            update_policy(tx, org, config.clone(), &u.id).await
        })
    })
    .await?;
    Ok(Redirect::to(PATH))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Confirmation {
    organization_id: String,
    confirmation: String,
}
pub(super) async fn remove(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Confirmation>,
) -> Result<Response> {
    let u = User::require(u)?;
    let result = store::serializable(&app.config.pool, &(u, f), |tx, (u, f)| {
        Box::pin(async move {
            authorize(tx, u, &f.organization_id).await?;
            if f.confirmation != "PURGER" {
                return Err(Problem::rule(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "confirmation_required",
                    "Saisissez PURGER pour confirmer la suppression.",
                ));
            }
            purge(tx, &u.org, false, Utc::now()).await
        })
    })
    .await?;
    Ok(pages::layout(
        "Rétention",
        html! {
            h1{"Suppression terminée"} p{(total(&result.purged))(if total(&result.purged)==1{" ligne supprimée."}else{" lignes supprimées."})}
            a href=(PATH){"Vérifier la rétention"}
        },
        true,
    ))
}

fn purged_lines(data: &Value) -> Option<u64> {
    data.as_object()?.values().try_fold(0_u64, |sum, n| sum.checked_add(n.as_u64()?))
}

pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let (config, preview, history) = store::serializable(&app.config.pool, &u, |tx, u| {
        Box::pin(async move {
            authorize(tx, u, &u.org).await?;
            let config = policy(tx, &u.org, false).await?;
            let history = sqlx::query_as::<_, (PgCivil<NaiveDateTime>, Option<Value>)>(
                r#"SELECT "createdAt", data->'purged' FROM "AuditEvent"
                WHERE "organizationId"=$1 AND action='retention.purge'
                ORDER BY "createdAt" DESC, id DESC LIMIT 5"#,
            )
            .bind(&u.org)
            .fetch_all(&mut *tx)
            .await?;
            Ok((config, purge(tx, &u.org, true, Utc::now()).await?, history))
        })
    })
    .await?;
    let fields = [
        ("notificationsDays", "Notifications", config.notifications_days, 1, 3650),
        ("auditDays", "Journal d’audit", config.audit_days, 30, 36500),
        ("archivedRequestsDays", "Demandes archivées", config.archived_requests_days, 30, 36500),
        ("messagesDays", "Messages internes", config.messages_days, 1, 3650),
        ("accountRequestsDays", "Demandes de compte décidées", config.account_requests_days, 30, 3650),
        (
            "operationsDays",
            "Pointages, planning, échanges et relèves",
            config.operations_days,
            crate::jobs::OPERATIONS_MINIMUM_DAYS as i64,
            36500,
        ),
    ];
    let limits = &preview.cutoffs;
    let deadlines = [
        ("Notifications", &limits.notifications_before),
        ("Journal d’audit", &limits.audit_before),
        ("Demandes archivées", &limits.archived_requests_before),
        ("Messages internes", &limits.messages_before),
        ("Demandes de compte décidées", &limits.account_requests_before),
    ];
    let local = |dt: DateTime<Utc>| dt.with_timezone(&u.zone).format("%d/%m/%Y %H:%M").to_string();
    let counts = json!(&preview.purged);
    Ok(pages::layout(
        "Rétention RGPD",
        html! {
            (crate::web::pages::back_to_admin())
            h1{"Rétention RGPD"}
            p{"Supprime les données au-delà des durées fixées ci-dessous. Ces durées sont celles de votre organisation : faites-les valider par votre délégué à la protection des données."}
            section.retention-days{
                h2{"Durées de conservation"}
                form method="post" action=(PATH){
                    input type="hidden" name="organizationId" value=(u.org);
                    @for (name,label,value,min,max) in fields{
                        label{(label)" (jours" @if name=="operationsDays"{", "(min)" au moins"} ")" input type="number" name=(name) value=(value) min=(min) max=(max) required;}
                    }
                    button{"Enregistrer"}
                }
            }
            section.retention-preview{
                h2{"Prévisualisation de la purge"}
                p{"Données éligibles à la suppression avec les durées actuelles. Rien n’est supprimé."}
                dl{
                    @for key in ["notifications","auditEvents","requests","messages","sessions","accountRequests","attendancePunches","attendanceApprovals","attendanceCorrections","shiftSwaps","teamShifts","planningDrafts","shiftHandovers"]{
                        div{dt{(crate::jobs::retention_category_label(key).unwrap_or(key))}dd{(counts[key].to_string())}}
                    }
                }
                p{(total(&preview.purged))(if total(&preview.purged)==1{" ligne concernée"}else{" lignes concernées"})" dans cette organisation."}
                h3{"Dates limites de suppression"}
                p{"Seules les données antérieures à ces dates sont concernées. Heures affichées dans le fuseau "(u.zone.name())"."}
                dl{
                    @for (label, instant) in deadlines{
                        @let dt=instant.parse::<DateTime<Utc>>().map_err(|_| Problem::internal())?;
                        div{dt{(label)}dd{time datetime=(instant){(local(dt))}}}
                    }
                    div{dt{"Jours de travail"}dd{(pages::date_fr(&limits.operations_before_day))}}
                }
                form method="post" action="/admin/retention/purger"{
                    input type="hidden" name="organizationId" value=(u.org);
                    label{"Tapez PURGER pour confirmer la suppression définitive des données éligibles." input name="confirmation" pattern="PURGER" autocomplete="off" required;}
                    button{"Supprimer les données éligibles"}
                }
            }
            @if !history.is_empty(){
                section{
                    h2{"Dernières purges"}
                    ol{
                        @for (PgCivil(at), data) in history{
                            li{
                                time datetime=(iso(at)){(local(at.and_utc()))}
                                " · "
                                @if let Some(n)=data.as_ref().and_then(purged_lines){
                                    (n)(if n==1{" ligne supprimée"}else{" lignes supprimées"})
                                }@else{"Nombre de lignes indisponible"}
                            }
                        }
                    }
                }
            }
        },
        true,
    ))
}

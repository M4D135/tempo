//! La réservation et la livraison sont séparées. Un arrêt après acceptation
//! SMTP peut causer un second envoi. Le Message-ID reste identique.
use super::*;
use crate::decisions::*;
use chrono::{DateTime, Duration, NaiveDateTime, Utc};
use maud::html;
use sqlx::{PgConnection, Row, postgres::PgRow};

pub struct Mail {
    pub to: String,
    pub message_id: String,
    pub subject: &'static str,
    pub text: String,
}

struct Job {
    id: String,
    org: String,
    user: String,
    source: String,
    event: String,
    url: String,
    request: Option<String>,
    version: Option<i32>,
    attempts: i32,
    lease: String,
}

impl Job {
    fn from_row(row: PgRow) -> Result<Self> {
        Ok(Self {
            id: row.try_get("id")?,
            org: row.try_get("organizationId")?,
            user: row.try_get("userId")?,
            source: row.try_get("sourceKey")?,
            event: row.try_get("eventType")?,
            url: row.try_get("actionUrl")?,
            request: row.try_get("requestId")?,
            version: row.try_get("requestVersion")?,
            attempts: row.try_get("attempts")?,
            lease: row.try_get("leaseToken")?,
        })
    }
    fn compose(&self, c: &Config, to: String, now: i64) -> Result<Mail> {
        if self.url != safe_notification_target(Some(&self.url)) || self.id.contains(['\n', '\r', '<', '>']) {
            return Err(Problem::internal());
        }
        let subject = match self.event.as_str() {
            "approval_requested" => "Une demande attend votre pré-validation",
            "request_approved" => "Votre demande est pré-validée dans Tempo",
            "request_rejected" => "Votre demande n’a pas été pré-validée",
            "changes_requested" => "Des modifications sont demandées",
            _ => "Un rappel vous attend dans Tempo",
        };
        let base = c.base.as_str().trim_end_matches('/');
        let mut text = format!("Bonjour,\n\n{subject}.\n\nConsulter les détails dans Tempo\n{base}{}", self.url);
        if self.event == "approval_requested"
            && let (Some(id), Some(version)) = (&self.request, self.version)
        {
            for (approve, title) in
                [(true, "Ouvrir la confirmation de pré-validation"), (false, "Ouvrir la confirmation de refus")]
            {
                let link = mail_decision::issue(c, id, &self.user, version, approve, now)?;
                text.push_str(&format!("\n\n{title}\n{base}/api/v1/decisions/one-click?token={link}"));
            }
            text.push_str("\n\nCes liens de confirmation expirent dans 3 jours.");
        }
        if self.event == "request_approved" {
            text.push_str("\n\nLa décision définitive reste dans l’outil officiel RH.")
        }
        text.push_str("\n\n— Tempo");
        Ok(Mail { to, subject, text, message_id: format!("<tempo-{}@tempo.local>", self.id) })
    }

    async fn valid_event(&self, tx: &mut PgConnection, today: chrono::NaiveDate) -> Result<bool> {
        let mut parts = self.source.split(':').skip(2);
        let (Some(id), Some(day)) = (parts.next(), parts.next()) else { return Ok(false) };
        let Some(date) = crate::people::parse_iso_date(day) else { return Ok(false) };
        let Some(r)=sqlx::query(r#"SELECT e."teamId",o."daysBefore",
            jsonb_build_object('startDate',e."startDate",'endDate',e."endDate",'startPart',e."startPart",'endPart',e."endPart",'recurrence',e.recurrence,'recurrenceInterval',e."recurrenceInterval",'recurrenceUntil',e."recurrenceUntil") AS spec
            FROM "TeamEvent" e JOIN "Team" t ON t.id=e."teamId" AND t."organizationId"=$1 AND t.active
            JOIN "TeamEventReminderOption" o ON o.id=e."reminderOptionId" AND o."organizationId"=$1 AND o.active
            JOIN "User" u ON u.id=$3 AND u."organizationId"=$1
            WHERE e."organizationId"=$1 AND e.id=$2 AND (u."primaryTeamId"=t.id OR EXISTS(
              SELECT FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=u.id
                AND (m."startDate" IS NULL OR m."startDate"::date<=$4) AND (m."endDate" IS NULL OR m."endDate"::date>=$4)))"#)
            .bind(&self.org).bind(id).bind(&self.user).bind(PgCivil(date)).fetch_optional(&mut *tx).await? else{return Ok(false)};
        if (date - today).num_days() != i64::from(r.try_get::<i32, _>("daysBefore")?) {
            return Ok(false);
        }
        if !store::team_features(tx, &self.org, r.try_get("teamId")?).await?.enabled["team_events"] {
            return Ok(false);
        }
        Ok(crate::events::generate_team_event_occurrences_value(&r.try_get("spec")?, &json!({"start":day,"end":day}))
            .is_ok_and(|v| v.iter().any(|o| o.start_date == date)))
    }

    async fn valid_request(&self, tx: &mut PgConnection, id: &str, today: chrono::NaiveDate) -> Result<bool> {
        let Some(r)=sqlx::query(r#"SELECT r."userId",r.status::text,r.version,r."startDate",r."backupUserId",u."managerId",t."managerId" AS manager
            FROM "LeaveRequest" r JOIN "User" u ON u.id=r."userId" AND u."organizationId"=$1
            LEFT JOIN "Team" t ON t.id=u."primaryTeamId" AND t."organizationId"=$1 WHERE r."organizationId"=$1 AND r.id=$2"#)
            .bind(&self.org).bind(id).fetch_optional(&mut *tx).await? else{return Ok(false)};
        let version: i32 = r.try_get("version")?;
        if self.version.is_some_and(|v| v != version) {
            return Ok(false);
        }
        let status: &str = r.try_get("status")?;
        let owner = r.try_get::<&str, _>("userId")? == self.user;
        if self.event == "approval_requested" {
            if status != "PENDING" || owner {
                return Ok(false);
            }
            return Ok(sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "ApprovalStep" s JOIN "LeaveRequest" r ON r.id=s."leaveRequestId" AND r."organizationId"=$1 WHERE r.id=$2 AND s.status='PENDING' AND s."approverUserId"=$3)"#)
                .bind(&self.org).bind(id).bind(&self.user).fetch_one(tx).await?);
        }
        if let Some(reminder) = parse_decision_reminder(&self.event) {
            if owner || json!(reminder.status) != status {
                return Ok(false);
            }
            let step=sqlx::query_as::<_,(String,String)>(r#"SELECT s.id,s."approverUserId" FROM "ApprovalStep" s JOIN "LeaveRequest" r ON r.id=s."leaveRequestId" AND r."organizationId"=$1 WHERE r.id=$2 AND s.status='PENDING' AND s."requestVersion"=$3 ORDER BY s.sequence,s.id LIMIT 1"#)
                .bind(&self.org).bind(id).bind(version).fetch_optional(&mut *tx).await?;
            let Some((step, approver)) = step else { return Ok(false) };
            if self.source.split(':').nth(2) != Some(&step) {
                return Ok(false);
            }
            if reminder.escalation {
                return Ok(approver != self.user
                    && acl::active_permissions(tx, &self.org, &self.user, false)
                        .await?
                        .is_some_and(|p| p.contains("request.approve.any")));
            }
            return Ok(approver == self.user);
        }
        if self.event == "reminder_leave_j1" {
            if status != "APPROVED"
                || r.try_get::<&str, _>("startDate")? != today.succ_opt().ok_or_else(Problem::internal)?.to_string()
            {
                return Ok(false);
            }
            for key in ["backupUserId", "managerId", "manager"] {
                if r.try_get::<Option<&str>, _>(key)? == Some(&self.user) {
                    return Ok(true);
                }
            }
            return Ok(false);
        }
        Ok(self.event.starts_with("reminder_") || owner)
    }

    async fn recipient(&self, c: &Config, now: DateTime<Utc>) -> Result<Option<String>> {
        let mut tx = c.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
        let Some(row)=sqlx::query(r#"SELECT u.email,u."notifyApprovals",u."notifyReminders",u."notifyDecisions",o.timezone FROM "User" u JOIN "Organization" o ON o.id=u."organizationId" WHERE o.id=$1 AND u.id=$2 AND u.status='ACTIVE' AND u."deletedAt" IS NULL"#)
            .bind(&self.org).bind(&self.user).fetch_optional(&mut *tx).await? else{return Ok(None)};
        let pref = match email_preference(&self.event) {
            EmailPreference::NotifyApprovals => "notifyApprovals",
            EmailPreference::NotifyDecisions => "notifyDecisions",
            EmailPreference::NotifyReminders => "notifyReminders",
        };
        let address: String = row.try_get("email")?;
        if !row.try_get::<bool, _>(pref)? || address.is_empty() {
            return Ok(None);
        }
        let zone = row.try_get::<&str, _>("timezone")?.parse::<chrono_tz::Tz>().map_err(|_| Problem::internal())?;
        let today = now.with_timezone(&zone).date_naive();
        if self.event == "reminder_team_event" && !self.valid_event(&mut tx, today).await? {
            return Ok(None);
        }
        if let Some(id) = &self.request
            && !self.valid_request(&mut tx, id, today).await?
        {
            return Ok(None);
        }
        if self.event == "approval_requested" && self.request.is_none() {
            return Ok(None);
        }
        tx.commit().await?;
        Ok(Some(address))
    }

    async fn finish(&self, c: &Config, status: &str, error: Option<&str>) -> Result<bool> {
        let now = Utc::now().naive_utc();
        let next = now + Duration::milliseconds(email_retry_delay_ms(self.attempts.into()));
        let rows = sqlx::query(
            r#"UPDATE "EmailOutbox" SET status=$4::text::"EmailOutboxStatus","lastErrorCode"=$5,"updatedAt"=$6,
            "completedAt"=CASE WHEN $4='PENDING' THEN NULL ELSE $6 END,"lockedUntil"=NULL,"leaseToken"=NULL,
            "availableAt"=CASE WHEN $5='delivery_failed' THEN $7 ELSE "availableAt" END
            WHERE id=$1 AND "organizationId"=$2 AND "leaseToken"=$3 AND status='PROCESSING'"#,
        )
        .bind(&self.id)
        .bind(&self.org)
        .bind(&self.lease)
        .bind(status)
        .bind(error)
        .bind(PgCivil(now))
        .bind(PgCivil(next))
        .execute(&c.pool)
        .await?
        .rows_affected();
        Ok(rows == 1)
    }
}

async fn claim(c: &Config, scope: Option<&str>) -> Result<Option<Job>> {
    let now = Utc::now().naive_utc();
    sqlx::query(r#"UPDATE "EmailOutbox" e SET status='PROCESSING',"leaseToken"=$3,"lockedUntil"=$4,attempts=e.attempts+1,"updatedAt"=$1
        WHERE id=(SELECT c.id FROM "EmailOutbox" c WHERE ($2::text IS NULL OR c."organizationId"=$2)
        AND ((c.status='PENDING' AND c."availableAt"<=$1) OR (c.status='PROCESSING' AND c."lockedUntil"<=$1)) AND c."expiresAt">$1 AND c.attempts<$5
        ORDER BY c."availableAt",c.id FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING e.*"#)
        .bind(PgCivil(now)).bind(scope).bind(Uuid::new_v4().to_string()).bind(PgCivil(now+Duration::milliseconds(EMAIL_LEASE_MS))).bind(EMAIL_MAX_ATTEMPTS as i32)
        .fetch_optional(&c.pool).await?.map(Job::from_row).transpose()
}

async fn drain<F, Fut>(c: &Config, scope: Option<&str>, deliver: Option<F>) -> Result<Value>
where
    F: Fn(Mail) -> Fut,
    Fut: Future<Output = bool>,
{
    let now = Utc::now().naive_utc();
    let mut result = json!({"sent":0,"retried":0,"skipped":0,"expired":0,"failed":0});
    for (field, status, error) in [
        ("expired", "EXPIRED", "expired"),
        ("failed", "FAILED", "attempts_exhausted"),
        ("skipped", "SKIPPED", "smtp_not_configured"),
    ] {
        if field == "skipped" && deliver.is_some() {
            continue;
        }
        let count=sqlx::query(r#"UPDATE "EmailOutbox" SET status=$3::text::"EmailOutboxStatus","completedAt"=$1,"leaseToken"=NULL,"lockedUntil"=NULL,"lastErrorCode"=$4,"updatedAt"=$1
            WHERE ($2::text IS NULL OR "organizationId"=$2) AND (status='PENDING' OR (status='PROCESSING' AND "lockedUntil"<=$1))
            AND (($3='EXPIRED' AND "expiresAt"<=$1) OR ($3='FAILED' AND attempts>=$5) OR $3='SKIPPED')"#)
            .bind(PgCivil(now)).bind(scope).bind(status).bind(error).bind(EMAIL_MAX_ATTEMPTS as i32).execute(&c.pool).await?.rows_affected();
        result[field] = json!(count);
    }
    sqlx::query(r#"DELETE FROM "EmailOutbox" WHERE ($2::text IS NULL OR "organizationId"=$2) AND status IN ('SENT','EXPIRED','FAILED','SKIPPED') AND "completedAt"<$1"#)
        .bind(PgCivil(now-Duration::milliseconds(EMAIL_RETENTION_MS))).bind(scope).execute(&c.pool).await?;
    let Some(deliver) = deliver else { return Ok(result) };
    for _ in 0..EMAIL_BATCH_SIZE {
        let Some(job) = claim(c, scope).await? else { break };
        let delivery = async {
            let Some(to) = job.recipient(c, Utc::now()).await? else { return Ok::<_, Problem>(None) };
            let mail = job.compose(c, to, Utc::now().timestamp_millis())?;
            Ok(Some(tokio::time::timeout(std::time::Duration::from_secs(60), deliver(mail)).await.unwrap_or(false)))
        }
        .await;
        let (field, status, code) = match delivery {
            Ok(None) => ("skipped", "SKIPPED", Some("recipient_or_event_inactive")),
            Ok(Some(true)) => ("sent", "SENT", None),
            _ if job.attempts >= EMAIL_MAX_ATTEMPTS as i32 => ("failed", "FAILED", Some("delivery_failed")),
            _ => ("retried", "PENDING", Some("delivery_failed")),
        };
        if job.finish(c, status, code).await? {
            result[field] = json!(result[field].as_u64().unwrap_or_default() + 1)
        }
    }
    Ok(result)
}

/// Transport injecté pour les tests ou pour un traitement borné à une organisation.
pub async fn deliver_for<F, Fut>(c: &Config, org: &str, send: F) -> std::result::Result<Value, &'static str>
where
    F: Fn(Mail) -> Fut,
    Fut: Future<Output = bool>,
{
    drain(c, Some(org), Some(send)).await.map_err(|_| "Échec du traitement des courriels.")
}

async fn smtp(input: Mail) -> bool {
    use lettre::{
        AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor, transport::smtp::authentication::Credentials,
    };
    let get = |k: &str| std::env::var(k).unwrap_or_default();
    let host = get("SMTP_HOST");
    let port = get("SMTP_PORT").trim().parse::<u16>().unwrap_or(587);
    let secure = get("SMTP_SECURE") == "true";
    let Ok(builder) = (if secure {
        AsyncSmtpTransport::<Tokio1Executor>::relay(host.trim())
    } else {
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(host.trim())
    }) else {
        return false;
    };
    let mailer = builder
        .port(port)
        .credentials(Credentials::new(get("SMTP_USER").trim().into(), get("SMTP_PASS")))
        .timeout(Some(std::time::Duration::from_secs(60)))
        .build();
    let (Ok(from), Ok(to)) = (get("MAIL_FROM").trim().parse(), input.to.parse()) else { return false };
    let Ok(message) =
        Message::builder().from(from).to(to).subject(input.subject).message_id(Some(input.message_id)).body(input.text)
    else {
        return false;
    };
    mailer.send(message).await.is_ok()
}
pub(super) async fn run(c: &Config) -> Result<Value> {
    drain(c, None, config::smtp_configured().then_some(smtp)).await
}

pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    if !acl::effective(&mut tx, &u).await?.contains("user.manage") {
        return Err(Problem::denied("Accès réservé à l’administration."));
    }
    let (totals, latest) = overview(&mut tx, &u.org).await?;
    tx.commit().await?;
    let labels = [
        ("PENDING", "À envoyer"),
        ("PROCESSING", "En cours"),
        ("SENT", "Remis au serveur email"),
        ("SKIPPED", "Non envoyés"),
        ("EXPIRED", "Expirés"),
        ("FAILED", "En échec"),
    ];
    let detail = |s: &str| match s {
        "smtp_not_configured" => "Envoi email désactivé",
        "expired" => "Délai de livraison dépassé",
        "attempts_exhausted" => "Nombre maximal de tentatives atteint",
        "delivery_failed" => "Le serveur email n’a pas accepté la livraison",
        "recipient_or_event_inactive" => "Événement dépassé ou destinataire non éligible",
        _ => "Livraison non aboutie",
    };
    Ok(pages::layout(
        "Livraison des notifications",
        html! {
            (crate::web::pages::back_to_admin())
            h1{"Livraison des notifications"}
            p{"Suivi des événements email conservés pour votre organisation."}
            @if config::smtp_configured(){div.info-panel{"L’envoi e-mail est configuré."}}
            @else{div.reset-warning.delivery-warning{(icons::icon("TriangleAlert")) div{"L’envoi email n’est pas configuré. Les notifications restent disponibles dans Tempo. Les anciens emails ne seront pas envoyés en bloc lors de l’activation."}}}
            dl.delivery-counts{
                @for (code,label) in labels{
                    div{dt{(label)}dd{(totals.iter().find(|t|t.0==code).map_or(0,|t|t.1))}}
                }
            }
            h2 id="delivery-events"{"Derniers événements de livraison"}
            @if latest.is_empty(){p{"Aucun échec ni envoi ignoré enregistré."}}
            @else{section.delivery-events aria-labelledby="delivery-events"{
                @for (attempts,error,PgCivil(date),_) in latest{
                    div{span{(detail(&error))}span{(attempts)" tentative(s) · "(date.and_utc().with_timezone(&u.zone).format("%d/%m/%Y %H:%M"))}}
                }
            }}
            p{"Les messages dépassés expirent après 24 heures. Le statut de remise confirme l’acceptation par le serveur email, sans garantir la lecture ni l’arrivée dans la boîte de réception."}
            a href="/admin/notifications"{"Actualiser le suivi"}
        },
        true,
    ))
}

type Overview = (Vec<(String, i64)>, Vec<(i32, String, PgCivil<NaiveDateTime>, String)>);
async fn overview(tx: &mut PgConnection, org: &str) -> Result<Overview> {
    let totals = sqlx::query_as::<_, (String, i64)>(
        r#"SELECT status::text,count(*) FROM "EmailOutbox" WHERE "organizationId"=$1 GROUP BY status"#,
    )
    .bind(org)
    .fetch_all(&mut *tx)
    .await?;
    let latest=sqlx::query_as::<_,(i32,String,PgCivil<NaiveDateTime>,String)>(r#"SELECT attempts,"lastErrorCode","updatedAt",status::text FROM "EmailOutbox" WHERE "organizationId"=$1 AND "lastErrorCode" IS NOT NULL ORDER BY "updatedAt" DESC,id LIMIT 10"#)
        .bind(org).fetch_all(&mut *tx).await?;

    Ok((totals, latest))
}
pub(super) async fn status(c: &Config) -> Result<Value> {
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let orgs =
        sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Organization" ORDER BY id"#).fetch_all(&mut *tx).await?;
    let mut lines = Vec::new();
    for org in orgs {
        let (totals, errors) = overview(&mut tx, &org).await?;
        let counts =
            totals.into_iter().map(|(status, count)| json!({"status":status,"count":count})).collect::<Vec<_>>();
        let errors=errors.into_iter().map(|(attempts,code,PgCivil(time),status)|json!({"status":status,"attempts":attempts,"lastErrorCode":code,"updatedAt":time.and_utc().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)})).collect::<Vec<_>>();
        lines.push(json!({"organizationId":org,"counts":counts,"latestErrors":errors,"smtpConfigured":config::smtp_configured()}));
    }
    tx.commit().await?;
    for line in lines {
        println!("{line}");
    }
    Ok(Value::Null)
}

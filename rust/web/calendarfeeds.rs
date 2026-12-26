//! Un abonnement conserve au plus le périmètre accordé lors de sa création.
use super::*;
use crate::ics::{IcsEvent, build_ics_calendar};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum CalendarScope {
    Own,
    Team,
    Full,
}
impl CalendarScope {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Own => "OWN",
            Self::Team => "TEAM",
            Self::Full => "FULL",
        }
    }
    fn from_str(v: &str) -> Option<Self> {
        match v {
            "OWN" => Some(Self::Own),
            "TEAM" => Some(Self::Team),
            "FULL" => Some(Self::Full),
            _ => None,
        }
    }
}
pub(super) fn scope_for_calendar_permissions(perms: &std::collections::HashSet<&'static str>) -> CalendarScope {
    if perms.contains("calendar.view.all") {
        CalendarScope::Full
    } else if perms.contains("calendar.view.team") {
        CalendarScope::Team
    } else {
        CalendarScope::Own
    }
}
fn bound_calendar_scope(stored: CalendarScope, allowed: CalendarScope) -> CalendarScope {
    stored.min(allowed)
}
fn stamp(d: NaiveDateTime) -> String {
    d.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn digest(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}

pub(super) async fn active(tx: &mut PgConnection, u: &User) -> Result<Option<Value>> {
    let row=sqlx::query(r#"SELECT id,"createdAt","lastSeenAt" FROM "CalendarSubscription" WHERE "organizationId"=$1 AND "userId"=$2 AND "revokedAt" IS NULL ORDER BY "createdAt" DESC,id LIMIT 1"#).bind(&u.org).bind(&u.id).fetch_optional(tx).await?;
    row.map(|r|Ok(json!({"id":r.try_get::<String,_>("id")?,"createdAt":stamp(r.civil("createdAt")?),"lastSeenAt":r.optional_civil::<NaiveDateTime>("lastSeenAt")?.map(stamp),"revokedAt":null}))).transpose()
}
pub(super) async fn status(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.acquire().await?;
    Ok(Json(active(&mut tx, &u).await?).into_response())
}
async fn invalidate(tx: &mut PgConnection, u: &User) -> Result<bool> {
    let n=sqlx::query(r#"UPDATE "CalendarSubscription" SET "revokedAt"=now() WHERE "userId"=$1 AND "organizationId"=$2 AND "revokedAt" IS NULL"#)
 .bind(&u.id).bind(&u.org).execute(tx).await?.rows_affected();
    Ok(n > 0)
}
pub(super) async fn stop(tx: &mut PgConnection, u: &User) -> Result<()> {
    if invalidate(tx, u).await? {
        notify::audit(tx, &u.org, Some(&u.id), "calendar_subscription.revoke", "CalendarSubscription", "", json!({}))
            .await?;
    }
    Ok(())
}
pub(super) async fn revoke(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<StatusCode> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &u, |tx, u| Box::pin(stop(tx, u))).await?;
    Ok(StatusCode::NO_CONTENT)
}
pub(super) async fn issue(tx: &mut PgConnection, u: &User) -> Result<Value> {
    store::require_personal(tx, u, "calendar_subscriptions").await?;
    let scope = scope_for_calendar_permissions(&acl::effective(tx, u).await?).as_str();
    let token = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
    let id = Uuid::new_v4().simple().to_string();
    invalidate(tx, u).await?;
    let PgCivil(created):PgCivil<NaiveDateTime>=sqlx::query_scalar(r#"INSERT INTO "CalendarSubscription"(id,"organizationId","userId","tokenHash",scope) VALUES($1,$2,$3,$4,$5::text::"CalendarSubscriptionScope") RETURNING "createdAt""#)
 .bind(&id).bind(&u.org).bind(&u.id).bind(digest(&token)).bind(scope).fetch_one(&mut *tx).await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "calendar_subscription.create",
        "CalendarSubscription",
        &id,
        json!({"scope":scope}),
    )
    .await?;
    Ok(json!({"id":id,"createdAt":stamp(created),"token":token}))
}
pub(super) async fn create(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    let result = store::serializable(&app.config.pool, &u, |tx, u| Box::pin(issue(tx, u))).await?;
    Ok((StatusCode::CREATED, Json(result)).into_response())
}

// Les deux formats de calendrier externe partagent la même borne d'accès.
// Les paramètres sont l'organisation, le lecteur, le périmètre et les deux dates.
pub(super) const VISIBLE_PEOPLE: &str = r#"WITH teams AS (
 SELECT t.id,t.active,t."managerId"=$2 OR t.id=(SELECT "primaryTeamId" FROM "User" WHERE "organizationId"=$1 AND id=$2) OR (t.active AND EXISTS(
 SELECT FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=$2 AND
 (m."startDate" IS NULL OR m."startDate"::date<=$5) AND (m."endDate" IS NULL OR m."endDate"::date>=$4))) AS managed
 FROM "Team" t WHERE t."organizationId"=$1
 ), people AS (
 SELECT p.id,p."organizationId",p."firstName",p."lastName",p."avatarColor" FROM "User" p
 WHERE p."organizationId"=$1 AND p.status='ACTIVE' AND p."deletedAt" IS NULL AND
 (($3='OWN' AND p.id=$2) OR ($3='TEAM' AND (p.id=$2 OR p."managerId"=$2)) OR
 ($3<>'OWN' AND EXISTS (SELECT FROM teams t WHERE (CASE WHEN $3='FULL' THEN t.active ELSE t.managed END)
 AND (p."primaryTeamId"=t.id OR EXISTS (SELECT FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=p.id
 AND (m."startDate" IS NULL OR m."startDate"::date<=$5) AND (m."endDate" IS NULL OR m."endDate"::date>=$4))))))
 )"#;
async fn absences(
    tx: &mut PgConnection,
    u: &User,
    scope: CalendarScope,
    w: &eventstore::Window,
) -> Result<Vec<IcsEvent>> {
    // Les responsables directs sont inclus dans TEAM. FULL exige une équipe active
    // et OWN reste accessible aux personnes sans équipe.
    let rows = sqlx::query(&format!(
        r#"{VISIBLE_PEOPLE}
 SELECT r.id,r."startDate",r."endDate",r."startPart"::text,r."endPart"::text,
 p."firstName",p."lastName",CASE WHEN l."privacyLevel"='PUBLIC' THEN l.label ELSE 'Absent' END AS label
 FROM "LeaveRequest" r JOIN people p ON p.id=r."userId" AND p."organizationId"=r."organizationId"
 JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=r."organizationId"
 WHERE r."organizationId"=$1 AND r.status IN ('APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING')
 AND r."startDate"<=$5::date::text AND r."endDate">=$4::date::text
 ORDER BY r."startDate",r.id LIMIT 2000"#
    ))
    .bind(&u.org)
    .bind(&u.id)
    .bind(scope.as_str())
    .bind(PgCivil(w.start))
    .bind(PgCivil(w.end))
    .fetch_all(tx)
    .await?;
    rows.into_iter()
        .map(|r| {
            Ok(IcsEvent {
                uid: format!("tempo-{}@tempo.estrasse.fr", r.try_get::<String, _>("id")?),
                summary: format!(
                    "{} {} — {}",
                    r.try_get::<String, _>("firstName")?,
                    r.try_get::<String, _>("lastName")?,
                    r.try_get::<String, _>("label")?
                ),
                start_date: r.try_get::<&str, _>("startDate")?.parse().map_err(|_| Problem::internal())?,
                end_date: r.try_get::<&str, _>("endDate")?.parse().map_err(|_| Problem::internal())?,
                start_part: eventstore::parse_part(r.try_get("startPart")?)?,
                end_part: eventstore::parse_part(r.try_get("endPart")?)?,
            })
        })
        .collect()
}
async fn render(tx: &mut PgConnection, u: &User, scope: CalendarScope, feed: bool) -> Result<Response> {
    let now = Utc::now();
    let start = now.with_timezone(&u.zone).date_naive() - chrono::Days::new(60);
    let end = NaiveDate::from_ymd_opt(2100, 12, 31).ok_or_else(Problem::internal)?;
    let window = eventstore::validated_window(start, end)?;
    let mut events = absences(tx, u, scope, &window).await?;
    let n = events.len();
    let items = eventstore::visible(tx, u, &window, scope.as_str(), None, now).await?;
    events.extend(items.into_iter().take(2000).map(|w| {
        let o = w.occurrence;
        IcsEvent {
            uid: format!("tempo-team-event-{}-{}@tempo.estrasse.fr", w.event.id, o.start_date),
            summary: format!("Équipe — {}", w.event.title),
            start_date: o.start_date,
            end_date: o.end_date,
            start_part: o.start_part,
            end_part: o.end_part,
        }
    }));
    let (action, subject, mode) = if feed {
        ("export.calendar_subscription", "CalendarSubscription", "inline")
    } else {
        ("export.calendar_ics", "export", "attachment")
    };
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        action,
        subject,
        "",
        json!({"count":events.len(),"absenceCount":n,"teamEventCount":events.len()-n,"scope":scope.as_str()}),
    )
    .await?;
    let body = build_ics_calendar(&events, "Tempo — équipe et absences", now) + "\r\n";
    Ok((
        [
            (header::CONTENT_TYPE, "text/calendar; charset=utf-8".to_string()),
            (header::CONTENT_DISPOSITION, format!("{mode}; filename=\"tempo-calendrier.ics\"")),
        ],
        body,
    )
        .into_response())
}
pub(super) async fn export(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").execute(&mut *tx).await?;
    store::require_personal(&mut tx, &u, "exports").await?;
    let scope = scope_for_calendar_permissions(&acl::effective(&mut tx, &u).await?);
    let res = render(&mut tx, &u, scope, false).await?;
    tx.commit().await?;
    Ok(res)
}
async fn resolve(tx: &mut PgConnection, hash: &str) -> Result<Response> {
    let missing = || StatusCode::NOT_FOUND.into_response();
    let Some(r)=sqlx::query(r#"SELECT s.id,s."userId",s."organizationId",s.scope::text,
 u.id AS owner,u.role::text,u."mustChangePassword",u."firstName",u."lastName",u."displayName",u.email,u."birthDate",u."birthdayVisible",
 t.id AS team,o.timezone,o.settings,o."messagingEnabled",f."values" AS flags,f."legacyDefaults"
 FROM "CalendarSubscription" s JOIN "Organization" o ON o.id=s."organizationId"
 LEFT JOIN "OrganizationFeatureConfig" f ON f."organizationId"=o.id
 LEFT JOIN "User" u ON u.id=s."userId" AND u."organizationId"=s."organizationId" AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND NOT u."mustChangePassword"
 LEFT JOIN "Team" t ON t.id=u."primaryTeamId" AND t."organizationId"=o.id
 WHERE s."tokenHash"=$1 AND s."revokedAt" IS NULL FOR UPDATE OF s"#).bind(hash).fetch_optional(&mut *tx).await? else{return Ok(missing())};
    let org: String = r.try_get("organizationId")?;
    let id: String = r.try_get("id")?;
    if r.try_get::<Option<String>, _>("owner")?.is_none() {
        sqlx::query(r#"UPDATE "CalendarSubscription" SET "revokedAt"=now() WHERE id=$1 AND "organizationId"=$2"#)
            .bind(id)
            .bind(org)
            .execute(tx)
            .await?;
        return Ok(missing());
    }
    let u = auth::actor(&r, r.try_get("userId")?, org, r.try_get("email")?)?;
    if store::personal_features(tx, &u, false).await?.enabled.get("calendar_subscriptions") != Some(&true) {
        return Ok(missing());
    }
    let stored = CalendarScope::from_str(r.try_get("scope")?).ok_or_else(Problem::internal)?;
    let scope = bound_calendar_scope(stored, scope_for_calendar_permissions(&acl::effective(tx, &u).await?));
    sqlx::query(r#"UPDATE "CalendarSubscription" SET "lastSeenAt"=now() WHERE id=$1 AND "organizationId"=$2"#)
        .bind(id)
        .bind(&u.org)
        .execute(&mut *tx)
        .await?;
    render(tx, &u, scope, true).await
}
pub(super) async fn feed(State(app): State<App>, uri: axum::http::Uri) -> Result<Response> {
    let key = uri.path().rsplit('/').next().unwrap_or_default();
    if key.len() != 43 || !key.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }
    store::serializable(&app.config.pool, &digest(key), |tx, h| Box::pin(resolve(tx, h))).await
}

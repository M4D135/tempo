use super::*;
use axum::{Form, response::Redirect};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use sqlx::Row;
use std::time::Duration;

#[derive(Clone)]
pub(super) struct User {
    pub id: String,
    pub org: String,
    pub role: String,
    pub must_change: bool,
    pub first: String,
    pub last: String,
    pub display: Option<String>,
    pub email: String,
    pub team: Option<String>,
    pub birth: Option<String>,
    pub birthday_visible: bool,
    pub zone: chrono_tz::Tz,
    pub settings: Value,
    pub messaging: bool,
}
impl User {
    pub fn require(u: Option<Self>) -> Result<Self> {
        match u {
            None => Err(Problem(
                StatusCode::UNAUTHORIZED,
                "Authentification requise",
                "Authentification requise.".into(),
                None,
            )),
            Some(u) if u.must_change => {
                Err(Problem::denied("Vous devez choisir un nouveau mot de passe avant de continuer."))
            }
            Some(u) => Ok(u),
        }
    }
}
fn digest(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn session_id(c: &Config, h: &HeaderMap) -> Option<String> {
    h.get_all(header::COOKIE).iter().filter_map(|s| s.to_str().ok()).flat_map(|s| s.split(';')).find_map(|s| {
        let (name, value) = s.trim().split_once('=')?;
        (name == c.cookie && !value.is_empty()).then(|| digest(value))
    })
}
fn cookie(c: &Config, value: &str, ttl: u64) -> Result<axum::http::HeaderValue> {
    format!(
        "{}={value}; Max-Age={ttl}; Path=/; HttpOnly; SameSite=Lax{}",
        c.cookie,
        if c.secure { "; Secure" } else { "" }
    )
    .parse()
    .map_err(|_| Problem::internal())
}
fn local_admin(c: &Config, email: &str, org: &str, slug: &str) -> bool {
    c.environment == "dev"
        && c.authority == Authority::Client
        && !c.admin_org.is_empty()
        && (c.admin_org == org || c.admin_org == slug)
        && !c.admin_login.is_empty()
        && c.admin_login == email.trim().to_lowercase()
}
pub(super) async fn resolve(c: &Config, h: &HeaderMap) -> Result<Option<User>> {
    let Some(sid) = session_id(c, h) else { return Ok(None) };
    let row=sqlx::query(r#"SELECT s."subjectVersion",s."expiresAt" <= (now() AT TIME ZONE 'UTC') AS expired,
        u.id,u."organizationId",u.role::text,u."isSuperAdmin",u."mustChangePassword",u."firstName",u."lastName",u."displayName",u.email,u."birthDate",u."birthdayVisible",
        u.status='ACTIVE' AND u."deletedAt" IS NULL AS active, u."identitySource",u."identitySubjectId",
        u."passwordHash" IS NOT NULL AS credential,t.id AS team,o.slug,o.timezone,o.settings,o."messagingEnabled",f."values" AS flags,f."legacyDefaults"
        FROM "Session" s JOIN "User" u ON s."userId"=u.id JOIN "Organization" o ON o.id=u."organizationId"
        LEFT JOIN "OrganizationFeatureConfig" f ON f."organizationId"=o.id LEFT JOIN "Team" t ON t.id=u."primaryTeamId" AND t."organizationId"=o.id WHERE s.id=$1"#)
        .bind(&sid).fetch_optional(&c.pool).await?;
    let Some(r) = row else { return Ok(None) };
    if r.try_get::<bool, _>("expired")? {
        sqlx::query(r#"DELETE FROM "Session" WHERE id=$1"#).bind(&sid).execute(&c.pool).await?;
        return Ok(None);
    }
    let id: String = r.try_get("id")?;
    let org: String = r.try_get("organizationId")?;
    let email: String = r.try_get("email")?;
    let founder: bool = r.try_get("isSuperAdmin")?;
    let subject: Option<&str> = r.try_get("identitySubjectId")?;
    let source: &str = r.try_get("identitySource")?;
    let mut valid: bool = r.try_get("active")?;
    if valid && c.authority != Authority::Local {
        valid =
            if source == "dev-local" && subject.is_none() && founder && r.try_get("credential")? {
                local_admin(c, &email, &org, r.try_get("slug")?)
            } else if let ("shared", Some(sub), Some(version)) =
                (source, subject, r.try_get::<Option<i32>, _>("subjectVersion")?)
            {
                if c.authority == Authority::Host {
                    sqlx::query_scalar(
                    r#"SELECT EXISTS(SELECT FROM "IdentitySubject" WHERE id=$1 AND status='ACTIVE' AND version=$2)"#,
                ).bind(sub).bind(version).fetch_one(&c.pool).await?
                } else {
                    c.client()?.valid(sub, version).await
                }
            } else {
                false
            };
    }
    if !valid {
        sqlx::query(r#"DELETE FROM "Session" WHERE "userId"=$1"#).bind(id).execute(&c.pool).await?;
        return Ok(None);
    }
    Ok(Some(actor(&r, id, org, email)?))
}

pub(super) fn actor(r: &sqlx::postgres::PgRow, id: String, org: String, email: String) -> Result<User> {
    Ok(User {
        id,
        org,
        email,
        role: r.try_get("role")?,
        must_change: r.try_get("mustChangePassword")?,
        first: r.try_get("firstName")?,
        last: r.try_get("lastName")?,
        display: r.try_get("displayName")?,
        team: r.try_get("team")?,
        birth: r.try_get("birthDate")?,
        birthday_visible: r.try_get("birthdayVisible")?,
        zone: r.try_get::<&str, _>("timezone")?.parse().map_err(|_| Problem::internal())?,
        settings: r.try_get("settings")?,
        messaging: crate::features::messaging(
            r.try_get::<Option<Value>, _>("flags")?.unwrap_or_default(),
            &r.try_get::<Option<Value>, _>("legacyDefaults")?.unwrap_or_default(),
            r.try_get("messagingEnabled")?,
        ),
    })
}

#[derive(Deserialize)]
pub(super) struct Credentials {
    #[serde(alias = "login")]
    email: String,
    password: String,
    next: Option<String>,
}
pub(super) use crate::people::is_acceptable_login as acceptable;
pub(super) async fn login(State(app): State<App>, h: HeaderMap, Form(form): Form<Credentials>) -> Result<Response> {
    let c = &app.config;
    let target = form.next.as_deref().and_then(pages::local_path);
    let invalid = || pages::login_error("Identifiants incorrects.", target);
    let email = form.email.trim().to_lowercase();
    if form.email.encode_utf16().count() > 320
        || !acceptable(&email)
        || form.password.encode_utf16().count() > 200
        || form.password.is_empty()
    {
        return Ok(invalid());
    }
    let account = limit::key("login", &email, "");
    let addr = limit::key("login-ip", &limit::ip(&h), "");
    if app.limits.count(account) >= 10 || app.limits.count(addr) >= 10 {
        return Ok(pages::login_error("Trop de tentatives. Réessayez dans quelques minutes.", target));
    }
    let fail = || {
        let window = Duration::from_secs(900);
        if app.limits.take(addr, u32::MAX, window).unwrap_or_default() > 3 {
            let _ = app.limits.take(account, u32::MAX, window);
        }
        invalid()
    };
    let dev = c.authority == Authority::Client && c.environment == "dev" && c.admin_login == email;
    let (session, must_change) = if c.authority == Authority::Client && !dev {
        let Some(principal) = c.client()?.authenticate(&email, &form.password).await? else { return Ok(fail()) };
        let found = store::serializable(&c.pool, &(c, &principal, &h), |tx, (c, principal, h)| {
            Box::pin(async move {
                let Some(user) = remote::account(tx, c, principal).await? else { return Ok(None) };
                let action = if user.created { "auth.login_self_provisioned" } else { "auth.login" };
                let session = open(tx, c, h, &user.id, &user.org, Some(principal.version), action).await?;
                Ok(Some((session, user.must_change)))
            })
        })
        .await?;
        let Some(result) = found else { return Ok(fail()) };
        result
    } else {
        let host = c.authority == Authority::Host;
        let lookup = if host {
            r#"SELECT u.id,u."organizationId",
              CASE WHEN u."identitySource"='shared' AND s.status='ACTIVE' AND s.email=$1 THEN s."passwordHash"
                   WHEN u."identitySource"='local' AND u."identitySubjectId" IS NULL THEN u."passwordHash" END,
              s.version FROM "User" u LEFT JOIN "IdentitySubject" s ON s.id=u."identitySubjectId"
              WHERE (u."identitySource"='shared' AND s.email=$1) OR (u."identitySource"='local' AND u.email=$1)
              ORDER BY (u."identitySource"='shared') DESC LIMIT 1"#
        } else {
            r#"SELECT id,"organizationId","passwordHash",NULL::integer FROM "User" WHERE email=$1"#
        };
        let row = sqlx::query_as::<_, (String, String, Option<String>, Option<i32>)>(lookup)
            .bind(&email)
            .fetch_optional(&c.pool)
            .await?;
        let proof = row.as_ref().and_then(|r| r.2.clone());
        let verified = identity::matches_password(form.password, proof).await?;
        let Some((id, org, Some(hash), mut version)) = row.filter(|_| verified) else { return Ok(fail()) };
        let mut tx = c.pool.begin().await?;
        let fresh=sqlx::query(r#"SELECT u."mustChangePassword",o.slug,u."isSuperAdmin" AND u."identitySource"='dev-local' AND u."identitySubjectId" IS NULL AS admin,
            u."identitySubjectId",u."identitySource",COALESCE(u."passwordHash"=$3 AND u.email=$4,false) AS unchanged FROM "User" u JOIN "Organization" o ON u."organizationId"=o.id
            WHERE u.id=$1 AND o.id=$2 AND u.status='ACTIVE' AND u."deletedAt" IS NULL FOR UPDATE OF u"#)
            .bind(&id).bind(&org).bind(&hash).bind(&email).fetch_optional(&mut *tx).await?;
        let Some(fresh) = fresh else { return Ok(fail()) };
        if dev && !(fresh.try_get::<bool, _>("admin")? && local_admin(c, &email, &org, fresh.try_get("slug")?)) {
            return Ok(fail());
        }
        let unchanged: bool = fresh.try_get("unchanged")?;
        if host {
            match (fresh.try_get::<&str, _>("identitySource")?, fresh.try_get::<Option<&str>, _>("identitySubjectId")?)
            {
                ("shared", Some(subject)) => {
                    let proof=sqlx::query(r#"SELECT id FROM "IdentitySubject" WHERE id=$1 AND email=$2 AND "passwordHash"=$3 AND version=$4 AND status='ACTIVE' FOR UPDATE"#)
                        .bind(subject).bind(&email).bind(&hash).bind(version).fetch_optional(&mut *tx).await?;
                    if proof.is_none() {
                        return Ok(fail());
                    }
                }
                ("local", None) if unchanged => {
                    version = migrate_local(&mut tx, &id, &org, &email, &hash).await?;
                    if version.is_none() {
                        return Ok(fail());
                    }
                }
                _ => return Ok(fail()),
            }
        } else if !unchanged {
            return Ok(fail());
        }
        let action = if dev { "auth.login_local_admin" } else { "auth.login" };
        let session = open(&mut tx, c, &h, &id, &org, version, action).await?;
        tx.commit().await?;
        (session, fresh.try_get::<bool, _>("mustChangePassword")?)
    };
    app.limits.clear(account);
    let next = if must_change { "/mot-de-passe-provisoire" } else { target.unwrap_or("/") };
    Ok(([(header::SET_COOKIE, session)], Redirect::to(next)).into_response())
}

async fn migrate_local(
    tx: &mut sqlx::PgConnection,
    id: &str,
    org: &str,
    email: &str,
    hash: &str,
) -> Result<Option<i32>> {
    let added=sqlx::query(r#"INSERT INTO "IdentitySubject"(id,email,"passwordHash","passwordChangedAt","updatedAt") VALUES($1,$2,$3,now(),now()) ON CONFLICT(email) DO NOTHING"#)
        .bind(Uuid::new_v4().simple().to_string()).bind(email).bind(hash).execute(&mut *tx).await?.rows_affected();
    let Some((subject,version))=sqlx::query_as::<_,(String,i32)>(r#"SELECT id,version FROM "IdentitySubject" s WHERE email=$1 AND "passwordHash"=$2 AND status='ACTIVE' AND NOT EXISTS (SELECT FROM "User" WHERE "identitySubjectId"=s.id) FOR UPDATE"#)
        .bind(email).bind(hash).fetch_optional(&mut *tx).await? else{return Ok(None)};
    sqlx::query(r#"UPDATE "User" SET "identitySubjectId"=$1,"identitySource"='shared',"updatedAt"=now() WHERE id=$2 AND "organizationId"=$3"#).bind(subject).bind(id).bind(org).execute(&mut *tx).await?;
    let action = if added == 1 { "identity.subject_migrated" } else { "identity.subject_linked" };
    notify::audit(tx, org, Some(id), action, "user", id, json!({})).await?;
    Ok(Some(version))
}

pub(super) async fn create_session(
    tx: &mut sqlx::PgConnection,
    c: &Config,
    h: &HeaderMap,
    id: &str,
    version: Option<i32>,
) -> Result<axum::http::HeaderValue> {
    let agent =
        h.get(header::USER_AGENT).and_then(|s| s.to_str().ok()).map(|s| s.chars().take(255).collect::<String>());
    let token = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
    let session = cookie(c, &token, c.ttl)?;
    sqlx::query(r#"INSERT INTO "Session"(id,"userId","subjectVersion","expiresAt","userAgent") VALUES($1,$2,$3,(now() AT TIME ZONE 'UTC') + $4 * interval '1 second',$5)"#)
        .bind(digest(&token)).bind(id).bind(version).bind(c.ttl as f64).bind(agent).execute(&mut *tx).await?;

    Ok(session)
}
pub(super) async fn open(
    tx: &mut sqlx::PgConnection,
    c: &Config,
    h: &HeaderMap,
    id: &str,
    org: &str,
    version: Option<i32>,
    action: &str,
) -> Result<axum::http::HeaderValue> {
    let session = create_session(tx, c, h, id, version).await?;
    sqlx::query(r#"INSERT INTO "AuditEvent"(id,"organizationId","actorId",action,"subjectType","subjectId") VALUES($1,$2,$3,$4,'user',$3)"#)
        .bind(Uuid::new_v4().simple().to_string()).bind(org).bind(id).bind(action).execute(&mut *tx).await?;
    Ok(session)
}
pub(super) async fn logout(State(app): State<App>, h: HeaderMap) -> Result<Response> {
    let c = &app.config;
    if let Some(sid) = session_id(c, &h) {
        sqlx::query(r#"DELETE FROM "Session" WHERE id=$1"#).bind(sid).execute(&c.pool).await?;
    }
    Ok(([(header::SET_COOKIE, cookie(c, "", 0)?)], Redirect::to("/login")).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identifiers() {
        for id in ["admin", "a", "a.b-c_d", "nom@exemple.fr"] {
            assert!(acceptable(id))
        }
        for id in ["", "a@b", "a@@b.c", "a@.com", "_abc", "admin ", "ab-", "A", "é"] {
            assert!(!acceptable(id))
        }
    }
}

#[derive(Deserialize)]
pub(super) struct Change {
    current: String,
    next: String,
    confirm: String,
}
pub(super) async fn change(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    h: HeaderMap,
    Form(input): Form<Change>,
) -> Result<Response> {
    let c = &app.config;
    let (Some(u), Some(sid)) = (u, session_id(c, &h)) else { return Ok(Redirect::to("/login").into_response()) };
    let form = pages::password_form;
    if input.current.is_empty() {
        return Ok(form("Mot de passe actuel requis."));
    }
    if !(10..=200).contains(&input.next.encode_utf16().count()) {
        return Ok(form("Le nouveau mot de passe doit faire entre 10 et 200 caractères."));
    }
    if input.next != input.confirm {
        return Ok(form("La confirmation ne correspond pas."));
    }
    let bad = || form("Mot de passe actuel incorrect.");
    let (subject,hash)=sqlx::query_as::<_,(Option<String>,Option<String>)>(r#"SELECT "identitySubjectId","passwordHash" FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL"#).bind(&u.id).bind(&u.org).fetch_one(&c.pool).await?;
    let hash = if let Some(ref sub) = subject {
        if c.authority != Authority::Host {
            return Ok(form(
                "Votre mot de passe est commun aux deux environnements. Changez-le depuis l’environnement principal.",
            ));
        }
        sqlx::query_scalar(r#"SELECT "passwordHash" FROM "IdentitySubject" WHERE id=$1 AND status='ACTIVE'"#)
            .bind(sub)
            .fetch_one(&c.pool)
            .await?
    } else {
        hash
    };
    let Some(hash) = hash else { return Ok(bad()) };
    let proof = hash.clone();
    let result = tokio::task::spawn_blocking(move || {
        if bcrypt::verify(input.current, &proof).unwrap_or_default() {
            Some(bcrypt::hash(input.next, 12))
        } else {
            None
        }
    })
    .await
    .map_err(|_| Problem::internal())?;
    let Some(next) = result else { return Ok(bad()) };
    let next = next.map_err(|_| Problem::internal())?;
    let mut tx = c.pool.begin().await?;
    let locked=sqlx::query(r#"SELECT u.id FROM "User" u JOIN "Session" s ON s."userId"=u.id WHERE u.id=$1 AND u."organizationId"=$2 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND s.id=$3 AND s."expiresAt">now() AT TIME ZONE 'UTC' AND u."identitySubjectId" IS NOT DISTINCT FROM $4 FOR UPDATE OF u,s"#).bind(&u.id).bind(&u.org).bind(&sid).bind(&subject).fetch_optional(&mut *tx).await?;
    if locked.is_none() {
        return Ok(bad());
    }
    let version = if let Some(sub) = subject {
        let version:Option<i32>=sqlx::query_scalar(r#"UPDATE "IdentitySubject" SET "passwordHash"=$1,version=version+1,"passwordChangedAt"=now(),"updatedAt"=now() WHERE id=$2 AND status='ACTIVE' AND "passwordHash"=$3 AND version=(SELECT "subjectVersion" FROM "Session" WHERE id=$4) RETURNING version"#).bind(next).bind(sub).bind(hash).bind(&sid).fetch_optional(&mut *tx).await?;
        let Some(version) = version else { return Ok(bad()) };
        sqlx::query(
            r#"UPDATE "User" SET "mustChangePassword"=false,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2"#,
        )
        .bind(&u.id)
        .bind(&u.org)
        .execute(&mut *tx)
        .await?;
        version
    } else {
        let updated=sqlx::query(r#"UPDATE "User" SET "mustChangePassword"=false,"passwordHash"=$1,"updatedAt"=now() WHERE id=$2 AND "organizationId"=$3 AND "passwordHash"=$4"#).bind(next).bind(&u.id).bind(&u.org).bind(hash).execute(&mut *tx).await?;
        if updated.rows_affected() != 1 {
            return Ok(bad());
        }
        0
    };
    sqlx::query(r#"UPDATE "Session" SET "subjectVersion"=$1 WHERE id=$2 AND "userId"=$3"#)
        .bind(version)
        .bind(&sid)
        .bind(&u.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(r#"DELETE FROM "Session" WHERE "userId"=$1 AND id<>$2"#)
        .bind(&u.id)
        .bind(sid)
        .execute(&mut *tx)
        .await?;
    sqlx::query(r#"INSERT INTO "AuditEvent"(id,"organizationId","actorId",action,"subjectType","subjectId") VALUES($1,$2,$3,'user.change_password','user',$3)"#)
        .bind(Uuid::new_v4().simple().to_string()).bind(u.org).bind(u.id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Redirect::to("/accueil").into_response())
}

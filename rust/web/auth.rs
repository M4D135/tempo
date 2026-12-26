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
        valid = if source == "dev-local" && subject.is_none() && founder && r.try_get("credential")? {
            local_admin(c, &email, &org, r.try_get("slug")?)
        } else if let ("shared", Some(sub), Some(version)) =
            (source, subject, r.try_get::<Option<i32>, _>("subjectVersion")?)
        {
            if c.authority != Authority::Host {
                return Err(Problem::unavailable());
            }
            sqlx::query_scalar(
                r#"SELECT EXISTS(SELECT FROM "IdentitySubject" WHERE id=$1 AND status='ACTIVE' AND version=$2)"#,
            )
            .bind(sub)
            .bind(version)
            .fetch_one(&c.pool)
            .await?
        } else {
            false
        };
    }
    if !valid {
        sqlx::query(r#"DELETE FROM "Session" WHERE "userId"=$1"#).bind(id).execute(&c.pool).await?;
        return Ok(None);
    }
    Ok(Some(User {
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
    }))
}

#[derive(Deserialize)]
pub(super) struct Credentials {
    #[serde(alias = "login")]
    email: String,
    password: String,
}
pub(super) fn acceptable(login: &str) -> bool {
    if login.encode_utf16().count() > 320 || login.chars().any(char::is_whitespace) {
        return false;
    }
    if let Some((local, domain)) = login.split_once('@') {
        return !local.is_empty()
            && !domain.contains('@')
            && domain.char_indices().any(|(i, c)| c == '.' && i > 0 && i + 1 < domain.len());
    }
    let edge = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    login.len() <= 64
        && login.bytes().next().is_some_and(edge)
        && login.bytes().next_back().is_some_and(edge)
        && login.bytes().all(|b| edge(b) || b"._-".contains(&b))
}
pub(super) async fn login(State(app): State<App>, h: HeaderMap, Form(form): Form<Credentials>) -> Result<Response> {
    let c = &app.config;
    let invalid = || pages::login_error("Identifiants incorrects.");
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
        return Ok(pages::login_error("Trop de tentatives. Réessayez dans quelques minutes."));
    }
    let fail = || {
        let window = Duration::from_secs(900);
        if app.limits.take(addr, u32::MAX, window).unwrap_or_default() > 3 {
            let _ = app.limits.take(account, u32::MAX, window);
        }
        invalid()
    };
    let dev = c.authority == Authority::Client && c.environment == "dev" && c.admin_login == email;
    if c.authority == Authority::Client && !dev {
        return Err(Problem::unavailable());
    }
    let host = c.authority == Authority::Host;
    let lookup = if host {
        r#"SELECT u.id,u."organizationId",s."passwordHash",s.version FROM "IdentitySubject" s JOIN "User" u ON u."identitySubjectId"=s.id WHERE s.email=$1 AND u."identitySource"='shared' AND s.status='ACTIVE'"#
    } else {
        r#"SELECT id,"organizationId","passwordHash",NULL::integer FROM "User" WHERE email=$1"#
    };
    let row = sqlx::query_as::<_, (String, String, Option<String>, Option<i32>)>(lookup)
        .bind(&email)
        .fetch_optional(&c.pool)
        .await?;
    let hash = row.as_ref().and_then(|r| r.2.clone());
    let verified = tokio::task::spawn_blocking(move || match hash {
        Some(hash) => bcrypt::verify(form.password, &hash).unwrap_or(false),
        None => {
            let _ = bcrypt::hash(form.password, 12);
            false
        }
    })
    .await
    .map_err(|_| Problem::internal())?;
    let Some((id, org, Some(hash), version)) = row.filter(|_| verified) else { return Ok(fail()) };
    let mut tx = c.pool.begin().await?;
    let fresh=sqlx::query(r#"SELECT u."mustChangePassword",o.slug,u."isSuperAdmin" AND u."identitySource"='dev-local' AND u."identitySubjectId" IS NULL AS admin,
        u."identitySubjectId",u."identitySource" FROM "User" u JOIN "Organization" o ON u."organizationId"=o.id
        WHERE u.id=$1 AND o.id=$2 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND ($3 OR (u."passwordHash"=$4 AND u.email=$5)) FOR UPDATE OF u"#)
        .bind(&id).bind(&org).bind(host).bind(&hash).bind(&email).fetch_optional(&mut *tx).await?;
    let Some(fresh) = fresh else { return Ok(fail()) };
    if dev && !(fresh.try_get::<bool, _>("admin")? && local_admin(c, &email, &org, fresh.try_get("slug")?)) {
        return Ok(fail());
    }
    if host {
        if fresh.try_get::<&str, _>("identitySource")? != "shared" {
            return Ok(fail());
        }
        let proof=sqlx::query(r#"SELECT id FROM "IdentitySubject" WHERE id=$1 AND email=$2 AND "passwordHash"=$3 AND version=$4 AND status='ACTIVE' FOR UPDATE"#)
            .bind(fresh.try_get::<Option<&str>,_>("identitySubjectId")?).bind(&email).bind(hash).bind(version).fetch_optional(&mut *tx).await?;
        if proof.is_none() {
            return Ok(fail());
        }
    }
    let agent =
        h.get(header::USER_AGENT).and_then(|s| s.to_str().ok()).map(|s| s.chars().take(255).collect::<String>());
    let token = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
    let session = cookie(c, &token, c.ttl)?;
    sqlx::query(r#"INSERT INTO "Session"(id,"userId","subjectVersion","expiresAt","userAgent") VALUES($1,$2,$3,(now() AT TIME ZONE 'UTC') + $4 * interval '1 second',$5)"#)
        .bind(digest(&token)).bind(&id).bind(version).bind(c.ttl as f64).bind(agent).execute(&mut *tx).await?;
    let action = if dev { "auth.login_local_admin" } else { "auth.login" };
    sqlx::query(r#"INSERT INTO "AuditEvent"(id,"organizationId","actorId",action,"subjectType","subjectId") VALUES($1,$2,$3,$4,'user',$3)"#)
        .bind(Uuid::new_v4().simple().to_string()).bind(org).bind(id).bind(action).execute(&mut *tx).await?;
    tx.commit().await?;
    app.limits.clear(account);
    let next = if fresh.try_get("mustChangePassword")? { "/mot-de-passe-provisoire" } else { "/" };
    Ok(([(header::SET_COOKIE, session)], Redirect::to(next)).into_response())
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

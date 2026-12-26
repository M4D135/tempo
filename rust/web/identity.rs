//! Contrat interne d'autorité d'identité. Le rôle requis découle de la
//! route enregistrée. Une session web ne donne aucun droit sur cette API.
use super::*;
use crate::people::normalize_login;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, Row};
use std::{collections::HashMap, sync::Mutex, time::Duration};
use subtle::ConstantTimeEq;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Operation {
    Authenticate,
    Status,
    Create,
    Reset,
    Change,
    SetStatus,
    Delete,
    Email,
}
use Operation::*;
const OPERATIONS: &[(&str, Operation)] = &[
    ("/api/internal/identity/authenticate", Authenticate),
    ("/api/internal/identity/identities/get-status", Status),
    ("/api/internal/identity/identities", Create),
    ("/api/internal/identity/identities/set-password", Reset),
    ("/api/internal/identity/identities/change-password", Change),
    ("/api/internal/identity/identities/status", SetStatus),
    ("/api/internal/identity/identities/delete", Delete),
    ("/api/internal/identity/identities/set-email", Email),
];
pub(super) fn routes() -> Router<App> {
    OPERATIONS.iter().fold(Router::new(), |r, (path, _)| r.route(path, post(handle)))
}

pub(super) mod admin;
pub(super) mod migrate;
type DigestKey = [u8; 32];
fn digest(s: &str) -> DigestKey {
    Sha256::digest(s).into()
}
pub(super) struct Settings {
    host: bool,
    dev_password: Option<String>,
    read: Option<DigestKey>,
    write: Option<DigestKey>,
    body: usize,
    limit: u32,
    block: Duration,
    window: Duration,
    failures: Mutex<HashMap<DigestKey, Failures>>,
}
struct Failures {
    count: u32,
    start: Instant,
    last: Instant,
}

impl Settings {
    pub(super) async fn prove_dev_admin(&self, hash: String) -> Result<bool> {
        if self.host || self.read.is_none() || self.write.is_some() {
            return Ok(false);
        }
        let Some(pw) = self.dev_password.clone() else { return Ok(false) };
        matches_password(pw, Some(hash)).await
    }
    pub(super) fn is_host(&self) -> bool {
        self.host
    }
    pub(super) fn read_only_client(&self) -> bool {
        !self.host && self.read.is_some() && self.write.is_none()
    }
    pub(super) fn dev_proof_input(&self) -> Option<String> {
        self.dev_password.clone().filter(|v| v.encode_utf16().count() >= 12)
    }
    pub(super) fn dev_configured(&self) -> bool {
        self.dev_password.is_some()
    }
    pub(super) fn load(get: &impl Fn(&str) -> String, dev: bool, host: bool) -> Self {
        let token = |k| {
            let v = get(k);
            let v = v.trim();
            (!v.is_empty()).then(|| digest(v))
        };
        let int = |k, n| get(k).trim().parse::<u32>().unwrap_or(n);
        Self {
            host,
            dev_password: (dev && !host)
                .then(|| get("TEMPO_DEV_ADMIN_PASSWORD").trim().to_owned())
                .filter(|v| !v.is_empty()),
            read: token("TEMPO_IDENTITY_AUTHORITY_TOKEN"),
            write: token("TEMPO_IDENTITY_HOST_TOKEN"),
            body: int("TEMPO_IDENTITY_MAX_BODY_BYTES", 8192) as usize,
            limit: int("TEMPO_IDENTITY_AUTH_RATE_LIMIT", 20),
            block: Duration::from_millis(int("TEMPO_IDENTITY_AUTH_BLOCK_MS", 60000).into()),
            window: Duration::from_millis(int("TEMPO_IDENTITY_AUTH_RATE_WINDOW_MS", 300000).into()),
            failures: Mutex::new(HashMap::new()),
        }
    }

    fn authorize(&self, op: Operation, h: &HeaderMap) -> std::result::Result<(), Reply> {
        let Some(read) = self.read else { return Err(fail(503, "authority_not_configured")) };
        let mutation = !matches!(op, Authenticate | Status);
        if mutation && self.write.is_none_or(|key| bool::from(key.ct_eq(&read))) {
            return Err(fail(503, "mutations_disabled"));
        }
        let incoming = h
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().split_once(char::is_whitespace))
            .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
            .map(|(_, data)| data.trim())
            .unwrap_or_default();
        let fingerprint = digest(incoming);
        let write_ok = self.write.is_some_and(|k| bool::from(k.ct_eq(&fingerprint)));
        if write_ok || (!mutation && bool::from(read.ct_eq(&fingerprint))) {
            Ok(())
        } else {
            Err(fail(403, "forbidden"))
        }
    }
    fn blocked(&self, key: DigestKey, n: u32) -> bool {
        if n == 0 {
            return false;
        }
        let map = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        map.get(&key).is_some_and(|v| {
            v.start.elapsed() <= self.window && v.count >= n && (v.count == 1 || v.last.elapsed() < self.block)
        })
    }
    fn record(&self, target: DigestKey, origin: DigestKey, status: StatusCode) {
        let mut map = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        if status.is_success() {
            map.remove(&target);
            return;
        }
        if status != StatusCode::UNAUTHORIZED {
            return;
        }
        let now = Instant::now();
        for key in [target, origin] {
            if map.len() >= 10000 {
                map.retain(|_, v| v.start.elapsed() <= self.window);
                if map.len() >= 10000 {
                    let mut keys = map.iter().map(|(key, v)| (v.last, *key)).collect::<Vec<_>>();
                    keys.sort_unstable();
                    for (_, key) in keys.into_iter().take(5000) {
                        map.remove(&key);
                    }
                }
            }
            let entry = map.entry(key).or_insert(Failures { count: 0, start: now, last: now });
            if entry.start.elapsed() > self.window {
                entry.count = 0;
                entry.start = now
            }
            entry.count = entry.count.saturating_add(1);
            entry.last = now;
        }
    }
}

type Reply = (StatusCode, Json<Value>);
fn fail(code: u16, msg: &'static str) -> Reply {
    (StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), Json(json!({"error":msg})))
}
fn ok(value: Value) -> Reply {
    (StatusCode::OK, Json(value))
}
fn invalid() -> Reply {
    fail(400, "invalid_input")
}
fn unknown() -> Reply {
    fail(404, "unknown_subject")
}
fn conflict() -> Reply {
    fail(409, "subject_exists")
}
fn rejected() -> Reply {
    fail(401, "invalid_credentials")
}

async fn handle(State(app): State<App>, path: MatchedPath, req: Request) -> Reply {
    let c = &app.config;
    if c.authority != Authority::Host {
        return fail(404, "not_found");
    }
    let Some(&(_, op)) = OPERATIONS.iter().find(|t| t.0 == path.as_str()) else {
        return fail(404, "unknown_operation");
    };
    let auth = &c.identity;
    if let Err(r) = auth.authorize(op, req.headers()) {
        return r;
    }
    if req
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|n| n.to_str().ok())
        .and_then(|n| n.parse::<u64>().ok())
        .is_some_and(|n| n > auth.body as u64)
    {
        return fail(413, "payload_too_large");
    }
    let origin = limit::key("identity-origin", &limit::ip(req.headers()), path.as_str());
    let bytes = match axum::body::to_bytes(req.into_body(), auth.body).await {
        Ok(b) => b,
        Err(e) if std::error::Error::source(&e).is_some_and(|s| s.is::<http_body_util::LengthLimitError>()) => {
            return fail(413, "payload_too_large");
        }
        Err(_) => return fail(400, "unreadable_body"),
    };
    let Ok(data) = serde_json::from_slice::<Value>(&bytes) else { return fail(400, "invalid_json") };
    // La clé de limitation dépend uniquement du champ utilisé par la route.
    let key = if op == Authenticate {
        "login"
    } else if op == Create {
        "email"
    } else {
        "subjectId"
    };
    let name = normalize_login(data[key].as_str().unwrap_or_default());
    let target = limit::key("identity-target", &name, path.as_str());
    if auth.blocked(target, auth.limit) || auth.blocked(origin, auth.limit.saturating_mul(20)) {
        return fail(429, "rate_limited");
    }
    let reply = match dispatch(c, op, data).await {
        Ok(r) => r,
        Err(Problem(_, _, _, Some("unique_conflict"))) if matches!(op, Create | Email) => conflict(),
        Err(_) => fail(503, "authority_unavailable"),
    };
    auth.record(target, origin, reply.0);
    reply
}
fn field<'a>(v: &'a Value, k: &str, min: usize, max: usize) -> Option<&'a str> {
    v[k].as_str().filter(|s| (min..=max).contains(&s.encode_utf16().count()) && !s.contains('\0'))
}
pub(super) async fn hash(password: String) -> Result<String> {
    tokio::task::spawn_blocking(move || bcrypt::hash(password, 12))
        .await
        .map_err(|_| Problem::internal())?
        .map_err(|_| Problem::internal())
}
pub(super) async fn matches_password(password: String, proof: Option<String>) -> Result<bool> {
    tokio::task::spawn_blocking(move || match proof {
        Some(h) => bcrypt::verify(password, &h).unwrap_or(false),
        None => {
            let _ = bcrypt::hash(password, 12);
            false
        }
    })
    .await
    .map_err(|_| Problem::internal())
}
async fn dispatch(c: &Config, op: Operation, v: Value) -> Result<Reply> {
    let db = &c.pool;
    if op == Authenticate {
        let Some((login, password)) = field(&v, "login", 1, 320).zip(field(&v, "password", 1, 200)) else {
            return Ok(invalid());
        };
        let row = sqlx::query_as::<_, (String, String, i32, Option<String>, Option<String>)>(
            r#"SELECT s.id,s.email,s.version,s."passwordHash",o.slug FROM "IdentitySubject" s
            LEFT JOIN "User" u ON u."identitySubjectId"=s.id LEFT JOIN "Organization" o ON o.id=u."organizationId"
            WHERE s.email=$1 AND s.status='ACTIVE'"#,
        )
        .bind(normalize_login(login))
        .fetch_optional(db)
        .await?;
        let verified = matches_password(password.into(), row.as_ref().and_then(|r| r.3.clone())).await?;
        let Some((id, email, version, _, slug)) = row.filter(|_| verified) else { return Ok(rejected()) };
        let current:bool=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "IdentitySubject" WHERE id=$1 AND email=$2 AND version=$3 AND status='ACTIVE')"#)
            .bind(&id).bind(&email).bind(version).fetch_one(db).await?;
        if !current {
            return Ok(rejected());
        }
        return Ok(ok(json!({"subjectId":id,"email":email,"version":version,"organizationSlug":slug})));
    }
    if op == Create {
        let Some((email, pass)) = field(&v, "email", 3, 320).zip(field(&v, "password", 10, 200)) else {
            return Ok(invalid());
        };
        let email = normalize_login(email);
        if email.is_empty() {
            return Ok(conflict());
        }
        let proof = hash(pass.into()).await?;
        let id = Uuid::new_v4().simple().to_string();
        let inserted=sqlx::query(r#"INSERT INTO "IdentitySubject"(id,email,"passwordHash","passwordChangedAt","updatedAt") VALUES($1,$2,$3,now(),now()) ON CONFLICT(email) DO NOTHING"#)
            .bind(&id).bind(&email).bind(proof).execute(db).await?.rows_affected();
        if inserted == 0 {
            return Ok(conflict());
        }
        return Ok((StatusCode::CREATED, Json(json!({"subjectId":id}))));
    }
    let Some(id) = field(&v, "subjectId", 1, 64) else { return Ok(invalid()) };
    if op == Status {
        let row = sqlx::query_as::<_, (String, i32)>(r#"SELECT status,version FROM "IdentitySubject" WHERE id=$1"#)
            .bind(id)
            .fetch_optional(db)
            .await?;
        return Ok(row.map_or_else(unknown, |(status, version)| ok(json!({"status":status,"version":version}))));
    }
    let update = match op {
        Reset => {
            let Some(pass) = field(&v, "password", 10, 200) else { return Ok(invalid()) };
            Update::Password(hash(pass.into()).await?, None)
        }
        Change => {
            let Some((old, new)) = field(&v, "currentPassword", 1, 200).zip(field(&v, "newPassword", 10, 200)) else {
                return Ok(invalid());
            };
            Update::Password(hash(new.into()).await?, Some(old.to_owned()))
        }
        SetStatus => match v["status"].as_str() {
            Some(s @ ("ACTIVE" | "DISABLED")) => Update::Status(s.into()),
            _ => return Ok(invalid()),
        },
        Delete => Update::Delete,
        Email => {
            let Some(email) = field(&v, "email", 3, 320).map(normalize_login).filter(|s| !s.is_empty()) else {
                return Ok(invalid());
            };
            Update::Email(email)
        }
        _ => return Ok(invalid()),
    };
    store::serializable(db, &(id.to_string(), update), |tx, (id, update)| Box::pin(mutate(tx, id, update))).await
}

pub(super) enum Update {
    Password(String, Option<String>),
    Status(String),
    Delete,
    Email(String),
}

async fn mutate(tx: &mut PgConnection, id: &str, change: &Update) -> Result<Reply> {
    // Toujours verrouiller le compte avant l'identité, comme lors d'un
    // changement de mot de passe depuis le profil de l'hôte.
    let holder = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,"organizationId" FROM "User" WHERE "identitySubjectId"=$1 FOR UPDATE"#,
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) =
        sqlx::query(r#"SELECT status,"passwordHash",version FROM "IdentitySubject" WHERE id=$1 FOR UPDATE"#)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
    else {
        return Ok(unknown());
    };
    let status: &str = row.try_get("status")?;
    if status == "DELETED" && !matches!(change, Update::Password(_, Some(_))) {
        return Ok(unknown());
    }
    let (version, action) = match change {
        Update::Password(proof, old) => {
            if let Some(old) = old
                && (status != "ACTIVE" || !matches_password(old.clone(), row.try_get("passwordHash")?).await?)
            {
                return Ok(rejected());
            }
            let version=sqlx::query_scalar::<_,i32>(r#"UPDATE "IdentitySubject" SET "passwordHash"=$2,version=version+1,"passwordChangedAt"=now(),"updatedAt"=now() WHERE id=$1 RETURNING version"#).bind(id).bind(proof).fetch_one(&mut *tx).await?;
            if let Some((who, org)) = &holder {
                sqlx::query(r#"UPDATE "User" SET "passwordHash"=$3,"mustChangePassword"=$4,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND "identitySubjectId"=$5"#)
                    .bind(who).bind(org).bind(proof).bind(old.is_none()).bind(id).execute(&mut *tx).await?;
            }
            (version, if old.is_some() { "identity.password_changed" } else { "identity.password_reset" })
        }
        Update::Status(s) => {
            let version=sqlx::query_scalar::<_,i32>(r#"UPDATE "IdentitySubject" SET status=$2,version=version+1,"updatedAt"=now() WHERE id=$1 RETURNING version"#)
                .bind(id).bind(s).fetch_one(&mut *tx).await?;
            if let Some((who, org)) = &holder {
                sqlx::query(r#"UPDATE "User" SET status=$3::text::"UserStatus","updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND "identitySubjectId"=$4"#)
                    .bind(who).bind(org).bind(s).bind(id).execute(&mut *tx).await?;
            }
            (version, "identity.status_changed")
        }
        Update::Delete => {
            let version=sqlx::query_scalar::<_,i32>(r#"UPDATE "IdentitySubject" SET status='DELETED',"passwordHash"=NULL,version=version+1,"updatedAt"=now() WHERE id=$1 RETURNING version"#)
                .bind(id).fetch_one(&mut *tx).await?;
            if let Some((who, org)) = &holder {
                sqlx::query(r#"UPDATE "User" SET "identitySubjectId"=NULL,"identitySource"='local',"passwordHash"=NULL,status='DISABLED',"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND "identitySubjectId"=$3"#)
                    .bind(who).bind(org).bind(id).execute(&mut *tx).await?;
            }
            (version, "identity.deleted")
        }
        Update::Email(email) => {
            if let Some((who, org)) = &holder {
                sqlx::query(r#"UPDATE "User" SET email=$3,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND "identitySubjectId"=$4"#)
                    .bind(who).bind(org).bind(email).bind(id).execute(&mut *tx).await?;
            }
            sqlx::query(r#"UPDATE "IdentitySubject" SET email=$2,"updatedAt"=now() WHERE id=$1"#)
                .bind(id)
                .bind(email)
                .execute(&mut *tx)
                .await?;
            (row.try_get("version")?, "identity.email_changed")
        }
    };
    if let Some((_, org)) = &holder {
        notify::audit(tx, org, None, action, "identity_subject", id, json!({})).await?;
    }
    Ok(ok(json!({"version":version})))
}

pub(super) async fn admin_update(tx: &mut PgConnection, subject: &str, update: Update) -> Result<()> {
    let (status, _) = mutate(tx, subject, &update).await?;
    if status.is_success() {
        return Ok(());
    }
    Err(Problem::rule(
        StatusCode::CONFLICT,
        "identity_unknown",
        "Identité inconnue de l’autorité. Aucune modification appliquée.",
    ))
}

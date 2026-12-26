//! Client en lecture seule. La configuration ne peut définir que l'origine
//! et le préfixe de l'API interne. Aucune redirection, ni repli local.
use super::*;
use axum::http::HeaderValue;
use serde::Deserialize;
use sqlx::PgConnection;
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tower::ServiceExt;

pub(super) struct Client {
    base: Option<Url>,
    auth: Option<HeaderValue>,
    transport: Transport,
    cache: Mutex<HashMap<String, (Instant, StateValue)>>,
    ttl: Duration,
    grace: Duration,
    organization: Option<String>,
}
enum Transport {
    Http(reqwest::Client),
    Local(Router),
}
#[derive(Deserialize, Clone)]
struct StateValue {
    status: String,
    version: i32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Principal {
    pub subject_id: String,
    pub email: String,
    pub version: i32,
    pub organization_slug: Option<String>,
}
const MAX_RESPONSE: usize = 64 * 1024;
fn base(raw: &str) -> Option<Url> {
    let mut url = Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(url.path().trim_end_matches('/'), "" | "/api/internal/identity")
    {
        return None;
    }
    url.set_path("/api/internal/identity/");
    Some(url)
}

impl Client {
    pub(super) fn load(get: &impl Fn(&str) -> String) -> std::result::Result<Self, &'static str> {
        let ms = |k, n| Duration::from_millis(get(k).trim().parse::<u64>().unwrap_or(n));
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(ms("TEMPO_IDENTITY_AUTHORITY_TIMEOUT_MS", 4000))
            .build()
            .map_err(|_| "Client d’identité indisponible.")?;
        let login = get("TEMPO_IDENTITY_AUTHORITY_TOKEN");
        let auth = if login.trim().is_empty() {
            None
        } else {
            let mut h = HeaderValue::try_from(format!("Bearer {}", login.trim()))
                .map_err(|_| "Configuration de l’autorité invalide.")?;
            h.set_sensitive(true);
            Some(h)
        };
        let org = get("TEMPO_DEV_SELF_PROVISION_ORG").trim().to_lowercase();
        Ok(Self {
            auth,
            base: base(&get("TEMPO_IDENTITY_AUTHORITY_URL")),
            transport: Transport::Http(client),
            ttl: ms("TEMPO_IDENTITY_REVOCATION_TTL_MS", 30000),
            grace: ms("TEMPO_IDENTITY_REVOCATION_GRACE_MS", 60000),
            cache: Mutex::new(HashMap::new()),
            organization: (!org.is_empty() && org.encode_utf16().count() <= 200).then_some(org),
        })
    }

    async fn request(&self, op: &str, data: Value) -> Result<(StatusCode, Vec<u8>)> {
        let h = self.auth.as_ref().ok_or_else(Problem::unavailable)?;
        let url = self.base.as_ref().ok_or_else(Problem::unavailable)?.join(op).map_err(|_| Problem::unavailable())?;
        let bytes = serde_json::to_vec(&data).map_err(|_| Problem::internal())?;
        match &self.transport {
            Transport::Local(app) => {
                let req = axum::http::Request::builder()
                    .method("POST")
                    .uri(url.path())
                    .header(header::AUTHORIZATION, h)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(axum::body::Body::from(bytes))
                    .map_err(|_| Problem::unavailable())?;
                let res = app.clone().oneshot(req).await.map_err(|_| Problem::unavailable())?;
                Ok((
                    res.status(),
                    axum::body::to_bytes(res.into_body(), MAX_RESPONSE)
                        .await
                        .map_err(|_| Problem::unavailable())?
                        .to_vec(),
                ))
            }
            Transport::Http(client) => {
                let mut response = client
                    .post(url)
                    .header(header::AUTHORIZATION, h)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(bytes)
                    .send()
                    .await
                    .map_err(|_| Problem::unavailable())?;
                let mut out = Vec::new();
                while let Some(b) = response.chunk().await.map_err(|_| Problem::unavailable())? {
                    if b.len() > MAX_RESPONSE - out.len() {
                        return Err(Problem::unavailable());
                    }
                    out.extend_from_slice(&b)
                }
                Ok((response.status(), out))
            }
        }
    }
    pub(super) async fn authenticate(&self, login: &str, password: &str) -> Result<Option<Principal>> {
        let (status, body) = self.request("authenticate", json!({"login":login,"password":password})).await?;
        if status == StatusCode::UNAUTHORIZED {
            return Ok(None);
        }
        if status != StatusCode::OK {
            return Err(Problem::unavailable());
        }
        let mut v: Value = serde_json::from_slice(&body).map_err(|_| Problem::unavailable())?;
        if v.is_object() && !v["email"].is_string() {
            v["email"] = json!(login)
        }
        let p: Principal = serde_json::from_value(v).map_err(|_| Problem::unavailable())?;
        if p.version < 0
            || p.subject_id.is_empty()
            || p.subject_id.encode_utf16().count() > 64
            || p.email.is_empty()
            || p.email.encode_utf16().count() > 320
        {
            return Err(Problem::unavailable());
        }
        Ok(Some(p))
    }
    pub(super) async fn fresh(&self, id: &str, version: i32) -> Result<bool> {
        Ok(self.state(id).await?.is_some_and(|s| s.status == "ACTIVE" && s.version == version))
    }
    pub(super) async fn probe_absence(&self) -> Result<bool> {
        Ok(self.state(&format!("independent-preparation-{}", Uuid::new_v4())).await?.is_none())
    }
    pub(super) async fn reachable(&self) -> bool {
        self.state("probe-unavailable").await.is_ok()
    }
    async fn state(&self, subject: &str) -> Result<Option<StateValue>> {
        let (status, body) = self.request("identities/get-status", json!({"subjectId":subject})).await?;
        if status == StatusCode::NOT_FOUND {
            if serde_json::from_slice::<Value>(&body).ok().is_none_or(|v| v != json!({"error":"unknown_subject"})) {
                return Err(Problem::unavailable());
            }
            return Ok(None);
        }
        if status != StatusCode::OK {
            return Err(Problem::unavailable());
        }
        let v: StateValue = serde_json::from_slice(&body).map_err(|_| Problem::unavailable())?;
        if !matches!(v.status.as_str(), "ACTIVE" | "DISABLED" | "DELETED") || v.version < 0 {
            return Err(Problem::unavailable());
        }
        Ok(Some(v))
    }
    pub(super) async fn valid(&self, subject: &str, version: i32) -> bool {
        let now = Instant::now();
        let cache = || self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let hit = cache().get(subject).cloned();
        let valid = |state: &StateValue| state.status == "ACTIVE" && state.version == version;
        if let Some((at, v)) = &hit
            && at.elapsed() < self.ttl
            && v.version >= version
        {
            return valid(v);
        }
        match self.state(subject).await {
            Ok(Some(v)) => {
                let mut entries = cache();
                if let Some((stamp, latest)) = entries.get(subject)
                    && (*stamp > now || latest.version > v.version)
                {
                    return valid(latest);
                }
                if entries.len() >= 10000 {
                    entries.retain(|_, (stamp, _)| stamp.elapsed() < self.ttl.saturating_add(self.grace));
                }
                if entries.len() >= 10000 {
                    entries.clear();
                }
                let result = valid(&v);
                entries.insert(subject.to_string(), (now, v));
                result
            }
            Ok(None) => {
                cache().remove(subject);
                false
            }
            Err(_) => hit.is_some_and(|(at, v)| at.elapsed() < self.ttl.saturating_add(self.grace) && valid(&v)),
        }
    }
}

impl Config {
    /// Utilise le même protocole en mémoire, avec les mêmes contrôles de
    /// droits et de format. Aucun serveur n'a besoin d'écouter sur TCP.
    pub fn with_identity_router(mut self, app: Router) -> Self {
        if self.environment == "dev"
            && let Some(client) = self.remote.as_mut()
        {
            client.transport = Transport::Local(app)
        }
        self
    }
    pub(crate) async fn verify_absent_subject(&self, subject: &str) -> bool {
        let Ok(client) = self.client() else { return false };
        matches!(client.state(subject).await, Ok(None))
    }
    pub(super) fn client(&self) -> Result<&Client> {
        self.remote.as_ref().ok_or_else(Problem::unavailable)
    }
}

pub(super) struct Account {
    pub id: String,
    pub org: String,
    pub must_change: bool,
    pub created: bool,
}

pub(super) async fn account(tx: &mut PgConnection, c: &Config, p: &Principal) -> Result<Option<Account>> {
    if let Some((id,org,must_change,eligible))=sqlx::query_as::<_,(String,String,bool,bool)>(r#"SELECT id,"organizationId","mustChangePassword",
        status='ACTIVE' AND "deletedAt" IS NULL AND "identitySource"='shared' FROM "User" WHERE "identitySubjectId"=$1 FOR UPDATE"#)
        .bind(&p.subject_id).fetch_optional(&mut *tx).await?{
        return Ok(eligible.then_some(Account{id,org,must_change,created:false}))
    }
    if c.environment != "dev" {
        return Ok(None);
    }
    let (Some(org), Some(origin)) = (&c.client()?.organization, &p.organization_slug) else { return Ok(None) };
    let targets = sqlx::query_scalar::<_, String>(
        r#"SELECT id FROM "Organization" WHERE (id=$1 OR slug=$1) AND slug=$2 FOR SHARE"#,
    )
    .bind(org)
    .bind(origin)
    .fetch_all(&mut *tx)
    .await?;
    let [org] = targets.as_slice() else { return Ok(None) };
    let id = Uuid::new_v4().simple().to_string();
    let inserted=sqlx::query(r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","displayName",role,status,"isSuperAdmin","passwordHash","mustChangePassword","identitySubjectId","identitySource","updatedAt")
      VALUES($1,$2,$3,'Nouveau','compte','Nouveau compte','EMPLOYEE','ACTIVE',false,NULL,false,$4,'shared',now()) ON CONFLICT DO NOTHING"#)
        .bind(&id).bind(org).bind(&p.email).bind(&p.subject_id).execute(&mut *tx).await?.rows_affected();
    if inserted == 0 {
        return Ok(None);
    }
    notify::audit(tx, org, Some(&id), "identity.local_account_self_provisioned", "user", &id, json!({})).await?;
    Ok(Some(Account { id, org: org.clone(), must_change: false, created: true }))
}

#[derive(Deserialize)]
pub(super) struct LinkProof {
    login: String,
    password: String,
}

async fn link(
    tx: &mut PgConnection,
    c: &Config,
    u: &User,
    h: &HeaderMap,
    principal: &Principal,
) -> Result<HeaderValue> {
    use crate::people::normalize_login;
    let denied = || Problem::denied("Un compte d’administration ne peut pas être rattaché ainsi.");
    let Some((email,subject,privileged))=sqlx::query_as::<_,(String,Option<String>,bool)>(r#"SELECT email,"identitySubjectId","isSuperAdmin" OR role='ADMIN' FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL FOR UPDATE"#)
        .bind(&u.id).bind(&u.org).fetch_optional(&mut *tx).await? else{return Err(Problem::denied("Compte indisponible."))};
    let p = acl::effective(tx, u).await?;
    if privileged
        || admin::allowed(&p)
        || ["request.approve.any", "request.cancel.any", "request.view.all", "calendar.event.manage.all"]
            .iter()
            .any(|k| p.contains(k))
    {
        return Err(denied());
    }
    if subject.as_ref().is_some_and(|s| s != &principal.subject_id) {
        return Err(Problem::denied("Ce compte est déjà rattaché à une autre identité."));
    }
    if normalize_login(&email) != normalize_login(&principal.email) {
        return Err(Problem::denied("L’adresse authentifiée ne correspond pas à celle de ce compte."));
    }
    if !c
        .client()?
        .state(&principal.subject_id)
        .await?
        .is_some_and(|s| s.status == "ACTIVE" && s.version == principal.version)
    {
        return Err(Problem::denied("Identité indisponible."));
    }
    if subject.is_none() {
        sqlx::query(r#"UPDATE "User" SET "identitySource"='shared',"identitySubjectId"=$1,"passwordHash"=NULL,"mustChangePassword"=false,"updatedAt"=now() WHERE id=$2 AND "organizationId"=$3"#)
            .bind(&principal.subject_id).bind(&u.id).bind(&u.org).execute(&mut *tx).await?;
        notify::audit(tx, &u.org, Some(&u.id), "identity.subject_bound_by_proof", "user", &u.id, json!({})).await?;
    }
    sqlx::query(r#"DELETE FROM "Session" WHERE "userId"=$1"#).bind(&u.id).execute(&mut *tx).await?;
    auth::open(tx, c, h, &u.id, &u.org, Some(principal.version), "auth.login").await
}

pub(super) async fn attach(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    h: HeaderMap,
    axum::Form(form): axum::Form<LinkProof>,
) -> Result<Response> {
    let u = User::require(u)?;
    let c = &app.config;
    if c.environment != "dev" || c.authority != Authority::Client {
        return Err(Problem::denied("Rattachement non disponible."));
    }
    let login = crate::people::normalize_login(&form.login);
    if !(3..=320).contains(&login.encode_utf16().count()) || !(1..=200).contains(&form.password.encode_utf16().count())
    {
        return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_input", "Saisie invalide."));
    }
    let Some(principal) = c.client()?.authenticate(&login, &form.password).await? else {
        return Err(Problem::denied("Identifiant ou mot de passe incorrect dans l’environnement principal."));
    };
    let cookie =
        store::serializable(&c.pool, &(c, &u, &h, &principal), |tx, (c, u, h, p)| Box::pin(link(tx, c, u, h, p)))
            .await?;
    Ok(([(header::SET_COOKIE, cookie)], axum::response::Redirect::to("/profil")).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn only_unknown_subject_proves_absence() {
        for (error, allowed) in [("unknown_subject", true), ("not_found", false)] {
            let mut client = Client::load(&|k| match k {
                "TEMPO_IDENTITY_AUTHORITY_TOKEN" => Uuid::new_v4().simple().to_string(),
                "TEMPO_IDENTITY_AUTHORITY_URL" => "https://identity.invalid".into(),
                _ => String::new(),
            })
            .unwrap();
            client.transport = Transport::Local(
                Router::new().fallback(move || async move { (StatusCode::NOT_FOUND, Json(json!({"error":error}))) }),
            );
            assert_eq!(matches!(client.probe_absence().await, Ok(true)), allowed);
        }
    }
    #[test]
    fn internal_api_prefix_is_fixed() {
        for value in ["https://example.test", "https://example.test/api/internal/identity/"] {
            assert_eq!(base(value).unwrap().as_str(), "https://example.test/api/internal/identity/");
        }
        for value in [
            "",
            "file:///tmp/a",
            "https://example.test/other",
            "https://example.test/?x",
            "https://example.test/#other",
            "https://user@example.test",
        ] {
            assert!(base(value).is_none());
        }
    }
}

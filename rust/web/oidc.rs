//! Connexion OpenID Connect sans création implicite de compte.
use super::*;
use axum::{extract::Query, http::HeaderValue, response::Redirect};
use chrono::Utc;
use serde::Deserialize;
use sqlx::PgConnection;
use tokens::Flow;
pub(super) mod settings;
mod tokens;
mod transport;
type Checked<T> = std::result::Result<T, &'static str>;
pub(super) struct Settings {
    sealing: tokens::Sealing,
    environment: Value,
    transport: transport::Client,
}
impl Settings {
    pub fn load(get: &impl Fn(&str) -> String) -> Checked<Self> {
        Ok(Self {
            sealing: tokens::Sealing::new(&get("SSO_SECRET_KEY")),
            environment: json!({"issuer":get("OIDC_ISSUER_URL"),"clientId":get("OIDC_CLIENT_ID"),"clientSecret":get("OIDC_CLIENT_SECRET"),"scopes":get("OIDC_SCOPES")}),
            transport: transport::Client::new()?,
        })
    }
}
impl Config {
    /// Fournisseur de test sans écoute réseau.
    #[doc(hidden)]
    pub fn with_oidc_router(mut self, router: Router) -> Self {
        self.oidc.transport.local = Some(router);
        self
    }
}
#[derive(PartialEq)]
struct Provider {
    org: String,
    issuer: String,
    client: String,
    secret: String,
    scopes: String,
    redirect: String,
}

async fn resolve(tx: &mut PgConnection, c: &Config) -> Result<Option<Provider>> {
    let active = sqlx::query_as::<_, (String, Value)>(
        r#"SELECT id,settings->'sso' FROM "Organization" WHERE settings->'sso'->'enabled'='true'::jsonb LIMIT 2"#,
    )
    .fetch_all(&mut *tx)
    .await?;
    if active.len() > 1 {
        return Ok(None);
    }
    if let Some((id, v)) = active.into_iter().next()
        && let Some(p) = settings::provider(id, &v, c)
    {
        return Ok(Some(p));
    }
    if c.oidc.environment["issuer"] == "" {
        return Ok(None);
    }
    let mut ids =
        sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Organization" LIMIT 2"#).fetch_all(&mut *tx).await?;
    Ok(if ids.len() == 1 { settings::provider(ids.remove(0), &c.oidc.environment, c) } else { None })
}
async fn load(c: &Config) -> Checked<Provider> {
    let mut conn = c.pool.acquire().await.map_err(|_| "unavailable")?;
    resolve(&mut conn, c).await.map_err(|_| "unavailable")?.ok_or("inactive")
}
pub(super) async fn active(c: &Config) -> bool {
    load(c).await.is_ok()
}
fn cookie(c: &Config, value: &str, age: u16) -> HeaderValue {
    let secure = if c.secure { "; Secure" } else { "" };
    let mut h = HeaderValue::try_from(format!(
        "tempo_oidc_state={value}; Path=/; Max-Age={age}; HttpOnly; SameSite=Lax{secure}"
    ))
    .expect("cookie base64url");
    h.set_sensitive(true);
    h
}
fn failed(code: &str) -> Response {
    Redirect::temporary(&format!("/login?sso={code}")).into_response()
}
async fn begin(c: &Config) -> Checked<Response> {
    let p = load(c).await?;
    let m = c.oidc.transport.discover(&p.issuer).await?;
    let flow = Flow::new(&p, Utc::now().timestamp());
    let mut url = transport::external(&m.authorization_endpoint)?;
    let challenge = tokens::digest(&flow.code_verifier);
    let params = [
        ("response_type", "code"),
        ("client_id", &p.client),
        ("redirect_uri", &p.redirect),
        ("scope", &p.scopes),
        ("state", &flow.state),
        ("nonce", &flow.nonce),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
    ];
    let others = url
        .query_pairs()
        .filter(|(k, _)| !params.iter().any(|(key, _)| k == key))
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect::<Vec<_>>();
    url.query_pairs_mut().clear().extend_pairs(others).extend_pairs(params);
    let mut response = Redirect::temporary(url.as_str()).into_response();
    response.headers_mut().insert(header::SET_COOKIE, cookie(c, &flow.encode(&p), 600));
    Ok(response)
}
pub(super) async fn start(State(app): State<App>) -> Response {
    begin(&app.config).await.unwrap_or_else(failed)
}
#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct Callback {
    code: String,
    state: String,
    error: String,
}
async fn identity(c: &Config, p: &Provider, h: &HeaderMap, query: Callback) -> Checked<tokens::Account> {
    if !query.error.is_empty() {
        return Err("provider");
    }
    if query.code.is_empty() || query.state.is_empty() {
        return Err("missing_code");
    }
    let value = h
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|s| s.trim().strip_prefix("tempo_oidc_state="))
        .ok_or("missing_state")?;
    let flow = Flow::decode(p, value, &query.state, Utc::now().timestamp())?;
    let service = &c.oidc.transport;
    let m = service.discover(&p.issuer).await?;
    let token = service.exchange(&m, p, &flow, &query.code).await?;
    let check = |keys: &[Value]| tokens::verify(p, &token, keys, &flow.nonce, Utc::now().timestamp());
    let keys = service.keys(&m.jwks_uri, false).await?;
    match check(&keys) {
        Err("unknown_key") => check(service.keys(&m.jwks_uri, true).await?.as_slice()),
        other => other,
    }
}
async fn complete(c: &Config, p: &Provider, h: &HeaderMap, who: tokens::Account) -> Result<Checked<HeaderValue>> {
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE").execute(&mut *tx).await?;
    if resolve(&mut tx, c).await?.as_ref() != Some(p) {
        return Ok(Err("bad_state"));
    }
    let id=sqlx::query_scalar::<_,String>(r#"SELECT id FROM "User" WHERE "organizationId"=$1 AND email=$2 AND status='ACTIVE' AND "deletedAt" IS NULL FOR SHARE"#)
        .bind(&p.org).bind(&who.email).fetch_optional(&mut *tx).await?;
    let Some(id) = id else { return Ok(Err("unknown_account")) };
    // Un jeton externe ne fournit aucune version du sujet de l’autorité partagée.
    if c.authority != Authority::Local {
        return Ok(Err("shared_authority"));
    }
    let session = auth::create_session(&mut tx, c, h, &id, None).await?;
    notify::audit(&mut tx, &p.org, Some(&id), "auth.login_oidc", "user", &id, json!({"subject":who.subject})).await?;
    tx.commit().await?;
    Ok(Ok(session))
}
async fn finish(c: &Config, h: &HeaderMap, q: Callback) -> Checked<Response> {
    let p = load(c).await?;
    let outcome = match identity(c, &p, h, q).await {
        Ok(who) => complete(c, &p, h, who).await.unwrap_or(Err("unavailable")),
        Err(code) => Err(code),
    };
    match outcome {
        Ok(session) => {
            let mut r = Redirect::temporary("/accueil").into_response();
            r.headers_mut().insert(header::SET_COOKIE, session);
            Ok(r)
        }
        Err(code) => {
            let (category, redirect) = match code {
                "missing_state" | "bad_state" | "malformed_state" | "expired_state" => ("state_rejected", "state"),
                "provider" => ("provider_error", code),
                "exchange" => ("exchange_failed", code),
                "unknown_account" | "missing_code" | "email_unverified" | "no_email" | "no_id_token"
                | "unavailable" | "shared_authority" => (code, code),
                _ => ("token_rejected", code),
            };
            if let Ok(mut tx) = c.pool.acquire().await {
                let _ = notify::audit(
                    &mut tx,
                    &p.org,
                    None,
                    "auth.login_failed",
                    "user",
                    "",
                    json!({"reason":category,"ip":limit::ip(h),"code":code}),
                )
                .await;
            }
            Err(redirect)
        }
    }
}
pub(super) async fn callback(State(app): State<App>, h: HeaderMap, Query(query): Query<Callback>) -> Response {
    let c = &app.config;
    let mut r = finish(c, &h, query).await.unwrap_or_else(failed);
    r.headers_mut().append(header::SET_COOKIE, cookie(c, "", 0));
    r
}

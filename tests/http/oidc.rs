use super::*;
use axum::{
    Form, Json,
    http::HeaderMap,
    routing::{get as route, post as submit},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD as B64},
};
use ring::{
    rand::SystemRandom,
    signature::{self, KeyPair},
};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};
use tempo::web::Config;
use url::Url;

const ISSUER: &str = "https://login.example.invalid";
const START: &str = "/api/auth/oidc/start";
const CALLBACK: &str = "/api/auth/oidc/callback";
const ADMIN: &str = "/admin/sso";

#[derive(Default)]
struct Idp {
    discovery: AtomicUsize,
    keys: AtomicUsize,
    verifier: Mutex<String>,
    nonce: Mutex<String>,
    email: Mutex<String>,
    secret: String,
}
impl Idp {
    fn provider(self: &Arc<Self>) -> Router {
        let rng = SystemRandom::new();
        let scheme = &signature::ECDSA_P256_SHA256_FIXED_SIGNING;
        let pk = signature::EcdsaKeyPair::generate_pkcs8(scheme, &rng).unwrap();
        let pair = Arc::new(signature::EcdsaKeyPair::from_pkcs8(scheme, pk.as_ref(), &rng).unwrap());
        let point = pair.public_key().as_ref();
        let key = json!({"kty":"EC","crv":"P-256","kid":"current","x":B64.encode(&point[1..33]),"y":B64.encode(&point[33..])});
        let (discovery, keys, token) = (self.clone(), self.clone(), self.clone());
        Router::new().route("/.well-known/openid-configuration",route(move ||async move{
            discovery.discovery.fetch_add(1,Ordering::SeqCst);
            Json(json!({"issuer":ISSUER,"authorization_endpoint":format!("{ISSUER}/authorize?lang=fr"),"token_endpoint":format!("{ISSUER}/exchange"),"jwks_uri":format!("{ISSUER}/keys")}))
        })).route("/keys",route(move ||async move {
            let count=keys.keys.fetch_add(1,Ordering::SeqCst);
            let mut k=key;
            if count==0{k["kid"]=json!("retired")}
            Json(json!({"keys":[k]}))
        })).route("/exchange",submit(move |headers:HeaderMap,Form(data):Form<HashMap<String,String>>|async move{
            assert!(headers[header::AUTHORIZATION]==format!("Basic {}",STANDARD.encode(format!("tempo:{}",token.secret))));
            assert_eq!(data["grant_type"],"authorization_code");
            assert_eq!(data["redirect_uri"],format!("http://localhost:3000{CALLBACK}"));
            assert!(B64.encode(Sha256::digest(data["code_verifier"].as_bytes()))==*token.verifier.lock().unwrap());
            let code=data["code"].as_str();
            let now=chrono::Utc::now().timestamp();
            let mut claims=json!({"iss":ISSUER,"sub":"alice","nonce":*token.nonce.lock().unwrap(),"aud":["tempo","secondary"],"azp":"tempo","iat":now,"exp":now+120,"email":*token.email.lock().unwrap(),"email_verified":true});
            match code{
               "unverified"=>claims["email_verified"]=json!(false),
               "audience"=>{claims.as_object_mut().unwrap().remove("azp");},
               "nonce"=>claims["nonce"]=json!(id()),
               "expired"=>claims["exp"]=json!(now-80),
               _=>{}
            }
            let kid=if code=="unknown"{"other"}else{"current"};
            let signed=format!("{}.{}",B64.encode(json!({"alg":"ES256","kid":kid}).to_string()),B64.encode(claims.to_string()));
            let sig=pair.sign(&SystemRandom::new(),signed.as_bytes()).unwrap();
            let mut signature=sig.as_ref().to_vec();
            if code=="invalid"{signature[0]^=1}
            Json(json!({"id_token":format!("{signed}.{}",B64.encode(signature))}))
        }))
    }
    async fn start(&self, app: &Router) -> (String, String) {
        let res = get(app, START, "").await;
        assert_eq!(res.status, 307);
        assert!(res.headers[header::SET_COOKIE].to_str().unwrap().contains("HttpOnly; SameSite=Lax"));
        assert_eq!(res.headers["referrer-policy"], "no-referrer");
        let u = Url::parse(res.headers[header::LOCATION].to_str().unwrap()).unwrap();
        assert_eq!(u.host_str(), Some("login.example.invalid"));
        let q = u.query_pairs().collect::<HashMap<_, _>>();
        assert_eq!(q["lang"], "fr");
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["scope"], "openid email profile");
        *self.verifier.lock().unwrap() = q["code_challenge"].to_string();
        *self.nonce.lock().unwrap() = q["nonce"].to_string();
        (res.cookie(), q["state"].to_string())
    }
    async fn callback(&self, app: &Router, code: &str) -> Reply {
        let (cookie, state) = self.start(app).await;
        get(app, &format!("{CALLBACK}?code={code}&state={state}"), &cookie).await
    }
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn single_tenant_scoping_settings_and_signed_login() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let provider = Arc::new(Idp { secret: id(), ..Default::default() });
    let key = STANDARD.encode(rand::random::<[u8; 32]>());
    let conf = Config::from_values(|name| match name {
        "DATABASE_URL" => test_url(),
        "TEMPO_ENV" => "dev".into(),
        "APP_BASE_URL" => "http://localhost:3000".into(),
        "SSO_SECRET_KEY" => key.clone(),
        "OIDC_ISSUER_URL" => ISSUER.into(),
        "OIDC_CLIENT_ID" => "tempo".into(),
        "OIDC_CLIENT_SECRET" => provider.secret.clone(),
        _ => String::new(),
    })
    .unwrap()
    .with_oidc_router(provider.provider());
    let app = router(conf);
    assert_eq!(get(&app, START, "").await.headers[header::LOCATION], "/login?sso=inactive");
    assert_eq!(get(&app, ADMIN, &t.cookie).await.status, 403);
    t.promote().await;
    let save = |client: &str, secret: &str| {
        post(
            &app,
            ADMIN,
            &t.manager_cookie,
            format!("enabled=on&issuer={ISSUER}/&clientId={client}&clientSecret={secret}"),
        )
    };
    for (fields, detail) in [
        ("enabled=on&scopes=profile", "Pour activer le SSO, renseignez au moins l’émetteur et l’identifiant client."),
        ("scopes=profile", "Les scopes doivent contenir « openid »."),
        ("issuer=http://example.invalid", "L’URL de l’émetteur doit commencer par https://"),
        ("issuer=https://localhost", "L’émetteur doit être une adresse https publique"),
    ] {
        let rejected = post(&app, ADMIN, &t.manager_cookie, fields.into()).await;
        assert_eq!(rejected.status, 422);
        assert!(rejected.body.contains(detail));
    }
    let missing = save("tempo", "").await;
    assert_eq!(missing.status, 422);
    assert!(missing.body.contains("Pour activer le SSO, renseignez aussi le secret client."));
    assert_eq!(save("tempo", &provider.secret).await.status, 303);
    let sealed = || {
        sqlx::query_scalar::<_, String>(r#"SELECT settings->'sso'->>'clientSecret' FROM "Organization" WHERE id=$1"#)
            .bind(&t.org)
            .fetch_one(&t.db)
    };
    let storage = sealed().await.unwrap();
    assert!(storage.starts_with("enc:v1:") && !storage.contains(&provider.secret));
    let view = get(&app, ADMIN, &t.manager_cookie).await;
    assert!(view.status == 200 && !view.body.contains(&storage) && !view.body.contains(&provider.secret));
    assert!(get(&app, "/login", "").await.body.contains(START));
    for (query, reason, category) in
        [("error=access_denied", "provider", "provider_error"), ("state=unused", "missing_code", "missing_code")]
    {
        let rejected = get(&app, &format!("{CALLBACK}?{query}"), "").await;
        assert_eq!(rejected.headers[header::LOCATION], format!("/login?sso={reason}"));
        assert_eq!(rejected.headers.get_all(header::SET_COOKIE).iter().count(), 1);
        assert!(rejected.headers[header::SET_COOKIE].to_str().unwrap().contains("Max-Age=0"));
        let logged = sqlx::query_scalar::<_, i64>(
            r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND action='auth.login_failed' AND data->>'reason'=$2"#,
        ).bind(&t.org).bind(category).fetch_one(&t.db).await.unwrap();
        assert_eq!(logged, 1);
    }
    let (cookie, state) = provider.start(&app).await;
    assert_eq!(save("changed", "").await.status, 303);
    assert!(sealed().await.unwrap() == storage);
    let r = get(&app, &format!("{CALLBACK}?state={state}&code=login"), &cookie).await;
    assert_eq!(r.headers[header::LOCATION], "/login?sso=state");
    assert_eq!(save("tempo", "").await.status, 303);
    *provider.email.lock().unwrap() = other.owner.clone();
    assert_eq!(provider.callback(&app, "login").await.headers[header::LOCATION], "/login?sso=unknown_account");
    *provider.email.lock().unwrap() = t.owner.to_uppercase();
    for (code, expected) in [
        ("unverified", "email_unverified"),
        ("nonce", "bad_nonce"),
        ("audience", "bad_audience"),
        ("expired", "expired"),
        ("unknown", "unknown_key"),
        ("invalid", "bad_signature"),
    ] {
        let r = provider.callback(&app, code).await;
        assert_eq!(r.headers[header::LOCATION], format!("/login?sso={expected}"));
        assert!(r.headers[header::SET_COOKIE].to_str().unwrap().contains("Max-Age=0"));
    }
    let r = provider.callback(&app, "login").await;
    assert_eq!(r.headers[header::LOCATION], "/accueil");
    assert_eq!(r.headers.get_all(header::SET_COOKIE).iter().count(), 2);
    assert_eq!(get(&app, "/api/v1/me", &r.cookie()).await.status, 200);
    assert_eq!(provider.keys.load(Ordering::SeqCst), 2);
    assert_eq!(provider.discovery.load(Ordering::SeqCst), 1);
    let audit: Value = sqlx::query_scalar(
        r#"SELECT data FROM "AuditEvent" WHERE "organizationId"=$1 AND "actorId"=$2 AND action='auth.login_oidc'"#,
    )
    .bind(&t.org)
    .bind(&t.owner)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(audit, json!({"subject":"alice"}));
    assert_eq!(post(&app, ADMIN, &t.manager_cookie, "enabled=false".into()).await.status, 303);
}

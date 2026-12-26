use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, header},
};
use serde_json::Value;
use tempo::web::Config;
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

pub fn config(db: &str, limit: &str) -> Config {
    Config::from_values(|key| {
        match key {
            "DATABASE_URL" => db,
            "TEMPO_ENV" => "dev",
            "APP_BASE_URL" => "http://localhost:3000",
            "API_RATE_LIMIT_MAX" => limit,
            _ => "",
        }
        .into()
    })
    .unwrap()
}
pub struct Reply {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: String,
}
impl Reply {
    pub fn json(&self) -> Value {
        serde_json::from_str(&self.body).expect("Réponse JSON")
    }
    pub fn cookie(&self) -> String {
        self.headers[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_string()
    }
}
pub async fn send(app: &Router, uri: &str, cookie: &str, form: Option<String>, origin: Option<&str>) -> Reply {
    let mut req = Request::builder().uri(uri).header("host", "localhost:3000");
    if let Some(origin) = origin {
        req = req.header(header::ORIGIN, origin)
    }
    if !cookie.is_empty() {
        req = req.header(header::COOKIE, cookie)
    }
    if form.is_some() {
        let content = if form.as_deref().is_some_and(|s| s.starts_with('{')) {
            "application/json"
        } else {
            "application/x-www-form-urlencoded"
        };
        req = req.method("POST").header(header::CONTENT_TYPE, content)
    }
    let response = app.clone().oneshot(req.body(Body::from(form.unwrap_or_default())).unwrap()).await.unwrap();
    let (meta, body) = response.into_parts();
    assert_eq!(meta.headers["x-request-id"].len(), 24);
    assert_eq!(meta.headers[header::CACHE_CONTROL], "no-store");
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    Reply { status: meta.status.as_u16(), headers: meta.headers, body: String::from_utf8(bytes.to_vec()).unwrap() }
}
pub async fn get(app: &Router, path: &str, cookie: &str) -> Reply {
    send(app, path, cookie, None, None).await
}
pub async fn post(app: &Router, path: &str, cookie: &str, form: String) -> Reply {
    send(app, path, cookie, Some(form), Some("http://localhost:3000")).await
}

pub fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
pub fn test_url() -> String {
    let url = std::env::var("DATABASE_URL").expect("Base jetable locale requise");
    let parsed = Url::parse(&url).unwrap();
    assert!(
        parsed.host_str() == Some("127.0.0.1")
            && parsed.path() == "/tempo_rust_test"
            && parsed.port().is_some_and(|p| p != 5432)
            && parsed.query().is_none()
    );
    url
}

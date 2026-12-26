//! Les noms sont vérifiés une seconde fois après résolution, dans le connecteur
//! HTTP lui-même. Pas de redirection ni de proxy pour l'échange du code.
use super::{Checked, Flow, Provider};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, header},
};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde::Deserialize;
use serde_json::Value;
use std::{
    net::IpAddr,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use tower::ServiceExt;
use url::{Host, Url};

fn public(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(a) => {
            let [x, y, z, _] = a.octets();
            !(a.is_private()
                || a.is_loopback()
                || a.is_link_local()
                || a.is_documentation()
                || x == 0
                || x >= 224
                || x == 100 && (64..128).contains(&y)
                || x == 192 && y == 0 && z == 0
                || x == 198 && matches!(y, 18 | 19))
        }
        IpAddr::V6(a) => {
            let [x, y, ..] = a.segments();
            x >> 13 == 1 && x != 0x2002 && !(x == 0x2001 && (y < 0x200 || y == 0xdb8))
        }
    }
}
pub(super) fn external(raw: &str) -> Checked<Url> {
    let u = Url::parse(raw).map_err(|_| "invalid_issuer")?;
    let allowed = match u.host() {
        Some(Host::Domain(d)) => {
            let d = d.trim_end_matches('.');
            d.contains('.')
                && ![".localhost", ".local", ".internal", ".lan", ".home", ".corp"].iter().any(|s| d.ends_with(s))
        }
        Some(Host::Ipv4(v)) => public(v.into()),
        Some(Host::Ipv6(v)) => public(v.into()),
        None => false,
    };
    if !allowed
        || u.scheme() != "https"
        || !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
        || raw.chars().any(char::is_whitespace)
    {
        Err("invalid_issuer")
    } else {
        Ok(u)
    }
}
struct PublicDns;
impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addresses = tokio::net::lookup_host((name.as_str(), 0)).await?.collect::<Vec<_>>();
            if addresses.is_empty() || !addresses.iter().all(|a| public(a.ip())) {
                return Err("Adresse du fournisseur refusée".into());
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}
#[derive(Clone, Deserialize)]
pub(super) struct Discovery {
    pub authorization_endpoint: String,
    token_endpoint: String,
    pub jwks_uri: String,
}
struct Cache<T> {
    url: String,
    value: T,
    until: Instant,
}
impl<T> Cache<T> {
    fn valid(&self, url: &str) -> bool {
        self.url == url && self.until > Instant::now()
    }
}
#[derive(Default)]
struct Keys {
    cache: Option<Cache<Arc<Vec<Value>>>>,
    refresh: Option<(String, Instant)>,
}
pub(super) struct Client {
    http: reqwest::Client,
    pub local: Option<Router>,
    provider: Mutex<Option<Cache<Discovery>>>,
    keys: Mutex<Keys>,
    fetching: Mutex<()>,
}
const MAX: usize = 512 * 1024;
impl Client {
    pub fn new() -> Checked<Self> {
        let http = reqwest::Client::builder()
            .https_only(true)
            .no_proxy()
            .dns_resolver(Arc::new(PublicDns))
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| "Client OIDC indisponible.")?;
        Ok(Self { http, local: None, provider: Mutex::default(), keys: Mutex::default(), fetching: Mutex::default() })
    }
    async fn json(&self, url: &str, exchange: Option<(&Provider, String)>) -> Checked<Value> {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let url = external(url)?;
        let unavailable = "unavailable";
        let failure = if exchange.is_some() { "exchange" } else { unavailable };
        let bytes = if let Some(local) = &self.local {
            let mut r = Request::builder().uri(url.as_str());
            let body = if let Some((p, data)) = exchange {
                r = r.method("POST").header(header::CONTENT_TYPE, "application/x-www-form-urlencoded").header(
                    header::AUTHORIZATION,
                    format!("Basic {}", STANDARD.encode(format!("{}:{}", p.client, p.secret))),
                );
                Body::from(data)
            } else {
                Body::empty()
            };
            let res = local.clone().oneshot(r.body(body).map_err(|_| unavailable)?).await.map_err(|_| unavailable)?;
            if !res.status().is_success() {
                return Err(failure);
            }
            to_bytes(res.into_body(), MAX).await.map_err(|_| unavailable)?.to_vec()
        } else {
            let request = if let Some((p, data)) = exchange {
                self.http
                    .post(url)
                    .basic_auth(&p.client, Some(&p.secret))
                    .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                    .body(data)
            } else {
                self.http.get(url)
            };
            let mut res = request.send().await.map_err(|_| unavailable)?;
            if !res.status().is_success() {
                return Err(failure);
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = res.chunk().await.map_err(|_| unavailable)? {
                if bytes.len() + chunk.len() > MAX {
                    return Err(unavailable);
                }
                bytes.extend_from_slice(&chunk)
            }
            bytes
        };
        serde_json::from_slice(&bytes).map_err(|_| unavailable)
    }
    pub async fn discover(&self, issuer: &str) -> Checked<Discovery> {
        let mut slot = self.provider.lock().await;
        if let Some(entry) = slot.as_ref().filter(|e| e.valid(issuer)) {
            return Ok(entry.value.clone());
        }
        let doc = self.json(&format!("{issuer}/.well-known/openid-configuration"), None).await?;
        if doc.get("issuer").is_some_and(|i| i != issuer) {
            return Err("bad_issuer");
        }
        let meta: Discovery = serde_json::from_value(doc).map_err(|_| "unavailable")?;
        for url in [&meta.authorization_endpoint, &meta.token_endpoint, &meta.jwks_uri] {
            external(url)?;
        }
        *slot =
            Some(Cache { url: issuer.into(), value: meta.clone(), until: Instant::now() + Duration::from_secs(300) });
        Ok(meta)
    }
    pub async fn exchange(&self, meta: &Discovery, p: &Provider, flow: &Flow, code: &str) -> Checked<String> {
        let data = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs([
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", &p.redirect),
                ("code_verifier", &flow.code_verifier),
            ])
            .finish();
        let reply = self.json(&meta.token_endpoint, Some((p, data))).await?;
        reply["id_token"].as_str().map(str::to_owned).ok_or("no_id_token")
    }
    pub async fn keys(&self, url: &str, refresh: bool) -> Checked<Arc<Vec<Value>>> {
        if !refresh && let Some(cache) = self.keys.lock().await.cache.as_ref().filter(|c| c.valid(url)) {
            return Ok(cache.value.clone());
        }
        // Un seul chargement simultané. Les clés en cache restent lisibles pendant une rotation.
        let _fetching = self.fetching.lock().await;
        let mut keys = self.keys.lock().await;
        let allowed =
            refresh && !keys.refresh.as_ref().is_some_and(|(key, until)| key == url && *until > Instant::now());
        if !allowed && let Some(cache) = keys.cache.as_ref().filter(|c| c.valid(url)) {
            return Ok(cache.value.clone());
        }
        if refresh {
            keys.refresh = Some((url.to_owned(), Instant::now() + Duration::from_secs(60)))
        }
        drop(keys);
        let mut doc = self.json(url, None).await?;
        let Value::Array(mut list) = doc["keys"].take() else { return Err("unavailable") };
        list.retain(|v| v["kid"].is_string() && v["kty"].is_string());
        if list.is_empty() {
            return Err("unavailable");
        }
        let value = Arc::new(list);
        self.keys.lock().await.cache =
            Some(Cache { url: url.into(), value: value.clone(), until: Instant::now() + Duration::from_secs(900) });
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn endpoints_must_be_public_and_https() {
        assert!(external("https://login.example.invalid/org").is_ok());
        for address in [
            "http://login.example.invalid",
            "https://user@login.example.invalid",
            "https://localhost.",
            "https://internal.lan",
            "https://login.local.",
            "https://single",
            "https://127.0.0.1",
            "https://[::1]",
            "https://192.168.3.8",
            "https://[::ffff:10.0.0.1]",
            "https://[fd00::1]",
            "https://100.64.0.1",
            "https://169.254.1.1",
            "https://172.16.0.1",
        ] {
            assert!(external(address).is_err())
        }
    }
}

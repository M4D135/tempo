use percent_encoding::percent_decode_str;
use sqlx::{PgPool, postgres::PgPoolOptions};
use std::{env, time::Duration};
use url::Url;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Authority {
    Local,
    Host,
    Client,
}

pub struct Config {
    pub pool: PgPool,
    pub public_landing: bool,
    pub(super) reset: super::reset::Settings,
    pub environment: &'static str,
    pub base: Url,
    pub secure: bool,
    pub cookie: String,
    pub ttl: u64,
    pub(super) oidc: super::oidc::Settings,
    pub(super) identity: super::identity::Settings,
    pub(super) remote: Option<super::remote::Client>,
    pub authority: Authority,
    pub admin_org: String,
    pub admin_login: String,
    pub(super) action_key: Option<super::mail_decision::Key>,
    pub uploads: std::path::PathBuf,
    pub limit: u32,
    pub window: Duration,
}

fn positive(value: &str, default: u64) -> u64 {
    value.parse().ok().filter(|x| *x > 0).unwrap_or(default)
}

pub fn check_database(database: &str, environment: &str) -> Result<&'static str, &'static str> {
    let url = Url::parse(database).map_err(|_| "DATABASE_URL est invalide.")?;
    if !matches!(url.scheme(), "postgresql" | "postgres") || url.host().is_none() {
        return Err("DATABASE_URL doit cibler PostgreSQL.");
    }
    // Ne jamais valider un nom puis laisser un paramètre de connexion changer de cible.
    let mut socket = false;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "host"
                if !socket
                    && url.host_str() == Some("localhost")
                    && std::path::Path::new(value.as_ref()).is_absolute()
                    && !value.chars().any(char::is_control) =>
            {
                socket = true
            }
            "host" | "hostaddr" | "dbname" | "database" | "port" | "user" | "password" | "options" => {
                return Err("Cible PostgreSQL ambiguë.");
            }
            k if k.starts_with("options[") => return Err("Options PostgreSQL ambiguës."),
            _ => (),
        }
    }
    let name =
        percent_decode_str(url.path().trim_start_matches('/')).decode_utf8().map_err(|_| "Nom de base invalide.")?;
    match environment.trim().to_ascii_lowercase().as_str() {
        "" | "dev" if matches!(name.as_ref(), "tempo" | "tempo_dev") || name.ends_with("_test") => Ok("dev"),
        "staging" if name == "tempo_staging" => Ok("staging"),
        "prod" if name == "tempo_prod" => Ok("prod"),
        _ => Err("Cible PostgreSQL incompatible avec TEMPO_ENV."),
    }
}

impl Config {
    pub fn load() -> Result<Self, &'static str> {
        Self::from_values(|k| env::var(k).unwrap_or_default())
    }
    pub fn from_values(get: impl Fn(&str) -> String) -> Result<Self, &'static str> {
        let database = get("DATABASE_URL");
        let raw_env = get("TEMPO_ENV");
        let environment = check_database(&database, &raw_env)?;
        let base = get("APP_BASE_URL");
        let base = Url::parse(if base.is_empty() { "http://localhost:3000" } else { &base })
            .map_err(|_| "APP_BASE_URL est invalide.")?;
        if !matches!(base.scheme(), "http" | "https") || base.host().is_none() {
            return Err("APP_BASE_URL est invalide.");
        }
        let secure = !(raw_env == "dev"
            && base.username().is_empty()
            && base.password().is_none()
            && base.scheme() == "http"
            && matches!(base.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            && !get("APP_BASE_URL").is_empty());
        let mut cookie = get("SESSION_COOKIE_NAME");
        if cookie.is_empty() {
            cookie = "tempo_session".into()
        }
        if !cookie.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c)) {
            return Err("Nom de cookie invalide.");
        }
        let shared = match get("TEMPO_IDENTITY_AUTHORITY").trim().to_ascii_lowercase().as_str() {
            "local" => false,
            "shared" => true,
            _ => !get("TEMPO_IDENTITY_AUTHORITY_URL").trim().is_empty(),
        };
        let host = matches!(
            get("TEMPO_IDENTITY_AUTHORITY_HOST").trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        );
        let authority = if !shared {
            Authority::Local
        } else if host {
            Authority::Host
        } else {
            Authority::Client
        };
        let admin_login = get("TEMPO_DEV_ADMIN_LOGIN");
        let pool = PgPoolOptions::new()
            .max_connections(12)
            .connect_lazy(&database)
            .map_err(|_| "Connexion PostgreSQL invalide.")?;
        Ok(Self {
            public_landing: get("TEMPO_PUBLIC_LANDING") == "1",
            pool,
            reset: super::reset::Settings::load(&database, &raw_env, &get),
            action_key: super::mail_decision::key(environment, &get("MAIL_ACTION_SECRET")),
            uploads: match get("UPLOADS_DIR") {
                s if s.is_empty() => "var/uploads".into(),
                path => path.into(),
            },
            environment,
            base,
            secure,
            cookie,
            authority,
            remote: if authority == Authority::Client { Some(super::remote::Client::load(&get)?) } else { None },
            oidc: super::oidc::Settings::load(&get)?,
            identity: super::identity::Settings::load(&get, environment == "dev", host),
            admin_org: get("TEMPO_DEV_ADMIN_ORG").trim().into(),
            admin_login: if admin_login.is_empty() { "admin".into() } else { admin_login.trim().to_lowercase() },
            ttl: positive(&get("SESSION_TTL_HOURS"), 168)
                .checked_mul(3600)
                .filter(|n| i64::try_from(*n).is_ok())
                .ok_or("Durée de session invalide.")?,
            limit: positive(&get("API_RATE_LIMIT_MAX"), 300).try_into().map_err(|_| "Limite API invalide.")?,
            window: Duration::from_millis(positive(&get("API_RATE_LIMIT_WINDOW_MS"), 60_000)),
        })
    }
}

pub(super) fn smtp_configured() -> bool {
    let value = |k: &str| std::env::var(k).unwrap_or_default();
    let port = value("SMTP_PORT");
    ["SMTP_HOST", "SMTP_USER", "MAIL_FROM"].iter().all(|k| !value(k).trim().is_empty())
        && !value("SMTP_PASS").is_empty()
        && (port.is_empty() || port.trim().parse::<u16>().is_ok_and(|v| v > 0))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn database_guard() {
        for (db, mode) in [
            ("tempo", ""),
            ("tempo_dev", "dev"),
            ("tempo_rust_test", "Dev"),
            ("tempo_staging", "staging"),
            ("tempo_prod", "prod"),
        ] {
            let url = format!("postgresql://localhost/{db}");
            assert!(check_database(&url, mode).is_ok());
            assert!(check_database(&url, if mode == "prod" { "dev" } else { "prod" }).is_err());
        }
        for bad in [
            "file:tempo",
            "postgres://localhost/",
            "postgres://localhost/%74empo_prod",
            "postgres://localhost/tempo?dbname=tempo_prod",
            "postgres://localhost/tempo?host=elsewhere",
            "postgres://localhost/tempo?user=operator",
            "postgres://localhost/tempo?options[search_path]=other",
            "postgres://localhost/tempo?host=/var/run&host=/tmp",
        ] {
            assert!(check_database(bad, "dev").is_err());
        }
    }
}

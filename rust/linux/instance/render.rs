//! Les fichiers sont exclusivement lus dans le répertoire privé de l'instance.
//! Un fichier existant incohérent doit être signalé, jamais remplacé.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::{BTreeMap, BTreeSet};
pub(super) type Vars = BTreeMap<String, String>;
const BAD: &str = "Configuration privée manquante, incohérente ou non protégée.";
pub(super) fn parse_values(text: &str) -> Result<Vars> {
    let mut map = Vars::new();
    for line in text.lines().map(str::trim).filter(|s| !s.is_empty() && !s.starts_with('#')) {
        let (key, value) = line.split_once('=').ok_or(BAD)?;
        if key.is_empty()
            || !key.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
            || value
                .chars()
                .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '$' | '\'' | '"' | '\\' | '#' | '`'))
            || map.insert(key.into(), value.into()).is_some()
        {
            return Err(BAD);
        }
    }
    Ok(map)
}
pub(super) fn load(path: &Path) -> Result<Vars> {
    let data = read(path, true, 128 * 1024)?;
    parse_values(std::str::from_utf8(&data).map_err(|_| BAD)?)
}
pub(super) fn encode(map: &Vars) -> Result<Vec<u8>> {
    let data = map.iter().map(|(k, v)| format!("{k}={v}\n")).collect::<String>();
    if &parse_values(&data)? != map {
        return Err(BAD);
    }
    Ok(data.into_bytes())
}
fn fresh() -> Vars {
    let mut map = Vars::new();
    let token = || Uuid::new_v4().simple().to_string() + &Uuid::new_v4().simple().to_string();
    for k in
        ["POSTGRES_PASSWORD", "OPERATOR_PASSWORD", "BOOTSTRAP_PASSWORD", "IDENTITY_READ_TOKEN", "IDENTITY_HOST_TOKEN"]
    {
        map.insert(k.into(), token());
    }
    for stage in STAGES {
        let prefix = stage.to_ascii_uppercase();
        map.insert(format!("{prefix}_DB_PASSWORD"), token());
        map.insert(format!("{prefix}_ADMIN_PASSWORD"), Uuid::new_v4().simple().to_string());
        map.insert(format!("SSO_SECRET_KEY_{prefix}"), STANDARD.encode(rand::random::<[u8; 32]>()));
        map.insert(format!("MAIL_ACTION_SECRET_{prefix}"), token());
    }
    map
}
fn validate(map: &Vars) -> Result<()> {
    let mut used = BTreeSet::new();
    for key in
        ["POSTGRES_PASSWORD", "OPERATOR_PASSWORD", "BOOTSTRAP_PASSWORD", "IDENTITY_READ_TOKEN", "IDENTITY_HOST_TOKEN"]
            .into_iter()
            .map(str::to_string)
            .chain(STAGES.into_iter().flat_map(|stage| {
                let p = stage.to_ascii_uppercase();
                [
                    format!("{p}_DB_PASSWORD"),
                    format!("{p}_ADMIN_PASSWORD"),
                    format!("SSO_SECRET_KEY_{p}"),
                    format!("MAIL_ACTION_SECRET_{p}"),
                ]
            }))
    {
        let value = map.get(&key).ok_or(BAD)?;
        if !used.insert(value) {
            return Err(BAD);
        }
        if key.starts_with("SSO_SECRET_KEY_") {
            if crate::setup::sso_key(value).is_none() {
                return Err(BAD);
            }
        } else if value.len() < 20 || !value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
            return Err(BAD);
        }
    }
    Ok(())
}
fn pairs<const N: usize>(values: [(&str, &str); N]) -> Vars {
    values.into_iter().map(|(k, v)| (k.into(), v.into())).collect()
}
impl Instance {
    pub(super) fn secrets(&self) -> Result<Vars> {
        let path = self.private("env.secrets");
        let store = load(&path)?;
        validate(&store)?;
        Ok(store)
    }
    pub(super) fn compose_values(&self) -> Result<Vars> {
        let mut map = Vars::new();
        for (k, name) in [
            ("PROJECT_NAME", "project"),
            ("CONTAINER_PREFIX", "containerPrefix"),
            ("NETWORK_NAME", "network"),
            ("VOLUME_PREFIX", "volumePrefix"),
            ("IMAGE", "release.image"),
            ("LAN_BIND", "lanBind"),
            ("HTTPS_PORT", "httpsPort"),
            ("HTTP_PORT", "httpPort"),
            ("INSTANCE_ID", "instanceId"),
        ] {
            map.insert(format!("TEMPO_{k}"), scalar(&release::nested(&self.state, name)?)?);
        }
        for (k, key) in [("PG", "postgresImage"), ("CADDY", "caddyImage")] {
            map.insert(format!("TEMPO_{k}_IMAGE"), self.reference(&self.state["release"], key)?);
        }
        if self.offline()? {
            map.insert("TEMPO_PULL_POLICY".into(), "never".into());
        }
        Ok(map)
    }
    fn proxy(&self) -> Vars {
        let name = self.field("lanHost");
        let mut v = pairs([
            ("TEMPO_SITE_ADDRESS", format!("{name}:443").as_str()),
            ("TEMPO_HTTP_SITE_ADDRESS", &format!("{name}:80")),
            ("TEMPO_DEFAULT_SNI", name),
            ("TEMPO_PUBLIC_ORIGIN", &self.origin()),
        ]);
        for stage in STAGES {
            let target = if self.disposable() {
                format!("127.0.0.1:{}", self.port(stage))
            } else {
                format!("tempo-{stage}:3000")
            };
            v.insert(format!("TEMPO_{}_UPSTREAM", stage.to_ascii_uppercase()), target);
        }
        v
    }
    fn postgres(&self, s: &Vars) -> Vars {
        let mut v = pairs([
            ("POSTGRES_DB", "postgres"),
            ("POSTGRES_USER", "postgres"),
            ("POSTGRES_PASSWORD", &s["POSTGRES_PASSWORD"]),
            ("PGDATA", "/var/lib/postgresql/data"),
            ("TEMPO_OPERATOR_PASSWORD", &s["OPERATOR_PASSWORD"]),
            ("TEMPO_BOOTSTRAP_PASSWORD", &s["BOOTSTRAP_PASSWORD"]),
            ("TEMPO_DATABASE_SUFFIX", self.suffix()),
        ]);
        for stage in STAGES {
            let key = stage.to_ascii_uppercase();
            v.insert(format!("TEMPO_{key}_PASSWORD"), s[&format!("{key}_DB_PASSWORD")].clone());
        }
        v
    }
    fn app(&self, stage: &str, s: &Vars) -> Result<Vars> {
        let prefix = stage.to_ascii_uppercase();
        let host = if self.disposable() { "127.0.0.1" } else { "postgres" };
        let url = format!(
            "postgresql://tempo_{stage}:{}@{host}:5432/tempo_{stage}{}?schema=public&sslmode=disable",
            s[&format!("{prefix}_DB_PASSWORD")],
            self.suffix()
        );
        let env = self.runtime(stage);
        crate::web::check_database(&url, env).map_err(|_| BAD)?;
        let dev = stage == "dev";
        let org = if dev { self.field("organization") } else { "" };
        Ok(pairs([
            ("TEMPO_ENV", env),
            ("PORT", &self.port(stage).to_string()),
            ("HOSTNAME_TEMPO", if self.disposable() { "127.0.0.1" } else { "0.0.0.0" }),
            ("DATABASE_URL", &url),
            ("APP_BASE_URL", &self.origin()),
            ("SESSION_COOKIE_NAME", &format!("tempo_{stage}_session")),
            ("SESSION_TTL_HOURS", "168"),
            ("UPLOADS_DIR", "/app/uploads"),
            ("LOG_LEVEL", "info"),
            ("SSO_SECRET_KEY", &s[&format!("SSO_SECRET_KEY_{prefix}")]),
            ("MAIL_ACTION_SECRET", &s[&format!("MAIL_ACTION_SECRET_{prefix}")]),
            ("API_RATE_LIMIT_MAX", "300"),
            ("API_RATE_LIMIT_WINDOW_MS", "60000"),
            ("TEMPO_DISABLED_JOBS", "*"),
            ("TEMPO_RESET_ENABLED", "0"),
            ("TEMPO_RESET_RELEASE", ""),
            ("TEMPO_IDENTITY_AUTHORITY", if stage == "staging" { "local" } else { "shared" }),
            ("TEMPO_IDENTITY_AUTHORITY_HOST", if stage == "prod" { "1" } else { "0" }),
            ("TEMPO_IDENTITY_AUTHORITY_URL", if dev { self.field("authorityUrl") } else { "" }),
            ("TEMPO_IDENTITY_AUTHORITY_TOKEN", if stage != "staging" { &s["IDENTITY_READ_TOKEN"] } else { "" }),
            ("TEMPO_IDENTITY_HOST_TOKEN", if stage == "prod" { &s["IDENTITY_HOST_TOKEN"] } else { "" }),
            ("TEMPO_IDENTITY_AUTHORITY_TIMEOUT_MS", "4000"),
            ("TEMPO_DEV_ADMIN_LOGIN", self.field("devAdminLogin")),
            ("TEMPO_DEV_ADMIN_PASSWORD", if dev { &s["DEV_ADMIN_PASSWORD"] } else { "" }),
            ("TEMPO_DEV_ADMIN_ORG", org),
            ("TEMPO_DEV_SELF_PROVISION_ORG", org),
        ]))
    }
    fn configurations(&self, s: &Vars) -> Result<VarsByName> {
        validate(s)?;
        let mut files = vec![("env.proxy".into(), self.proxy()), ("env.postgres".into(), self.postgres(s))];
        for stage in STAGES {
            files.push((format!("env.{stage}"), self.app(stage, s)?));
        }
        Ok(files)
    }
    pub(super) fn render(&self, initialize: bool) -> Result<()> {
        let master = self.private("env.secrets");
        if !master.try_exists().map_err(|_| BAD)? && initialize {
            if fs::read_dir(parent(&master)).map_err(|_| READ)?.next().is_some() {
                return Err(BAD);
            }
            atomic(&master, &encode(&fresh())?, true)?;
        }
        let store = self.secrets()?;
        let mut missing = Vec::new();
        for (name, expected) in self.configurations(&store)? {
            let path = self.private(&name);
            if path.try_exists().map_err(|_| BAD)? {
                check(&load(&path)?, &expected)?;
            } else if initialize {
                missing.push((path, encode(&expected)?))
            } else {
                return Err(BAD);
            }
        }
        for (path, bytes) in missing {
            atomic(&path, &bytes, true)?
        }
        if initialize {
            let file = self.private("initial-credentials.txt");
            if !file.try_exists().map_err(|_| BAD)? {
                let mut text = String::new();
                for stage in STAGES {
                    if stage == "prod" && self.first() {
                        continue;
                    }
                    let email = self.admin_email(stage);
                    text += &format!(
                        "{stage}  {email}  {}\n",
                        store[&format!("{}_ADMIN_PASSWORD", stage.to_ascii_uppercase())]
                    );
                    if stage == "dev" {
                        text += &format!("dev  {}  {}\n", self.field("devAdminLogin"), store["DEV_ADMIN_PASSWORD"]);
                    }
                }
                atomic(&file, text.as_bytes(), true)?;
            }
        }
        Ok(())
    }
}
type VarsByName = Vec<(String, Vars)>;
fn check(old: &Vars, expected: &Vars) -> Result<()> {
    for (name, v) in expected {
        if old.get(name) == Some(v) {
            continue;
        }
        if (name == "HOSTNAME_TEMPO" && old.get("HOSTNAME").is_some() && !old.contains_key(name))
            || matches!(
                name.as_str(),
                "SESSION_TTL_HOURS"
                    | "LOG_LEVEL"
                    | "API_RATE_LIMIT_MAX"
                    | "API_RATE_LIMIT_WINDOW_MS"
                    | "TEMPO_IDENTITY_AUTHORITY_TIMEOUT_MS"
            )
        {
            continue;
        }
        return Err(BAD);
    }
    Ok(())
}
#[cfg(test)]
#[tokio::test]
async fn per_environment_credentials_and_proxy() {
    for d in [true, false] {
        let i = super::tests::instance(d);
        let mut s = fresh();
        let configs = i.configurations(&s).unwrap().into_iter().collect::<BTreeMap<_, _>>();
        for stage in STAGES {
            let v = &configs[&format!("env.{stage}")];
            assert!(check(v, v).is_ok());
            let mut other = v.clone();
            other.insert("TEMPO_RESET_ENABLED".into(), "1".into());
            assert!(check(&other, v).is_err());
            assert!(parse_values(std::str::from_utf8(&encode(v).unwrap()).unwrap()).unwrap() == *v);
            assert!(v["TEMPO_IDENTITY_HOST_TOKEN"].is_empty() == (stage != "prod"));
            assert!(v["TEMPO_IDENTITY_AUTHORITY_TOKEN"].is_empty() == (stage == "staging"));
            assert!(v["TEMPO_DEV_ADMIN_PASSWORD"].is_empty() == (stage != "dev"));
            assert!(!v.contains_key("POSTGRES_PASSWORD") && !v.contains_key("TEMPO_OPERATOR_PASSWORD"));
            let c = crate::web::Config::from_values(|name| v.get(name).cloned().unwrap_or_default()).unwrap();
            assert!(c.secure);
            assert_eq!(c.environment, i.runtime(stage));
        }
        assert!(configs["env.proxy"]["TEMPO_PROD_UPSTREAM"] == if d { "127.0.0.1:3010" } else { "tempo-prod:3000" });
        s.insert("IDENTITY_HOST_TOKEN".into(), s["IDENTITY_READ_TOKEN"].clone());
        assert!(i.configurations(&s).is_err());
    }
    for raw in ["A=1\nA=2", "export A=x", "X=1 $Y", "X=\"value\""] {
        assert!(parse_values(raw).is_err())
    }
}

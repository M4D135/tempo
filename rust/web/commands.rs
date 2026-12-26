//! Commandes locales. Les arguments et les erreurs SQL restent privés.
use super::*;
use chrono::Utc;
use sqlx::{PgConnection, Row};
use std::collections::BTreeMap;

mod access;
mod anonymize;
mod benchmark;
mod bootstrap;
mod capture;
mod checks;
mod dev_identity;
mod e2e;
pub use e2e::standalone;
mod finance;
mod installer;
mod maintenance;
mod repair;
mod sauge;
mod school;
mod seed;
mod volume;
pub use school::check as check_school;

fn env(k: &str) -> String {
    std::env::var(k).unwrap_or_default().trim().to_owned()
}
async fn confirm_target(c: &Config, variable: &str) -> Result<()> {
    let url = env("DATABASE_URL");
    let environment = env("TEMPO_ENV");
    if environment.is_empty() || environment != c.environment {
        return Err(invalid());
    }
    let target = crate::tenant::database_target(&url).map_err(|_| invalid())?;
    if c.environment == "dev" {
        crate::tenant::assert_destructive_development_database(&url, Some("dev")).map_err(|_| invalid())?;
    } else if env(variable) != c.environment {
        return Err(invalid());
    }
    let actual =
        sqlx::query_as::<_, (String, Option<String>)>("SELECT current_database()::text,host(inet_server_addr())")
            .fetch_one(&c.pool)
            .await?;
    if actual.0 != target.database_name
        || c.environment == "dev" && !matches!(actual.1.as_deref(), Some("127.0.0.1" | "::1"))
    {
        return Err(invalid());
    }
    eprintln!("Cible {} · {} · {}", c.environment, target.hostname, target.database_name);
    Ok(())
}
fn invalid() -> Problem {
    Problem::rule(StatusCode::BAD_REQUEST, "invalid_options", "Vérifiez les options et la cible de la commande.")
}
struct Options<'a>(BTreeMap<&'a str, &'a str>);
impl<'a> Options<'a> {
    fn parse(args: &'a [String], values: &[&str], flags: &[&str]) -> Result<Self> {
        let mut map = BTreeMap::new();
        let mut iter = args.iter().map(String::as_str);
        while let Some(k) = iter.next() {
            let v = if flags.contains(&k) {
                ""
            } else if values.contains(&k) {
                iter.next().filter(|v| !v.is_empty() && !v.starts_with("--")).ok_or_else(invalid)?
            } else {
                return Err(invalid());
            };
            if map.insert(k, v).is_some() {
                return Err(invalid());
            }
        }
        Ok(Self(map))
    }
    fn get(&self, key: &str) -> Option<&'a str> {
        self.0.get(key).copied()
    }
    fn require(&self, key: &str) -> Result<&'a str> {
        self.get(key).ok_or_else(invalid)
    }
    fn has(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }
}
async fn actor(tx: &mut PgConnection, org: &str, id: &str) -> Result<User> {
    let row=sqlx::query(r#"SELECT u.role::text,u."mustChangePassword",u."firstName",u."lastName",u."displayName",u.email,u."birthDate",u."birthdayVisible",
        t.id AS team,o.timezone,o.settings,o."messagingEnabled",f."values" AS flags,f."legacyDefaults"
        FROM "User" u JOIN "Organization" o ON o.id=u."organizationId"
        LEFT JOIN "OrganizationFeatureConfig" f ON f."organizationId"=o.id LEFT JOIN "Team" t ON t.id=u."primaryTeamId" AND t."organizationId"=o.id
        WHERE u.id=$1 AND o.id=$2 AND u.status='ACTIVE' AND u."deletedAt" IS NULL"#).bind(id).bind(org).fetch_optional(tx).await?.ok_or_else(invalid)?;
    auth::actor(&row, id.into(), org.into(), row.try_get("email")?)
}
async fn database(c: &Config, reset: bool) -> Result<Value> {
    if c.environment != "dev" {
        return Err(invalid());
    }
    confirm_target(c, "").await?;
    let count = if reset {
        let url = env("DATABASE_URL");
        let target = crate::tenant::assert_prisma_command_target(
            &["migrate", "reset"],
            &[("DATABASE_URL", &url), ("TEMPO_ENV", "dev")],
        )
        .map_err(|_| invalid())?
        .ok_or_else(invalid)?;
        crate::migrations::rebuild_test_database(&c.pool, &target.database_name).await
    } else {
        crate::migrations::apply(&c.pool).await
    }
    .map_err(|_| invalid())?;
    Ok(json!({"migrations":count,"reset":reset}))
}
async fn run(c: &Config, name: &str, args: &[String]) -> Result<Value> {
    match name {
        "migrate-dev-db" if args.is_empty() => database(c, false).await,
        "reset-dev-db" if args.is_empty() => database(c, true).await,
        "check-linux-identity" if args.is_empty() => installer::check(c).await,
        "bootstrap-tenant" => installer::run(c, args).await,
        "arm-first-run" => installer::first(c, args).await,
        "bootstrap-prod" => bootstrap::run(c, args).await,
        "capture-docs" | "capture-screens" | "capture-team-screens" => capture::run(c, name, args).await,
        "benchmark" if args.is_empty() => benchmark::run(c).await,
        "benchmark-volume" => volume::run(c, args).await,
        "configure-sauge-activities" if args.is_empty() => sauge::run(c).await,
        "seed" if args.is_empty() => seed::run(c).await,
        "anonymize-dev-copy" if args.is_empty() => anonymize::run(c).await,
        "dev-allocate" => maintenance::allocate(c, args).await,
        "import-dictions" if args.is_empty() => maintenance::sayings(c).await,
        "reset-non-admin-passwords" if args.is_empty() => maintenance::reset(c).await,
        "normalize-platform-admin" if args.is_empty() => access::founder(c).await,
        "migrate-acl" if args.is_empty() => access::migrate(c).await,
        "sync-managers" if args.is_empty() => access::managers(c).await,
        "repair-transferred-requests" => repair::run(c, args).await,
        "migrate-identity-dev" => dev_identity::run(c, args).await,
        "accrual-catchup" => finance::catchup(c, args).await,
        "close-year" => finance::close(c, args).await,
        "check-closed-accounts" => finance::check(c, args).await,
        "check-production-state" => checks::production(c, args).await,
        "fingerprint-business-data" => checks::proof(c, args).await,
        "preflight-t4-integrity" if args.is_empty() => checks::integrity(c).await,
        "email-outbox-status" if args.is_empty() => outbox::status(c).await,
        _ => Err(invalid()),
    }
}
pub async fn command(c: &Config, name: &str, args: &[String]) -> std::result::Result<(), &'static str> {
    let data = run(c, name, args).await.map_err(|problem| match problem.3 {
        Some("capture_content") => "Élément attendu absent de la page.",
        Some("capture_browser") => "Échec du rendu. Vérifiez le navigateur et la page demandée.",
        Some("capture_width") => "La page déborde horizontalement.",
        Some("invalid_options") => "Commande ou options invalides. Vérifiez la cible et les confirmations.",
        Some("identity_receipt_unwritten") => {
            "La base a été préparée, mais le reçu manque. Relancez la préparation vers un nouveau fichier privé."
        }
        Some("bootstrap_uncertain") => {
            "Vérifiez la base avant toute nouvelle initialisation. Le fichier privé est conservé."
        }
        Some("not_empty") => "Base déjà utilisée. Aucune initialisation autorisée.",
        Some("not_initialized") => "Base non initialisée.",
        _ => "Commande interrompue. Vérifiez les autorisations, les options et la cible.",
    })?;
    if !data.is_null() {
        println!("{data}");
    }
    if data["conflicts"].as_array().is_some_and(|arr| !arr.is_empty()) {
        return Err("Des conflits empêchent la liaison des identités.");
    }
    if data["ok"] == false {
        return Err("Des violations ont été détectées.");
    }
    if data["failed"].as_u64().unwrap_or_default() > 0 {
        return Err("Traitement partiel. Vérifiez les lignes en échec.");
    }
    Ok(())
}
pub fn check_target(args: &[String]) -> std::result::Result<(), &'static str> {
    const USAGE: &str = "Utilisez --url, --env et --expect accept|reject.";
    let o = Options::parse(args, &["--url", "--env", "--expect"], &[]).map_err(|_| USAGE)?;
    let expect = match o.get("--expect") {
        Some("accept") => true,
        Some("reject") => false,
        _ => return Err(USAGE),
    };
    let ok = check_database(o.get("--url").ok_or(USAGE)?, o.get("--env").ok_or(USAGE)?).is_ok();
    if ok != expect {
        return Err("Résultat inattendu du contrôle de la cible PostgreSQL.");
    }
    println!("db-target-check: {}", if ok { "acceptée" } else { "refusée comme attendu" });
    Ok(())
}
pub async fn project_database(create: bool) -> std::result::Result<(), &'static str> {
    let value = e2e::execute(create)
        .await
        .map_err(|_| "Opération de test refusée. Vérifiez la cible locale, la propriété et les connexions ouvertes.")?;
    println!("{value}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn options_are_not_silently_discarded() {
        for value in ["--from", "--from 2027 --from 2028", "--start 2027", "--from --apply", "--apply --apply"] {
            let args = value.split(' ').map(str::to_owned).collect::<Vec<_>>();
            assert!(Options::parse(&args, &["--from"], &["--apply"]).is_err());
        }
    }
}

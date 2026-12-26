//! Gestion explicite du cluster PostgreSQL du dépôt. Aucune opération
//! d'initialisation au démarrage normal du serveur ou des tests.
use sqlx::{Connection, PgConnection, postgres::PgConnectOptions};
use std::{
    env, fs,
    io::Write,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use url::Url;
const ERR: &str = "Vérifiez le répertoire .devdb, les binaires PostgreSQL et la cible locale.";
const TARGET: &str =
    "Le cluster de développement exige une URL PostgreSQL locale pour le compte tempo et la base tempo.";
mod verify;
pub use verify::verify;
fn executable(bin: &str) -> PathBuf {
    env::var_os("TEMPO_PG_BIN").map(PathBuf::from).unwrap_or_default().join(bin)
}
fn command(bin: &str) -> Command {
    let mut cmd = Command::new(executable(bin));
    cmd.env_clear()
        .env("PATH", env::var_os("PATH").unwrap_or_default())
        .env("LC_ALL", "C")
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(home) = env::var_os("HOME") {
        cmd.env("HOME", home);
    }
    cmd
}
fn checked_dir(root: &Path) -> Result<bool, &'static str> {
    match fs::symlink_metadata(root) {
        Ok(i) if i.is_dir() && i.uid() == rustix::process::getuid().as_raw() && i.mode() & 0o022 == 0 => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        _ => Err(ERR),
    }
}
fn parameters(raw: &str, port: Option<&str>) -> Result<(u16, String), &'static str> {
    let url = Url::parse(raw).map_err(|_| TARGET)?;
    if !matches!(url.scheme(), "postgresql" | "postgres")
        || !matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
        || url.username() != "tempo"
        || url.path() != "/tempo"
        || url.query_pairs().any(|(k, v)| k != "schema" || v != "public")
    {
        return Err(TARGET);
    }
    let desired =
        port.map(str::parse::<u16>).transpose().map_err(|_| TARGET)?.unwrap_or_else(|| url.port().unwrap_or(54330));
    if desired == 0 || url.port().is_some_and(|p| p != desired) {
        return Err(TARGET);
    }
    let pw = percent_encoding::percent_decode_str(url.password().ok_or(TARGET)?)
        .decode_utf8()
        .map_err(|_| TARGET)?
        .into_owned();
    if pw.is_empty() || pw.contains(['\n', '\r', '\0']) {
        return Err(TARGET);
    }
    Ok((desired, pw))
}
fn initialize(root: &Path, password: &str) -> Result<(), &'static str> {
    let mut child = command("initdb")
        .arg("-D")
        .arg(root)
        .args(["-U", "tempo", "--auth=scram-sha-256", "--pwfile=/dev/stdin", "-E", "UTF8", "--locale=C"])
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|_| ERR)?;
    let sent = child.stdin.take().is_some_and(|mut pipe| writeln!(pipe, "{password}").is_ok());
    if !child.wait().map_err(|_| ERR)?.success() || !sent {
        return Err(ERR);
    }
    Ok(())
}
async fn ensure_database(root: &Path, port: u16, pw: &str, test: bool) -> Result<(), &'static str> {
    let opts = PgConnectOptions::new().host("127.0.0.1").port(port).username("tempo").password(pw).database("postgres");
    let mut db = PgConnection::connect_with(&opts).await.map_err(|_| ERR)?;
    let path = sqlx::query_scalar::<_, String>("SHOW data_directory").fetch_one(&mut db).await.map_err(|_| ERR)?;
    if fs::canonicalize(path).map_err(|_| ERR)? != fs::canonicalize(root).map_err(|_| ERR)? {
        return Err(ERR);
    }
    if test {
        sqlx::query("CREATE DATABASE tempo_rust_test").execute(&mut db).await.map_err(|_| ERR)?;
        return db.close().await.map_err(|_| ERR);
    }
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT FROM pg_database WHERE datname='tempo')")
        .fetch_one(&mut db)
        .await
        .map_err(|_| ERR)?;
    if !exists {
        sqlx::query("CREATE DATABASE tempo").execute(&mut db).await.map_err(|_| ERR)?;
    }
    Ok(())
}
pub async fn run(args: &[String]) -> Result<(), &'static str> {
    if env::var("TEMPO_ENV").unwrap_or_default() != "dev"
        || args.len() != 1
        || !matches!(args[0].as_str(), "start" | "stop" | "status")
    {
        return Err("Usage en environnement dev uniquement · tempo devdb start|stop|status");
    }
    let root = env::current_dir().map_err(|_| ERR)?.join(".devdb");
    let ctl = || {
        let mut cmd = command("pg_ctl");
        cmd.arg("-D").arg(&root);
        cmd
    };
    let exists = checked_dir(&root)?;
    let ready = exists && root.join("PG_VERSION").is_file();
    let running = ready && ctl().arg("status").status().map_err(|_| ERR)?.success();
    match args[0].as_str() {
        "status" => {
            println!("{}", if running { "PostgreSQL actif." } else { "PostgreSQL arrêté." });
            Ok(())
        }
        "stop" => {
            if running && !ctl().args(["-w", "stop", "-m", "fast"]).status().map_err(|_| ERR)?.success() {
                return Err(ERR);
            }
            println!("PostgreSQL arrêté.");
            Ok(())
        }
        _ => {
            let (port, password) =
                parameters(&env::var("DATABASE_URL").map_err(|_| TARGET)?, env::var("DEVDB_PORT").ok().as_deref())?;
            if !ready {
                initialize(&root, &password)?
            }
            if running {
                let pid = fs::read_to_string(root.join("postmaster.pid")).map_err(|_| ERR)?;
                if pid.lines().nth(3).and_then(|s| s.parse::<u16>().ok()) != Some(port) {
                    return Err(TARGET);
                }
            } else if !ctl()
                .arg("-l")
                .arg(root.join("devdb.log"))
                .args(["-w", "-o", &format!("-p {port} -c listen_addresses=127.0.0.1"), "start"])
                .status()
                .map_err(|_| ERR)?
                .success()
            {
                return Err(ERR);
            }
            if let Err(e) = ensure_database(&root, port, &password, false).await {
                if !running {
                    let _ = ctl().args(["-w", "stop", "-m", "fast"]).status();
                }
                return Err(e);
            }
            println!("PostgreSQL local prêt sur 127.0.0.1:{port}.");
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_the_repository_cluster() {
        let mut u = Url::parse("postgresql://tempo@127.0.0.1:54330/tempo").unwrap();
        assert!(parameters(u.as_str(), None).is_err());
        u.set_password(Some(&uuid::Uuid::new_v4().simple().to_string())).unwrap();
        assert!(parameters(u.as_str(), None).is_ok_and(|v| v.0 == 54330));
        assert!(parameters(u.as_str(), Some("5432")).is_err());
        u.set_query(Some("host=example.invalid"));
        assert!(parameters(u.as_str(), None).is_err());
        u.set_query(None);
        u.set_host(Some("example.invalid")).unwrap();
        assert!(parameters(u.as_str(), None).is_err());
    }
}

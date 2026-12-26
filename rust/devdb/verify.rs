//! Tests locaux sur un cluster neuf. La connexion et le mot de passe sont
//! éphémères et ne sont transmis qu'aux processus de test concernés.
use super::*;
use std::collections::BTreeMap;
use std::os::unix::fs::DirBuilderExt;
use uuid::Uuid;
const BUILD: &str = "Compilation des tests impossible.";
const FAILED: &str = "Échec des tests de Tempo.";
const PG: &str = "Échec du cluster jetable. Vérifiez initdb, pg_ctl, postgres, pg_dump, pg_restore et psql.";
type Result<T> = std::result::Result<T, &'static str>;
fn cases() -> Result<Vec<PathBuf>> {
    let output = Command::new("cargo")
        .args(["test", "--locked", "--no-run", "--message-format=json-render-diagnostics"])
        .env_remove("DATABASE_URL")
        .stdin(Stdio::null())
        .stderr(Stdio::inherit())
        .output()
        .map_err(|_| BUILD)?;
    if !output.status.success() {
        return Err(BUILD);
    }
    let mut suites = BTreeMap::new();
    for row in output.stdout.split(|b| *b == b'\n').filter(|s| !s.is_empty()) {
        let obj: serde_json::Value = serde_json::from_slice(row).map_err(|_| BUILD)?;
        if obj["reason"] != "compiler-artifact" || obj["profile"]["test"] != true {
            continue;
        }
        let Some(file) = obj["executable"].as_str() else { continue };
        let key = obj["target"]["name"].as_str().ok_or(BUILD)?;
        let name = if matches!(obj["target"]["kind"][0].as_str(), Some("rlib" | "lib")) { "lib" } else { key };
        let index = match name {
            "lib" => 0,
            "first_run" => 1,
            "http" => 2,
            _ => 3,
        };
        if suites.insert((index, name.to_string()), PathBuf::from(file)).is_some() {
            return Err(BUILD);
        }
    }
    if !(0..3).all(|n| suites.keys().any(|(i, _)| *i == n)) {
        return Err(BUILD);
    }
    Ok(suites.into_values().collect())
}
struct Cluster {
    path: PathBuf,
}
impl Cluster {
    fn ctl(&self) -> Command {
        let mut c = command("pg_ctl");
        c.arg("-D").arg(&self.path);
        c
    }
    fn stop(&self) -> Result<()> {
        if self.path.join("postmaster.pid").exists()
            && !self.ctl().args(["-w", "stop", "-m", "fast"]).status().map_err(|_| PG)?.success()
        {
            return Err(PG);
        }
        if self.path.join("postmaster.pid").exists() {
            return Err(PG);
        }
        Ok(())
    }
    async fn start(&self, secret: &str) -> Result<u16> {
        initialize(&self.path, secret).map_err(|_| PG)?;
        for _ in 0..4 {
            let port = rand::random_range(49152..=65535);
            let options = format!(
                "-p {port} -h 127.0.0.1 -c unix_socket_directories='' -c log_statement=none -c log_min_error_statement=panic"
            );
            let status = self
                .ctl()
                .arg("-l")
                .arg(self.path.join("postgres.log"))
                .args(["-w", "-o", &options, "start"])
                .status()
                .map_err(|_| PG)?;
            if status.success() {
                println!("PostgreSQL de test sur 127.0.0.1, port {port}.");
                ensure_database(&self.path, port, secret, true).await.map_err(|_| PG)?;
                return Ok(port);
            }
            if self.path.join("postmaster.pid").exists() {
                return Err(PG);
            }
        }
        Err(PG)
    }
}
impl Drop for Cluster {
    fn drop(&mut self) {
        if self.path.exists() && self.stop().and_then(|_| fs::remove_dir_all(&self.path).map_err(|_| PG)).is_err() {
            eprintln!("Contrôlez le dossier privé du cluster de test {}", self.path.display());
        }
    }
}
fn test_command(path: &Path, url: &str, args: &[&str]) -> Result<()> {
    let mut cmd = Command::new(path);
    cmd.env_clear().env("DATABASE_URL", url).env("TEMPO_ENV", "dev").env("LC_ALL", "C").args(args).stdin(Stdio::null());
    for name in ["PATH", "HOME", "TMPDIR", "TEMPO_CHROME", "TEMPO_PG_BIN"] {
        if let Some(value) = env::var_os(name) {
            cmd.env(name, value);
        }
    }
    let out = cmd.output().map_err(|_| FAILED)?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    for line in stdout.lines().filter(|l| {
        l.starts_with("test result:")
            || l.starts_with("test ") && l.ends_with(" ... FAILED")
            || l.ends_with("migration(s) appliquée(s).")
    }) {
        println!("{line}");
    }
    if !out.status.success() {
        return Err(FAILED);
    }
    Ok(())
}
pub async fn verify(args: &[String]) -> Result<()> {
    let browser = match args {
        [] => false,
        [k] if k == "--browser" => true,
        _ => return Err("Usage · tempo verify [--browser]"),
    };
    let tests = cases()?;
    let status = Command::new("cargo")
        .args(["test", "--locked"])
        .env_remove("DATABASE_URL")
        .env_remove("TEMPO_ENV")
        .status()
        .map_err(|_| BUILD)?;
    if !status.success() {
        return Err(FAILED);
    }
    let dir = env::temp_dir().canonicalize().map_err(|_| PG)?.join(format!("tempo-check-{}", Uuid::new_v4().simple()));
    fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|_| PG)?;
    let cluster = Cluster { path: dir };
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).map_err(|_| PG)?;
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()).map_err(|_| PG)?;
    let secret = Uuid::new_v4().simple().to_string();
    let port = cluster.start(&secret).await?;
    let url = format!("postgresql://tempo:{secret}@127.0.0.1:{port}/tempo_rust_test");
    let app = env::current_exe().map_err(|_| BUILD)?;
    // Laisser finir le processus en cours avant de fermer sa base.
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let check = cancelled.clone();
    let mut suite = tokio::task::spawn_blocking(move || {
        let run = |program: &Path, args: &[&str]| {
            if check.load(std::sync::atomic::Ordering::Acquire) {
                return Err(FAILED);
            }
            test_command(program, &url, args)
        };
        for _ in 0..2 {
            run(&app, &["migrate"])?;
        }
        for exe in tests {
            run(&exe, &["--ignored", "--test-threads=1"])?;
        }
        if browser {
            let dir = env::temp_dir().join(format!("tempo-http-{}", Uuid::new_v4().simple()));
            fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|_| FAILED)?;
            let result = ["capture-screens", "capture-team-screens"]
                .into_iter()
                .try_for_each(|mode| run(&app, &[mode, "--out", dir.to_str().ok_or(FAILED)?, "--mobile"]));
            fs::remove_dir_all(&dir).map_err(|_| FAILED)?;
            result?;
            println!("Parcours navigateur sur ordinateur et mobile réussis.");
        }
        Ok(())
    });
    let outcome = tokio::select! {
        result = &mut suite => Some(result),
        _ = term.recv() => None,
        _ = interrupt.recv() => None,
    };
    let suite = match outcome {
        Some(result) => result.map_err(|_| FAILED)?,
        None => {
            cancelled.store(true, std::sync::atomic::Ordering::Release);
            let _ = suite.await;
            Err("Contrôles interrompus.")
        }
    };
    cluster.stop()?;
    fs::remove_dir_all(&cluster.path).map_err(|_| PG)?;
    println!("PostgreSQL de test arrêté et supprimé.");
    suite
}

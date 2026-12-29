//! Commandes pour les installations à services séparés.
use std::time::Duration;
use url::Url;
type Result<T> = std::result::Result<T, &'static str>;
fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_default()
}
fn environment(name: &str) -> Result<&str> {
    match name {
        "dev" | "staging" | "prod" => Ok(name),
        _ => Err("Environnement inconnu."),
    }
}
mod bundle;
mod code;
mod control;
pub(crate) use control::migrate_linux;
mod guide;
mod oci;
#[cfg(test)]
pub(crate) use bundle::tests::image as test_image;
pub(crate) use oci::inspect_arch;
mod scheduler;
mod site;
mod templates;
pub use scheduler::scheduler;
pub async fn start_web() -> Result<()> {
    control::startup("web").await
}
pub async fn execute(args: &[String]) -> Result<()> {
    match args {
        [cmd, opts @ ..] if cmd == "guide" => guide::write(opts),
        [cmd, opts @ ..] if cmd == "build" => bundle::build(opts),
        [cmd, opts @ ..] if cmd == "build-images" => bundle::from_images(opts),
        [cmd, path] if cmd == "test-pack" => bundle::check(std::path::Path::new(path)),
        [cmd] if cmd == "code" => code::fingerprint(),
        [cmd, opts @ ..] if cmd == "configure" => site::configure(opts),
        [cmd, opts @ ..] if cmd == "verify" => site::verify(opts).await,
        [cmd] if cmd == "migration" => control::check(cmd).await,
        [cmd] if cmd == "initialisation" => {
            control::check(cmd).await?;
            let config = crate::web::Config::load()?;
            let outcome = crate::web::arm_installation(&config, &env("TEMPO_FIRST_RUN_CODE_HASH"), "tempo")
                .await
                .map_err(|_| "Initialisation impossible.")?;
            println!("first-run: {}", outcome.as_str());
            Ok(())
        }
        [cmd, mode] if cmd == "check" => control::check(mode).await,
        [cmd, job] if cmd == "task" => {
            let tasks = scheduler::tasks()?;
            let (_, task) =
                tasks.iter().find(|(j, _)| crate::jobs::job_name_str(**j) == job).ok_or("Tâche absente.")?;
            control::check("taches").await?;
            use std::os::unix::process::CommandExt;
            let _ = std::process::Command::new(std::env::current_exe().map_err(|_| "Exécutable introuvable.")?)
                .arg(&task.command)
                .exec();
            Err("Démarrage de la tâche impossible.")
        }
        _ => Err("Commande de services invalide."),
    }
}

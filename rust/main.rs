use std::{env, net::SocketAddr};
use tempo::web::{Config, router_started_at};
#[tokio::main]
async fn main() -> Result<(), &'static str> {
    let started_at = std::time::Instant::now();
    #[cfg(target_os = "linux")]
    if tempo::linux::launch_installer(&env::args().skip(1).collect::<Vec<_>>())? {
        return Ok(());
    }
    if matches!(env::args().nth(1).as_deref(), Some("--help" | "-h")) && env::args().len() == 2 {
        println!(
            "Tempo {} · tempo COMMANDE [OPTIONS]
  serve                     Démarrer le serveur web
  migrate                   Appliquer les migrations SQL versionnées
  verify [--browser]        Tester avec PostgreSQL jetable et, en option, Chrome
  devdb start|status|stop   Gérer la base locale de développement
  seed                      Initialiser la démonstration sur une base vierge
  retention --dry-run       Calculer les volumes à purger sans rien supprimer
  email-outbox-status       Consulter les compteurs d’envoi
  check-migrations          Contrôler les évolutions du schéma
  compare-business-data     Comparer deux relevés locaux sans connexion
  linux                     Paquets et instances Linux
  services                  Livraison par services
  vps                       Exploitation du VPS

Consultez docs/portage-rust.md avant les opérations de maintenance.",
            env!("CARGO_PKG_VERSION")
        );
        return Ok(());
    }
    if env::args().nth(1).as_deref() == Some("specs") {
        return tempo::specs::run(&env::args().skip(2).collect::<Vec<_>>());
    }
    if env::args().nth(1).as_deref() == Some("vps") {
        return tempo::vps::run(&env::args().skip(2).collect::<Vec<_>>()).await;
    }
    if env::args().nth(1).as_deref() == Some("linux") {
        let args = env::args().skip(3).collect::<Vec<_>>();
        match env::args().nth(2).as_deref() {
            Some("db-init") => return tempo::linux::init_cluster(&args).await,
            Some("db-migrate") => return tempo::linux::migrate_cluster(&args).await,
            _ => (),
        }
        if env::args().nth(2).as_deref() == Some("relay") {
            return tempo::linux::relay(&env::args().skip(3).collect::<Vec<_>>(), shutdown()).await;
        }
        return tempo::linux::run(&env::args().skip(2).collect::<Vec<_>>());
    }
    if env::args().nth(1).as_deref() == Some("verify") {
        return tempo::devdb::verify(&env::args().skip(2).collect::<Vec<_>>()).await;
    }
    if env::args().nth(1).as_deref() == Some("devdb") {
        return tempo::devdb::run(&env::args().skip(2).collect::<Vec<_>>()).await;
    }
    if env::args().nth(1).as_deref() == Some("compare-business-data") {
        println!("{}", tempo::business_comparison::run(&env::args().skip(2).collect::<Vec<_>>())?);
        return Ok(());
    }
    if env::args().nth(1).as_deref() == Some("backup-artifacts") {
        println!("{}", tempo::artifacts::run(&env::args().skip(2).collect::<Vec<_>>())?);
        return Ok(());
    }
    if env::args().nth(1).as_deref() == Some("reset-environment") {
        println!("{}", tempo::web::reset_environment(&env::args().skip(2).collect::<Vec<_>>()).await?);
        return Ok(());
    }
    if env::args().nth(1).as_deref() == Some("check-migrations") {
        return tempo::migrations::check(&env::args().skip(2).collect::<Vec<_>>());
    }
    if env::args().nth(1).as_deref() == Some("check-school-holidays") {
        if env::args().nth(2).is_some() {
            return Err("Option inconnue pour check-school-holidays.");
        }
        return tempo::web::check_school().await;
    }
    if let Some(name @ ("prepare-e2e-project-db" | "teardown-e2e-project-dbs")) = env::args().nth(1).as_deref() {
        if env::args().nth(2).is_some() {
            return Err("Options de base de projet invalides.");
        }
        return tempo::web::project_database(name == "prepare-e2e-project-db").await;
    }
    if env::args().nth(1).as_deref() == Some("start-e2e-standalone") {
        if env::args().nth(2).is_some() {
            return Err("Paramètres de test inattendus.");
        }
        return tempo::web::standalone(shutdown()).await;
    }
    if env::args().nth(1).as_deref() == Some("services") {
        let args = env::args().skip(2).collect::<Vec<_>>();
        if args == ["scheduler"] {
            return tempo::services::scheduler(shutdown()).await;
        }
        if args == ["web"] {
            tempo::services::execute(&["check".into(), "web".into()]).await?;
            return serve(Config::load()?, started_at).await;
        }
        return tempo::services::execute(&args).await;
    }
    if env::args().nth(1).as_deref() == Some("check-db-target") {
        return tempo::web::check_target(&env::args().skip(2).collect::<Vec<_>>());
    }
    if env::args().nth(1).as_deref() == Some("linux-job") {
        let args = env::args().skip(2).collect::<Vec<_>>();
        let [name] = args.as_slice() else { return Err("Une seule tâche est attendue.") };
        if env::var("TEMPO_ENV").as_deref() != Ok("prod")
            || Config::load()?.environment != "prod"
            || !tempo::jobs::job_schedules().values().any(|d| d.script.as_ref() == Some(name))
        {
            return Err("Tâche ou environnement refusé.");
        }
        use std::os::unix::process::CommandExt;
        let _ =
            std::process::Command::new(env::current_exe().map_err(|_| "Exécutable indisponible.")?).arg(name).exec();
        return Err("Échec du lancement de la tâche.");
    }
    if env::args().nth(1).is_none() {
        return Err("Précisez une commande Tempo. Le serveur se lance avec tempo serve.");
    }
    let conf = Config::load()?;
    match env::args().nth(1).as_deref() {
        Some("sync-school-holidays") => {
            if env::args().nth(2).is_some() {
                return Err("Option inconnue pour sync-school-holidays.");
            }
            let result = tempo::web::sync_school_catalogs(&conf).await?;
            println!("{result}");
            return Ok(());
        }
        Some("migrate-identity-host") => {
            let dry = match env::args().skip(2).collect::<Vec<_>>().as_slice() {
                [] => false,
                [option] if option == "--dry-run" => true,
                _ => return Err("Option inconnue pour migrate-identity-host."),
            };
            let report = tempo::web::migrate_identity_host(&conf, dry).await?;
            println!(
                "{} · {} examinés, {} préparés, {} rattachés, {} ignorés, {} conflits, {} échecs.",
                if dry { "Simulation" } else { "Préparation" },
                report.scanned,
                report.migrated,
                report.already_linked,
                report.skipped,
                report.conflicts,
                report.failed
            );
            if report.conflicts + report.failed > 0 {
                return Err("Préparation incomplète.");
            }
            return Ok(());
        }
        Some("migrate") => {
            if env::args().len() != 2 {
                return Err("Option inconnue pour migrate.");
            }
            let count = tempo::migrations::apply(&conf.pool).await?;
            println!("{count} migration(s) appliquée(s).");
            return Ok(());
        }
        Some("notify-job-failure") => {
            let args: Vec<_> = env::args().skip(2).collect();
            let [unit] = args.as_slice() else {
                return Err("Indiquez une seule unité de service.");
            };
            let r = tempo::web::failure_job(&conf, unit, chrono::Utc::now()).await?;
            println!("{} alertes créées.", r.created);
            return Ok(());
        }
        Some("email-outbox") => {
            if env::args().nth(2).is_some() {
                return Err("Option inconnue pour email-outbox.");
            }
            let n = tempo::web::email_job(&conf).await?;
            println!(
                "{} remis, {} ignorés, {} à réessayer, {} expirés.",
                n["sent"], n["skipped"], n["retried"], n["expired"]
            );
            return Ok(());
        }
        Some("projection") => {
            if env::args().nth(2).is_some() {
                return Err("Option inconnue pour projection.");
            }
            let n = tempo::web::projection_job(&conf, chrono::Utc::now()).await?;
            println!("{} alertes créées.", n["sent"]);
            return Ok(());
        }
        Some("offboarding-sweep") => {
            if env::args().nth(2).is_some() {
                return Err("Option inconnue pour offboarding-sweep.");
            }
            let n = tempo::web::offboarding_job(&conf).await?;
            println!("{} départs examinés, {} traités.", n["pending"], n["ok"]);
            return Ok(());
        }
        Some("shift-swap-expiry") => {
            if env::args().nth(2).is_some() {
                return Err("Option inconnue pour shift-swap-expiry.");
            }
            let n = tempo::web::swap_expiry_job(&conf, chrono::Utc::now()).await?;
            println!("{} échanges examinés, {} invalidés.", n["examined"], n["invalidated"]);
            return Ok(());
        }
        Some("attendance-reminders") => {
            if env::args().nth(2).is_some() {
                return Err("Option inconnue pour attendance-reminders.");
            }
            let n = tempo::web::attendance_reminders_job(&conf, chrono::Utc::now()).await?;
            println!("{} relances, {} ignorées.", n["sent"], n["skipped"]);
            return Ok(());
        }
        Some("reminders") => {
            if env::args().nth(2).is_some() {
                return Err("Option inconnue pour reminders.");
            }
            let n = tempo::web::reminders_job(&conf, chrono::Utc::now()).await?;
            println!("{} relances, {} ignorées.", n["sent"], n["skipped"]);
            return Ok(());
        }
        Some("retention") => {
            let args = env::args().skip(2).collect::<Vec<_>>();
            if args.iter().any(|a| a != "--dry-run") {
                return Err("Option inconnue pour retention. Seule --dry-run est acceptée.");
            }
            let dry = !args.is_empty();
            let counts = tempo::web::retention_job(&conf, dry).await?;
            println!("{} lignes {}.", counts["purged"], if dry { "à supprimer en simulation" } else { "supprimées" });
            return Ok(());
        }
        Some("recharge") => {
            if env::args().nth(2).is_some() {
                return Err("Option inconnue pour recharge.");
            }
            let summary = tempo::web::recharge_job(&conf, chrono::Utc::now()).await?;
            println!(
                "{} échéances traitées, {} crédits, {} différées.",
                summary["executed"], summary["posted"], summary["deferred"]
            );
            return Ok(());
        }
        Some("accrual") => {
            if env::args().nth(2).is_some() {
                return Err("Option inconnue pour accrual.");
            }
            let (posted, skipped, failed) = tempo::web::monthly_job(&conf).await?;
            println!("{posted} crédits, {skipped} ignorés, {failed} en erreur.");
            if failed > 0 {
                return Err("Acquisitions partiellement traitées.");
            }
            return Ok(());
        }
        Some("arm-setup") => {
            if env::args().len() != 3 {
                return Err("Indiquez une seule organisation pour arm-setup.");
            }
            let slug = env::args().nth(2).ok_or("Identifiant de l’organisation requis.")?;
            let mut proof = String::new();
            std::io::stdin().read_line(&mut proof).map_err(|_| "Empreinte manquante.")?;
            let result = tempo::web::arm_installation(&conf, proof.trim(), &slug)
                .await
                .map_err(|_| "Impossible d’activer l’installation sur cette base.")?;
            println!("{}", result.as_str());
            return Ok(());
        }
        Some("serve") if env::args().nth(2).is_none() => (),
        None | Some("serve") => return Err("Commande inattendue."),
        Some(name) => return tempo::web::command(&conf, name, &env::args().skip(2).collect::<Vec<_>>()).await,
    }
    serve(conf, started_at).await
}
async fn serve(conf: Config, started_at: std::time::Instant) -> Result<(), &'static str> {
    let address: SocketAddr = format!(
        "{}:{}",
        env::var("HOSTNAME_TEMPO").unwrap_or_else(|_| "127.0.0.1".into()),
        env::var("PORT").unwrap_or_else(|_| "3000".into())
    )
    .parse()
    .map_err(|_| "Adresse d’écoute incorrecte.")?;
    let app = router_started_at(conf, started_at);
    let listener = tokio::net::TcpListener::bind(address).await.map_err(|_| "Adresse indisponible.")?;
    axum::serve(listener, app).with_graceful_shutdown(shutdown()).await.map_err(|_| "Arrêt inattendu du serveur.")
}
async fn shutdown() {
    #[cfg(unix)]
    if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        tokio::select! { _=term.recv()=>{}, _=tokio::signal::ctrl_c()=>{} }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}

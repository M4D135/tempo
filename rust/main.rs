use std::{env, net::SocketAddr};
use tempo::web::{Config, router};
#[tokio::main]
async fn main() -> Result<(), &'static str> {
    let conf = Config::load()?;
    match env::args().nth(1).as_deref() {
        Some("migrate") => {
            let count = tempo::migrations::apply(&conf.pool).await?;
            println!("{count} migration(s) appliquée(s).");
            return Ok(());
        }
        Some("accrual") => {
            let (posted, skipped, failed) = tempo::web::monthly_job(&conf).await?;
            println!("{posted} crédits, {skipped} ignorés, {failed} en erreur.");
            if failed > 0 {
                return Err("Acquisitions partiellement traitées.");
            }
            return Ok(());
        }
        Some("arm-setup") => {
            let slug = env::args().nth(2).ok_or("Identifiant de l’organisation requis.")?;
            let mut proof = String::new();
            std::io::stdin().read_line(&mut proof).map_err(|_| "Empreinte manquante.")?;
            let result = tempo::web::arm_installation(&conf, proof.trim(), &slug)
                .await
                .map_err(|_| "Impossible d’activer l’installation sur cette base.")?;
            println!(
                "{}",
                match result {
                    tempo::web::ArmOutcome::Armed => "armed",
                    tempo::web::ArmOutcome::Rearmed => "rearmed",
                    tempo::web::ArmOutcome::AlreadyArmed => "already-armed",
                    tempo::web::ArmOutcome::AlreadyCompleted => "already-completed",
                }
            );
            return Ok(());
        }
        None | Some("serve") => (),
        _ => return Err("Commande attendue, serve, migrate, accrual ou arm-setup."),
    }
    let address: SocketAddr = format!(
        "{}:{}",
        env::var("HOSTNAME_TEMPO").unwrap_or_else(|_| "127.0.0.1".into()),
        env::var("PORT").unwrap_or_else(|_| "3000".into())
    )
    .parse()
    .map_err(|_| "Adresse d’écoute incorrecte.")?;
    let app = router(conf);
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

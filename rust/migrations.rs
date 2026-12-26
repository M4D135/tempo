//! Historique commun aux installations existantes et au binaire Rust.
//! Aucun rejeu implicite au démarrage du serveur.
mod review;
pub use review::check;
use sha2::{Digest, Sha256};
use sqlx::{Connection, PgPool};
use std::collections::BTreeMap;
use uuid::Uuid;

pub const SCRIPTS: &[(&str, &str)] = include!(concat!(env!("OUT_DIR"), "/migrations.rs"));

fn body(sql: &str) -> &str {
    // Trois migrations historiques possèdent déjà une transaction externe.
    // Les exécuter dans la même transaction que l'enregistrement de leur somme.
    let mut trimmed = sql.trim();
    while trimmed.starts_with("--") {
        let Some((_, tail)) = trimmed.split_once('\n') else { return sql };
        trimmed = tail.trim_start();
    }
    if let Some(inner) = trimmed.strip_prefix("BEGIN;").and_then(|s| s.strip_suffix("COMMIT;")) { inner } else { sql }
}

pub async fn apply(pool: &PgPool) -> Result<usize, &'static str> {
    // Le verrou est libéré à la fermeture de cette connexion dédiée, même en cas d'erreur.
    let mut conn = pool.acquire().await.map_err(|_| "Base inaccessible.")?.detach();
    let locked: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock(72707369)")
        .fetch_one(&mut conn)
        .await
        .map_err(|_| "Verrou indisponible.")?;
    if !locked {
        return Err("Une migration est déjà en cours.");
    }
    sqlx::query(
        r#"CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
        id VARCHAR(36) NOT NULL PRIMARY KEY, checksum VARCHAR(64) NOT NULL, finished_at TIMESTAMPTZ,
        migration_name VARCHAR(255) NOT NULL, logs TEXT, rolled_back_at TIMESTAMPTZ,
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(), applied_steps_count INTEGER NOT NULL DEFAULT 0
    )"#,
    )
    .execute(&mut conn)
    .await
    .map_err(|_| "Impossible de préparer le journal des migrations.")?;
    let rows=sqlx::query_as::<_,(String,String,bool)>(r#"SELECT migration_name,checksum,finished_at IS NOT NULL FROM "_prisma_migrations" WHERE rolled_back_at IS NULL"#).fetch_all(&mut conn).await.map_err(|_|"Journal des migrations illisible.")?;
    let mut known = BTreeMap::new();
    for (name, sum, complete) in rows {
        if !complete || known.insert(name, sum).is_some() {
            return Err("Historique de migration incomplet ou ambigu.");
        }
    }
    let mut pending = Vec::new();
    for &(name, sql) in SCRIPTS {
        let sum = format!("{:x}", Sha256::digest(sql.as_bytes()));
        match known.remove(name) {
            Some(recorded) if recorded != sum => return Err("Le contenu d’une migration déjà appliquée a changé."),
            Some(_) if !pending.is_empty() => return Err("Historique de migration discontinu."),
            Some(_) => (),
            None => pending.push((name, sql, sum)),
        }
    }
    if !known.is_empty() {
        return Err("La base contient des migrations inconnues de ce binaire.");
    }
    let count = pending.len();
    for (name, sql, sum) in pending {
        let mut tx = conn.begin().await.map_err(|_| "Transaction de migration indisponible.")?;
        sqlx::raw_sql(body(sql)).execute(&mut *tx).await.map_err(|_| name)?;
        sqlx::query(
            r#"INSERT INTO "_prisma_migrations" (id,checksum,finished_at,migration_name,applied_steps_count)
        VALUES ($1,$2,clock_timestamp(),$3,1)"#,
        )
        .bind(Uuid::new_v4().to_string())
        .bind(sum)
        .bind(name)
        .execute(&mut *tx)
        .await
        .map_err(|_| "Écriture du journal impossible.")?;
        tx.commit().await.map_err(|_| "Validation de migration impossible.")?;
    }
    conn.close().await.map_err(|_| "Fermeture de la connexion impossible.")?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ordered_atomic_scripts() {
        assert!(SCRIPTS.windows(2).all(|p| p[0].0 < p[1].0));
        for &(name, sql) in SCRIPTS {
            assert!(!body(sql).lines().any(|l| matches!(l.trim(), "COMMIT;" | "BEGIN;" | "ROLLBACK;")), "{name}");
        }
    }
}

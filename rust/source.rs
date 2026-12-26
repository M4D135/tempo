//! Les mêmes entrées servent à compiler Tempo et à identifier ses sources
//! dans le paquet. Les dates, le dossier local et les sorties de Cargo sont exclus.
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub const INPUTS: &[&str] = &[
    "build.rs",
    "Cargo.toml",
    "Cargo.lock",
    "rust",
    "prisma/migrations",
    "public/screenshots",
    "public/fonts",
    "public/robots.txt",
    "public/icon.svg",
    "public/favicon.ico",
    "docs/centre",
    "docs/deployment/services/guide.json",
    "deploy/linux/sql",
    "deploy/services",
];
pub fn included(name: &str) -> bool {
    name.split('/').all(|c| !c.starts_with('.') && c != "secrets")
        && (matches!(name, "Cargo.toml" | "Cargo.lock" | "build.rs" | "docs/deployment/services/guide.json")
            || matches!(
                name,
                "rust/client/Cargo.toml" | "public/robots.txt" | "public/icon.svg" | "public/favicon.ico"
            )
            || name.starts_with("rust/") && [".rs", ".css", ".sql", ".json"].iter().any(|ext| name.ends_with(ext))
            || name.starts_with("prisma/migrations/")
                && (name.ends_with("/migration.sql") || name.ends_with("migration_lock.toml"))
            || name.starts_with("public/fonts/")
                && (name.ends_with(".woff2") || name.ends_with(".txt") || name.ends_with("README.md"))
            || name.starts_with("public/screenshots/") && (name.ends_with(".jpg") || name.ends_with(".png"))
            || name.starts_with("docs/centre/") && name.ends_with(".json")
            || name.starts_with("deploy/linux/sql/") && name.ends_with(".sql")
            || name.starts_with("deploy/services/")
                && (name.ends_with(".md") || name.ends_with(".sql") || name.ends_with("nginx.conf")))
}
pub fn stamp(files: &BTreeMap<String, String>) -> String {
    let mut sha = Sha256::new();
    for (name, sum) in files.iter().filter(|(k, _)| included(k)) {
        sha.update(name.as_bytes());
        sha.update([0]);
        sha.update(sum.as_bytes());
        sha.update([0]);
    }
    format!("TEMPO-SOURCE-V1-{:x}", sha.finalize())
}

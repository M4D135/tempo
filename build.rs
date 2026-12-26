//! Embarque les migrations historiques telles quelles dans la commande native.
use std::{env, fs, path::PathBuf};
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("wasm32") {
        return;
    }
    let root = PathBuf::from("prisma/migrations");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut names: Vec<_> = fs::read_dir(root)
        .expect("Répertoire des migrations")
        .map(|entry| entry.expect("Migration").path())
        .filter(|p| p.is_dir())
        .collect();
    names.sort();
    assert!(!names.is_empty(), "Aucune migration");
    let mut body = String::from("&[\n");
    for folder in names {
        let name = folder.file_name().unwrap().to_str().unwrap();
        assert!(name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'));
        assert!(folder.join("migration.sql").is_file(), "{name}");
        body.push_str(&format!(
            r#"("{name}",include_str!(concat!(env!("CARGO_MANIFEST_DIR"),"/prisma/migrations/{name}/migration.sql"))),
"#
        ));
    }
    fs::write(PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("migrations.rs"), body + "]")
        .expect("Catalogue de migrations");
}

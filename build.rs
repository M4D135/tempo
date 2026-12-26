//! Embarque les migrations historiques telles quelles dans la commande native.
use std::{env, fs, path::PathBuf};
#[path = "rust/source.rs"]
mod source;
fn stamp() {
    use sha2::{Digest, Sha256};
    use std::{collections::BTreeMap, path::Path};
    fn visit(path: &Path, entries: &mut BTreeMap<String, String>) {
        assert!(!path.is_symlink(), "Lien dans les sources");
        if path.is_dir() {
            for e in fs::read_dir(path).expect("Dossier") {
                visit(&e.expect("Source").path(), entries);
            }
        } else {
            let key = path.to_str().expect("Nom de source").replace('\\', "/");
            if source::included(&key) {
                let bytes = fs::read(path).expect("Lecture d’une source");
                entries.insert(key, format!("{:x}", Sha256::digest(bytes)));
            }
        }
    }
    let mut entries = BTreeMap::new();
    for name in source::INPUTS {
        println!("cargo:rerun-if-changed={name}");
        visit(Path::new(name), &mut entries);
    }
    println!("cargo:rustc-env=TEMPO_SOURCE_STAMP={}", source::stamp(&entries));
}
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("wasm32") {
        return;
    }
    stamp();
    client();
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

/// Le navigateur charge le module WebAssembly et sa liaison DOM générée.
/// Cargo réutilise la même compilation de l’interface pour tous les profils.
fn client() {
    let dir = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let base = dir.ancestors().nth(4).unwrap();
    let target = env::var("TARGET").unwrap();
    let base = if base.ends_with(&target) { base.parent().unwrap() } else { base };
    let ui = base.join("tempo-ui");
    let mut cmd = std::process::Command::new(env::var_os("CARGO").unwrap());
    cmd.args([
        "build",
        "--locked",
        "--release",
        "--lib",
        "-p",
        "tempo-ui",
        "--target",
        "wasm32-unknown-unknown",
        "--target-dir",
    ])
    .arg(&ui);
    for key in [
        "RUSTC_WORKSPACE_WRAPPER",
        "RUSTFLAGS",
        "CARGO_ENCODED_RUSTFLAGS",
        "CARGO_MAKEFLAGS",
        "MAKEFLAGS",
        "CARGO_BUILD_TARGET",
    ] {
        cmd.env_remove(key);
    }
    assert!(cmd.status().expect("Cargo").success(), "Installez la cible Rust wasm32-unknown-unknown pour l’interface");
    let mut generator = wasm_bindgen_cli_support::Bindgen::new();
    let output = generator
        .input_path(ui.join("wasm32-unknown-unknown/release/tempo_ui.wasm"))
        .web(true)
        .unwrap()
        .omit_default_module_path(false)
        .typescript(false)
        .out_name("tempo_ui")
        .generate(&dir);
    output.expect("Liaisons WebAssembly");
    // Le format web de wasm-bindgen expose un initialiseur asynchrone.
    // Son appel lance la fonction Rust annotée #[wasm_bindgen(start)].
    use std::io::Write;
    let mut module = fs::OpenOptions::new().append(true).open(dir.join("tempo_ui.js")).unwrap();
    writeln!(module, "\nawait __wbg_init();").unwrap();
}

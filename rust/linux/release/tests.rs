use super::*;
struct Temp(PathBuf);
impl Temp {
    fn dir() -> Self {
        let d = std::env::temp_dir().join(format!("tempo-release-{}", Uuid::new_v4().simple()));
        fs::create_dir(&d).unwrap();
        Self(d)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn put(p: &Path, rel: &str, bytes: &[u8]) {
    let file = p.join(rel);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, bytes).unwrap();
}
fn pack(root: &Path, commit: &str) {
    let mut images = json!({});
    let mut lock = String::new();
    for name in ["rust", "runtime", "postgres", "caddy"] {
        let reference = format!("{name}:1@sha256:{}", "d".repeat(64));
        images[name] = json!(reference);
        lock += &format!("[{name}]\nref={reference}\n");
    }
    let manifest = json!({"schemaVersion":1,"version":format!("linux-20261226T101010Z-{}",&commit[..7]),"sourceCommit":commit,
        "sourceSha":commit,"pack":"deploy/linux","installEntry":"tempo","images":images});
    put(root, "MANIFEST.json", manifest.to_string().as_bytes());
    put(root, "deploy/linux/images.lock", lock.as_bytes());
    for name in
        ["tempo", "deploy/linux/Dockerfile", "Cargo.toml", "Cargo.lock", "build.rs", "rust/main.rs", "rust/lib.rs"]
    {
        put(root, name, b"demo");
    }
    let recipe = format!(
        "ARG RUST_BASE={}\nARG RUNTIME_BASE={}\nFROM ${{RUST_BASE}} AS engine\nFROM ${{RUNTIME_BASE}} AS runner\n",
        images["rust"].as_str().unwrap(),
        images["runtime"].as_str().unwrap()
    );
    put(root, "deploy/linux/Dockerfile", recipe.as_bytes());
    let mut index = String::new();
    for name in inventory(root).unwrap() {
        index += &format!("{}  ./{name}\n", file_digest(&root.join(&name)).unwrap());
    }
    put(root, "SHA256SUMS.txt", index.as_bytes());
}
#[test]
fn complete_inventory_no_overwrite_and_verified_selection() {
    let src = Temp::dir();
    let root = Temp::dir();
    let sha = "a".repeat(40);
    pack(&src.0, &sha);
    let retained = retain(&src.0, &root.0).unwrap();
    assert_eq!(retain(&src.0, &root.0).unwrap(), retained);
    select(&root.0, &sha).unwrap();
    let link = root.0.join("current-package");
    assert_eq!(fs::read_link(&link).unwrap(), Path::new(&format!("releases/{sha}/pack")));
    let mut a = verify(&link).unwrap();
    let b = verify(&src.0).unwrap();
    compatible(&a, &b).unwrap();
    a.checksums.insert("deploy/linux/compose/extra".into(), "new".into());
    assert!(compatible(&a, &b).is_err());
    put(&retained, "Cargo.lock", b"altered");
    assert!(select(&root.0, &sha).is_err() && retain(&src.0, &root.0).is_err());
    symlink("Cargo.toml", src.0.join("unknown")).unwrap();
    assert!(verify(&src.0).is_err());
    fs::remove_file(src.0.join("unknown")).unwrap();
    let mut index = text(&src.0.join("SHA256SUMS.txt")).unwrap();
    index.push_str(&format!("{}\n", index.lines().next().unwrap()));
    put(&src.0, "SHA256SUMS.txt", index.as_bytes());
    assert!(verify(&src.0).is_err());
    for f in [
        "../etc/passwd",
        "/root",
        "./file",
        "path//item",
        "path/.env.example",
        "a/target/x",
        "a/priv.key",
        "x\\y",
        "secrets/a",
    ] {
        assert!(!safe_name(f));
    }
}
#[test]
fn additive_changes_per_database_and_strict_rollback() {
    let src = Temp::dir();
    let base = "prisma/migrations/20260101_base/migration.sql";
    let next = "prisma/migrations/20260102_new/migration.sql";
    put(&src.0, base, b"CREATE TABLE base(id text);");
    put(&src.0, next, b"ALTER TABLE base ADD COLUMN a int;");
    let row = json!({"finished":true,"name":"20260101_base","checksum":file_digest(&src.0.join(base)).unwrap()});
    let other = json!({"finished":true,"name":"20260102_new","checksum":file_digest(&src.0.join(next)).unwrap()});
    let mut snapshot = json!({"prod":[row],"dev":[row,other],"staging":[row,{"rolledBack":true}]});
    let result = migrations(&src.0, &snapshot, "update").unwrap();
    assert_eq!(result["environments"]["prod"]["pending"], json!(["20260102_new"]));
    assert_eq!(result["environments"]["dev"]["applied"], 2);
    assert_eq!(result["schemaChanged"], true);
    assert!(migrations(&src.0, &snapshot, "equal").is_err());
    snapshot["prod"][0]["finished"] = json!(false);
    assert!(migrations(&src.0, &snapshot, "update").is_err());
    for sql in [
        "DROP TABLE x",
        "UPDATE test SET a=1",
        "-- tempo:migration-destructive cause\nCREATE TABLE a(b int);",
        "ALTER TABLE x ADD COLUMN a int NOT NULL",
        "ALTER TABLE x ADD COLUMN a int, DROP COLUMN b;",
        "CREATE TABLE x(id int); DELETE FROM y",
    ] {
        assert!(!additive(sql));
    }
}
#[test]
fn approval_of_rollback_requires_exact_receipt() {
    let current = json!({"image":"tempo:next","sourceSha":"b".repeat(40),"imageId":format!("sha256:{}","b".repeat(64)),"postgresImage":"pg","caddyImage":"caddy"});
    let mut prev = current.clone();
    prev["sourceSha"] = json!("a".repeat(40));
    prev["imageId"] = json!(format!("sha256:{}", "a".repeat(64)));
    let state = json!({"instanceId":"instance","release":current});
    let journal = json!({"schemaVersion":1,"kind":"update","phase":"passed","instanceId":"instance","nextRelease":current,"previousRelease":prev,"schemaChanged":false});
    assert_eq!(rollback(&journal, &state).unwrap(), prev);
    for (field, val) in [
        ("schemaChanged", json!(true)),
        ("phase", json!("failed")),
        ("instanceId", json!("other")),
        ("nextRelease", prev),
    ] {
        let mut j = journal.clone();
        j[field] = val;
        assert!(rollback(&j, &state).is_err());
    }
}

#[test]
fn rust_image_contract() {
    let pins = images(include_str!("../../../deploy/linux/images.lock"), true).unwrap();
    let data = include_str!("../../../deploy/linux/Dockerfile");
    dockerfile(data, &pins).unwrap();
    assert!(
        data.contains("USER tempo\n")
            && data.contains(r#"CMD ["/app/tempo","serve"]"#)
            && data.contains("cargo build --locked --release --bin tempo")
    );
    assert!(dockerfile(&data.replace(&pins["rust"], "rust:latest"), &pins).is_err());
    assert!(dockerfile(&format!("{data}FROM elsewhere\n"), &pins).is_err());
}

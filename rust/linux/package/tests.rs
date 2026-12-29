use super::*;
fn sample() -> (Files, Vec<u8>) {
    let mut files = Files::new();
    for k in [
        "Cargo.toml",
        "Cargo.lock",
        "build.rs",
        "rust/main.rs",
        "rust/lib.rs",
        ".dockerignore",
        "deploy/linux/compose/docker-compose.yml",
    ] {
        files.insert(k.into(), k.as_bytes().to_vec());
    }
    files.insert("deploy/linux/images.lock".into(), include_bytes!("../../../deploy/linux/images.lock").to_vec());
    files.insert("deploy/linux/Dockerfile".into(), include_bytes!("../../../deploy/linux/Dockerfile").to_vec());
    let mut tool = vec![0; 64];
    tool[..7].copy_from_slice(b"\x7fELF\x02\x01\x01");
    tool[16] = 3;
    tool[18] = 62;
    tool.extend_from_slice(source::stamp(&sums(&files)).as_bytes());
    (files, tool)
}
pub(crate) fn fixture(root: &Path) -> Value {
    let (files, tool) = sample();
    let (_, data) = assemble(files, &"d".repeat(40), DateTime::from_timestamp(1798300000, 0).unwrap(), &tool).unwrap();
    unpack(&data, root).unwrap()
}
#[test]
fn reproducible_source_and_elf() {
    let (mut files, tool) = sample();
    let time = DateTime::from_timestamp(1798300000, 0).unwrap();
    let make = |f| assemble(f, &"a".repeat(40), time, &tool);
    let (version, mut data) = make(files.clone()).unwrap();
    assert_eq!(make(files.clone()).unwrap().1, data);
    assert_eq!(validated(&data).unwrap().1["version"], version);
    files.insert("rust/lib.rs".into(), vec![1]);
    assert!(make(files).is_err());
    data.push(0);
    assert!(validated(&data).is_err());
    for name in [
        ".env",
        "rust/.env.rs",
        "deploy/linux/secrets/env.app.example",
        "x/../../file",
        "rust/../lib.rs",
        "docs/deployment/linux/autre.pdf",
        "docs/deployment/linux/notes.md",
        "server.js",
        "deploy/linux/bin/tempo.sh",
        "deploy/linux/foo.sh.in",
    ] {
        assert!(!allowed(name));
    }
}
#[test]
fn no_partial_publication_or_replacement() {
    let (files, tool) = sample();
    let (_, data) = assemble(files, &"b".repeat(40), DateTime::from_timestamp(1798300000, 0).unwrap(), &tool).unwrap();
    let dir = std::env::temp_dir().join(format!("tempo-bundle-{}", Uuid::new_v4().simple()));
    let name = "tempo.tar.gz";
    output(&dir, name, &data, 0o644).unwrap();
    output(&dir, name, &data, 0o644).unwrap();
    assert!(output(&dir, name, b"altered", 0o644).is_err());
    assert_eq!(load(&dir.join(name)).unwrap(), data);
    let binary = dir.join("installer");
    let mut single = launcher(&tool, &data);
    fs::write(&binary, &single).unwrap();
    assert_eq!(embedded(&binary).unwrap().unwrap(), data);
    single[50] ^= 1;
    fs::write(&binary, &single).unwrap();
    assert!(embedded(&binary).is_err());
    single[50] ^= 1;
    single[tool.len() + 1] ^= 1;
    fs::write(&binary, &single).unwrap();
    assert!(embedded(&binary).is_err());
    let dest = dir.join("new");
    assert!(unpack(b"invalid", &dest).is_err() && !dest.exists());
    unpack(&data, &dest).unwrap();
    assert!(unpack(&data, &dest).is_err());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn shell_preserves_binary_and_rejects_bad_architecture() {
    let payload = b"\0\xff\nexit 0\n";
    for (arch, machine) in [("amd64", "x86_64"), ("arm64", "aarch64")] {
        let file = shell_launcher(payload, arch).unwrap();
        let header = std::str::from_utf8(file.strip_suffix(&payload[..]).unwrap()).unwrap();
        assert!(header.starts_with("#!/bin/sh\n"));
        assert!(header.contains(&format!("Linux-{machine}")));
        assert!(header.contains(&format!("tail -n +{} ", header.lines().count() + 1)));
        assert!(header.contains(&digest(payload)));
        assert!(header.ends_with("\"$dir/tempo\" \"$@\"\nexit 0\n"));
    }
    assert!(shell_launcher(payload, "ppc").is_err());
}

#[test]
fn installer_includes_reviewed_linux_guides_in_the_verified_archive() {
    let (mut files, tool) = sample();
    for doc in ["README.md", "INSTALLATION.md", "HORS-LIGNE.md", "Tempo-guide-de-deploiement.pdf"] {
        let path = format!("docs/deployment/linux/{doc}");
        assert!(allowed(&path));
        files.insert(path, doc.as_bytes().to_vec());
    }
    let (_, bytes) = assemble(files, &"a".repeat(40), DateTime::from_timestamp(1798300000, 0).unwrap(), &tool).unwrap();
    let (contents, _) = validated(&bytes).unwrap();
    assert_eq!(contents["docs/deployment/linux/INSTALLATION.md"], b"INSTALLATION.md");
}

#[test]
fn buildkit_reuses_only_standalone_packaged_executables() {
    let (mut files, mut tool) = sample();
    files.insert(".dockerignore".into(), b"**\n!tempo\n".to_vec());
    tool.splice(64..64, [0; 112]);
    tool[32] = 64;
    tool[54] = 56;
    tool[56] = 2;
    tool[64] = 1;
    let check = |tool: &[u8], expected: bool| {
        let (_, data) =
            assemble(files.clone(), &"a".repeat(40), DateTime::from_timestamp(1798300000, 0).unwrap(), tool).unwrap();
        let (files, manifest) = validated(&data).unwrap();
        let dockerfile = std::str::from_utf8(&files["deploy/linux/Dockerfile"]).unwrap();
        assert_eq!(dockerfile.contains("0555 tempo /app/tempo"), expected);
        assert_ne!(manifest["downloads"].to_string().contains("crates.io"), expected);
    };
    check(&tool, true);
    tool[120] = 3;
    check(&tool, false);
    tool[32..40].fill(255);
    assert!(!standalone(&tool));
    assert!(!standalone(&tool[..56]));
}

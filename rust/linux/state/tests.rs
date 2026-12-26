use super::*;
use std::os::unix::fs::{PermissionsExt, symlink};
const ID: &str = "a12345678901234567";
fn inputs() -> Vec<String> {
    let mut list = [
        "organization=tempo",
        "adminSetup=first-run",
        "lanHost=tempo.test",
        "lanBind=127.0.0.1",
        "httpsPort=443",
        "httpPort=80",
        "authorityUrl=http://127.0.0.1:3010/api/internal/identity",
        "version=1.2.3",
        "devAdminLogin=admin",
        "profile=disposable-test",
    ]
    .map(str::to_string)
    .to_vec();
    list.push(format!("sourceSha={}", "b".repeat(40)));
    for name in ["postgres", "caddy"] {
        list.push(format!("{name}Image={name}:1@sha256:{}", "d".repeat(64)))
    }
    list
}
#[test]
fn legacy_and_browser_setup_have_distinct_fields() {
    let mut list = inputs();
    let mut state = init(ID, &list).unwrap();
    assert_eq!(state["release"]["image"], format!("tempo:{ID}-bbbbbbbbbbbb"));
    for (key, value) in [
        ("adminEmail", "a@demo.test"),
        ("lanBind", "0.0.0.0"),
        ("network", "tempo-unrelated"),
        ("authorityUrl", "https://authority.test"),
        ("other", "bad"),
    ] {
        let mut bad = state.clone();
        bad[key] = json!(value);
        assert!(validate(&bad).is_err());
    }
    state["httpPort"] = json!(443);
    assert!(validate(&state).is_err());
    list.retain(|v| !v.starts_with("adminSetup"));
    assert!(init(ID, &list).is_err());
    list.extend(["adminEmail=user@company.test", "adminFirstName=Éva", "adminLastName=D'Arc"].map(str::to_string));
    let mut state = init(ID, &list).unwrap();
    state.as_object_mut().unwrap().remove("profile");
    assert!(validate(&state).is_ok());
    for name in ["-a", " a", "a ", "a÷b", "a×b", "a\n", "a_", "1"] {
        assert!(!matches(PERSON, name));
    }
    list.push("httpPort=80".into());
    assert!(init(ID, &list).is_err());
}
#[test]
fn state_is_atomic_private_and_does_not_follow_links() {
    let dir = std::env::temp_dir().join(format!("tempo-state-{}", Uuid::new_v4().simple()));
    fs::create_dir(&dir).unwrap();
    let p = dir.join("state.json");
    let path = p.to_str().unwrap();
    let mut args = ["init", path, ID].map(str::to_owned).to_vec();
    args.extend(inputs());
    std::thread::scope(|s| {
        let first = s.spawn(|| run(&args));
        let second = s.spawn(|| run(&args));
        assert_ne!(first.join().unwrap().is_ok(), second.join().unwrap().is_ok());
    });
    let op = |cmd: &str, k: &str, v: &str| run(&[cmd, path, k, v].map(str::to_owned));
    op("set", "status", "pret").unwrap();
    op("release-set", "release.imageId", "null").unwrap();
    assert!(op("release-set", "release.sourceSha", "x").is_err());
    assert!(op("set", "status", "x").is_err());
    assert!(op("set", "network", "x").is_err());
    assert_eq!(load(&p).unwrap()["status"], "pret");
    assert_eq!(fs::metadata(&p).unwrap().mode() & 0o777, 0o600);
    symlink(&p, dir.join("link")).unwrap();
    assert!(load(&dir.join("link")).is_err());
    fs::set_permissions(&p, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(load(&p).is_err());
    fs::remove_dir_all(dir).unwrap();
}

use super::*;
fn options(disposable: bool) -> Options {
    let mut args = vec!["--lan-host", "tempo.lan", "--https-port", "9443", "--first-run-setup"];
    if disposable {
        args.push("--disposable-test")
    }
    Options::parse(
        &args.into_iter().map(str::to_string).collect::<Vec<_>>(),
        &["lan-host", "https-port"],
        &["first-run-setup", "disposable-test"],
    )
    .unwrap()
}
pub(super) fn instance(disposable: bool) -> Instance {
    let manifest = json!({"version":"v1","sourceSha":"a".repeat(40),"images":{"postgres":format!("postgres:16@sha256:{}","a".repeat(64)),"caddy":format!("caddy:2@sha256:{}","b".repeat(64))}});
    let state = options(disposable).initial(&manifest, "1234567890abcdef").unwrap();
    Instance { state, root: PathBuf::new() }
}
#[test]
fn profiles_and_paths() {
    for (profile, origin) in [(true, "https://tempo.test"), (false, "https://tempo.lan:9443")] {
        let i = instance(profile);
        assert!(i.first());
        assert_eq!(i.origin(), origin);
        assert_eq!(i.compose_values().unwrap()["TEMPO_IMAGE"], "tempo:1234567890abcdef-aaaaaaaaaaaa");
    }
    for path in ["relative", "/", "/opt/../data"] {
        assert!(Options::parse(&["--state-dir".into(), path.into()], &[], &[]).unwrap().state_dir().is_err());
    }
    assert!(Options::parse(&["--state-dir".into(), "/a".into(), "--state-dir".into(), "/b".into()], &[], &[]).is_err());
}

#[test]
fn startup_probes_wait_for_a_busy_lock_without_unlocking_it() {
    use std::time::Duration;
    let root = std::env::temp_dir().join(format!("tempo-probe-{}", Uuid::new_v4().simple()));
    let first = Instance::lock(&root, true).unwrap();
    assert_eq!(probe_lock(&root, Duration::from_millis(10)).unwrap_err(), BUSY);
    assert_eq!(Instance::lock(&root, false).unwrap_err(), BUSY);
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(25));
        drop(first);
    });
    let second = probe_lock(&root, Duration::from_secs(3)).unwrap();
    release.join().unwrap();
    assert_eq!(Instance::lock(&root, false).unwrap_err(), BUSY);
    drop(second);
    fs::remove_dir(&root).unwrap();
    assert_eq!(probe_lock(&root, Duration::ZERO).unwrap_err(), DIR);
}

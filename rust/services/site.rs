use super::*;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::Path,
};

const INVALID: &str = "Options de site invalides.";
const DIR: &str = "Utilisez un dossier neuf et accessible.";
const IO: &str = "Écriture du pack impossible.";
pub(super) fn pairs<'a>(args: &'a [String], allowed: &[&str]) -> Result<BTreeMap<&'a str, &'a str>> {
    let mut options = BTreeMap::new();
    for pair in args.chunks(2) {
        let [k, v] = pair else { return Err(INVALID) };
        if !allowed.contains(&k.as_str())
            || v.is_empty()
            || v.starts_with("--")
            || options.insert(k.as_str(), v.as_str()).is_some()
        {
            return Err(INVALID);
        }
    }
    Ok(options)
}
pub(super) fn image(value: &str) -> Result<&str> {
    let rule=Regex::new(r"^(?:[a-z0-9.-]+(?::[0-9]+)?/)?(?:[a-z0-9._-]+/)*[a-z0-9._-]+(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[0-9a-f]{64})$").map_err(|_|INVALID)?;
    if value.len() > 512
        || value.to_ascii_lowercase().ends_with(":latest")
        || !rule.is_match(value)
        || value.split('/').any(|p| matches!(p, "." | ".."))
    {
        return Err("Indiquez une image avec un tag fixe ou un digest SHA-256.");
    }
    Ok(value)
}
fn hostname(url: &str) -> Result<&str> {
    let e = "Origine HTTPS sans chemin ni port explicite requise.";
    let host = url.strip_prefix("https://").ok_or(e)?;
    if host.len() > 253
        || !host.contains('.')
        || host.ends_with(".invalid")
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        })
    {
        return Err(e);
    }
    Ok(host)
}
pub(super) fn render(stage: &str, origin: &str, reference: &str, pg: &str) -> Result<templates::Files> {
    environment(stage)?;
    let host = hostname(origin)?;
    image(reference)?;
    let mut files = templates::model(stage == "prod", image(pg)?)?;
    let unknown = Regex::new(r"@[A-Z]+@").map_err(|_| INVALID)?;
    for v in files.values_mut() {
        *v = v.replace("@ENV@", stage).replace("@HOTE@", host).replace("@IMAGE@", reference);
        if unknown.is_match(v) {
            return Err("Variable de configuration non résolue.");
        }
    }
    Ok(files)
}
pub(super) fn create(dir: &Path) -> Result<()> {
    if let Some(parent) = dir.parent() {
        fs::create_dir_all(parent).map_err(|_| DIR)?;
    }
    fs::create_dir(dir).map_err(|_| DIR)
}
pub(super) fn save(root: &Path, files: templates::Files) -> Result<()> {
    for (name, data) in files {
        let path = root.join(name);
        fs::create_dir_all(path.parent().ok_or(IO)?).map_err(|_| IO)?;
        let mut f = fs::File::create_new(&path).map_err(|_| IO)?;
        f.write_all(data.as_bytes()).map_err(|_| IO)?;
    }
    Ok(())
}
pub(super) fn configure(args: &[String]) -> Result<()> {
    let opts = pairs(args, &["--url", "--env", "--image", "--postgres", "--dossier", "--pack"])?;
    let stage = opts.get("--env").copied().unwrap_or("prod");
    let origin = opts.get("--url").ok_or(INVALID)?;
    let root = Path::new(opts.get("--dossier").copied().unwrap_or("site"));
    let e = "Références des images absentes. Utilisez --pack ou --image et --postgres.";
    let mut data = Value::Null;
    if !opts.contains_key("--image") || !opts.contains_key("--postgres") {
        let exe = std::env::current_exe().map_err(|_| e)?;
        let dir = opts.get("--pack").map(Path::new).or_else(|| exe.parent()).ok_or(e)?;
        let file = crate::artifacts::regular(&dir.join("images.json")).map_err(|_| e)?;
        data = serde_json::from_reader(file.take(64 * 1024)).map_err(|_| e)?;
        if data["architecture"] != "linux/amd64" {
            return Err(e);
        }
    }
    let reference = opts.get("--image").copied().or_else(|| data["images"]["app"]["ref"].as_str()).ok_or(e)?;
    let pg = opts.get("--postgres").copied().or_else(|| data["images"]["postgres"]["ref"].as_str()).ok_or(e)?;
    let files = render(stage, origin, reference, pg)?;
    create(root)?;
    save(root, files)?;
    println!("{} | {stage} | {origin} | {reference}", root.display());
    Ok(())
}
fn response(path: &str, stage: &str, status: u16, header: Option<&str>, body: &[u8]) -> bool {
    if path == "/api/health" {
        status == 200
            && header == Some(stage)
            && serde_json::from_slice::<Value>(body).ok() == Some(json!({"status":"ok","environment":stage}))
    } else {
        status == 404
    }
}
pub(super) async fn verify(args: &[String]) -> Result<()> {
    let (origin, rest) = args.split_first().ok_or(INVALID)?;
    let opts = pairs(rest, &["--env"])?;
    let stage = environment(opts.get("--env").copied().unwrap_or("prod"))?;
    let origin = origin.trim_end_matches('/');
    let u = Url::parse(origin).map_err(|_| INVALID)?;
    if u.scheme() != "https" || u.host().is_none() || u.origin().ascii_serialization() != origin {
        return Err(INVALID);
    }
    let e = "Recette du frontal en échec.";
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| e)?;
    let mut ok = true;
    for path in ["/api/health", "/api/internal/identity/authenticate", "/demo", "/__tempo/environment/dev"] {
        let check = async {
            let mut r = client.get(format!("{origin}{path}")).send().await.ok()?;
            let mut body = Vec::new();
            if path == "/api/health" {
                while let Some(bytes) = r.chunk().await.ok()? {
                    if body.len() + bytes.len() > 4096 {
                        return None;
                    }
                    body.extend_from_slice(&bytes);
                }
            }
            let status = r.status().as_u16();
            let header = r.headers().get("x-tempo-environment").and_then(|h| h.to_str().ok());
            Some((response(path, stage, status, header, &body), status))
        }
        .await;
        let (valid, status) = check.unwrap_or((false, 0));
        ok &= valid;
        println!("{} {status} {path}", if valid { "OK" } else { "ÉCHEC" });
    }
    if ok { Ok(()) } else { Err(e) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    const IMAGE: &str = "registry.example.test:5000/tempo:20261226";
    const PG: &str = "postgres:18.4";
    #[test]
    fn offline_configuration_refuses_untrusted_inputs_and_never_overwrites() {
        for value in [
            "http://tempo.example.test",
            "https://test.invalid",
            "https://a.org/path",
            "https://a.org:8888",
            "https://-a.org",
        ] {
            assert!(render("prod", value, IMAGE, PG).is_err());
        }
        for reference in ["tempo", "repo/app:LATEST", "bad/path:tag$", "a@sha256:012", "x/../../a:tag"] {
            assert!(image(reference).is_err())
        }
        let root = std::env::temp_dir().join(format!("tempo-site-{}", uuid::Uuid::new_v4().simple()));
        let args = [
            "--url",
            "https://demo.example.test",
            "--image",
            IMAGE,
            "--postgres",
            PG,
            "--dossier",
            root.to_str().unwrap(),
        ]
        .map(str::to_owned);
        configure(&args).unwrap();
        assert!(configure(&args).is_err());
        fs::remove_dir_all(&root).unwrap();
    }
    #[test]
    fn front_checks_are_strict_and_do_not_follow_redirects() {
        let body = br#"{"status":"ok","environment":"prod"}"#;
        assert!(response("/api/health", "prod", 200, Some("prod"), body));
        assert!(!response("/api/health", "prod", 200, None, body));
        assert!(!response("/api/health", "dev", 200, Some("dev"), body));
        assert!(response("/demo", "dev", 404, None, &[]));
        assert!(!response("/demo", "dev", 302, None, &[]));
    }
    #[test]
    fn compose_and_kubernetes_share_commands_images_and_secret_scope() {
        for stage in ["dev", "staging", "prod"] {
            let url = format!("https://{stage}.example.test");
            let files = render(stage, &url, IMAGE, PG).unwrap();
            let compose: Value = serde_json::from_str(files["compose.yaml"].strip_prefix("---\n").unwrap()).unwrap();
            let services = compose["services"].as_object().unwrap();
            assert_eq!(services.len(), if stage == "prod" { 14 } else { 3 });
            for (name, spec) in services {
                let health = &spec["healthcheck"];
                if name == "tempo-web" {
                    assert!(health.get("disable").is_none());
                    assert_eq!(health["test"][3], "http://127.0.0.1:3000/api/health");
                } else {
                    assert_eq!(health, &serde_json::json!({"disable":true}), "{stage}/{name}");
                }
            }
            let pg: Value = serde_json::from_str(files["postgres.yaml"].strip_prefix("---\n").unwrap()).unwrap();
            assert_eq!(pg["services"]["postgres"]["healthcheck"]["test"][1], "pg_isready");
            if stage == "prod" {
                assert_eq!(services["tempo-web"]["restart"], "unless-stopped");
                assert_eq!(services["tempo-web"]["expose"], serde_json::json!(["3000"]));
                assert_eq!(services["migration"]["restart"], "no");
                assert_eq!(services["migration"]["profiles"], serde_json::json!(["ponctuel"]));
                assert_eq!(services["initialisation"]["profiles"], serde_json::json!(["ponctuel"]));
                assert_eq!(services["planificateur"]["profiles"], serde_json::json!(["horloge"]));
                assert_eq!(services["planificateur"]["restart"], "unless-stopped");
                assert_eq!(
                    services["planificateur"]["command"],
                    serde_json::json!(["/app/tempo", "services", "scheduler"])
                );
                let tsv = files.get("taches.tsv").unwrap();
                assert_eq!(tsv.lines().count(), 11);
                assert!(tsv.lines().skip(1).all(|line| line.split('\t').count() == 4));
                assert_eq!(
                    services["planificateur"]["environment"]["TEMPO_SCHEDULER_RECHARGE_ENABLED"],
                    "${TEMPO_SCHEDULER_RECHARGE_ENABLED:-0}"
                );
                assert!(tsv.lines().any(|line| line.starts_with("recharge\t45 1 * * *\t1800\t")));
                assert!(tsv.lines().any(|line| line.starts_with("closeout\t5 4 * * *\t1800\t")));
                for row in tsv.lines().skip(1) {
                    let name = row.split_once('\t').unwrap().0;
                    assert_eq!(services[name]["profiles"], serde_json::json!(["ponctuel"]));
                    assert_eq!(services[name]["command"], serde_json::json!(["/app/tempo", "services", "task", name]));
                }
            }
            for (name, s) in services {
                assert!(s.get("ports").is_none() && s.get("build").is_none());
                assert_eq!(s["user"], "1001:1001");
                assert_eq!(s["image"], IMAGE);
                let vars = &s["environment"];
                assert_eq!(vars["APP_BASE_URL"], url);
                assert_eq!(vars["TEMPO_ENV"], stage);
                assert_eq!(vars.get("TEMPO_OPERATOR_URL").is_some(), name == "migration");
                assert_eq!(vars.get("TEMPO_FIRST_RUN_CODE_HASH").is_some(), name == "initialisation");
                assert_eq!(vars.get("DATABASE_URL").is_some(), name != "migration");
            }
            let mut crons = BTreeSet::new();
            for (_, text) in files.iter().filter(|(k, _)| k.starts_with("kubernetes/")) {
                for doc in text.split("---\n").skip(1) {
                    let r: Value = serde_json::from_str(doc).unwrap();
                    let kind = r["kind"].as_str().unwrap();
                    assert_ne!(kind, "Secret");
                    let mut spec = &r["spec"];
                    if kind == "Service" {
                        assert_eq!(spec["type"], "ClusterIP");
                    }
                    if !matches!(kind, "Job" | "CronJob" | "Deployment") {
                        continue;
                    }
                    let name = if kind == "Deployment" {
                        "tempo-web"
                    } else {
                        r["metadata"]["name"].as_str().unwrap().strip_prefix("tempo-").unwrap()
                    };
                    if kind == "CronJob" {
                        assert_eq!(spec["suspend"], name == "recharge");
                        assert_eq!(spec["timeZone"], "Europe/Paris");
                        assert_eq!(spec["concurrencyPolicy"], "Forbid");
                        assert!(crons.insert(name.to_owned()));
                        spec = &spec["jobTemplate"]["spec"];
                    }
                    let c = &spec["template"]["spec"]["containers"][0];
                    assert_eq!(c["command"], services[name]["command"]);
                    assert_eq!(c["image"], services[name]["image"]);
                    let actual = c["env"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|k| k["name"].as_str().unwrap())
                        .collect::<BTreeSet<_>>();
                    let expected = services[name]["environment"]
                        .as_object()
                        .unwrap()
                        .iter()
                        .filter(|(_, v)| v.is_null())
                        .map(|(k, _)| k.as_str())
                        .collect::<BTreeSet<_>>();
                    assert_eq!(actual, expected);
                }
            }
            assert_eq!(crons.len(), if stage == "prod" { 10 } else { 0 });
        }
    }
}

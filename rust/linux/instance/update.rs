use super::*;
use docker::output;
const FAILED: &str = "Bascule interrompue. Vérifiez le reçu et la sauvegarde avant toute reprise.";
const STOP: [&str; 5] = ["stop", "proxy", "tempo-prod", "tempo-dev", "tempo-staging"];
fn receipt(i: &Instance, file: &Path) -> Result<Value> {
    let root = i.root.join("receipts").canonicalize().map_err(|_| READ)?;
    let path = file.canonicalize().map_err(|_| READ)?;
    if file.is_symlink()
        || path.file_name().and_then(|s| s.to_str()) != Some("receipt.json")
        || parent(parent(&path)) != root
    {
        return Err(SCOPE);
    }
    release::rollback(&parse(&path, true)?, &i.state)
}
fn phase(path: &Path, record: &mut Value, status: &str) -> Result<()> {
    record["phase"] = json!(status);
    record["updatedAt"] = json!(timestamp());
    save(path, record, status == "prepared")
}
fn target(i: &Instance, opts: &Options, rollback: bool) -> Result<(Value, PathBuf)> {
    let (release, pack) = if rollback {
        let r = receipt(i, Path::new(opts.require("receipt")?))?;
        let dir = i.root.join("releases").join(r["sourceSha"].as_str().ok_or(SCOPE)?).join("pack");
        (r, dir)
    } else {
        let dir = release::retain(Path::new(opts.require("package")?), &i.root)?;
        let m = release::verify(&dir)?.manifest;
        if m["installEntry"] != "tempo" {
            return Err(SCOPE);
        }
        let sha = m["sourceSha"].as_str().ok_or(SCOPE)?;
        let image = format!("tempo:{}-{}", i.field("instanceId"), &sha[..12]);
        (
            json!({"version":m["version"],"sourceSha":sha,"image":image,"imageId":null,"postgresImage":m["images"]["postgres"],"caddyImage":m["images"]["caddy"],"updatedAt":timestamp()}),
            dir,
        )
    };
    state::release(&release)?;
    if pack.is_symlink()
        || release["sourceSha"] == i.state["release"]["sourceSha"]
        || release["image"] == i.state["release"]["image"]
    {
        return Err(SCOPE);
    }
    let new = release::verify(&pack)?;
    if new.manifest["sourceSha"] != release["sourceSha"]
        || new.manifest["architecture"] != if cfg!(target_arch = "x86_64") { "amd64" } else { "arm64" }
    {
        return Err(SCOPE);
    }
    release::compatible(&release::verify(&i.current()?)?, &new)?;
    Ok((release, pack))
}
fn check_images(i: &Instance, d: &Docker) -> Result<()> {
    let id = i.state["release"]["imageId"].as_str().ok_or(SCOPE)?;
    for stage in STAGES {
        let container = d.container(i, &format!("tempo-{stage}"))?;
        if output(d.cmd().args(["inspect", "--format", "{{.Image}}", &container]))? != id {
            return Err(SCOPE);
        }
    }
    Ok(())
}
pub(super) fn run(mut i: Instance, old: Docker, opts: &Options, rollback: bool) -> Result<String> {
    if i.state["status"] != "pret"
        || i.root.join(".release-operation.lock").exists()
        || i.root.join(".backup-restore.lock").exists()
    {
        return Err(SCOPE);
    }
    let (release, pack) = target(&i, opts, rollback)?;
    let mut next = Instance { root: i.root.clone(), state: i.state.clone() };
    next.state["release"] = release;
    let docker = Docker { endpoint: old.endpoint.clone(), pack };
    if i.state["release"]["imageId"].is_null() {
        return Err(SCOPE);
    }
    let media = offline::requested(opts, &release::verify(&docker.pack)?.manifest)?;
    if !rollback && i.offline()? && media.is_none() {
        return Err(offline::BAD);
    }
    old.image(&i)?;
    check_images(&i, &old)?;
    old.health(&i)?;
    old.tls_health(&i)?;
    let before = snapshot::history(&i, &old)?;
    release::migrations(&old.pack, &before, "equal")?;
    let plan = release::migrations(&docker.pack, &before, if rollback { "equal" } else { "update" })?;
    if opts.has("plan") {
        return Ok(format!("{plan}\n"));
    }
    let kind = if rollback { "code-rollback" } else { "update" };
    let nonce = format!("{}-{}", chrono::Utc::now().format("%Y%m%dT%H%M%SZ"), Uuid::new_v4().simple());
    let work = i.root.join("receipts").join(format!("{kind}-{nonce}"));
    directory(parent(&work), true)?;
    fs::DirBuilder::new().mode(0o700).create(&work).map_err(|_| WRITE)?;
    save(&work.join("migration-plan.json"), &plan, true)?;
    let point = i.root.join("backups").join(format!("pre-{kind}-{nonce}"));
    snapshot::create(&i, &old, Some(point.to_str().ok_or(DIR)?))?;
    let control = Options(BTreeMap::from([
        ("from".into(), point.to_str().ok_or(DIR)?.into()),
        ("disposable".into(), String::new()),
    ]));
    snapshot::restore(&i, &old, &control)?;
    if let Some(media) = media {
        media.load(&mut next, &docker, true)?;
    }
    let image = docker.image(&next)?;
    next.state["release"]["imageId"] = json!(image);
    state::validate(&next.state)?;
    let file = work.join("receipt.json");
    let mut record = json!({"schemaVersion":1,"kind":kind,"instanceId":i.field("instanceId"),"previousRelease":i.state["release"],"nextRelease":next.state["release"],
        "backupPoint":point,"restoreVerified":true,"schemaChanged":plan["schemaChanged"]});
    if rollback {
        record["updateReceipt"] = json!(opts.require("receipt")?)
    }
    phase(&file, &mut record, "prepared")?;
    i.persist("mise-a-jour")?;
    let change = || -> Result<()> {
        old.exec(&i, &STOP)?;
        phase(&file, &mut record, "migrating")?;
        let now = snapshot::history(&i, &old)?;
        if now != before {
            return Err(SCOPE);
        }
        release::migrations(&old.pack, &now, "equal")?;
        if !rollback {
            docker.migrate(&next)?;
        }
        let applied = snapshot::history(&next, &docker)?;
        let proof = release::migrations(&docker.pack, &applied, "equal")?;
        save(&work.join("applied-schema.json"), &proof, true)?;
        phase(&file, &mut record, "switching")?;
        next.persist("mise-a-jour")?;
        docker.applications(&next)?;
        check_images(&next, &docker)?;
        docker.proxy(&next, false)?;
        docker.health(&next)?;
        docker.tls_health(&next)?;
        release::select(&next.root, next.state["release"]["sourceSha"].as_str().ok_or(SCOPE)?)?;
        next.persist("pret")?;
        phase(&file, &mut record, "passed")
    };
    if { change }().is_err() {
        let _ = docker.exec(&next, &STOP);
        if let Ok(mut actual) = Instance::open(i.root.clone()) {
            actual.persist("a-verifier")?;
        }
        phase(&file, &mut record, "failed")?;
        return Err(FAILED);
    }
    watch::after_install(&next)?;
    Ok(format!("{}\n", json!({"receipt":file,"version":next.state["release"]["version"]})))
}

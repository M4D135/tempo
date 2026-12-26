//! Fabrication sur une machine connectée. Le paquet source est vérifié avant
//! le premier appel à Docker. Les conteneurs de préparation ne publient aucun port.
use super::*;
use archive::Temp;
use flate2::{Compression, write::GzEncoder};
use std::{
    collections::BTreeSet,
    io,
    process::{Command, Stdio},
};
const DISTROS: &str = "ubuntu-24.04 ubuntu-26.04 debian-12 debian-13";
const REPO: &str = "Impossible de produire les paquets Docker demandés.";
fn distros(args: &[String]) -> Result<Vec<&str>> {
    let input = match args {
        [] => DISTROS,
        [key, list] if key == "--distros" => list,
        _ => return Err(INVALID),
    };
    let items = input.split_whitespace().collect::<Vec<_>>();
    if items.is_empty() || items.iter().collect::<BTreeSet<_>>().len() != items.len() {
        return Err(INVALID);
    }
    for item in &items {
        let (id, ver) = item.split_once('-').ok_or(INVALID)?;
        host::distribution(&format!("ID={id}\nVERSION_ID={ver}\nVERSION_CODENAME=build"))?;
    }
    Ok(items)
}
fn version<'a>(input: &'a str, package: &str) -> Result<&'a str> {
    let stanza = input
        .split("\n\n")
        .find(|s| s.lines().any(|line| line.strip_prefix("Package: ") == Some(package)))
        .ok_or(REPO)?;
    let v = stanza.lines().find_map(|s| s.strip_prefix("Version: ")).ok_or(REPO)?;
    let v = v.rsplit(':').next().ok_or(REPO)?.split('-').next().ok_or(REPO)?;
    if v.split('.').count() != 3 || !v.split('.').all(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit())) {
        return Err(REPO);
    }
    Ok(v)
}
struct Boxed<'a> {
    d: &'a Docker,
    id: String,
}
impl Drop for Boxed<'_> {
    fn drop(&mut self) {
        let _ = call(self.d.cmd().args(["rm", "-f", &self.id]));
    }
}
impl Boxed<'_> {
    fn exec(&self) -> Command {
        let mut cmd = self.d.cmd();
        cmd.args(["exec", "--env", "DEBIAN_FRONTEND=noninteractive", &self.id]);
        cmd
    }
    fn run(&self, args: &[&str]) -> Result<()> {
        call(self.exec().args(args)).map(|_| ())
    }
}
fn repository(d: &Docker, arch: &str, dist: &str, root: &Path) -> Result<()> {
    let image = dist.replacen('-', ":", 1);
    let id = output(d.cmd().args([
        "run",
        "-d",
        "--platform",
        &format!("linux/{arch}"),
        "--entrypoint",
        "sleep",
        &image,
        "infinity",
    ]))?;
    if id.len() != 64 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(REPO);
    }
    let temp = Boxed { d, id };
    temp.run(&["cp", "/var/lib/dpkg/status", "/tmp/status.pristine"])?;
    temp.run(&["apt-get", "update", "-qq"])?;
    temp.run(&["apt-get", "install", "-y", "-qq", "--no-install-recommends", "ca-certificates", "curl", "apt-utils"])?;
    let os = output(temp.exec().args(["cat", "/etc/os-release"]))?;
    let (id, v, code) = host::distribution(&os)?;
    if format!("{id}-{v}") != dist {
        return Err(REPO);
    }
    temp.run(&["install", "-d", "-m", "0755", "/etc/apt/keyrings"])?;
    temp.run(&[
        "curl",
        "--proto",
        "=https",
        "-fsS",
        &format!("https://download.docker.com/linux/{id}/gpg"),
        "-o",
        "/etc/apt/keyrings/tempo-docker.asc",
    ])?;
    let list = root.join("docker.list");
    atomic(&list, host::repo(id, code, arch).as_bytes(), true)?;
    call(d.cmd().arg("cp").arg(&list).arg(format!("{}:/etc/apt/sources.list.d/docker.list", temp.id)))?;
    fs::remove_file(list).map_err(|_| WRITE)?;
    temp.run(&["chmod", "0644", "/etc/apt/sources.list.d/docker.list"])?;
    temp.run(&["apt-get", "update", "-qq"])?;
    temp.run(&["mkdir", "-p", "/tmp/debs/partial"])?;
    call(
        temp.exec()
            .args([
                "apt-get",
                "install",
                "-y",
                "--download-only",
                "--no-install-recommends",
                "-o",
                "Dir::State::status=/tmp/status.pristine",
                "-o",
                "Dir::Cache::archives=/tmp/debs",
            ])
            .args(host::PACKAGES),
    )?;
    let files = output(temp.exec().args([
        "find",
        "/tmp/debs",
        "-maxdepth",
        "1",
        "-type",
        "f",
        "-name",
        "*.deb",
        "-printf",
        "%f\n",
    ]))?;
    if !files.lines().any(|s| s.starts_with("docker-ce_")) {
        return Err(REPO);
    }
    let dir = root.join(dist);
    fs::create_dir(&dir).map_err(|_| WRITE)?;
    temp.run(&["rm", "-f", "/tmp/debs/lock"])?;
    temp.run(&["rmdir", "/tmp/debs/partial"])?;
    call(d.cmd().arg("cp").arg(format!("{}:/tmp/debs/.", temp.id)).arg(&dir))?;
    if inventory(&dir)?.iter().any(|k| k.contains('/') || !k.ends_with(".deb")) {
        return Err(REPO);
    }
    let packages = call(d.cmd().args(["exec", "--workdir", "/tmp/debs", &temp.id, "apt-ftparchive", "packages", "."]))?;
    atomic(&dir.join("Packages"), &packages, true)
}
fn static_binaries(root: &Path, first: &str, arch: &str) -> Result<(String, String)> {
    let list = String::from_utf8(read(&root.join("apt").join(first).join("Packages"), false, 16 * 1024 * 1024)?)
        .map_err(|_| REPO)?;
    let engine = version(&list, "docker-ce")?;
    let compose = version(&list, "docker-compose-plugin")?;
    let machine = match arch {
        "amd64" => "x86_64",
        "arm64" => "aarch64",
        _ => return Err(BAD),
    };
    let dir = root.join("static");
    fs::create_dir(&dir).map_err(|_| WRITE)?;
    let save = |url: &str, name: &str| {
        call(
            Command::new("curl")
                .args(["--proto", "=https", "--proto-redir", "=https", "-fsSL", "--retry", "3", url, "-o"])
                .arg(dir.join(name)),
        )
        .map(|_| ())
    };
    save(&format!("https://download.docker.com/linux/static/stable/{machine}/docker-{engine}.tgz"), "docker.tgz")?;
    let url = format!("https://github.com/docker/compose/releases/download/v{compose}/docker-compose-linux-{machine}");
    save(&url, "docker-compose")?;
    save(&format!("{url}.sha256"), "checksum")?;
    let sha = String::from_utf8(read(&dir.join("checksum"), false, 1024)?).map_err(|_| BAD)?;
    if sha.split_whitespace().next().ok_or(BAD)? != file_digest(&dir.join("docker-compose")).map_err(|_| READ)? {
        return Err(BAD);
    }
    fs::remove_file(dir.join("checksum")).map_err(|_| WRITE)?;
    Ok((engine.into(), compose.into()))
}
fn export(d: &Docker, platform: &str, tag: &str, out: &Path) -> Result<()> {
    let mut gzip = GzEncoder::new(File::create_new(out).map_err(|_| WRITE)?, Compression::default());
    let mut cmd = d.cmd();
    cmd.arg("save");
    if output(d.cmd().args(["save", "--help"]))?.contains("--platform") {
        cmd.args(["--platform", platform]);
    }
    let mut child =
        cmd.arg(tag).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|_| BAD)?;
    let result = io::copy(&mut child.stdout.take().ok_or(BAD)?, &mut gzip);
    if !child.wait().map_err(|_| BAD)?.success() || result.map_err(|_| WRITE)? == 0 {
        return Err(BAD);
    }
    gzip.finish().map_err(|_| WRITE)?;
    Ok(())
}
pub(super) fn run(input: &Path, out: &Path, args: &[String]) -> Result<String> {
    let ids = distros(args)?;
    let raw = package::load(input)?;
    fs::create_dir_all(out).map_err(|_| WRITE)?;
    let temp = Temp::new(out)?;
    let dir = temp.0.join("tempo");
    let m = package::unpack(&raw, &dir)?;
    drop(raw);
    let arch = m["architecture"].as_str().ok_or(BAD)?;
    let platform = format!("linux/{arch}");
    let d = Docker::new(dir.clone())?;
    let root = temp.0.join("offline");
    let apt = root.join("docker/apt");
    fs::create_dir_all(&apt).map_err(|_| WRITE)?;
    fs::create_dir(root.join("images")).map_err(|_| WRITE)?;
    let mut info = json!({"schemaVersion":1,"packVersion":m["version"],"architecture":arch,"sourceSha":m["sourceSha"],"images":{},"builtAt":timestamp()});
    for key in IMAGES {
        let tag = reference(&m, key)?;
        let file = format!("images/{key}.tar.gz");
        if key == "app" {
            call(
                d.cmd()
                    .args(["build", "--platform", &platform, "--tag", &tag, "--file"])
                    .arg(dir.join("deploy/linux/Dockerfile"))
                    .arg(&dir),
            )?;
        } else {
            let pinned = m["images"][key].as_str().ok_or(BAD)?;
            call(d.cmd().args(["pull", "--platform", &platform, pinned]))?;
            call(d.cmd().args(["tag", pinned, &tag]))?;
        }
        export(&d, &platform, &tag, &root.join(&file))?;
        info["images"][key] = json!({"archive":file,"ref":tag,"layers":layers(&d,&tag)?});
        if key != "app" {
            info["images"][key]["pinned"] = m["images"][key].clone();
        }
    }
    for id in &ids {
        repository(&d, arch, id, &apt)?;
    }
    let (engine, compose) = static_binaries(&root.join("docker"), ids[0], arch)?;
    info["docker"] = json!({"engine":engine,"compose":compose,"apt":ids,"static":true});
    save(&root.join("OFFLINE.json"), &info, true)?;
    atomic(&root.join("SHA256SUMS"), checksum(&root)?.as_bytes(), true)?;
    archive::produce(&release::verify(&dir)?, &root, out)
}
#[test]
fn repository_versions() {
    let packages =
        "Package: docker-ce\nVersion: 5:29.6.2-1~ubuntu.24.04\n\nPackage: docker-compose-plugin\nVersion: 5.2.0-1\n";
    assert_eq!(version(packages, "docker-ce").unwrap(), "29.6.2");
    assert_eq!(version(packages, "docker-compose-plugin").unwrap(), "5.2.0");
    assert!(version(&packages.replace("5.2.0", "../../x"), "docker-compose-plugin").is_err());
    assert_eq!(distros(&[]).unwrap().len(), 4);
    for list in ["", "ubuntu-24.04 ubuntu-24.04", "debian-12/../x", "alpine-3", "ubuntu-24.04@host"] {
        assert!(distros(&["--distros".into(), list.into()]).is_err());
    }
}

//! Prérequis de l'hôte. Aucun fichier de configuration n'est interprété par un shell.
use super::*;
use docker::{DOCKER, call};
use std::io;
use std::process::Command;
const HOST: &str = "Distribution non prise en charge. Debian ou Ubuntu est requis.";
const PRIV: &str = "La préparation du système requiert les droits administrateur sur l’hôte Linux.";
pub(super) const PACKAGES: [&str; 8] = [
    "docker-ce",
    "docker-ce-cli",
    "containerd.io",
    "docker-compose-plugin",
    "iptables",
    "openssl",
    "ca-certificates",
    "apparmor",
];
pub(super) fn distribution(input: &str) -> Result<(&str, &str, &str)> {
    let get = |key: &str| input.lines().find_map(|s| s.strip_prefix(key)).map(|s| s.trim_matches('"')).ok_or(HOST);
    let id = get("ID=")?;
    let v = get("VERSION_ID=")?;
    let code = get("VERSION_CODENAME=")?;
    if !matches!(id, "debian" | "ubuntu")
        || v.is_empty()
        || v.len() > 8
        || !v.split('.').all(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))
        || code.is_empty()
        || !code.bytes().all(|c| c.is_ascii_lowercase())
    {
        return Err(HOST);
    }
    Ok((id, v, code))
}
pub(super) fn repo(id: &str, code: &str, arch: &str) -> String {
    format!(
        "deb [arch={arch} signed-by=/etc/apt/keyrings/tempo-docker.asc] https://download.docker.com/linux/{id} {code} stable\n"
    )
}
fn apt(root: Option<(&Path, &Path)>, packages: &[&str]) -> Result<()> {
    let mut args = vec![];
    if let Some((repo, work)) = root {
        let path = repo
            .to_str()
            .filter(|s| s.bytes().all(|c| c.is_ascii_alphanumeric() || b"._/+-".contains(&c)))
            .ok_or(DIR)?;
        fs::create_dir_all(work.join("lists/partial")).map_err(|_| WRITE)?;
        atomic(&work.join("sources.list"), format!("deb [trusted=yes] file:{path} ./\n").as_bytes(), true)?;
        for option in [
            format!("Dir::Etc::sourcelist={}/sources.list", work.display()),
            "Dir::Etc::sourceparts=/dev/null".into(),
            format!("Dir::State::lists={}/lists", work.display()),
            "Dir::Cache::pkgcache=".into(),
            "Dir::Cache::srcpkgcache=".into(),
            "APT::Get::List-Cleanup=0".into(),
            "APT::Sandbox::User=root".into(),
            "Acquire::Languages=none".into(),
        ] {
            args.extend(["-o".to_string(), option]);
        }
    }
    let invoke = || {
        let mut cmd = Command::new("apt-get");
        cmd.env("DEBIAN_FRONTEND", "noninteractive")
            .env("NEEDRESTART_MODE", "a")
            .env("NEEDRESTART_SUSPEND", "1")
            .args(&args);
        cmd
    };
    call(invoke().args(["update", "-qq"]))?;
    call(invoke().args(["install", "-y", "--no-install-recommends"]).args(packages))?;
    Ok(())
}
fn have(name: &str, args: &[&str]) -> bool {
    call(Command::new(name).args(args)).is_ok()
}
fn install(file: &Path, path: &str, mode: &str) -> Result<()> {
    call(Command::new("install").args(["-D", "-m", mode, "--"]).arg(file).arg(path)).map(|_| ())
}
fn engine(archive: impl Read, dir: &Path) -> Result<Vec<String>> {
    let mut bins = vec![];
    let mut size = 0u64;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(archive).take(1024 * 1024 * 1024));
    for e in tar.entries().map_err(|_| DOCKER)? {
        let mut e = e.map_err(|_| DOCKER)?;
        let name = String::from_utf8(e.path_bytes().into_owned()).map_err(|_| DOCKER)?;
        if e.header().entry_type().is_dir() && matches!(name.as_str(), "docker" | "docker/") {
            continue;
        }
        let bin = name.strip_prefix("docker/").ok_or(DOCKER)?;
        size = size.checked_add(e.size()).ok_or(DOCKER)?;
        if size > 900 * 1024 * 1024
            || !e.header().entry_type().is_file()
            || e.size() == 0
            || !matches!(
                bin,
                "containerd"
                    | "containerd-shim-runc-v2"
                    | "ctr"
                    | "docker"
                    | "dockerd"
                    | "docker-init"
                    | "docker-proxy"
                    | "runc"
                    | "docker-rootless-extras"
            )
        {
            return Err(DOCKER);
        }
        let mut out = File::create_new(dir.join(bin)).map_err(|_| WRITE)?;
        if io::copy(&mut e, &mut out).map_err(|_| WRITE)? != e.size() {
            return Err(DOCKER);
        }
        bins.push(bin.to_owned());
    }
    if ["docker", "dockerd", "containerd", "runc"].iter().any(|b| !bins.iter().any(|v| v == b)) {
        return Err(DOCKER);
    }
    Ok(bins)
}
fn bundled(dir: &Path, pack: &Path, work: &Path) -> Result<()> {
    if !have("docker", &["--version"]) {
        if !Path::new("/run/systemd/system").is_dir() || !have("iptables", &["--version"]) {
            return Err(DOCKER);
        }
        let bins = engine(regular(&dir.join("docker.tgz")).map_err(|_| READ)?, work)?;
        let units = pack.join("deploy/linux/offline/systemd");
        for bin in &bins {
            install(&work.join(bin), &format!("/usr/local/bin/{bin}"), "0755")?;
        }
        if !have("getent", &["group", "docker"]) {
            call(Command::new("groupadd").args(["--system", "docker"]))?;
        }
        for name in ["containerd.service", "docker.service", "docker.socket"] {
            install(&units.join(name), &format!("/etc/systemd/system/{name}"), "0644")?;
        }
        call(Command::new("systemctl").arg("daemon-reload"))?;
        call(Command::new("systemctl").args([
            "enable",
            "--now",
            "containerd.service",
            "docker.socket",
            "docker.service",
        ]))?;
    }
    if !have("docker", &["compose", "version"]) {
        install(&dir.join("docker-compose"), "/usr/local/lib/docker/cli-plugins/docker-compose", "0755")?;
    }
    Ok(())
}
struct Work(PathBuf);
impl Drop for Work {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
pub(super) fn prepare(pack: &Path, media: Option<&offline::Media>, skip: bool, arch: &str) -> Result<()> {
    let text = fs::read_to_string("/etc/os-release").map_err(|_| HOST)?;
    let (id, version, code) = distribution(&text)?;
    let ssl = || have("openssl", &["version"]);
    let compose = || have("docker", &["compose", "version"]);
    if ssl() && compose() {
        return Ok(());
    }
    if skip {
        return Err(DOCKER);
    }
    if !rustix::process::geteuid().is_root() {
        return Err(PRIV);
    }
    let temp = PathBuf::from("/var/tmp").join(format!("tempo-install-{}", Uuid::new_v4().simple()));
    fs::DirBuilder::new().mode(0o700).create(&temp).map_err(|_| WRITE)?;
    let work = Work(temp);
    if let Some(source) = media {
        let path = source.root.join(format!("docker/apt/{id}-{version}"));
        if path.join("Packages").is_file() && !have("docker", &["--version"]) {
            let _ = apt(Some((&path, &work.0)), &PACKAGES);
        }
        if !ssl() {
            return Err("OpenSSL est requis pour préparer les certificats.");
        }
        if !compose() {
            bundled(&source.root.join("docker/static"), pack, &work.0)?;
        }
    } else {
        apt(None, &["openssl", "ca-certificates", "curl"])?;
        if !compose() {
            let dest = work.0.join("key.asc");
            call(
                Command::new("curl")
                    .args([
                        "--proto",
                        "=https",
                        "--fail",
                        "--silent",
                        "--show-error",
                        &format!("https://download.docker.com/linux/{id}/gpg"),
                        "-o",
                    ])
                    .arg(&dest),
            )?;
            if !read(&dest, false, 128 * 1024)?.starts_with(b"-----BEGIN PGP PUBLIC KEY BLOCK-----") {
                return Err(DOCKER);
            }
            install(&dest, "/etc/apt/keyrings/tempo-docker.asc", "0644")?;
            let list = work.0.join("docker.list");
            atomic(&list, repo(id, code, arch).as_bytes(), true)?;
            install(&list, "/etc/apt/sources.list.d/tempo-docker.list", "0644")?;
            if have("docker", &["--version"]) {
                apt(None, &["docker-compose-plugin"])?;
            } else {
                apt(
                    None,
                    &["docker-ce", "docker-ce-cli", "containerd.io", "docker-buildx-plugin", "docker-compose-plugin"],
                )?;
            }
        }
    }
    if ssl() && compose() { Ok(()) } else { Err(DOCKER) }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn supported_hosts() {
        assert_eq!(
            distribution("ID=ubuntu\nVERSION_ID=\"24.04\"\nVERSION_CODENAME=noble").unwrap(),
            ("ubuntu", "24.04", "noble")
        );
        for bad in [
            "ID=ubuntu\nVERSION_ID=../../x\nVERSION_CODENAME=noble",
            "ID=debian\nVERSION_ID=12\nVERSION_CODENAME=one two",
            "ID=other\nVERSION_ID=12\nVERSION_CODENAME=one",
        ] {
            assert!(distribution(bad).is_err());
        }
    }
    #[test]
    fn restricted_engine_archive() {
        use flate2::{Compression, write::GzEncoder};
        for extra in ["docker/ctr", "docker/mv", "docker/docker", "docker/abc/bin", "usr/bin/ls"] {
            let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
            for file in ["docker/docker", "docker/dockerd", "docker/runc", "docker/containerd", extra] {
                let mut h = tar::Header::new_ustar();
                h.set_size(1);
                h.set_cksum();
                tar.append_data(&mut h, file, &b"!"[..]).unwrap();
            }
            let raw = tar.into_inner().unwrap().finish().unwrap();
            let work = Work(std::env::temp_dir().join(Uuid::new_v4().simple().to_string()));
            directory(&work.0, true).unwrap();
            assert_eq!(engine(raw.as_slice(), &work.0).is_ok(), extra == "docker/ctr");
        }
    }
}

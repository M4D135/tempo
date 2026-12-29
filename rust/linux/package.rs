//! Construction depuis les objets Git, avec horloge du commit, inventaire
//! exhaustif et publication exclusive. Aucune source du répertoire de travail
//! n'est copiée. Le binaire fourni n'est jamais exécuté.
use super::*;
use chrono::{DateTime, Utc};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::{self, Seek, SeekFrom},
    os::unix::fs::DirBuilderExt,
    process::Command,
};

const BAD: &str = "Archive Linux incomplète ou altérée.";
const GIT: &str = "Révision source indisponible.";
const ELF: &str = "Fournissez un exécutable Linux amd64 ou arm64 issu des mêmes sources.";
const LIMIT: u64 = 256 * 1024 * 1024;
type Files = BTreeMap<String, Vec<u8>>;
fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}
fn sums(files: &Files) -> BTreeMap<String, String> {
    files.iter().map(|(k, data)| (k.clone(), digest(data))).collect()
}
fn git(args: &[&str]) -> Result<Vec<u8>> {
    let out = Command::new("git").args(args).output().map_err(|_| GIT)?;
    if !out.status.success() {
        return Err(GIT);
    }
    Ok(out.stdout)
}
fn line(args: &[&str]) -> Result<String> {
    Ok(String::from_utf8(git(args)?).map_err(|_| GIT)?.trim().to_owned())
}
const LINUX_GUIDES: &[&str] = &[
    "docs/deployment/linux/README.md",
    "docs/deployment/linux/INSTALLATION.md",
    "docs/deployment/linux/HORS-LIGNE.md",
    "docs/deployment/linux/Tempo-guide-de-deploiement.pdf",
];

pub(super) fn allowed(key: &str) -> bool {
    release::safe_name(key)
        && (source::included(key)
            || LINUX_GUIDES.contains(&key)
            || matches!(
                key,
                ".dockerignore"
                    | "LICENSE"
                    | "LICENCE"
                    | "NOTICE"
                    | "deploy/linux/Dockerfile"
                    | "deploy/linux/images.lock"
            )
            || key.starts_with("deploy/linux/")
                && [".example", ".in", ".yml", ".service", ".socket", "/Caddyfile", "/Caddyfile.test"]
                    .iter()
                    .any(|e| key.ends_with(e))
                && !key.ends_with(".sh.in"))
}
fn extract(data: impl Read, from_git: bool) -> Result<Files> {
    let mut files = Files::new();
    let mut remaining = LIMIT;
    let mut tar = tar::Archive::new(data.take(LIMIT + 16 * 1024 * 1024));
    for e in tar.entries().map_err(|_| BAD)? {
        let mut item = e.map_err(|_| BAD)?;
        let kind = item.header().entry_type();
        if from_git && (kind.is_dir() || kind.is_pax_global_extensions()) {
            continue;
        }
        let mut key = String::from_utf8(item.path_bytes().into_owned()).map_err(|_| BAD)?;
        if !from_git {
            key = key.strip_prefix("tempo/").ok_or(BAD)?.to_owned();
            let mode = if key == "tempo" { 0o755 } else { 0o644 };
            if item.header().mode().map_err(|_| BAD)? != mode
                || !allowed(&key) && !matches!(key.as_str(), "tempo" | "MANIFEST.json" | "SHA256SUMS.txt")
            {
                return Err(BAD);
            }
        } else if !allowed(&key) {
            continue;
        }
        if !kind.is_file() || files.len() >= 20000 || files.contains_key(&key) {
            return Err(BAD);
        }
        let size = item.size();
        remaining = remaining.checked_sub(size).ok_or(BAD)?;
        let mut bytes = Vec::new();
        item.read_to_end(&mut bytes).map_err(|_| READ)?;
        if bytes.len() as u64 != size {
            return Err(BAD);
        }
        files.insert(key, bytes);
    }
    Ok(files)
}
pub(super) fn architecture(tool: &[u8], stamp: &str) -> Result<&'static str> {
    if tool.len() < 64
        || &tool[..7] != b"\x7fELF\x02\x01\x01"
        || !matches!(&tool[16..18], [2 | 3, 0])
        || !tool.windows(stamp.len()).any(|s| s == stamp.as_bytes())
    {
        return Err(ELF);
    }
    match &tool[18..20] {
        [62, 0] => Ok("amd64"),
        [183, 0] => Ok("arm64"),
        _ => Err(ELF),
    }
}
// Un exécutable autonome du paquet évite de recompiler Rust dans Docker.
// En cas de doute sur la table ELF64, conserver la construction depuis les sources.
fn standalone(tool: &[u8]) -> bool {
    if tool.len() < 64 || tool[54..56] != 56_u16.to_le_bytes() {
        return false;
    }
    let off = u64::from_le_bytes(tool[32..40].try_into().unwrap());
    let count = u16::from_le_bytes([tool[56], tool[57]]);
    let Some(headers) = usize::try_from(off)
        .ok()
        .filter(|&n| n >= 64)
        .and_then(|n| tool.get(n..))
        .and_then(|data| data.get(..usize::from(count) * 56))
    else {
        return false;
    };
    let mut load = false;
    for header in headers.chunks_exact(56) {
        match u32::from_le_bytes(header[..4].try_into().unwrap()) {
            1 => load = true,  // PT_LOAD
            3 => return false, // PT_INTERP
            _ => {}
        }
    }
    load
}
fn sources(revision: &str) -> Result<(String, DateTime<Utc>, Files)> {
    if revision.is_empty() || revision.starts_with('-') || revision.chars().any(char::is_control) {
        return Err(GIT);
    }
    let sha = line(&["rev-parse", "--verify", "--end-of-options", &format!("{revision}^{{commit}}")])?;
    if !release::sha(&sha) {
        return Err(GIT);
    }
    let epoch = line(&["show", "-s", "--format=%ct", &sha])?.parse::<i64>().map_err(|_| GIT)?;
    let timestamp = DateTime::from_timestamp(epoch, 0).filter(|_| epoch >= 0).ok_or(GIT)?;
    let mut args = vec!["archive", "--format=tar", &sha, "--", ".dockerignore", "deploy/linux"];
    args.extend_from_slice(source::INPUTS);
    args.extend_from_slice(LINUX_GUIDES);
    for name in ["LICENSE", "LICENCE", "NOTICE"] {
        if !git(&["ls-tree", "--name-only", &sha, "--", name])?.is_empty() {
            args.push(name);
        }
    }
    let data = git(&args)?;
    Ok((sha, timestamp, extract(data.as_slice(), true)?))
}
fn assemble(mut files: Files, sha: &str, time: DateTime<Utc>, tool: &[u8]) -> Result<(String, Vec<u8>)> {
    if !release::sha(sha) || !files.keys().all(|k| allowed(k)) {
        return Err(BAD);
    }
    for required in [
        "Cargo.toml",
        "Cargo.lock",
        "build.rs",
        "rust/main.rs",
        "rust/lib.rs",
        ".dockerignore",
        "deploy/linux/compose/docker-compose.yml",
    ] {
        if !files.contains_key(required) {
            return Err(BAD);
        }
    }
    let text = |key: &str| std::str::from_utf8(files.get(key).ok_or(BAD)?).map_err(|_| BAD);
    let images = release::images(text("deploy/linux/images.lock")?, true)?;
    release::dockerfile(text("deploy/linux/Dockerfile")?, &images)?;
    let stamp = source::stamp(&sums(&files));
    let arch = architecture(tool, &stamp)?;
    let recipe = "deploy/linux/Dockerfile";
    let compiled = "COPY --from=engine --chown=root:root --chmod=0555 /src/target/release/tempo /app/tempo";
    let packaged = "COPY --chown=root:root --chmod=0555 tempo /app/tempo";
    let mut downloads = vec!["registry-1.docker.io", "deb.debian.org", "download.docker.com"];
    if standalone(tool)
        && text(".dockerignore")?.lines().any(|line| line == "!tempo")
        && text(recipe)?.lines().any(|line| line == compiled || line == packaged)
    {
        let dockerfile = text(recipe)?.replace(compiled, packaged);
        files.insert(recipe.into(), dockerfile.into_bytes());
    } else {
        downloads.splice(1..1, ["index.crates.io", "static.crates.io"]);
    }
    let version = format!("linux-{}-{}", time.format("%Y%m%dT%H%M%SZ"), &sha[..7]);
    let manifest = json!({"schemaVersion":1,"version":version,"sourceSha":sha,"sourceCommit":sha,
       "builtAt":time.to_rfc3339_opts(chrono::SecondsFormat::Secs,true),"pack":"deploy/linux","installEntry":"tempo",
       "images":images,"architecture":arch,"sourceStamp":stamp,"downloads":downloads});
    let mut json = serde_json::to_vec_pretty(&manifest).map_err(|_| BAD)?;
    json.push(b'\n');
    files.insert("MANIFEST.json".into(), json);
    files.insert("tempo".into(), tool.to_vec());
    let index = sums(&files).into_iter().map(|(name, sum)| format!("{sum}  ./{name}\n")).collect::<String>();
    files.insert("SHA256SUMS.txt".into(), index.into_bytes());
    let mut packed = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::best()));
    for (name, data) in files {
        let mut h = tar::Header::new_gnu();
        h.set_mode(if name == "tempo" { 0o755 } else { 0o644 });
        h.set_mtime(time.timestamp() as u64);
        h.set_size(data.len() as u64);
        h.set_uid(0);
        h.set_gid(0);
        h.set_cksum();
        packed.append_data(&mut h, format!("tempo/{name}"), data.as_slice()).map_err(|_| WRITE)?;
    }
    Ok((version, packed.into_inner().and_then(|gz| gz.finish()).map_err(|_| WRITE)?))
}
fn publish(path: &Path, data: &[u8], mode: u32) -> Result<()> {
    let dir = parent(path);
    let tmp = dir.join(format!(".tempo-{}", Uuid::new_v4().simple()));
    let mut file = OpenOptions::new().create_new(true).write(true).mode(mode).open(&tmp).map_err(|_| WRITE)?;
    let mut write = || {
        file.write_all(data).and_then(|_| file.sync_all()).map_err(|_| WRITE)?;
        if let Err(e) = fs::hard_link(&tmp, path)
            && (e.kind() != io::ErrorKind::AlreadyExists
                || read(path, false, LIMIT)? != data
                || path.symlink_metadata().map_err(|_| READ)?.mode() & 0o111 != mode & 0o111)
        {
            return Err(WRITE);
        }
        File::open(dir).and_then(|d| d.sync_all()).map_err(|_| WRITE)
    };
    let result = write();
    let _ = fs::remove_file(tmp);
    result
}
fn output(out: &Path, name: &str, data: &[u8], mode: u32) -> Result<String> {
    fs::create_dir_all(out).map_err(|_| WRITE)?;
    let target = out.join(name);
    let sum = digest(data);
    let side = format!("{sum}  {name}\n");
    let checksum = out.join(format!("{name}.sha256"));
    if checksum.try_exists().map_err(|_| READ)? && read(&checksum, false, 1024)? != side.as_bytes() {
        return Err(WRITE);
    }
    publish(&target, data, mode)?;
    publish(&checksum, side.as_bytes(), 0o644)?;
    Ok(format!("{}\n", json!({"path":target,"sha256":sum})))
}
fn build(revision: &str, tool: &Path, out: &Path) -> Result<String> {
    let (sha, time, files) = sources(revision)?;
    let (version, data) = assemble(files, &sha, time, &read(tool, false, LIMIT)?)?;
    output(out, &format!("tempo-{version}.tar.gz"), &data, 0o644)
}
pub(super) fn run(args: &[String]) -> Result<String> {
    match args {
        [op, file, tool, out] if matches!(op.as_str(), "installer" | "installer-sh") => {
            installer(Path::new(file), Path::new(tool), Path::new(out), op == "installer-sh")
        }
        [op, file] if op == "verify" => Ok(format!("{}\n", validated(&load(Path::new(file))?)?.1)),
        [op, file, dir] if op == "extract" => Ok(format!("{}\n", unpack(&load(Path::new(file))?, Path::new(dir))?)),
        [op, file, rest @ ..] if op == "inspect-installer" => {
            if !matches!(rest,[flag] if flag=="--verify") && !matches!(rest,[flag,_] if flag=="--extract") {
                return Err(INVALID);
            }
            if !start(Path::new(file), rest)? {
                return Err(BAD);
            }
            Ok(String::new())
        }
        [op, rev, tool, out] if op == "build" => build(rev, Path::new(tool), Path::new(out)),
        _ => Err(INVALID),
    }
}

fn validated(data: &[u8]) -> Result<(Files, Value)> {
    let files = extract(GzDecoder::new(data), false)?;
    let v: Value = serde_json::from_slice(files.get("MANIFEST.json").ok_or(BAD)?).map_err(|_| BAD)?;
    let sha = v["sourceSha"].as_str().ok_or(BAD)?;
    let time = v["builtAt"].as_str().ok_or(BAD)?.parse::<DateTime<Utc>>().map_err(|_| BAD)?;
    let mut source = files.clone();
    source.remove("MANIFEST.json");
    source.remove("SHA256SUMS.txt");
    let tool = source.remove("tempo").ok_or(BAD)?;
    if assemble(source, sha, time, &tool)?.1 != data {
        return Err(BAD);
    }
    Ok((files, v))
}
pub(super) fn load(path: &Path) -> Result<Vec<u8>> {
    let name = path.file_name().and_then(|s| s.to_str()).filter(|s| safe(s)).ok_or(BAD)?;
    let data = read(path, false, LIMIT)?;
    let check = read(&path.with_file_name(format!("{name}.sha256")), false, 1024)?;
    if check != format!("{}  {name}\n", digest(&data)).as_bytes() {
        return Err(BAD);
    }
    Ok(data)
}
pub(super) fn unpack(data: &[u8], dir: &Path) -> Result<Value> {
    let (files, v) = validated(data)?;
    fs::DirBuilder::new().mode(0o700).create(dir).map_err(|_| WRITE)?;
    let copy = || {
        for (key, bytes) in files {
            let path = dir.join(&key);
            fs::create_dir_all(parent(&path)).map_err(|_| WRITE)?;
            let mode = if key == "tempo" { 0o755 } else { 0o644 };
            let mut out = OpenOptions::new().create_new(true).write(true).mode(mode).open(&path).map_err(|_| WRITE)?;
            out.write_all(&bytes).map_err(|_| WRITE)?;
        }
        release::verify(dir)?;
        Ok(v)
    };
    let result = copy();
    if result.is_err() {
        let _ = fs::remove_dir_all(dir);
    }
    result
}
// L'exécutable ELF ignore les données ajoutées après ses segments. L'outil
// compare aussi le préfixe à l'exécutable inventorié dans l'archive.
const MAGIC: &[u8; 16] = b"TEMPO-INSTALL-01";
fn launcher(tool: &[u8], data: &[u8]) -> Vec<u8> {
    [tool, data, &Sha256::digest(data)[..], &(data.len() as u64).to_le_bytes(), MAGIC].concat()
}
fn embedded(path: &Path) -> Result<Option<Vec<u8>>> {
    let mut f = regular(path).map_err(|_| READ)?;
    let size = f.metadata().map_err(|_| READ)?.len();
    if size < 56 {
        return Ok(None);
    }
    f.seek(SeekFrom::End(-56)).map_err(|_| READ)?;
    let mut footer = [0; 56];
    f.read_exact(&mut footer).map_err(|_| READ)?;
    if &footer[40..] != MAGIC {
        return Ok(None);
    }
    let n = u64::from_le_bytes(footer[32..40].try_into().map_err(|_| BAD)?);
    let prefix = (size - 56).checked_sub(n).filter(|i| *i > 0 && *i < LIMIT && n < LIMIT).ok_or(BAD)?;
    f.rewind().map_err(|_| READ)?;
    let mut tool = vec![0; prefix as usize];
    let mut data = vec![0; n as usize];
    f.read_exact(&mut tool).and_then(|_| f.read_exact(&mut data)).map_err(|_| READ)?;
    if Sha256::digest(&data)[..] != footer[..32] {
        return Err(BAD);
    }
    let (files, _) = validated(&data)?;
    if files.get("tempo") != Some(&tool) {
        return Err(BAD);
    }
    Ok(Some(data))
}
// La partie POSIX ne gère que le transport. Le binaire vérifie à nouveau
// son paquet avant de traiter la ligne de commande et conserve le terminal.
fn shell_launcher(binary: &[u8], arch: &str) -> Result<Vec<u8>> {
    let machine = match arch {
        "amd64" => "x86_64",
        "arm64" => "aarch64",
        _ => return Err(ELF),
    };
    let sum = digest(binary);
    let header = format!(
        r#"#!/bin/sh
set -eu
umask 077
PATH=/usr/bin:/bin
export PATH
[ "$(uname -s)-$(uname -m)" = "Linux-{machine}" ] || {{
  echo 'Ce lanceur nécessite Linux {machine}.' >&2
  exit 2
}}
dir=$(mktemp -d /tmp/tempo.XXXXXXXXXX)
trap 'rm -f "$dir/tempo"; rmdir "$dir"' EXIT
trap 'exit 1' HUP INT TERM
tail -n +@START@ -- "$0" > "$dir/tempo"
printf '%s  %s\n' '{sum}' "$dir/tempo" | sha256sum --check --status - || {{
  echo 'Lanceur TEMPO incomplet ou modifié.' >&2
  exit 1
}}
chmod 700 "$dir/tempo"
"$dir/tempo" "$@"
exit 0
"#
    );
    let mut out = header.replace("@START@", &(header.lines().count() + 1).to_string()).into_bytes();
    out.extend_from_slice(binary);
    Ok(out)
}

pub(crate) fn service_source(path: &Path) -> Result<(Value, Vec<u8>)> {
    let (mut files, m) = validated(&load(path)?)?;
    if m["architecture"] != "amd64" {
        return Err(ELF);
    }
    Ok((m, files.remove("tempo").ok_or(BAD)?))
}
fn installer(path: &Path, tool: &Path, out: &Path, shell: bool) -> Result<String> {
    let data = load(path)?;
    let (_, v) = validated(&data)?;
    let (sha, time, files) = sources(v["sourceSha"].as_str().ok_or(BAD)?)?;
    let tool = read(tool, false, LIMIT)?;
    let (version, rebuilt) = assemble(files, &sha, time, &tool)?;
    if data != rebuilt {
        return Err(BAD);
    }
    let exe = launcher(&tool, &data);
    if shell {
        let arch = v["architecture"].as_str().ok_or(ELF)?;
        output(out, &format!("tempo-installer-{version}-{arch}.sh"), &shell_launcher(&exe, arch)?, 0o755)
    } else {
        output(out, &format!("tempo-installer-{version}"), &exe, 0o755)
    }
}
pub(super) fn start(path: &Path, args: &[String]) -> Result<bool> {
    let Some(data) = embedded(path)? else { return Ok(false) };
    match args {
        [op] if matches!(op.as_str(), "--verify" | "--verify-bundle" | "--bundle-info") => {
            println!("{}", validated(&data)?.1)
        }
        [op, out] if matches!(op.as_str(), "--extract" | "--extract-to") => {
            println!("{}", unpack(&data, Path::new(out))?)
        }
        _ => {
            let dir = std::env::temp_dir().join(format!("tempo-install-{}", Uuid::new_v4().simple()));
            unpack(&data, &dir)?;
            let result = instance::launcher::launch(&dir, None, args);
            fs::remove_dir_all(&dir).map_err(|_| WRITE)?;
            print!("{}", result?);
        }
    }
    Ok(true)
}
#[cfg(test)]
pub(super) mod tests;

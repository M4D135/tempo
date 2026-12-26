//! La copie externe est désactivée par défaut. Le transfert commence après
//! la fermeture réussie du flux age et n'envoie que le fichier chiffré.
use super::*;
use crate::artifacts::{checked, file_digest, regular};
use backup::{ERROR, Temp};
use std::io::{Read, Write};
struct Remote {
    host: String,
    dir: String,
    recipient: String,
}
fn path(s: &str) -> bool {
    s.starts_with('/')
        && s.split('/').skip(1).all(|p| {
            !matches!(p, "" | "." | "..") && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        })
}
impl Remote {
    fn parse(get: impl Fn(&str) -> String) -> Result<Option<Self>> {
        match get("TEMPO_OFFSITE_ENABLED").as_str() {
            "" | "0" => return Ok(None),
            "1" => (),
            _ => return Err(INVALID),
        }
        let host = get("TEMPO_OFFSITE_HOST");
        let dir = get("TEMPO_OFFSITE_DIR");
        let recipient = get("TEMPO_OFFSITE_RECIPIENT");
        if !path(&dir)
            || host.matches('@').count() > 1
            || !host.split('@').all(|v| {
                v.bytes().next().is_some_and(|c| c.is_ascii_alphanumeric())
                    && v.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            })
            || recipient.strip_prefix("age1").is_none_or(|s| {
                !(50..=100).contains(&s.len()) || !s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            })
        {
            return Err(INVALID);
        }
        Ok(Some(Self { host, dir, recipient }))
    }
    fn ssh(&self, args: &[&str]) -> Command {
        let mut c = Command::new("ssh");
        c.args([
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ServerAliveInterval=30",
            "-o",
            "ServerAliveCountMax=3",
            "--",
            &self.host,
        ])
        .args(args);
        c
    }
    fn invoke(&self, args: &[&str]) -> Result<String> {
        output(&mut self.ssh(args))
    }
    fn stage(&self, input: &Path) -> Result<String> {
        let file = self.invoke(&["mktemp", "--", &format!("{}/.tempo-offsite.XXXXXXXX", self.dir)])?;
        if !file
            .strip_prefix(&format!("{}/.tempo-offsite.", self.dir))
            .is_some_and(|s| s.len() == 8 && s.bytes().all(|c| c.is_ascii_alphanumeric()))
        {
            return Err(ERROR);
        }
        let result = || {
            let mut ssh = self.ssh(&["dd", "status=none", &format!("of={file}")]);
            if !ssh
                .stdin(regular(input).map_err(|_| FILE)?)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map_err(|_| ERROR)?
                .success()
            {
                return Err(ERROR);
            }
            self.verify(&file, &file_digest(input).map_err(|_| FILE)?)
        };
        if let Err(e) = result() {
            let _ = self.invoke(&["rm", "-f", "--", &file]);
            return Err(e);
        }
        Ok(file)
    }
    fn verify(&self, file: &str, sha: &str) -> Result<()> {
        if self.invoke(&["sha256sum", "--", file])? == format!("{sha}  {file}") { Ok(()) } else { Err(ERROR) }
    }
    fn send(&self, cipher: &Path, side: &Path, name: &str, sum: &str) -> Result<()> {
        self.invoke(&["mkdir", "-p", "-m", "700", "--", &self.dir])?;
        self.invoke(&["test", "-d", &self.dir])?;
        self.invoke(&["test", "!", "-L", &self.dir])?;
        let remote = format!("{}/{name}", self.dir);
        let data = self.stage(cipher)?;
        let result = (|| {
            let receipt = self.stage(side)?;
            let result = (|| {
                self.invoke(&["ln", "-T", "--", &data, &remote])?;
                if let Err(e) = self.invoke(&["ln", "-T", "--", &receipt, &format!("{remote}.sha256")]) {
                    let _ = self.invoke(&["rm", "-f", "--", &remote]);
                    return Err(e);
                }
                self.verify(&remote, sum)?;
                self.verify(&format!("{remote}.sha256"), &file_digest(side).map_err(|_| FILE)?)
            })();
            let _ = self.invoke(&["rm", "-f", "--", &receipt]);
            result
        })();
        let _ = self.invoke(&["rm", "-f", "--", &data]);
        result
    }
}
fn pack(out: impl Write, root: &Path, stamp: &str) -> Result<()> {
    let mut tar = tar::Builder::new(out);
    let mut sums = String::new();
    let mut add = |name: &str, n: u64, input: &mut dyn Read| {
        let mut h = tar::Header::new_gnu();
        h.set_mode(0o600);
        h.set_size(n);
        h.set_cksum();
        tar.append_data(&mut h, name, input).map_err(|_| ERROR)
    };
    for name in [format!("tempo_prod-{stamp}.dump"), format!("uploads-prod-{stamp}.tar.gz")] {
        let file = root.join(&name);
        let mut input = checked(&file).map_err(|_| FILE)?;
        sums += &format!("{}  {name}\n", file_digest(&file).map_err(|_| FILE)?);
        add(&name, input.metadata().map_err(|_| FILE)?.len(), &mut input)?;
    }
    add("SHA256SUMS", sums.len() as u64, &mut sums.as_bytes())?;
    tar.finish().map_err(|_| ERROR)
}
pub(super) fn run(site: &Site) -> Result<()> {
    let Some(target) = Remote::parse(|k| std::env::var(k).unwrap_or_default())? else {
        println!("Sauvegarde externe désactivée.");
        return Ok(());
    };
    let root = site.shared.join("backups");
    dir(&root)?;
    let _lease = lock(&site.shared, "backup-offsite.lock", false)?;
    let stage = Temp::new(&site.shared)?;
    let cipher = stage.0.join("encrypted.age");
    let stamp = {
        let _backup = lock(&site.shared, "backup.lock", false)?;
        let stamp = crate::artifacts::latest_snapshot(&root, std::time::SystemTime::now()).map_err(|_| ERROR)?;
        if !backup::date(&stamp) {
            return Err(ERROR);
        }
        let mut child = Command::new("age")
            .args(["--encrypt", "--recipient", &target.recipient, "--output"])
            .arg(&cipher)
            .stdin(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| ERROR)?;
        let result = pack(child.stdin.take().ok_or(ERROR)?, &root, &stamp);
        if !child.wait().map_err(|_| ERROR)?.success() {
            return Err(ERROR);
        }
        result?;
        stamp
    };
    if cipher.metadata().map_err(|_| FILE)?.len() == 0 {
        return Err(ERROR);
    }
    let sum = file_digest(&cipher).map_err(|_| FILE)?;
    let name = format!("tempo-prod-{stamp}-{}.tar.age", &sum[..16]);
    let side = stage.0.join("check");
    atomic(&side, format!("{sum}  {name}\n").as_bytes(), true)?;
    target.send(&cipher, &side, &name, &sum)?;
    crate::linux::save(
        &site.shared.join("backup-offsite-last-success.json"),
        &serde_json::json!({"completedAt":crate::linux::timestamp(),"snapshot":stamp,"host":target.host,"directory":target.dir,"filename":name,"sha256":sum}),
        false,
    )
}
#[test]
fn no_destination_by_default() {
    assert!(Remote::parse(|_| String::new()).unwrap().is_none());
    for candidate in ["/", "relative", "/a/..", "/a/./b", "/a//b", "/a/;", "/a $x"] {
        assert!(!path(candidate));
    }
    let make = |host: &str| {
        Remote::parse(|k| match k {
            "TEMPO_OFFSITE_ENABLED" => "1".into(),
            "TEMPO_OFFSITE_RECIPIENT" => format!("age1{}", "x".repeat(55)),
            "TEMPO_OFFSITE_DIR" => "/srv/tempo".into(),
            _ => host.into(),
        })
    };
    assert!(make("store@archive.invalid").is_ok());
    for host in ["-V", "a@-x", "a@b@c", "alias;", "host:22"] {
        assert!(make(host).is_err());
    }
}

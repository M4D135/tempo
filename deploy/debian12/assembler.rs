//! Assemble un DVD hors ligne sans monter l'image ni écrire sur un périphérique.
//! Les trois empreintes sont épinglées à la recette AMD64 du 29 décembre.
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::Command,
};

const DEBIAN: &str = "23257fab924026eea247fe5318ca904c0ac51c19d3f3d5123b6ca31d0ac65eaf5f9a87b206873a16d04239dc1a78a3608acaccc529ab4a0f55e856379ba161e7";
const INSTALL: &str = "6de5a7aa4f9cd1b49017e2e6c049d0ab674b58f87757daec86177a3cebd80d42";
const SERVICES: &str = "4b1896344760ae6cb36c13e5ef42654902c53f0184618e2e067023b92ca570e0";
const KIT: &str = "Tempo-services-amd64.tar.gz";
fn digest(path: &Path, kind: &str) -> io::Result<String> {
    let data = Command::new("openssl").args(["dgst", kind, "-binary"]).stdin(fs::File::open(path)?).output()?;
    let n = match kind {
        "-sha512" => 64,
        "-sha256" => 32,
        "-md5" => 16,
        _ => return Err(io::Error::other("Algorithme inconnu")),
    };
    if !data.status.success() || data.stdout.len() != n {
        return Err(io::Error::other("Échec du calcul d’empreinte"));
    }
    Ok(data.stdout.iter().map(|b| format!("{b:02x}")).collect())
}
fn check(path: &Path, expected: &str) -> io::Result<()> {
    if !path.is_file() || digest(path, if expected.len() == 128 { "-sha512" } else { "-sha256" })? != expected {
        return Err(io::Error::other(format!("Source non validée : {}", path.display())));
    }
    Ok(())
}
fn run(cmd: &mut Command) -> io::Result<()> {
    if !cmd.status()?.success() {
        return Err(io::Error::other("Échec de xorriso"));
    }
    Ok(())
}
fn write(path: &Path, body: &str) -> io::Result<()> {
    fs::File::create_new(path)?.write_all(body.as_bytes())
}
fn main() -> io::Result<()> {
    let args = env::args_os().skip(1).map(PathBuf::from).collect::<Vec<_>>();
    let [dvd, launcher, services, out] = args.as_slice() else {
        return Err(io::Error::other(
            "Depuis deploy/debian12 : assembler DEBIAN.iso LANCEUR_HORS_LIGNE KIT_SERVICES DOSSIER_NEUF",
        ));
    };
    for (p, h) in [(dvd, DEBIAN), (launcher, INSTALL), (services, SERVICES)] {
        check(p, h)?
    }
    fs::create_dir(out)?;
    let image = out.join("TEMPO-Debian12-amd64.iso");
    let mut src = BTreeMap::new();
    for name in ["demarrage", "disque", "fin", "motd", "preseed.cfg", "tempo-demarrage.service"] {
        src.insert(name.to_string(), Path::new("files").join(name));
    }
    for (n, f, h) in [("installation", launcher, INSTALL), (KIT, services, SERVICES)] {
        let sum = out.join(format!("{n}.sha256"));
        write(&sum, &format!("{h}  {n}\n"))?;
        src.insert(n.to_string(), f.to_owned());
        src.insert(format!("{n}.sha256"), sum);
    }
    let mut sums = String::new();
    for (n, f) in &src {
        sums += &format!("{}  {n}\n", digest(f, "-sha256")?)
    }
    let manifest = out.join("SHA256SUMS");
    write(&manifest, &sums)?;
    src.insert("SHA256SUMS".to_string(), manifest);
    let mut map = src.into_iter().map(|(n, f)| (format!("/tempo/{n}"), f)).collect::<BTreeMap<_, _>>();
    for (name, source) in [
        ("/isolinux/choix.txt", "choix.txt"),
        ("/isolinux/isolinux.cfg", "isolinux.cfg"),
        ("/boot/grub/grub.cfg", "grub.cfg"),
    ] {
        map.insert(name.into(), source.into());
    }
    let original = out.join("debian-md5sum.txt");
    run(Command::new("xorriso")
        .args(["-osirrox", "on", "-indev"])
        .arg(dvd)
        .args(["-extract", "/md5sum.txt"])
        .arg(&original))?;
    // Le contrôleur de support de Debian attend aussi sa liste historique.
    let mut legacy = String::new();
    for line in fs::read_to_string(original)?.lines() {
        if line.split_once("  .").is_some_and(|(_, path)| map.contains_key(path)) {
            continue;
        }
        legacy.push_str(line);
        legacy.push('\n');
    }
    for (n, f) in &map {
        legacy += &format!("{}  .{n}\n", digest(f, "-md5")?)
    }
    let md = out.join("md5sum.txt");
    write(&md, &legacy)?;
    map.insert("/md5sum.txt".into(), md);
    let mut cmd = Command::new("xorriso");
    cmd.arg("-indev").arg(dvd).arg("-outdev").arg(&image).args(["-volid", "TEMPO_DEBIAN_12", "-overwrite", "on"]);
    for (n, f) in map {
        cmd.arg("-map").arg(f).arg(n);
    }
    run(cmd.args(["-boot_image", "any", "replay", "-commit", "-end"]))?;
    write(&image.with_extension("iso.sha256"), &format!("{}  TEMPO-Debian12-amd64.iso\n", digest(&image, "-sha256")?))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sorties_existantes_preservees() {
        let path = env::temp_dir().join(format!("test-tempo-iso-{}", std::process::id()));
        write(&path, "abc").unwrap();
        assert_eq!(write(&path, "autre").unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        assert!(check(&path, INSTALL).is_err());
        assert_eq!(
            digest(&path, "-sha256").unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        fs::remove_file(path).unwrap();
    }
    #[test]
    fn aucun_choix_destructif_par_defaut() {
        let bios = include_str!("isolinux.cfg");
        let uefi = include_str!("grub.cfg");
        assert!(bios.contains("default quitter\n") && bios.contains("timeout 0\n"));
        assert!(uefi.contains("set timeout=-1\nset default=0\n"));
        assert!(uefi.split("menuentry").nth(1).unwrap().contains("exit"));
        for menu in [bios, uefi] {
            for mode in ["services", "dedie"] {
                assert_eq!(menu.matches(&format!("tempo.mode={mode} ")).count(), 2);
            }
            assert_eq!(menu.matches("netcfg/enable=false").count(), 4);
        }
    }
    #[test]
    fn garde_fou_et_acces_local() {
        let preseed = include_str!("files/preseed.cfg");
        assert!(preseed.contains("partman/early_command string /bin/sh /cdrom/tempo/disque"));
        assert!(preseed.contains("preseed/late_command string /bin/sh /cdrom/tempo/fin"));
        assert!(preseed.contains("apt-setup/use_mirror boolean false"));
        assert!(!preseed.contains("password"));
        assert!(!preseed.contains("openssh-server"));
        assert!(include_str!("files/fin").contains("test -s /tmp/tempo-disque"));
    }
}

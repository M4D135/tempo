use super::*;
use provision::UNITS;
use restore::system;
use std::os::unix::fs::symlink;
const TIMER: &str = "caddy-shared-apply.timer";
const CADDY: &str = "caddy-shared-apply.service";
const VIGIE: &str = "vigie-caddy-apply.timer";
const UNDO: &str = "Restauration incomplète. Vérifiez la version active, les services et Caddy.";
enum Before {
    Missing,
    Link(PathBuf),
    Data(Vec<u8>, u32),
}
fn link(path: &Path, target: &Path) -> Result<()> {
    let base = path.parent().ok_or(FILE)?;
    let tmp = base.join(format!(".next-{}", Uuid::new_v4().simple()));
    symlink(target, &tmp).map_err(|_| FILE)?;
    if fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(tmp);
        return Err(FILE);
    }
    File::open(base).and_then(|f| f.sync_all()).map_err(|_| FILE)
}
fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(FILE),
    }
}
#[derive(Default)]
struct Edits(Vec<(PathBuf, Before)>);
impl Edits {
    fn preserve(&mut self, path: &Path) -> Result<()> {
        dir(path.parent().ok_or(FILE)?)?;
        let before = if path.is_symlink() {
            Before::Link(fs::read_link(path).map_err(|_| FILE)?)
        } else if path.try_exists().map_err(|_| FILE)? {
            let m = path.metadata().map_err(|_| FILE)?;
            if !m.is_file() || m.nlink() != 1 {
                return Err(FILE);
            }
            Before::Data(read(path, false, 1024 * 1024)?, m.mode() & 0o777)
        } else {
            Before::Missing
        };
        self.0.push((path.to_owned(), before));
        Ok(())
    }
    fn copy(&mut self, source: &Path, dest: &Path) -> Result<()> {
        let bytes = read(source, false, 1024 * 1024)?;
        self.preserve(dest)?;
        atomic(dest, &bytes, false)
    }
    fn restore(&mut self) -> Result<()> {
        let mut status = Ok(());
        for (path, before) in self.0.drain(..).rev() {
            let result = match before {
                Before::Missing => remove(&path),
                Before::Link(target) => link(&path, &target),
                Before::Data(bytes, mode) => atomic(&path, &bytes, false)
                    .and_then(|_| fs::set_permissions(&path, fs::Permissions::from_mode(mode)).map_err(|_| FILE)),
            };
            if result.is_err() {
                status = Err(UNDO)
            }
        }
        status
    }
}
fn enabled(unit: &str) -> bool {
    system(&["is-enabled", "--quiet", unit]).is_ok()
}
fn running(unit: &str) -> bool {
    system(&["is-active", "--quiet", unit]).is_ok()
}
struct Unit {
    name: &'static str,
    enabled: bool,
    active: bool,
}
impl Unit {
    fn capture(name: &'static str) -> Self {
        Self { name, enabled: enabled(name), active: running(name) }
    }
    fn restore(&self) -> Result<()> {
        if self.enabled != enabled(self.name) {
            system(&[if self.enabled { "enable" } else { "disable" }, self.name])?;
        }
        if self.active {
            system(&["restart", self.name])?;
        } else if running(self.name) {
            system(&["stop", self.name])?;
        }
        Ok(())
    }
}
#[derive(Default)]
struct Change {
    files: Edits,
    units: Vec<Unit>,
    proxy: bool,
}
impl Change {
    fn apply(&mut self, site: &Site, next: &Path) -> Result<()> {
        let current = site.root.join("current");
        let deploy = next.join("deploy/vps");
        let units = Path::new(UNITS);
        self.files.preserve(&current)?;
        link(&current, next)?;
        for env in backup::STAGES {
            let unit = restore::service(env)?.0;
            self.files.copy(&deploy.join(unit), &units.join(unit))?;
        }
        system(&["daemon-reload"])?;
        for env in backup::STAGES {
            let unit = restore::service(env)?.0;
            self.units.push(Unit::capture(unit));
            system(&["enable", unit])?;
            system(&["restart", unit])?;
            restore::health(env)?;
        }
        let base = Path::new(caddy::DIR);
        let vhosts = base.join("vhosts.d");
        self.units.push(Unit::capture(TIMER));
        if running(TIMER) {
            system(&["stop", TIMER])?;
        }
        if enabled(VIGIE) || running(VIGIE) {
            self.units.push(Unit::capture(VIGIE));
            system(&["disable", "--now", VIGIE])?;
        }
        {
            let _lease = lock(base, "apply.lock", false)?;
            for name in [CADDY, TIMER] {
                self.files.copy(&deploy.join(name), &units.join(name))?;
            }
            self.files.copy(&deploy.join(caddy::NAME), &vhosts.join(caddy::NAME))?;
            let old = vhosts.join("staging.estrasse.fr.Caddyfile");
            self.files.preserve(&old)?;
            remove(&old)?;
            let other = "s.estrasse.fr.Caddyfile";
            let dest = vhosts.join(other);
            let source = Path::new("/home/ddd/apps/vigie-sante/current/deploy/vps").join(other);
            if !dest.is_symlink() && !dest.try_exists().map_err(|_| FILE)? && source.is_file() {
                self.files.preserve(&dest)?;
                symlink(source, dest).map_err(|_| FILE)?;
            }
        }
        system(&["daemon-reload"])?;
        self.proxy = true;
        system(&["start", CADDY])?;
        system(&["enable", "--now", TIMER])
    }
    fn undo(&mut self) -> Result<()> {
        let mut errors = false;
        if self.proxy && running(TIMER) {
            errors |= system(&["stop", TIMER]).is_err();
        }
        for unit in self.units.iter().rev() {
            if !unit.enabled && enabled(unit.name) {
                errors |= system(&["disable", unit.name]).is_err();
            }
            if !unit.active && running(unit.name) {
                errors |= system(&["stop", unit.name]).is_err();
            }
        }
        errors |= self.files.restore().is_err();
        errors |= system(&["daemon-reload"]).is_err();
        for unit in self.units.iter().rev() {
            errors |= unit.restore().is_err();
        }
        if self.proxy && Path::new(UNITS).join(CADDY).is_file() {
            errors |= system(&["start", CADDY]).is_err();
        }
        if errors {
            return Err(UNDO);
        }
        Ok(())
    }
}
pub(super) async fn activate(site: &Site, next: &Path) -> Result<Option<PathBuf>> {
    let current = site.root.join("current");
    let previous = if current.is_symlink() {
        Some(site.active()?)
    } else if current.try_exists().map_err(|_| FILE)? {
        return Err(FILE);
    } else {
        None
    };
    let mut change = Change::default();
    let result = async {
        change.apply(site, next)?;
        publish::public_health().await
    }
    .await;
    if let Err(e) = result {
        change.undo()?;
        return Err(e);
    }
    Ok(previous)
}
fn task(name: &str) -> bool {
    name.starts_with("tempo-")
        && (name.ends_with(".service") || name.ends_with(".timer"))
        && !matches!(name, "tempo-postgres.service" | "tempo-dev.service" | "tempo-staging.service")
}
pub(super) fn tasks(next: &Path) -> Result<()> {
    let mut edits = Edits::default();
    let result = (|| {
        for entry in fs::read_dir(next.join("deploy/vps")).map_err(|_| FILE)? {
            let f = entry.map_err(|_| FILE)?;
            let name = f.file_name();
            if task(name.to_str().ok_or(FILE)?) {
                edits.copy(&f.path(), &Path::new(UNITS).join(name))?;
            }
        }
        system(&["daemon-reload"])?;
        for unit in ["tempo-backup.timer", "tempo-offboarding-sweep.timer"] {
            if running(unit) {
                system(&["restart", unit])?;
            }
        }
        Ok(())
    })();
    if result.is_err() {
        edits.restore()?;
        system(&["daemon-reload"])?;
    }
    result
}
#[test]
fn rollback_preserves_links_contents_and_absence() {
    let dir = Temp::new(&std::env::temp_dir().canonicalize().unwrap()).unwrap();
    let root = &dir.0;
    let active = root.join("current");
    let path = root.join("unit");
    let absent = root.join("new");
    let next = root.join("candidate");
    fs::write(&path, "old").unwrap();
    fs::write(&next, "new").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
    symlink("old-release", &active).unwrap();
    let mut edits = Edits::default();
    edits.preserve(&active).unwrap();
    link(&active, Path::new("candidate")).unwrap();
    edits.copy(&next, &path).unwrap();
    edits.copy(&next, &absent).unwrap();
    assert!(edits.copy(&root.join("missing"), &path).is_err());
    edits.restore().unwrap();
    assert_eq!(fs::read_link(active).unwrap(), Path::new("old-release"));
    assert_eq!(fs::read(&path).unwrap(), b"old");
    assert_eq!(path.metadata().unwrap().mode() & 0o777, 0o640);
    assert!(!absent.exists());
}
#[test]
fn no_app_or_postgres_in_timer_install() {
    for unit in ["tempo.service", "tempo-dev.service", "tempo-postgres.service", "tempo-staging.service", TIMER, CADDY]
    {
        assert!(!task(unit));
    }
    assert!(task("tempo-alert@.service"));
    assert!(task("tempo-offboarding-sweep.timer"));
}

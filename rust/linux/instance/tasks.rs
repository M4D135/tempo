use super::*;
use crate::jobs::{JobName, JobSchedule, job_name_str, job_schedules, parse_job_name};
use docker::call;
use std::collections::BTreeSet;
use std::io::IsTerminal;
use std::process::Command;
const SYSTEM: &str = "Unité systemd absente ou non confirmée.";
type Names = BTreeSet<JobName>;
fn schedule() -> BTreeMap<JobName, JobSchedule> {
    job_schedules()
        .into_iter()
        .filter(|(k, def)| def.script.is_some() || matches!(k, JobName::Backup | JobName::RestoreTest))
        .collect()
}
fn job(name: &str) -> Result<JobName> {
    parse_job_name(name).filter(|k| schedule().contains_key(k)).ok_or(INVALID)
}
fn selected(path: &Path) -> Result<Names> {
    if !path.try_exists().map_err(|_| READ)? {
        return Ok(Names::new());
    }
    let bytes = read(path, true, 8192)?;
    std::str::from_utf8(&bytes).map_err(|_| READ)?.lines().map(job).collect()
}
pub(super) fn unit_arg(path: &Path) -> Result<String> {
    let s = path.to_str().ok_or(DIR)?;
    if s.chars().any(|c| c.is_control()) || !path.is_absolute() {
        return Err(DIR);
    }
    Ok(format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%").replace('$', "$$")))
}
fn units(i: &Instance, k: JobName, def: &JobSchedule) -> Result<(String, String)> {
    use JobName::*;
    let name = job_name_str(k);
    let id = i.field("instanceId");
    let path = unit_arg(&i.root)?;
    let bin = unit_arg(&i.root.join("current-package/tempo"))?;
    let jitter = match k {
        Backup | OffboardingSweep => 600,
        RestoreTest => 900,
        AttendanceReminders | ShiftSwapExpiry => 30,
        Recharge | Reminders => 300,
        EmailOutbox => 15,
        _ => 0,
    };
    let service = format!(
        "[Unit]\nDescription=Tempo - {name} ({id})\nAfter=docker.service\nRequires=docker.service\n\n[Service]\nType=oneshot\nUMask=0077\nExecStart={bin} linux instance jobs --state-dir {path} --executer {name}\nTimeoutStartSec={}min\n",
        def.timeout_minutes
    );
    let timer = format!(
        "[Unit]\nDescription=Tempo - {} ({id})\n\n[Timer]\nOnCalendar={}\nPersistent=true\nRandomizedDelaySec={jitter}s\n\n[Install]\nWantedBy=timers.target\n",
        def.label, def.on_calendar
    );
    Ok((service, timer))
}
fn name(i: &Instance, k: JobName) -> String {
    format!("tempo-{}-job-{}", i.field("instanceId"), job_name_str(k))
}
pub(super) fn system(args: &[&str]) -> Result<()> {
    call(Command::new("systemctl").args(args)).map(|_| ()).map_err(|_| SYSTEM)
}
fn status(i: &Instance, selection: &Names) -> Value {
    Value::Array(schedule().iter().map(|(k,def)|{
        let timer=format!("{}.timer",name(i,*k));
        json!({"task":job_name_str(*k),"label":def.label,"selected":selection.contains(k),
            "enabled":system(&["is-enabled","--quiet",&timer]).is_ok(),"active":system(&["is-active","--quiet",&timer]).is_ok()})
    }).collect())
}
pub(super) fn configure(i: &Instance, action: &str, changes: &[String]) -> Result<String> {
    let path = i.private("taches-activees");
    let mut list = selected(&path)?;
    match action {
        "--etat" if changes.is_empty() => return Ok(format!("{}\n", status(i, &list))),
        "--retablir" | "--tout-activer" if changes.is_empty() => {
            if action == "--tout-activer" || !path.exists() {
                list.extend(schedule().keys());
            }
        }
        "--activer" | "--desactiver" if !changes.is_empty() => {
            for change in changes {
                let key = job(change)?;
                if action == "--activer" {
                    list.insert(key);
                } else {
                    list.remove(&key);
                }
            }
        }
        _ => return Err(INVALID),
    }
    let dir = Path::new("/etc/systemd/system");
    for (k, def) in schedule() {
        let base = name(i, k);
        let (service, timer) = units(i, k, &def)?;
        for (ext, value) in [("service", service), ("timer", timer)] {
            let target = dir.join(format!("{base}.{ext}"));
            if target.is_symlink() {
                return Err(SYSTEM);
            }
            proxy::public(&target, value.as_bytes())?;
        }
    }
    system(&["daemon-reload"])?;
    let contents = list.iter().map(|k| format!("{}\n", job_name_str(*k))).collect::<String>();
    atomic(&path, contents.as_bytes(), false)?;
    for &k in schedule().keys() {
        let timer = format!("{}.timer", name(i, k));
        let requested = list.contains(&k);
        system(&[if requested { "enable" } else { "disable" }, "--now", &timer])?;
        if system(&["is-enabled", "--quiet", &timer]).is_ok() != requested
            || system(&["is-active", "--quiet", &timer]).is_ok() != requested
        {
            return Err(SYSTEM);
        }
    }
    Ok(format!("{}\n", status(i, &list)))
}
fn latest(base: &Path) -> Result<String> {
    directory(base, false)?;
    let mut backups = vec![];
    for e in fs::read_dir(base).map_err(|_| READ)? {
        let p = e.map_err(|_| READ)?.path();
        if p.is_symlink() || !p.is_dir() || p.extension().is_some_and(|s| s == "partial") {
            continue;
        }
        let manifest = p.join("manifest.json");
        if let Ok(file) = regular(&manifest) {
            backups.push((file.metadata().and_then(|v| v.modified()).map_err(|_| READ)?, p));
        }
    }
    backups.into_iter().max().and_then(|(_, p)| p.to_str().map(str::to_string)).ok_or(READ)
}
fn execute(i: &Instance, d: &Docker, k: JobName) -> Result<String> {
    if !selected(&i.private("taches-activees"))?.contains(&k) {
        return Ok(String::new());
    }
    for path in [".release-operation.lock", ".backup-restore.lock"] {
        if i.root.join(path).exists() {
            return Err(BUSY);
        }
    }
    i.render(false)?;
    match k {
        JobName::Backup => Ok(format!("{}\n", json!({"backup":snapshot::create(i,d,None)?}))),
        JobName::RestoreTest => {
            let mut opts = Options(BTreeMap::new());
            opts.0.insert("from".into(), latest(&i.root.join("backups"))?);
            opts.0.insert("disposable".into(), String::new());
            snapshot::restore(i, d, &opts)
        }
        _ => {
            let task = schedule().remove(&k).and_then(|v| v.script).ok_or(INVALID)?;
            d.exec(i, &["exec", "-T", "tempo-prod", "/app/tempo", "linux-job", &task])?;
            Ok(format!("{}\n", json!({"executed":job_name_str(k)})))
        }
    }
}
pub(super) fn run(args: &[String]) -> Result<String> {
    let (path, args) = if let [k, v, rest @ ..] = args
        && k == "--state-dir"
    {
        (v.as_str(), rest)
    } else {
        ("/var/lib/tempo-linux", args)
    };
    let opts = Options::parse(&["--state-dir".into(), path.into()], &[], &[])?;
    let root = opts.state_dir()?;
    let _lock = Instance::lock(&root, false)?;
    let i = Instance::open(root)?;
    if i.disposable()
        || i.state["status"] != "pret"
        || i.root.metadata().map_err(|_| DIR)?.uid() != 0
        || !cfg!(target_os = "linux")
    {
        return Err(SCOPE);
    }
    let pack = i.current()?;
    match args {
        [action, key] if action == "--executer" => execute(&i, &Docker::new(pack)?, job(key)?),
        [] | [_] if args.first().is_none_or(|a| a == "--menu") => {
            if !std::io::stdin().is_terminal() {
                return Err(INVALID);
            }
            loop {
                let list = selected(&i.private("taches-activees"))?;
                for v in status(&i, &list).as_array().ok_or(SYSTEM)? {
                    println!(
                        "{}  {}  {}",
                        v["task"].as_str().ok_or(SYSTEM)?,
                        if v["selected"] == true { "choisie" } else { "suspendue" },
                        if v["active"] == true { "active" } else { "inactive" }
                    );
                }
                eprintln!("Nom de la tâche à inverser, R pour rétablir les choix, Entrée pour quitter");
                let input = || {
                    let mut s = String::new();
                    std::io::stdin().read_line(&mut s).map_err(|_| READ)?;
                    Ok::<_, &'static str>(s.trim().to_owned())
                };
                let choice = input()?;
                if choice.is_empty() {
                    return Ok(String::new());
                }
                let (action, changes) = if choice == "R" {
                    ("--retablir", vec![])
                } else {
                    let Ok(k) = job(&choice) else { continue };
                    (if list.contains(&k) { "--desactiver" } else { "--activer" }, vec![choice])
                };
                eprintln!("Confirmer par OUI. Une tâche manquée peut démarrer à l’activation.");
                if input()? == "OUI" {
                    configure(&i, action, &changes)?;
                }
            }
        }
        [action, changes @ ..] => configure(&i, action, changes),
        _ => Err(INVALID),
    }
}
#[cfg(test)]
#[test]
fn twelve_timers_and_no_shell() {
    let mut i = super::tests::instance(false);
    i.root = PathBuf::from("/var/lib/tempo espace%$");
    assert_eq!(schedule().len(), 12);
    for (k, def) in schedule() {
        let (s, t) = units(&i, k, &def).unwrap();
        assert!(s.contains("espace%%$$/current-package/tempo") && !s.contains("bash"));
        assert!(t.contains(&def.on_calendar) && t.contains("Persistent=true"));
    }
    for bad in ["logrotate", "backup-offsite", "../backup", "backup;echo", "dependency-audit"] {
        assert!(job(bad).is_err())
    }
}

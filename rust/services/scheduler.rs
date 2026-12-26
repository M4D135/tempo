//! Un seul planificateur par instance Compose. L'heure de Paris et les
//! changements d'heure sont traités par le même calendrier que le suivi.
use super::*;
use crate::jobs::{self, JobCadence, JobName, job_name_str};
use std::collections::{BTreeMap, BTreeSet};
use tokio::{process::Command, sync::watch, task::JoinSet, time};

pub(super) struct Task {
    pub command: String,
    pub timeout: Duration,
    pub cadence: JobCadence,
    last: Option<i64>,
}
impl Task {
    fn due(&mut self, now: i64) -> Result<bool> {
        let when = jobs::previous_occurrence(&self.cadence, now).map_err(|_| "Calendrier des tâches invalide.")?;
        if !(0..jobs::START_TOLERANCE_MS).contains(&(now - when)) || self.last.is_some_and(|last| last >= when) {
            return Ok(false);
        }
        self.last = Some(when);
        Ok(true)
    }
}
pub(super) fn tasks() -> Result<BTreeMap<JobName, Task>> {
    let mut schedules = jobs::job_schedules();
    jobs::tracked_jobs()
        .into_iter()
        .map(|name| {
            let def = schedules.remove(&name).ok_or("Tâche absente.")?;
            let command = def.script.ok_or("Commande absente.")?;
            if command != job_name_str(name) && !(name == JobName::Closeout && command == "close-year") {
                return Err("Commande inattendue.");
            }
            let cadence = jobs::parse_on_calendar(&def.on_calendar).map_err(|_| "Calendrier invalide.")?;
            Ok((
                name,
                Task {
                    command,
                    timeout: Duration::from_secs(u64::from(def.timeout_minutes) * 60),
                    cadence,
                    last: None,
                },
            ))
        })
        .collect()
}
async fn invoke(command: String, duration: Duration, mut stop: watch::Receiver<bool>) -> bool {
    let Ok(exe) = std::env::current_exe() else { return false };
    if *stop.borrow() {
        return false;
    }
    let Ok(mut child) = Command::new(exe).arg(command).stdin(std::process::Stdio::null()).kill_on_drop(true).spawn()
    else {
        return false;
    };
    tokio::select! {
        result=child.wait()=>result.is_ok_and(|s|s.success()),
        _=time::sleep(duration)=>{let _=child.kill().await;false}
        _=stop.changed()=>{
            if let Some(pid)=child.id().and_then(|id|rustix::process::Pid::from_raw(id as i32)){
                let _=rustix::process::kill_process(pid,rustix::process::Signal::TERM);
            }
            match time::timeout(Duration::from_secs(10),child.wait()).await{
                Ok(Ok(s))=>s.success(),
                _=>{let _=child.kill().await;false}
            }
        }
    }
}
pub async fn scheduler(shutdown: impl Future<Output = ()>) -> Result<()> {
    if env("TEMPO_ENV") != "prod" {
        return Err("Planificateur réservé à la production.");
    }
    control::check("taches").await?;
    let mut tasks = tasks()?;
    println!("Tempo | planificateur | Europe/Paris | {} tâches", tasks.len());
    let (exit, stop) = watch::channel(false);
    let mut children = JoinSet::new();
    let mut running = BTreeSet::new();
    let mut ticker = time::interval(Duration::from_secs(15));
    ticker.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            biased;
            _=&mut shutdown=>break,
            Some(result)=children.join_next(),if !children.is_empty()=>{
                let (job,ok)=result.map_err(|_|"Suivi du processus interrompu.")?;
                running.remove(&job);
                if ok{println!("Tempo | succès | {}",job_name_str(job))}
                else{eprintln!("Tempo | échec | {}",job_name_str(job))}
            }
            _=ticker.tick()=>{
                let now=chrono::Utc::now().timestamp_millis();
                for (&job,task) in &mut tasks{
                    if !task.due(now)?{continue}
                    if !running.insert(job){eprintln!("Tempo | déjà en cours | {}",job_name_str(job));continue}
                    println!("Tempo | début | {}",job_name_str(job));
                    let child=invoke(task.command.clone(),task.timeout,stop.clone());
                    children.spawn(async move{(job,child.await)});
                }
            }
        }
    }
    let _ = exit.send(true);
    while children.join_next().await.is_some() {}
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn all_ten_tasks_have_an_executable_and_a_timeout() {
        let tasks = tasks().unwrap();
        assert_eq!(tasks.len(), 10);
        assert!(tasks.values().all(|t| !t.timeout.is_zero()));
        assert_eq!(tasks[&JobName::Closeout].command, "close-year");
    }
    #[test]
    fn no_replay_or_late_start_after_clock_adjustment() {
        let mut tasks = tasks().unwrap();
        let task = tasks.get_mut(&JobName::ShiftSwapExpiry).unwrap();
        let at = chrono::DateTime::parse_from_rfc3339("2027-01-02T03:00:00Z").unwrap().timestamp_millis();
        assert!(!task.due(at + 60_000).unwrap());
        assert!(task.due(at + 59_999).unwrap());
        assert!(!task.due(at).unwrap());
        assert!(task.due(at + 300_000).unwrap());
        assert!(!task.due(at).unwrap());
    }
}

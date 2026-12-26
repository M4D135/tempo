//! L'occurrence fige les destinataires, le type, l'exercice et la quantité.
//! Chaque bénéficiaire est servi dans sa propre transaction. Une reprise
//! relit les écritures effectives même après une interruption avant le bilan.
use super::preview::{Check, Target};
use super::*;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    id: String,
    status: String,
    quantity: f64,
    beneficiary_ids: Option<Vec<String>>,
    skipped_ids: Option<Vec<String>>,
    program_version: i32,
    leave_type_id: Option<String>,
    reason: Option<String>,
    account_year: Option<i32>,
}
async fn find(tx: &mut PgConnection, p: &Program, day: NaiveDate) -> Result<Option<Run>> {
    sqlx::query_scalar::<_,Value>(r#"SELECT to_jsonb(r) FROM "RechargeRun" r WHERE "organizationId"=$1 AND "programId"=$2 AND "occurrenceDate"=$3 FOR UPDATE"#)
        .bind(&p.organization_id).bind(&p.id).bind(day.to_string()).fetch_optional(tx).await?
        .map(|v|serde_json::from_value(v).map_err(|_|Problem::internal())).transpose()
}
async fn posted(tx: &mut PgConnection, org: &str, id: &str, day: NaiveDate) -> Result<BTreeSet<String>> {
    let prefix = recharge_source_key(id, day, "");
    Ok(sqlx::query_scalar::<_,String>(r#"SELECT a."userId" FROM "LeaveBalanceTransaction" x JOIN "LeaveBalanceAccount" a ON a.id=x."accountId"
       JOIN "User" u ON u.id=a."userId" AND u."organizationId"=$1 JOIN "LeaveType" t ON t.id=a."leaveTypeId" AND t."organizationId"=$1
       WHERE starts_with(x."sourceKey",$2) AND x."sourceKey"=$2||a."userId""#)
       .bind(org).bind(prefix).fetch_all(tx).await?.into_iter().collect())
}
pub(super) struct CatchUp {
    pub hash: String,
    pub targets: Vec<Target>,
    pub quantity: f64,
    pub count: usize,
    pub year: i32,
}
pub(super) async fn catchup(
    tx: &mut PgConnection,
    u: &User,
    p: &Program,
    day: NaiveDate,
    today: NaiveDate,
) -> Result<CatchUp> {
    if p.status != "ACTIVE" {
        return Err(problem("program_paused", "Réactivez ce programme avant le rattrapage."));
    }
    if day > today || !is_occurrence_date(&p.draft.spec, day).map_err(planstore::domain)? {
        return Err(invalid("Cette date ne peut pas être rattrapée."));
    }
    let r = find(tx, p, day).await?.ok_or_else(|| invalid("Cette occurrence n’a pas été exécutée."))?;
    if !is_recharge_run_replayable(&r.status) {
        return Err(problem("run_terminal", "Cette occurrence est soldée."));
    }
    let lt = r.leave_type_id.as_deref().unwrap_or(&p.draft.leave_type_id);
    active_type(tx, &u.org, lt).await?;
    let (period, _) = calculation::org_period(tx, &u.org).await?;
    let year = r.account_year.unwrap_or_else(|| period.year(day));
    let (start, _) = period.bounds(year).map_err(planstore::domain)?;
    match preview::closeout(tx, &u.org, year).await?.as_deref() {
        Some("PENDING") => return Err(problem("period_closing", "Attendez la fin de la clôture avant un rattrapage.")),
        Some("COMPLETED") => return Err(problem("period_closed", "Cet exercice est clos.")),
        _ => {}
    }
    let already = posted(tx, &u.org, &p.id, day).await?;
    let frozen = r.beneficiary_ids.unwrap_or_default().into_iter().collect::<BTreeSet<_>>();
    let missing = frozen.difference(&already).cloned().collect::<Vec<_>>();
    let rows=sqlx::query_as::<_,(String,Option<String>,bool,bool,bool)>(r#"SELECT x.uid,coalesce(u."displayName",trim(u."firstName"||' '||u."lastName")),
        coalesce(u.status='ACTIVE' AND u."deletedAt" IS NULL,false),coalesce(a.frozen,false),coalesce(a.locked,false)
        FROM unnest($1::text[]) WITH ORDINALITY AS x(uid,n) LEFT JOIN "User" u ON u.id=x.uid AND u."organizationId"=$2
        LEFT JOIN "LeaveBalanceAccount" a ON a."userId"=u.id AND a."leaveTypeId"=$3 AND a."periodStart"=$4 ORDER BY x.n"#)
        .bind(missing).bind(&u.org).bind(lt).bind(start.to_string()).fetch_all(tx).await?;
    let targets = rows
        .into_iter()
        .map(|(id, name, active, frozen, locked)| {
            let reason = if name.is_none() {
                Some("personne supprimée ou hors organisation")
            } else if !active {
                Some("personne inactive ou supprimée")
            } else if frozen {
                Some("compte gelé")
            } else if locked {
                Some("compte verrouillé")
            } else {
                None
            };
            Target { id, name: name.unwrap_or_else(|| "Personne inconnue".into()), reason }
        })
        .collect::<Vec<_>>();
    let hash=Check{user:u,kind:"catchup",today,program:Some((&p.id,r.program_version)),occurrence:Some(day),draft:None}.hash(json!({
        "runStatus":r.status,"leaveTypeId":lt,"quantity":number(r.quantity),"accountYear":year,"totalTargets":frozen.len(),
        "alreadyIds":already,"creditableIds":targets.iter().filter(|t|t.reason.is_none()).map(|t|&t.id).collect::<Vec<_>>(),
        "ignored":targets.iter().filter(|t|t.reason.is_some()).map(|t|json!({"id":t.id,"reason":t.reason})).collect::<Vec<_>>()
    }));
    Ok(CatchUp { hash, targets, count: already.len(), quantity: r.quantity, year })
}
struct Batch {
    org: String,
    program: String,
    day: NaiveDate,
    run: String,
    version: i32,
    year: i32,
    lt: String,
    quantity: f64,
    reason: Option<String>,
    targets: Vec<String>,
    skipped: usize,
    actor: Option<String>,
    attempt: Option<String>,
    closeout: Option<String>,
}
pub(super) struct Request {
    pub org: String,
    pub id: String,
    pub day: NaiveDate,
    pub today: NaiveDate,
    pub manual: Option<(User, String, Option<String>)>,
}
enum Work {
    Ready(Box<Batch>),
    Deferred,
    Done,
}
async fn prepare(tx: &mut PgConnection, request: &Request) -> Result<Work> {
    let Request { org, id, day, today, manual } = request;
    let (day, today) = (*day, *today);
    let p = Program::load(tx, org, id).await?;
    if let Some((u, _, _)) = manual {
        rights(tx, org, &u.id, true).await?
    }
    if p.status != "ACTIVE"
        || day > today
        || manual.is_none() && p.activation_effective_date.is_some_and(|s| day < s)
        || !is_occurrence_date(&p.draft.spec, day).map_err(planstore::domain)?
    {
        return if manual.is_some() { Err(stale()) } else { Ok(Work::Done) };
    }
    p.authorize(tx).await?;
    let existing = find(tx, &p, day).await?;
    let (run, closeout, targets, skipped) = if let Some(mut r) = existing {
        if !is_recharge_run_replayable(&r.status) {
            return if manual.is_some() { Err(stale()) } else { Ok(Work::Done) };
        }
        if r.leave_type_id.is_none() {
            r.leave_type_id = Some(p.draft.leave_type_id.clone());
            r.reason = r.reason.or(p.draft.reason.clone());
        }
        active_type(tx, org, r.leave_type_id.as_deref().ok_or_else(Problem::internal)?).await?;
        let (period, _) = calculation::org_period(tx, org).await?;
        let year = r.account_year.unwrap_or_else(|| period.year(day));
        r.account_year = Some(year);
        let close = preview::closeout(tx, org, year).await?;
        let (targets, skip) = if let Some((u, hash, _)) = manual {
            let check = catchup(tx, u, &p, day, today).await?;
            let skip = check.targets.iter().filter(|t| t.reason.is_some()).count();
            if check.hash != *hash || check.targets.len() == skip {
                return Err(stale());
            }
            (check.targets.into_iter().filter(|t| t.reason.is_none()).map(|t| t.id).collect(), skip)
        } else {
            if matches!(close.as_deref(), Some("PENDING" | "COMPLETED")) {
                let deferred = close.as_deref() == Some("PENDING");
                sqlx::query(
                    r#"UPDATE "RechargeRun" SET status=$3,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2"#,
                )
                .bind(&r.id)
                .bind(org)
                .bind(if deferred { "DEFERRED" } else { "COMPLETED" })
                .execute(tx)
                .await?;
                return Ok(if deferred { Work::Deferred } else { Work::Done });
            }
            let prior = posted(tx, org, id, day).await?;
            let targets =
                r.beneficiary_ids.take().unwrap_or_default().into_iter().filter(|uid| !prior.contains(uid)).collect();
            (targets, r.skipped_ids.as_ref().map_or(0, Vec::len))
        };
        sqlx::query(r#"UPDATE "RechargeRun" SET status='RUNNING',failed=0,"updatedAt"=now(),"leaveTypeId"=$3,reason=$4,"accountYear"=$5 WHERE id=$1 AND "organizationId"=$2"#)
            .bind(&r.id).bind(org).bind(&r.leave_type_id).bind(&r.reason).bind(year).execute(&mut *tx).await?;
        (r, close, targets, skip)
    } else {
        if manual.is_some() {
            return Err(stale());
        }
        let d = &p.draft;
        active_type(tx, org, &d.leave_type_id).await?;
        let set = preview::resolve(tx, org, d, day).await?;
        let defer = set.closeout.as_deref() == Some("PENDING");
        let (mut targets, mut skipped) = (vec![], vec![]);
        for t in set.recipients {
            if t.reason.is_none() { targets.push(t.id) } else { skipped.push(t.id) }
        }
        let r = Run {
            id: uuid(),
            status: if defer { "DEFERRED" } else { "RUNNING" }.into(),
            quantity: d.quantity,
            beneficiary_ids: None,
            skipped_ids: None,
            program_version: p.version,
            leave_type_id: Some(d.leave_type_id.clone()),
            reason: d.reason.clone(),
            account_year: Some(set.year),
        };
        sqlx::query(r#"INSERT INTO "RechargeRun"(id,"programId","organizationId","occurrenceDate","programVersion",status,skipped,quantity,"beneficiaryIds","skippedIds","leaveTypeId",reason,"accountYear","updatedAt")
              VALUES($1,$2,$3,$4,$5,$6,$7,$8::float8::numeric,$9,$10,$11,$12,$13,now())"#)
           .bind(&r.id).bind(id).bind(org).bind(day.to_string()).bind(p.version).bind(&r.status).bind(skipped.len() as i32).bind(r.quantity)
           .bind(json!(targets)).bind(json!(skipped)).bind(&d.leave_type_id).bind(&d.reason).bind(set.year).execute(&mut *tx).await?;
        if defer {
            notify::audit(
                tx,
                org,
                None,
                "recharge.defer",
                "recharge_program",
                id,
                json!({"occurrenceDate":day,"reason":"closeout_pending","version":p.version}),
            )
            .await?;
            return Ok(Work::Deferred);
        }
        (r, set.closeout, targets, skipped.len())
    };
    Ok(Work::Ready(Box::new(Batch {
        org: org.clone(),
        program: id.clone(),
        day,
        run: run.id,
        version: run.program_version,
        year: run.account_year.ok_or_else(Problem::internal)?,
        lt: run.leave_type_id.ok_or_else(Problem::internal)?,
        quantity: run.quantity,
        reason: run.reason,
        targets,
        skipped,
        actor: manual.as_ref().map(|m| m.0.id.clone()),
        attempt: manual.as_ref().and_then(|m| m.2.clone()),
        closeout,
    })))
}
enum Credit {
    Added,
    Prior,
    Skip,
    Locked,
    Paused,
}
async fn one(tx: &mut PgConnection, b: &Batch, person: &str) -> Result<Credit> {
    let key = recharge_source_key(&b.program, b.day, person);
    let exists:bool=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "LeaveBalanceTransaction" x JOIN "LeaveBalanceAccount" a ON a.id=x."accountId"
       JOIN "User" u ON u.id=a."userId" AND u."organizationId"=$1 WHERE x."sourceKey"=$2 AND u.id=$3 AND a."leaveTypeId"=$4)"#)
       .bind(&b.org).bind(&key).bind(person).bind(&b.lt).fetch_one(&mut *tx).await?;
    if exists {
        return Ok(Credit::Prior);
    }
    let p = Program::load(tx, &b.org, &b.program).await?;
    if p.status != "ACTIVE" {
        return Ok(Credit::Paused);
    }
    p.authorize(tx).await?;
    active_type(tx, &b.org, &b.lt).await?;
    let eligible=sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "User" WHERE "organizationId"=$1 AND id=$2 AND status='ACTIVE' AND "deletedAt" IS NULL)"#)
        .bind(&b.org).bind(person).fetch_one(&mut *tx).await?;
    if !eligible {
        return Ok(Credit::Skip);
    }
    match preview::closeout(tx, &b.org, b.year).await?.as_deref() {
        Some("PENDING") => return Err(problem("period_closing", "Clôture en cours.")),
        Some("COMPLETED") => return Ok(Credit::Skip),
        _ => {}
    }
    let mut ledger = accounts::Ledger::new(b.org.clone());
    let account = ledger.ensure_account(tx, person, &b.lt, b.year).await?;
    let state = ledger.load_account_state(tx, &account).await?;
    if state.frozen {
        return Ok(Credit::Skip);
    }
    if state.closed {
        return Ok(Credit::Locked);
    }
    let reason = if b.actor.is_some() {
        format!("{} — rattrapage de l’occurrence du {}", b.reason.as_deref().unwrap_or("Recharge"), b.day)
    } else {
        b.reason.clone().unwrap_or_else(|| format!("Recharge du {}", b.day))
    };
    ledger
        .post_transaction(
            tx,
            accounts::Post {
                account_id: &account,
                request_id: None,
                adjustment_request_id: None,
                source_key: Some(&key),
                kind: crate::ledger::Kind::Allocation,
                quantity: b.quantity,
                effective_date: &b.day.to_string(),
                reason: Some(&reason),
                created_by_id: b.actor.as_deref(),
            },
            accounts::PostOptions::default(),
        )
        .await?;
    ledger.settle_closed_accounts(tx).await?;
    Ok(Credit::Added)
}
#[derive(Default)]
pub(super) struct Outcome {
    pub added: usize,
    pub skipped: usize,
    pub failed: usize,
    deferred: usize,
    locked: usize,
    halt: Option<&'static str>,
    terminal: bool,
}
impl Outcome {
    fn status(&self, count: usize, close: Option<&str>) -> &'static str {
        if self.halt.is_some() || self.deferred > 0 || self.failed > 0 || self.locked > 0 && close == Some("FAILED") {
            if self.halt.is_none() && self.deferred > 0 && self.failed == 0 && count == 0 {
                "DEFERRED"
            } else if count > 0 || self.deferred > 0 && self.failed > 0 {
                "PARTIAL"
            } else {
                "FAILED"
            }
        } else if count > 0 {
            "POSTED"
        } else {
            "COMPLETED"
        }
    }
}
async fn suspend(tx: &mut PgConnection, org: &str, id: &str, reason: &str) -> Result<()> {
    let n=sqlx::query(r#"UPDATE "RechargeProgram" SET status='PAUSED',"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE'"#)
       .bind(id).bind(org).execute(&mut *tx).await?.rows_affected();
    if n == 1 {
        notify::audit(tx, org, None, "recharge.suspend", "recharge_program", id, json!({"reason":reason})).await?
    }
    Ok(())
}
async fn finish(tx: &mut PgConnection, b: &Batch, o: &Outcome) -> Result<()> {
    if let Some(reason @ ("rights_revoked" | "inactive_leave_type")) = o.halt {
        suspend(tx, &b.org, &b.program, reason).await?
    }
    let current = sqlx::query_scalar::<_, String>(
        r#"SELECT status FROM "RechargeRun" WHERE "organizationId"=$1 AND id=$2 AND "programId"=$3 FOR UPDATE"#,
    )
    .bind(&b.org)
    .bind(&b.run)
    .bind(&b.program)
    .fetch_one(&mut *tx)
    .await?;
    let count = posted(tx, &b.org, &b.program, b.day).await?.len();
    let status = o.status(count, b.closeout.as_deref());
    if !is_recharge_run_terminal(&current) || count > 0 && status == "POSTED" {
        sqlx::query(r#"UPDATE "RechargeRun" SET status=$3,posted=$4,skipped=$5,failed=$6,"updatedAt"=now() WHERE "organizationId"=$1 AND id=$2"#)
           .bind(&b.org).bind(&b.run).bind(status).bind(count as i32).bind(o.skipped as i32).bind(o.failed as i32).execute(&mut *tx).await?;
    }
    if o.added + o.failed + o.deferred > 0 || o.halt.is_some() {
        let event = if o.added > 0 { "recharge.execute" } else { "recharge.execute_failed" };
        let mut data = json!({"occurrenceDate":b.day,"posted":o.added,"total":count,"skipped":o.skipped,"failed":o.failed,"deferred":o.deferred,
           "halted":o.halt,"version":b.version,"leaveTypeId":b.lt,"reason":b.reason,"catchUp":b.actor.is_some()});
        if let Some(s) = &b.attempt {
            data["attemptReason"] = json!(s)
        }
        notify::audit(tx, &b.org, b.actor.as_deref(), event, "recharge_program", &b.program, data).await?;
    }
    Ok(())
}
pub(super) async fn execute(pool: &PgPool, request: Request) -> Result<Outcome> {
    let begin = || store::serializable(pool, &request, |tx, r| Box::pin(prepare(tx, r)));
    let work = match begin().await {
        Err(Problem(_, _, _, Some("unique_conflict"))) => begin().await?,
        r => r?,
    };
    let b = match work {
        Work::Done => return Ok(Outcome { terminal: true, ..Default::default() }),
        Work::Deferred => return Ok(Outcome { deferred: 1, ..Default::default() }),
        Work::Ready(b) => b,
    };
    let mut out = Outcome { skipped: b.skipped, ..Default::default() };
    for uid in &b.targets {
        let pair = (&b, uid);
        let post = || store::serializable(pool, &pair, |tx, (b, uid)| Box::pin(one(tx, b, uid)));
        let result = match post().await {
            Err(Problem(_, _, _, Some("unique_conflict"))) => post().await,
            r => r,
        };
        match result {
            Ok(Credit::Added) => out.added += 1,
            Ok(Credit::Prior) => {}
            Ok(Credit::Skip) => out.skipped += 1,
            Ok(Credit::Locked) => {
                out.skipped += 1;
                out.locked += 1
            }
            Ok(Credit::Paused) => {
                out.halt = Some("paused");
                break;
            }
            Err(Problem(_, _, _, Some("period_closing"))) => out.deferred += 1,
            Err(Problem(_, _, _, Some(code @ ("inactive_leave_type" | "rights_revoked")))) => {
                out.halt = Some(code);
                out.failed += 1;
                break;
            }
            Err(_) => out.failed += 1,
        }
    }
    store::serializable(pool, &(&b, &out), |tx, (b, o)| Box::pin(finish(tx, b, o))).await?;
    Ok(out)
}
#[derive(Default, serde::Serialize)]
struct Totals {
    executed: usize,
    posted: usize,
    skipped: usize,
    failed: usize,
    deferred: usize,
    programs_failed: usize,
}
async fn due(pool: &PgPool, p: &Program, today: NaiveDate, t: &mut Totals) -> Result<()> {
    let start = p.activation_effective_date.unwrap_or(today);
    for day in occurrences_between(&p.draft.spec, start, today).map_err(planstore::domain)? {
        let out = execute(pool, Request { org: p.organization_id.clone(), id: p.id.clone(), day, today, manual: None })
            .await?;
        if out.halt == Some("paused") {
            break;
        }
        if out.terminal {
            continue;
        }
        t.executed += 1;
        t.posted += out.added;
        t.skipped += out.skipped;
        t.failed += out.failed;
        if out.deferred > 0 {
            t.deferred += 1
        }
        if out.halt.is_some() {
            break;
        }
    }
    Ok(())
}
async fn organization(pool: &PgPool, org: &str, today: NaiveDate, t: &mut Totals) -> Result<()> {
    let rows = sqlx::query_scalar::<_, Value>(
        r#"SELECT to_jsonb(p) FROM "RechargeProgram" p WHERE "organizationId"=$1 AND status='ACTIVE' ORDER BY id"#,
    )
    .bind(org)
    .fetch_all(pool)
    .await?;
    for row in rows {
        let p: Program = match serde_json::from_value(row) {
            Ok(p) => p,
            Err(_) => {
                t.programs_failed += 1;
                continue;
            }
        };
        if let Err(e) = due(pool, &p, today, t).await {
            t.programs_failed += 1;
            let info = (p, e.3.unwrap_or("unexpected"));
            store::serializable(pool, &info, |tx, (p, code)| {
                Box::pin(async move {
                    if matches!(*code, "inactive_leave_type" | "rights_revoked") {
                        suspend(tx, &p.organization_id, &p.id, code).await
                    } else {
                        notify::audit(
                            tx,
                            &p.organization_id,
                            None,
                            "recharge.execute_failed",
                            "recharge_program",
                            &p.id,
                            json!({"code":code}),
                        )
                        .await
                    }
                })
            })
            .await?;
        }
    }
    Ok(())
}
pub(in crate::web) async fn current(pool: &PgPool, now: chrono::DateTime<Utc>) -> Result<Value> {
    let rows = sqlx::query_as::<_, (String, String)>(r#"SELECT id,timezone FROM "Organization" ORDER BY id"#)
        .fetch_all(pool)
        .await?;
    let mut t = Totals::default();
    for (org, tz) in rows {
        let result = match tz.parse::<chrono_tz::Tz>() {
            Ok(zone) => organization(pool, &org, now.with_timezone(&zone).date_naive(), &mut t).await,
            Err(_) => Err(Problem::internal()),
        };
        if let Err(e) = result {
            t.programs_failed += 1;
            if let Ok(mut tx) = pool.acquire().await {
                let _ = notify::audit(
                    &mut tx,
                    &org,
                    None,
                    "recharge.execute_failed",
                    "organization",
                    &org,
                    json!({"scope":"organization","code":e.3.unwrap_or("unexpected")}),
                )
                .await;
            }
        }
    }
    Ok(json!(t))
}

use super::*;
use crate::decisions::{
    ApprovalReminderLevel, ReminderLevel, ReminderStatus, approval_reminder_level, decision_reminder_type,
    decision_waiting_since, reminder_policy,
};
use crate::decisions::{ApprovedStep, DecisionEvent};
use crate::events::generate_team_event_occurrences_value;
use crate::period::Period;
use chrono::{DateTime, NaiveDate, NaiveDateTime, TimeZone, Utc};
use serde_json::json;
use sqlx::Row;
use std::collections::{HashMap, HashSet};

pub struct ReminderRunResult {
    pub sent: i64,
    pub skipped: i64,
    pub errors: i64,
}
impl ReminderRunResult {
    fn add(&mut self, other: &Self) {
        self.sent += other.sent;
        self.skipped += other.skipped;
        self.errors += other.errors;
    }
}

fn civil_now(now: DateTime<Utc>, tz: &str) -> String {
    let parsed: chrono_tz::Tz = tz.parse().unwrap_or(chrono_tz::Europe::Paris);
    now.with_timezone(&parsed).format("%Y-%m-%d").to_string()
}
fn parse_civil(s: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()
}
fn add_days(s: &str, n: i64) -> String {
    parse_civil(s)
        .and_then(|d| d.checked_add_days(chrono::Days::new(n.max(0) as u64)))
        .map(|d| d.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| s.to_string())
}
fn diff_days(a: &str, b: &str) -> i64 {
    match (parse_civil(a), parse_civil(b)) {
        (Some(x), Some(y)) => (y - x).num_days(),
        _ => 0,
    }
}
fn dt_ms(v: &NaiveDateTime) -> i64 {
    v.and_utc().timestamp_millis()
}
fn dt_from_ms(ms: i64) -> NaiveDateTime {
    Utc.timestamp_millis_opt(ms).single().map(|d| d.naive_utc()).unwrap_or_default()
}
fn ts_to_ms_opt(v: Option<NaiveDateTime>) -> Option<i64> {
    v.map(|d| dt_ms(&d))
}

struct Ctx<'a> {
    tx: &'a mut sqlx::PgConnection,
    org: &'a str,
    tz: &'a str,
    today: String,
    result: ReminderRunResult,
}
impl<'a> Ctx<'a> {
    #[allow(clippy::too_many_arguments)]
    async fn send(
        &mut self,
        user_id: &str,
        enabled: bool,
        kind: &str,
        title: &str,
        body: Option<&str>,
        url: Option<&str>,
        key: Option<&str>,
        email_req: Option<&str>,
    ) -> Result<()> {
        if !enabled {
            self.result.skipped += 1;
            return Ok(());
        }
        match crate::web::notify::notify(
            self.tx,
            self.org,
            crate::web::notify::Notice { user_id, kind, title, body, url, key, email_request_id: email_req },
        )
        .await
        {
            Ok(crate::web::notify::NotifyResult::Created) => self.result.sent += 1,
            Ok(_) => self.result.skipped += 1,
            Err(error) => return Err(error),
        }
        Ok(())
    }
    async fn audit_batch(&mut self) -> Result<()> {
        crate::web::notify::audit(self.tx, self.org, None, "reminder.batch", "system", "", json!({ "date": self.today, "sent": self.result.sent, "skipped": self.result.skipped, "errors": self.result.errors })).await
    }
}

pub(super) async fn run_reminders_for_organization(
    tx: &mut sqlx::PgConnection,
    organization_id: &str,
    now: DateTime<Utc>,
) -> Result<ReminderRunResult> {
    let tz_row = sqlx::query_scalar::<_, String>(r#"SELECT timezone FROM "Organization" WHERE id=$1"#)
        .bind(organization_id)
        .fetch_one(&mut *tx)
        .await?;
    let today = civil_now(now, &tz_row);
    let mut ctx = Ctx {
        tx,
        org: organization_id,
        tz: &tz_row,
        today: today.clone(),
        result: ReminderRunResult { sent: 0, skipped: 0, errors: 0 },
    };
    approval_reminders(&mut ctx).await?;
    leave_j1_reminders(&mut ctx).await?;
    team_event_reminders(&mut ctx).await?;
    ctx.audit_batch().await?;
    Ok(ctx.result)
}

async fn approval_reminders(ctx: &mut Ctx<'_>) -> Result<()> {
    let rows = sqlx::query(r#"SELECT s.id,s.sequence,s."requestVersion",s."approverUserId",a."notifyReminders",r.id AS req_id,r."userId" AS req_user,r.status::text AS req_status,r.version AS req_version,r."submittedAt",u."firstName",u."lastName" FROM "ApprovalStep" s JOIN "User" a ON a.id=s."approverUserId" JOIN "LeaveRequest" r ON r.id=s."leaveRequestId" JOIN "User" u ON u.id=r."userId" WHERE s.status='PENDING' AND a."organizationId"=$1 AND r."organizationId"=$1 AND r.status::text IN ('PENDING','CANCELLATION_PENDING','SHORTEN_PENDING') AND u."organizationId"=$1 AND s."requestVersion"=r.version ORDER BY s.sequence,s.id "#).bind(ctx.org).fetch_all(&mut *ctx.tx).await?;
    let req_ids = rows.iter().map(|r| r.try_get::<String, _>("req_id")).collect::<std::result::Result<Vec<_>, _>>()?;
    let mut events: HashMap<String, Vec<DecisionEvent>> = HashMap::new();
    let mut approved: HashMap<String, Vec<ApprovedStep>> = HashMap::new();
    for (rid,kind,PgCivil(at)) in sqlx::query_as::<_,(String,String,PgCivil<NaiveDateTime>)>(r#"SELECT "requestId",type,"createdAt" FROM "LeaveRequestEvent" WHERE "requestId"=ANY($1) AND type IN ('cancellation_requested','shorten_requested')"#).bind(&req_ids).fetch_all(&mut *ctx.tx).await? {
        events.entry(rid).or_default().push(DecisionEvent{r#type:kind,created_at:dt_ms(&at)});
    }
    for (rid,sequence,PgCivil(at)) in sqlx::query_as::<_,(String,i32,PgCivil<NaiveDateTime>)>(r#"SELECT "leaveRequestId",sequence,"actedAt" FROM "ApprovalStep" WHERE "leaveRequestId"=ANY($1) AND status='APPROVED' AND "actedAt" IS NOT NULL"#).bind(&req_ids).fetch_all(&mut *ctx.tx).await?{
        approved.entry(rid).or_default().push(ApprovedStep{sequence:sequence.into(),acted_at:Some(dt_ms(&at))});
    }
    let mut current: HashMap<String, i32> = HashMap::new();
    for r in &rows {
        if r.try_get::<i32, _>("requestVersion")? != r.try_get::<i32, _>("req_version")? {
            continue;
        }
        let e = current.entry(r.try_get::<String, _>("req_id")?).or_insert(i32::MAX);
        *e = (*e).min(r.try_get::<i32, _>("sequence")?);
    }
    for r in &rows {
        let req_version: i32 = r.try_get("req_version")?;
        if r.try_get::<i32, _>("requestVersion")? != req_version {
            continue;
        }
        let approver_id: String = r.try_get("approverUserId")?;
        let req_user: String = r.try_get("req_user")?;
        if approver_id == req_user {
            continue;
        }
        let seq: i32 = r.try_get("sequence")?;
        if current.get(&r.try_get::<String, _>("req_id")?) != Some(&seq) {
            continue;
        }
        let status_str: String = r.try_get("req_status")?;
        let Some(policy) = reminder_policy(&status_str) else {
            ctx.result.skipped += 1;
            continue;
        };
        let rid = r.try_get::<String, _>("req_id")?;
        let waiting = decision_waiting_since(&crate::decisions::DecisionWaitingInput {
            status: status_str.clone(),
            submitted_at: ts_to_ms_opt(r.optional_civil::<NaiveDateTime>("submittedAt")?),
            sequence: seq as i64,
            events: events.get(&rid).cloned().unwrap_or_default(),
            approved_steps: approved.get(&rid).cloned().unwrap_or_default(),
        });
        let Some(waiting) = waiting else {
            ctx.result.skipped += 1;
            continue;
        };
        let waiting_civil = civil_now(dt_from_ms(waiting).and_utc(), ctx.tz);
        let age = diff_days(&waiting_civil, &ctx.today);
        let Some(level) = approval_reminder_level(age) else {
            continue;
        };
        let level_str = if matches!(level, ApprovalReminderLevel::J5) { "J5" } else { "J2" };
        let status_enum = match status_str.as_str() {
            "PENDING" => ReminderStatus::Pending,
            "CANCELLATION_PENDING" => ReminderStatus::CancellationPending,
            _ => ReminderStatus::ShortenPending,
        };
        let notify_level = match level {
            ApprovalReminderLevel::J2 => ReminderLevel::J2,
            ApprovalReminderLevel::J5 => ReminderLevel::J5,
        };
        let approver_notify: bool = r.try_get("notifyReminders")?;
        let step_id: String = r.try_get("id")?;
        let title =
            format!("{} en attente depuis au moins {} jours", policy.label, if level_str == "J5" { 5 } else { 2 });
        let body = format!(
            "{} {} attend votre décision.",
            r.try_get::<String, _>("firstName")?,
            r.try_get::<String, _>("lastName")?
        );
        ctx.send(
            &approver_id,
            approver_notify,
            &decision_reminder_type(status_enum, notify_level, false),
            &title,
            Some(&body),
            Some(&format!("/validations/{rid}")),
            Some(&format!("reminder:approval:{step_id}:{level_str}")),
            Some(&rid),
        )
        .await?;
        if matches!(level, ApprovalReminderLevel::J5) {
            let holders = crate::web::acl::holders(ctx.tx, ctx.org, "request.approve.any").await?;
            for dec_id in holders {
                if dec_id == approver_id || dec_id == req_user {
                    continue;
                }
                let dn = sqlx::query_scalar::<_, Option<bool>>(r#"SELECT "notifyReminders" FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL"#).bind(&dec_id).bind(ctx.org).fetch_optional(&mut *ctx.tx).await?.flatten().unwrap_or(false);

                ctx.send(
                    &dec_id,
                    dn,
                    &decision_reminder_type(status_enum, notify_level, true),
                    &format!("{} en attente depuis au moins 5 jours", policy.label),
                    Some("Une demande attend une décision ; vous pouvez la traiter."),
                    Some(&format!("/validations/{rid}")),
                    Some(&format!("reminder:escalation:{step_id}:J5:{dec_id}")),
                    Some(&rid),
                )
                .await?;
            }
        }
    }
    Ok(())
}

async fn leave_j1_reminders(ctx: &mut Ctx<'_>) -> Result<()> {
    let tomorrow = add_days(&ctx.today, 1);
    let rows = sqlx::query(r#"SELECT r.id,r."backupUserId",u."firstName",u."lastName",u."managerId",t."managerId" AS team_manager FROM "LeaveRequest" r JOIN "User" u ON u.id=r."userId" AND u."organizationId"=$1 LEFT JOIN "Team" t ON t.id=u."primaryTeamId" AND t."organizationId"=$1 WHERE r."organizationId"=$1 AND r.status::text='APPROVED' AND r."startDate"=$2"#).bind(ctx.org).bind(&tomorrow).fetch_all(&mut *ctx.tx).await?;
    for r in &rows {
        let name = format!("{} {}", r.try_get::<String, _>("firstName")?, r.try_get::<String, _>("lastName")?);
        let mut recipients: HashSet<String> = HashSet::new();
        for col in ["backupUserId", "managerId", "team_manager"] {
            if let Some(v) = r.try_get::<Option<String>, _>(col)?
                && !v.is_empty()
            {
                recipients.insert(v);
            }
        }
        let rid: String = r.try_get("id")?;
        for uid in recipients {
            ctx.send(
                &uid,
                true,
                "reminder_leave_j1",
                "Absence demain",
                Some(&format!("{name} sera absent demain.")),
                Some(&format!("/demandes/{rid}")),
                Some(&format!("reminder:leave:{rid}:{uid}:J1")),
                Some(&rid),
            )
            .await?;
        }
    }
    Ok(())
}

async fn team_event_reminders(ctx: &mut Ctx<'_>) -> Result<()> {
    let options = sqlx::query_as::<_, (String, i32)>(
        r#"SELECT id,"daysBefore" FROM "TeamEventReminderOption" WHERE "organizationId"=$1 AND active"#,
    )
    .bind(ctx.org)
    .fetch_all(&mut *ctx.tx)
    .await?;
    if options.is_empty() {
        return Ok(());
    }
    let targets: HashMap<String, String> =
        options.iter().map(|(id, d)| (id.clone(), add_days(&ctx.today, *d as i64))).collect();
    let last_target = targets.values().max().cloned().unwrap_or_else(|| ctx.today.clone());
    let opt_ids: Vec<&str> = options.iter().map(|(id, _)| id.as_str()).collect();
    // Query events with reminderOptionId IN list via ANY($1) using array bind
    let rows = sqlx::query(r#"SELECT e.id,e."teamId",e.title,e."startDate",e."endDate",e."startPart"::text,e."endPart"::text,e.recurrence::text,e."recurrenceInterval",e."recurrenceUntil",e."reminderOptionId",t.name AS team_name FROM "TeamEvent" e JOIN "Team" t ON t.id=e."teamId" AND t."organizationId"=$1 AND t.active WHERE e."organizationId"=$1 AND e."reminderOptionId" = ANY($2::text[]) AND e."startDate" <= $3 AND ((e.recurrence::text='NONE' AND e."startDate" >= $4) OR (e.recurrence::text <> 'NONE' AND (e."recurrenceUntil" IS NULL OR e."recurrenceUntil" >= $4)))"#).bind(ctx.org).bind(opt_ids).bind(&last_target).bind(&ctx.today).fetch_all(&mut *ctx.tx).await?;
    let mut enabled = HashMap::new();
    for r in &rows {
        let team_id: String = r.try_get("teamId")?;
        if !enabled.contains_key(&team_id) {
            let state = store::team_features(ctx.tx, ctx.org, &team_id).await?;
            enabled.insert(team_id.clone(), state.enabled.get("team_events") == Some(&true));
        }
        if enabled.get(&team_id) != Some(&true) {
            continue;
        }
        let Some(opt_id) = r.try_get::<Option<String>, _>("reminderOptionId")? else {
            continue;
        };
        let Some(target) = targets.get(&opt_id) else {
            continue;
        };
        let spec_value = json!({ "startDate": r.try_get::<String,_>("startDate")?, "endDate": r.try_get::<String,_>("endDate")?, "startPart": r.try_get::<String,_>("startPart")?, "endPart": r.try_get::<String,_>("endPart")?, "recurrence": r.try_get::<String,_>("recurrence")?, "recurrenceInterval": r.try_get::<i32,_>("recurrenceInterval")?, "recurrenceUntil": r.try_get::<Option<String>,_>("recurrenceUntil")? });
        let occs = match generate_team_event_occurrences_value(&spec_value, &json!({ "start": target, "end": target }))
        {
            Ok(v) => v,
            Err(_) => {
                ctx.result.errors += 1;
                continue;
            }
        };
        let Some(occ) = occs.into_iter().find(|o| o.start_date.to_string() == *target) else {
            continue;
        };
        // Recipients: primary team OR membership overlapping occurrence date (startDate <= occ <= endDate, null bounds open)
        let recipients = sqlx::query_as::<_, (String, bool)>(r#"SELECT DISTINCT u.id,u."notifyReminders" FROM "User" u WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND (u."primaryTeamId"=$2 OR EXISTS(SELECT FROM "TeamMembership" m WHERE m."userId"=u.id AND m."teamId"=$2 AND (m."startDate" IS NULL OR m."startDate" < $3::date + INTERVAL '1 day') AND (m."endDate" IS NULL OR m."endDate" >= $3::date)))"#).bind(ctx.org).bind(&team_id).bind(PgCivil(occ.start_date)).fetch_all(&mut *ctx.tx).await?;
        let event_id: String = r.try_get("id")?;
        let url = format!(
            "/calendrier?{}",
            url::form_urlencoded::Serializer::new(String::new())
                .append_pair("mois", &target[..7])
                .append_pair("equipe", &team_id)
                .append_pair("jour", target)
                .finish()
        );
        for (uid, notify_rem) in recipients {
            ctx.send(
                &uid,
                notify_rem,
                "reminder_team_event",
                &format!("Événement d’équipe : {}", r.try_get::<String, _>("title")?),
                Some(&format!("{} · {}", r.try_get::<String, _>("team_name")?, occ.start_date)),
                Some(&url),
                Some(&format!("reminder:team-event:{event_id}:{}", occ.start_date)),
                None,
            )
            .await?;
        }
    }
    Ok(())
}

pub(super) async fn notify_missing_holiday_years(
    tx: &mut sqlx::PgConnection,
    organization_id: &str,
    now: DateTime<Utc>,
) -> Result<ReminderRunResult> {
    let mut res = ReminderRunResult { sent: 0, skipped: 0, errors: 0 };
    let today = civil_now(now, "Europe/Paris");
    if today[5..7].parse::<i32>().unwrap_or(0) < 10 {
        return Ok(res);
    }
    let year = today[..4].parse::<i32>().unwrap_or(0) + 1;
    let calendars = sqlx::query_as::<_, (String, String)>(r#"SELECT id,name FROM "HolidayCalendar" c WHERE c."organizationId"=$1 AND NOT EXISTS(SELECT FROM "Holiday" h WHERE h."holidayCalendarId"=c.id AND h.date >= $2 AND h.date <= $3)"#).bind(organization_id).bind(format!("{year}-01-01")).bind(format!("{year}-12-31")).fetch_all(&mut *tx).await?;
    if calendars.is_empty() {
        return Ok(res);
    }
    let managers = crate::web::acl::holders(tx, organization_id, "holiday.manage").await?;
    for (cid, cname) in &calendars {
        for mid in &managers {
            match crate::web::notify::notify(tx, organization_id, crate::web::notify::Notice { user_id: mid, kind: "holiday_year_missing", title: &format!("Jours fériés {year} à générer"), body: Some(&format!("Le calendrier « {cname} » ne contient encore aucun férié pour {year} : les demandes de {year} seront refusées tant qu’ils ne sont pas générés.")), url: Some("/admin/feries"), key: Some(&format!("holiday-year-missing:{cid}:{year}:{mid}")), email_request_id: None }).await {
                Ok(crate::web::notify::NotifyResult::Created) => res.sent += 1,
                Ok(_) => res.skipped += 1,
                Err(error) => return Err(error),
            }
        }
    }
    Ok(res)
}

pub(super) async fn notify_unfunded_next_exercise(
    tx: &mut sqlx::PgConnection,
    organization_id: &str,
    now: DateTime<Utc>,
) -> Result<ReminderRunResult> {
    let mut res = ReminderRunResult { sent: 0, skipped: 0, errors: 0 };
    let row = sqlx::query(r#"SELECT settings,timezone FROM "Organization" WHERE id=$1"#)
        .bind(organization_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(row) = row else { return Ok(res) };
    let settings: Value = row.try_get::<Option<Value>, _>("settings")?.unwrap_or_default();
    let tz: String = row.try_get("timezone")?;
    let config = Period::parse(&settings);
    let today = civil_now(now, &tz);
    let year = config.year(parse_civil(&today).unwrap_or_default()) + 1;
    let (next_start, _) = match config.bounds(year) {
        Ok(v) => v,
        Err(_) => return Ok(res),
    };
    if diff_days(&today, &next_start.to_string()) > 61 {
        return Ok(res);
    }
    let types = sqlx::query_as::<_, (String, String)>(r#"SELECT id,label FROM "LeaveType" lt WHERE lt."organizationId"=$1 AND lt.active AND lt."requiresBalance" AND NOT EXISTS(SELECT FROM "LeaveBalanceAccount" a JOIN "LeaveBalanceTransaction" tr ON tr."accountId"=a.id WHERE a."leaveTypeId"=lt.id AND a."periodStart"=$2 AND tr.type::text IN ('ALLOCATION','ACCRUAL','CARRYOVER','MIGRATION'))"#).bind(organization_id).bind(next_start.to_string()).fetch_all(&mut *tx).await?;
    if types.is_empty() {
        return Ok(res);
    }
    let allocators = crate::web::acl::holders(tx, organization_id, "balance.allocate").await?;
    for (tid, label) in &types {
        for aid in &allocators {
            match crate::web::notify::notify(tx, organization_id, crate::web::notify::Notice { user_id: aid, kind: "exercise_not_funded", title: &format!("Droits {year} à attribuer"), body: Some(&format!("Aucun droit {year} n’est encore attribué pour « {label} » : les demandes de {year} seront refusées faute de solde. Si ce type s’acquiert chaque mois, vérifiez les acquisitions prévues à partir du {next_start}.")), url: Some("/admin/soldes"), key: Some(&format!("exercise-not-funded:{tid}:{year}:{aid}")), email_request_id: None }).await {
                Ok(crate::web::notify::NotifyResult::Created) => res.sent += 1,
                Ok(_) => res.skipped += 1,
                Err(error) => return Err(error),
            }
        }
    }
    Ok(res)
}

pub(super) async fn run_all_reminders(pool: &sqlx::PgPool, now: DateTime<Utc>) -> Result<ReminderRunResult> {
    let mut total = ReminderRunResult { sent: 0, skipped: 0, errors: 0 };
    let orgs = sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Organization" ORDER BY id"#).fetch_all(pool).await?;
    for org in orgs {
        let args = (org, now);
        macro_rules! one {
            ($run:ident) => {
                total.add(&store::serializable(pool, &args, |tx, (org, now)| Box::pin($run(tx, org, *now))).await?);
            };
        }
        one!(run_reminders_for_organization);
        one!(notify_missing_holiday_years);
        one!(notify_unfunded_next_exercise);
    }
    Ok(total)
}

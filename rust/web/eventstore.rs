use super::*;
use chrono::NaiveDate;
use sqlx::Row;
use std::collections::HashSet;

#[derive(Clone)]
pub(super) struct EventRow {
    pub id: String,
    pub team_id: String,
    pub event_type_id: String,
    pub reminder_option_id: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub start_part: crate::duration::Part,
    pub end_part: crate::duration::Part,
    pub recurrence: crate::events::TeamEventRecurrence,
    pub recurrence_interval: i64,
    pub recurrence_until: Option<NaiveDate>,
}
pub(super) struct TypeRow {
    pub id: String,
    pub label: String,
    pub emoji: String,
    pub color: String,
    pub active: bool,
    pub sort_order: i64,
}
pub(super) struct ReminderRow {
    pub id: String,
    pub days_before: i64,
    pub label: String,
    pub active: bool,
    pub sort_order: i64,
}
pub(super) struct Window {
    pub start: NaiveDate,
    pub end: NaiveDate,
}
pub(super) struct WithOccurrence {
    pub event: std::sync::Arc<EventRow>,
    pub occurrence: crate::events::TeamEventOccurrence,
}

fn de(code: &'static str, msg: impl Into<String>) -> Problem {
    Problem::rule(StatusCode::BAD_REQUEST, code, msg)
}
fn domain_err(e: crate::DomainError) -> Problem {
    Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message)
}
pub(super) fn parse_part(s: &str) -> Result<crate::duration::Part> {
    match s {
        "FULL" => Ok(crate::duration::Part::Full),
        "MORNING" => Ok(crate::duration::Part::Morning),
        "AFTERNOON" => Ok(crate::duration::Part::Afternoon),
        _ => Err(Problem::internal()),
    }
}
fn parse_recurrence(s: &str) -> Result<crate::events::TeamEventRecurrence> {
    match s {
        "NONE" => Ok(crate::events::TeamEventRecurrence::None),
        "WEEKLY" => Ok(crate::events::TeamEventRecurrence::Weekly),
        "MONTHLY" => Ok(crate::events::TeamEventRecurrence::Monthly),
        "YEARLY" => Ok(crate::events::TeamEventRecurrence::Yearly),
        _ => Err(Problem::internal()),
    }
}
pub(super) fn part_name(p: crate::duration::Part) -> &'static str {
    match p {
        crate::duration::Part::Full => "FULL",
        crate::duration::Part::Morning => "MORNING",
        crate::duration::Part::Afternoon => "AFTERNOON",
    }
}
pub(super) fn recurrence_name(r: crate::events::TeamEventRecurrence) -> &'static str {
    match r {
        crate::events::TeamEventRecurrence::None => "NONE",
        crate::events::TeamEventRecurrence::Weekly => "WEEKLY",
        crate::events::TeamEventRecurrence::Monthly => "MONTHLY",
        crate::events::TeamEventRecurrence::Yearly => "YEARLY",
    }
}
fn date_str(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}
fn opt_date_str(d: Option<NaiveDate>) -> Option<String> {
    d.map(date_str)
}
fn event_row(r: &sqlx::postgres::PgRow) -> Result<EventRow> {
    Ok(EventRow {
        id: r.try_get("id")?,
        team_id: r.try_get("teamId")?,
        event_type_id: r.try_get("eventTypeId")?,
        reminder_option_id: r.try_get("reminderOptionId")?,
        title: r.try_get("title")?,
        description: r.try_get("description")?,
        start_date: r
            .try_get::<String, _>("startDate")?
            .parse()
            .map_err(|_| de("invalid_legacy_date", "Date invalide."))?,
        end_date: r
            .try_get::<String, _>("endDate")?
            .parse()
            .map_err(|_| de("invalid_legacy_date", "Date invalide."))?,
        start_part: parse_part(&r.try_get::<String, _>("startPart")?)?,
        end_part: parse_part(&r.try_get::<String, _>("endPart")?)?,
        recurrence: parse_recurrence(&r.try_get::<String, _>("recurrence")?)?,
        recurrence_interval: i64::from(r.try_get::<i32, _>("recurrenceInterval")?),
        recurrence_until: r
            .try_get::<Option<String>, _>("recurrenceUntil")?
            .map(|s| s.parse().map_err(|_| de("invalid_legacy_date", "Date invalide.")))
            .transpose()?,
    })
}
fn type_row(r: &sqlx::postgres::PgRow) -> Result<TypeRow> {
    Ok(TypeRow {
        id: r.try_get("id")?,
        label: r.try_get("label")?,
        emoji: r.try_get("emoji")?,
        color: r.try_get("color")?,
        active: r.try_get("active")?,
        sort_order: i64::from(r.try_get::<i32, _>("sortOrder")?),
    })
}
fn reminder_row(r: &sqlx::postgres::PgRow) -> Result<ReminderRow> {
    Ok(ReminderRow {
        id: r.try_get("id")?,
        days_before: i64::from(r.try_get::<i32, _>("daysBefore")?),
        label: r.try_get("label")?,
        active: r.try_get("active")?,
        sort_order: i64::from(r.try_get::<i32, _>("sortOrder")?),
    })
}
const EVENT_COLS: &str = r#""id","teamId","eventTypeId","reminderOptionId","title","description","startDate","endDate","startPart"::text,"endPart"::text,"recurrence"::text,"recurrenceInterval","recurrenceUntil""#;
const TYPE_COLS: &str = r#""id","label","emoji","color","active","sortOrder""#;
const REMINDER_COLS: &str = r#""id","daysBefore","label","active","sortOrder""#;

pub(super) fn validated_window(start: NaiveDate, end: NaiveDate) -> Result<Window> {
    if end < start {
        return Err(de("invalid_event_window", "La fenêtre du calendrier est inversée."));
    }
    Ok(Window { start, end })
}
pub(super) async fn require_active_permission(
    tx: &mut sqlx::PgConnection,
    u: &User,
    permission: &'static str,
) -> Result<HashSet<&'static str>> {
    let p = acl::effective(tx, u).await?;
    if !p.contains(permission) {
        return Err(Problem::denied("Vous n’avez pas accès aux événements de cette activité."));
    }
    Ok(p)
}
async fn require_management(tx: &mut sqlx::PgConnection, u: &User) -> Result<bool> {
    let p = acl::effective(tx, u).await?;
    let all = p.contains("calendar.event.manage.all");
    if !all && !p.contains("calendar.event.manage.team") {
        return Err(Problem::denied("Vous ne pouvez pas gérer les événements d’équipe."));
    }
    Ok(all)
}
async fn manageable_team(
    tx: &mut sqlx::PgConnection,
    u: &User,
    team_id: &str,
    manage_all: bool,
) -> Result<(String, String)> {
    let row = if manage_all {
        sqlx::query(r#"SELECT id,name FROM "Team" WHERE id=$1 AND "organizationId"=$2 AND active"#)
            .bind(team_id)
            .bind(&u.org)
            .fetch_optional(&mut *tx)
            .await?
    } else {
        sqlx::query(r#"SELECT id,name FROM "Team" WHERE id=$1 AND "organizationId"=$2 AND active AND ( "managerId"=$3 OR EXISTS(SELECT 1 FROM "TeamRuleEditor" e WHERE e."teamId"="Team".id AND e."userId"=$3 AND e.role::text IN ('OWNER','DEPUTY')) )"#).bind(team_id).bind(&u.org).bind(&u.id).fetch_optional(&mut *tx).await?
    };
    let Some(r) = row else {
        return Err(Problem::denied("Cette activité ne vous est pas assignée."));
    };
    Ok((r.try_get("id")?, r.try_get("name")?))
}
async fn require_enabled(tx: &mut sqlx::PgConnection, u: &User, id: &str) -> Result<()> {
    if store::team_features(tx, &u.org, id).await?.enabled.get("team_events") != Some(&true) {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "Les événements sont désactivés pour cette équipe.",
        ));
    }
    Ok(())
}
async fn require_configuration(
    tx: &mut sqlx::PgConnection,
    u: &User,
    data: &crate::events::NormalizedTeamEventInput,
) -> Result<(String, Option<String>)> {
    let t = sqlx::query_scalar::<_, String>(
        r#"SELECT id FROM "TeamEventType" WHERE id=$1 AND "organizationId"=$2 AND active"#,
    )
    .bind(&data.event_type_id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(tid) = t else {
        return Err(de(
            "invalid_event_type",
            "Le type d’événement est inactif ou n’appartient pas à votre organisation.",
        ));
    };
    let mut rid = None;
    if let Some(id) = &data.reminder_option_id {
        let found = sqlx::query_scalar::<_, String>(
            r#"SELECT id FROM "TeamEventReminderOption" WHERE id=$1 AND "organizationId"=$2 AND active"#,
        )
        .bind(id)
        .bind(&u.org)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(fid) = found else {
            return Err(de(
                "invalid_event_reminder",
                "Le rappel est inactif ou n’appartient pas à votre organisation.",
            ));
        };
        rid = Some(fid);
    }
    Ok((tid, rid))
}
fn expand(events: Vec<EventRow>, window: &Window) -> Vec<WithOccurrence> {
    let mut out: Vec<WithOccurrence> = Vec::new();
    for ev in events {
        let ev = std::sync::Arc::new(ev);
        let spec = crate::events::TeamEventRecurrenceSpec {
            start_date: ev.start_date,
            end_date: ev.end_date,
            start_part: ev.start_part,
            end_part: ev.end_part,
            recurrence: ev.recurrence,
            recurrence_interval: ev.recurrence_interval,
            recurrence_until: ev.recurrence_until,
        };
        let w = crate::events::EventWindow { start: window.start, end: window.end };
        if let Ok(occs) = crate::events::generate_team_event_occurrences(spec, w) {
            out.extend(occs.into_iter().map(|occurrence| WithOccurrence { event: ev.clone(), occurrence }));
        }
    }
    out.sort_by(|a, b| {
        a.occurrence
            .start_date
            .cmp(&b.occurrence.start_date)
            .then_with(|| part_name(a.occurrence.start_part).cmp(part_name(b.occurrence.start_part)))
            .then_with(|| a.event.title.cmp(&b.event.title))
    });
    out
}
fn normalize_event(input: Value) -> Result<crate::events::NormalizedTeamEventInput> {
    crate::events::normalize_team_event_input_value(&input).map_err(domain_err)
}
fn normalize_type(input: Value) -> Result<crate::events::TeamEventTypeInput> {
    crate::events::normalize_team_event_type_input_value(&input).map_err(domain_err)
}
fn normalize_reminder(input: Value) -> Result<crate::events::TeamEventReminderOptionInput> {
    crate::events::normalize_team_event_reminder_option_input_value(&input).map_err(domain_err)
}

pub(super) async fn create_team_event(tx: &mut sqlx::PgConnection, u: &User, input: Value) -> Result<EventRow> {
    let data = normalize_event(input)?;
    let manage_all = require_management(tx, u).await?;
    featureadmin::lock_feature_configuration(tx, &u.org).await?;
    let (team_id, _) = manageable_team(tx, u, &data.team_id, manage_all).await?;
    require_enabled(tx, u, &data.team_id).await?;
    let (event_type_id, reminder_option_id) = require_configuration(tx, u, &data).await?;
    let id = Uuid::new_v4().simple().to_string();
    let row = sqlx::query(&format!(r#"INSERT INTO "TeamEvent" ("id","organizationId","teamId","createdById","eventTypeId","reminderOptionId","title","description","startDate","endDate","startPart","endPart","recurrence","recurrenceInterval","recurrenceUntil","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::text::"DayPart",$12::text::"DayPart",$13::text::"TeamEventRecurrence",$14,$15,now(),now()) RETURNING {EVENT_COLS}"#))
        .bind(&id).bind(&u.org).bind(&team_id).bind(&u.id).bind(&event_type_id).bind(&reminder_option_id).bind(&data.title).bind(&data.description).bind(date_str(data.start_date)).bind(date_str(data.end_date)).bind(part_name(data.start_part)).bind(part_name(data.end_part)).bind(recurrence_name(data.recurrence)).bind(data.recurrence_interval).bind(opt_date_str(data.recurrence_until)).fetch_one(&mut *tx).await?;
    let ev = event_row(&row)?;
    notify::audit(tx, &u.org, Some(&u.id), "team_event.create", "team_event", &ev.id, json!({"teamId": team_id, "eventTypeId": ev.event_type_id, "reminderOptionId": ev.reminder_option_id, "startDate": date_str(ev.start_date), "endDate": date_str(ev.end_date), "recurrence": recurrence_name(ev.recurrence)})).await?;
    Ok(ev)
}
pub(super) async fn update_team_event(
    tx: &mut sqlx::PgConnection,
    u: &User,
    event_id: &str,
    input: Value,
) -> Result<EventRow> {
    let data = normalize_event(input)?;
    let manage_all = require_management(tx, u).await?;
    featureadmin::lock_feature_configuration(tx, &u.org).await?;
    let row = sqlx::query(&format!(r#"SELECT {EVENT_COLS} FROM "TeamEvent" WHERE id=$1 AND "organizationId"=$2"#))
        .bind(event_id)
        .bind(&u.org)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(row) = row else {
        return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Événement introuvable."));
    };
    let existing = event_row(&row)?;

    manageable_team(tx, u, &existing.team_id, manage_all).await?;
    if existing.team_id != data.team_id {
        require_enabled(tx, u, &existing.team_id).await?;
    }
    let target_team_id = if existing.team_id == data.team_id {
        existing.team_id.clone()
    } else {
        manageable_team(tx, u, &data.team_id, manage_all).await?.0
    };
    require_enabled(tx, u, &data.team_id).await?;
    let (event_type_id, reminder_option_id) = require_configuration(tx, u, &data).await?;
    let row = sqlx::query(&format!(r#"UPDATE "TeamEvent" SET "teamId"=$2,"eventTypeId"=$3,"reminderOptionId"=$4,"title"=$5,"description"=$6,"startDate"=$7,"endDate"=$8,"startPart"=$9::text::"DayPart","endPart"=$10::text::"DayPart","recurrence"=$11::text::"TeamEventRecurrence","recurrenceInterval"=$12,"recurrenceUntil"=$13,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$14 RETURNING {EVENT_COLS}"#))
        .bind(&existing.id).bind(&target_team_id).bind(&event_type_id).bind(&reminder_option_id).bind(&data.title).bind(&data.description).bind(date_str(data.start_date)).bind(date_str(data.end_date)).bind(part_name(data.start_part)).bind(part_name(data.end_part)).bind(recurrence_name(data.recurrence)).bind(data.recurrence_interval).bind(opt_date_str(data.recurrence_until)).bind(&u.org).fetch_one(&mut *tx).await?;
    let ev = event_row(&row)?;
    notify::audit(tx, &u.org, Some(&u.id), "team_event.update", "team_event", &ev.id, json!({"before": {"teamId": existing.team_id, "eventTypeId": existing.event_type_id, "reminderOptionId": existing.reminder_option_id, "startDate": date_str(existing.start_date), "endDate": date_str(existing.end_date), "recurrence": recurrence_name(existing.recurrence)}, "after": {"teamId": ev.team_id, "eventTypeId": ev.event_type_id, "reminderOptionId": ev.reminder_option_id, "startDate": date_str(ev.start_date), "endDate": date_str(ev.end_date), "recurrence": recurrence_name(ev.recurrence)}})).await?;
    Ok(ev)
}
pub(super) async fn delete_team_event(tx: &mut sqlx::PgConnection, u: &User, event_id: &str) -> Result<()> {
    let manage_all = require_management(tx, u).await?;
    let row = sqlx::query(&format!(r#"SELECT {EVENT_COLS} FROM "TeamEvent" WHERE id=$1 AND "organizationId"=$2"#))
        .bind(event_id)
        .bind(&u.org)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(row) = row else {
        return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Événement introuvable."));
    };
    let existing = event_row(&row)?;
    manageable_team(tx, u, &existing.team_id, manage_all).await?;
    sqlx::query(r#"DELETE FROM "TeamEvent" WHERE id=$1 AND "organizationId"=$2"#)
        .bind(&existing.id)
        .bind(&u.org)
        .execute(&mut *tx)
        .await?;
    notify::audit(tx, &u.org, Some(&u.id), "team_event.delete", "team_event", &existing.id, json!({"teamId": existing.team_id, "eventTypeId": existing.event_type_id, "reminderOptionId": existing.reminder_option_id, "startDate": date_str(existing.start_date), "endDate": date_str(existing.end_date)})).await?;
    Ok(())
}
pub(super) async fn managed_teams(tx: &mut sqlx::PgConnection, u: &User) -> Result<Vec<(String, String)>> {
    let all = require_management(tx, u).await?;
    Ok(sqlx::query_as(r#"SELECT t.id,t.name FROM "Team" t WHERE t."organizationId"=$1 AND t.active AND
  ($2 OR t."managerId"=$3 OR EXISTS(SELECT FROM "TeamRuleEditor" e WHERE e."teamId"=t.id AND e."userId"=$3 AND e.role IN ('OWNER','DEPUTY'))) ORDER BY t.name,t.id"#)
 .bind(&u.org).bind(all).bind(&u.id).fetch_all(tx).await?)
}
async fn load(
    tx: &mut sqlx::PgConnection,
    org: &str,
    teams: &[String],
    window: &Window,
) -> Result<Vec<WithOccurrence>> {
    let rows=sqlx::query(&format!(r#"SELECT {EVENT_COLS} FROM "TeamEvent" WHERE "organizationId"=$1 AND "teamId"=ANY($2) AND "startDate"<=$3 AND (recurrence!='NONE' OR "endDate">=$4) ORDER BY "startDate",title,id"#))
 .bind(org).bind(teams).bind(date_str(window.end)).bind(date_str(window.start)).fetch_all(tx).await?;
    let mut events = Vec::new();
    // Une ancienne date malformée ne doit pas rendre toute la période indisponible.
    for row in rows {
        match event_row(&row) {
            Ok(e) => events.push(e),
            Err(p) if p.3 == Some("invalid_legacy_date") => continue,
            Err(p) => return Err(p),
        }
    }
    Ok(expand(events, window))
}
pub(super) async fn managed(
    tx: &mut sqlx::PgConnection,
    u: &User,
    start: NaiveDate,
    end: NaiveDate,
    filter: Option<&str>,
) -> Result<(Vec<(String, String)>, Vec<WithOccurrence>)> {
    let window = validated_window(start, end)?;
    let teams = managed_teams(tx, u).await?;
    let ids =
        teams.iter().filter(|(id, _)| filter.is_none_or(|f| f == id)).map(|(id, _)| id.clone()).collect::<Vec<_>>();
    let events = load(tx, &u.org, &ids, &window).await?;
    Ok((teams, events))
}
pub(super) async fn visible_teams(
    tx: &mut sqlx::PgConnection,
    u: &User,
    all: bool,
    start: NaiveDate,
    end: NaiveDate,
    requested: Option<&[String]>,
) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar(r#"SELECT t.id FROM "Team" t JOIN "User" u ON u."organizationId"=t."organizationId" AND u.id=$2
 WHERE t."organizationId"=$1 AND t.active AND ($3::text[] IS NULL OR t.id=ANY($3)) AND
 ($4 OR t.id=u."primaryTeamId" OR t."managerId"=u.id OR EXISTS(SELECT FROM "TeamRuleEditor" e WHERE e."teamId"=t.id AND e."userId"=u.id)
 OR EXISTS(SELECT FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=u.id
 AND (m."startDate" IS NULL OR m."startDate"::date<=$6) AND (m."endDate" IS NULL OR m."endDate"::date>=$5))) ORDER BY t.name,t.id"#)
 .bind(&u.org).bind(&u.id).bind(requested).bind(all).bind(PgCivil(start)).bind(PgCivil(end)).fetch_all(tx).await?)
}
pub(super) async fn visible(
    tx: &mut sqlx::PgConnection,
    u: &User,
    window: &Window,
    scope: &str,
    requested: Option<&[String]>,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Vec<WithOccurrence>> {
    if scope == "OWN" {
        return Ok(Vec::new());
    }
    let p = acl::effective(tx, u).await?;
    let allowed = match scope {
        "FULL" => p.contains("calendar.view.all"),
        "TEAM" => p.contains("calendar.view.team") || p.contains("calendar.view.all"),
        _ => false,
    };
    if !allowed {
        return Err(Problem::denied("Le périmètre du calendrier n’est plus autorisé."));
    }
    let ids = visible_teams(tx, u, scope == "FULL", window.start, window.end, requested).await?;
    let features = store::features_by_team(tx, &u.org, &ids).await?;
    let today = now.with_timezone(&chrono_tz::Europe::Paris).date_naive();
    let mut events = load(tx, &u.org, &ids, window).await?;
    events.retain(|w| {
        w.occurrence.end_date < today
            || features.get(&w.event.team_id).is_some_and(|s| s.enabled.get("team_events") == Some(&true))
    });
    Ok(events)
}
pub(super) async fn list_team_event_configuration(
    tx: &mut sqlx::PgConnection,
    u: &User,
) -> Result<(Vec<TypeRow>, Vec<ReminderRow>)> {
    acl::effective(tx, u).await?;
    let rows = sqlx::query(&format!(
        r#"SELECT {TYPE_COLS} FROM "TeamEventType" WHERE "organizationId"=$1 ORDER BY "sortOrder" ASC, label ASC"#
    ))
    .bind(&u.org)
    .fetch_all(&mut *tx)
    .await?;
    let mut types = Vec::new();
    for r in rows {
        types.push(type_row(&r)?);
    }
    let rows = sqlx::query(&format!(r#"SELECT {REMINDER_COLS} FROM "TeamEventReminderOption" WHERE "organizationId"=$1 ORDER BY "sortOrder" ASC, "daysBefore" ASC"#)).bind(&u.org).fetch_all(&mut *tx).await?;
    let mut reminders = Vec::new();
    for r in rows {
        reminders.push(reminder_row(&r)?);
    }
    Ok((types, reminders))
}
pub(super) async fn create_team_event_type(tx: &mut sqlx::PgConnection, u: &User, input: Value) -> Result<TypeRow> {
    let data = normalize_type(input)?;
    require_active_permission(tx, u, "calendar.event.config").await?;
    let id = Uuid::new_v4().simple().to_string();
    let row = sqlx::query(&format!(r#"INSERT INTO "TeamEventType" ("id","organizationId","label","emoji","color","active","sortOrder","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,now(),now()) RETURNING {TYPE_COLS}"#)).bind(&id).bind(&u.org).bind(&data.label).bind(&data.emoji).bind(&data.color).bind(data.active).bind(data.sort_order).fetch_one(&mut *tx).await?;
    let t = type_row(&row)?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "team_event_type.create",
        "team_event_type",
        &t.id,
        json!({"label": t.label, "active": t.active, "sortOrder": t.sort_order}),
    )
    .await?;
    Ok(t)
}
pub(super) async fn update_team_event_type(
    tx: &mut sqlx::PgConnection,
    u: &User,
    type_id: &str,
    input: Value,
) -> Result<TypeRow> {
    let data = normalize_type(input)?;
    require_active_permission(tx, u, "calendar.event.config").await?;
    let row = sqlx::query(&format!(r#"SELECT {TYPE_COLS} FROM "TeamEventType" WHERE id=$1 AND "organizationId"=$2"#))
        .bind(type_id)
        .bind(&u.org)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(row) = row else {
        return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Type d’événement introuvable."));
    };
    let existing = type_row(&row)?;
    let row = sqlx::query(&format!(r#"UPDATE "TeamEventType" SET label=$2,emoji=$3,color=$4,active=$5,"sortOrder"=$6,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$7 RETURNING {TYPE_COLS}"#)).bind(&existing.id).bind(&data.label).bind(&data.emoji).bind(&data.color).bind(data.active).bind(data.sort_order).bind(&u.org).fetch_one(&mut *tx).await?;
    let t = type_row(&row)?;
    notify::audit(tx, &u.org, Some(&u.id), "team_event_type.update", "team_event_type", &t.id, json!({"before": {"label": existing.label, "active": existing.active, "sortOrder": existing.sort_order}, "after": {"label": t.label, "active": t.active, "sortOrder": t.sort_order}})).await?;
    Ok(t)
}
pub(super) async fn delete_team_event_type(tx: &mut sqlx::PgConnection, u: &User, type_id: &str) -> Result<()> {
    require_active_permission(tx, u, "calendar.event.config").await?;
    let row = sqlx::query(&format!(r#"SELECT {TYPE_COLS} FROM "TeamEventType" WHERE id=$1 AND "organizationId"=$2"#))
        .bind(type_id)
        .bind(&u.org)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(row) = row else {
        return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Type d’événement introuvable."));
    };
    let existing = type_row(&row)?;
    let count: i64 =
        sqlx::query_scalar(r#"SELECT COUNT(*) FROM "TeamEvent" WHERE "eventTypeId"=$1 AND "organizationId"=$2"#)
            .bind(&existing.id)
            .bind(&u.org)
            .fetch_one(&mut *tx)
            .await?;
    if count > 0 {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "event_type_in_use",
            "Ce type est utilisé. Désactivez-le pour préserver les événements existants.",
        ));
    }
    sqlx::query(r#"DELETE FROM "TeamEventType" WHERE id=$1 AND "organizationId"=$2"#)
        .bind(&existing.id)
        .bind(&u.org)
        .execute(&mut *tx)
        .await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "team_event_type.delete",
        "team_event_type",
        &existing.id,
        json!({"label": existing.label}),
    )
    .await?;
    Ok(())
}
pub(super) async fn create_team_event_reminder_option(
    tx: &mut sqlx::PgConnection,
    u: &User,
    input: Value,
) -> Result<ReminderRow> {
    let data = normalize_reminder(input)?;
    require_active_permission(tx, u, "calendar.event.config").await?;
    let id = Uuid::new_v4().simple().to_string();
    let row = sqlx::query(&format!(r#"INSERT INTO "TeamEventReminderOption" ("id","organizationId","daysBefore","label","active","sortOrder","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,now(),now()) RETURNING {REMINDER_COLS}"#)).bind(&id).bind(&u.org).bind(data.days_before).bind(&data.label).bind(data.active).bind(data.sort_order).fetch_one(&mut *tx).await?;
    let r = reminder_row(&row)?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "team_event_reminder.create",
        "team_event_reminder",
        &r.id,
        json!({"daysBefore": r.days_before, "label": r.label, "active": r.active}),
    )
    .await?;
    Ok(r)
}
pub(super) async fn update_team_event_reminder_option(
    tx: &mut sqlx::PgConnection,
    u: &User,
    option_id: &str,
    input: Value,
) -> Result<ReminderRow> {
    let data = normalize_reminder(input)?;
    require_active_permission(tx, u, "calendar.event.config").await?;
    let row = sqlx::query(&format!(
        r#"SELECT {REMINDER_COLS} FROM "TeamEventReminderOption" WHERE id=$1 AND "organizationId"=$2"#
    ))
    .bind(option_id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Rappel introuvable."));
    };
    let existing = reminder_row(&row)?;
    let row = sqlx::query(&format!(r#"UPDATE "TeamEventReminderOption" SET "daysBefore"=$2,label=$3,active=$4,"sortOrder"=$5,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$6 RETURNING {REMINDER_COLS}"#)).bind(&existing.id).bind(data.days_before).bind(&data.label).bind(data.active).bind(data.sort_order).bind(&u.org).fetch_one(&mut *tx).await?;
    let r = reminder_row(&row)?;
    notify::audit(tx, &u.org, Some(&u.id), "team_event_reminder.update", "team_event_reminder", &r.id, json!({"before": {"daysBefore": existing.days_before, "label": existing.label, "active": existing.active, "sortOrder": existing.sort_order}, "after": {"daysBefore": r.days_before, "label": r.label, "active": r.active, "sortOrder": r.sort_order}})).await?;
    Ok(r)
}
pub(super) async fn delete_team_event_reminder_option(
    tx: &mut sqlx::PgConnection,
    u: &User,
    option_id: &str,
) -> Result<()> {
    require_active_permission(tx, u, "calendar.event.config").await?;
    let row = sqlx::query(&format!(
        r#"SELECT {REMINDER_COLS} FROM "TeamEventReminderOption" WHERE id=$1 AND "organizationId"=$2"#
    ))
    .bind(option_id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Rappel introuvable."));
    };
    let existing = reminder_row(&row)?;
    let count: i64 =
        sqlx::query_scalar(r#"SELECT COUNT(*) FROM "TeamEvent" WHERE "reminderOptionId"=$1 AND "organizationId"=$2"#)
            .bind(&existing.id)
            .bind(&u.org)
            .fetch_one(&mut *tx)
            .await?;
    if count > 0 {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "event_reminder_in_use",
            "Ce rappel est utilisé. Désactivez-le pour préserver les événements existants.",
        ));
    }
    sqlx::query(r#"DELETE FROM "TeamEventReminderOption" WHERE id=$1 AND "organizationId"=$2"#)
        .bind(&existing.id)
        .bind(&u.org)
        .execute(&mut *tx)
        .await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "team_event_reminder.delete",
        "team_event_reminder",
        &existing.id,
        json!({"daysBefore": existing.days_before, "label": existing.label}),
    )
    .await?;
    Ok(())
}

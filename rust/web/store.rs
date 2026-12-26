//! Transaction PostgreSQL sérialisable. Une nouvelle tentative relit toutes les règles.
use super::*;
use crate::{duration, features};
use chrono::{Datelike, NaiveDate};
use sqlx::{PgConnection, PgPool, Row};
use std::{collections::BTreeSet, pin::Pin, time::Duration};

type Attempt<'a, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>;

pub(super) async fn serializable<A: Sync, T: Send>(
    db: &PgPool,
    args: &A,
    run: impl for<'a> Fn(&'a mut PgConnection, &'a A) -> Attempt<'a, T> + Sync,
) -> Result<T> {
    for n in 0..12 {
        let result = async {
            let mut tx = db.begin().await?;
            sqlx::query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE").execute(&mut *tx).await?;
            sqlx::query("SET LOCAL statement_timeout = '15s'").execute(&mut *tx).await?;
            let result = run(&mut tx, args).await?;
            tx.commit().await?;
            Ok(result)
        }
        .await;
        match result {
            Err(Problem(_, _, _, Some("concurrent_update"))) if n < 11 => {
                let delay = rand::random_range(0..(15u64 << n).min(400));
                tokio::time::sleep(Duration::from_millis(delay)).await;
            }
            other => return other,
        }
    }
    Err(Problem::internal())
}

pub(super) async fn personal_features(conn: &mut PgConnection, u: &User, lock: bool) -> Result<features::State> {
    user_features(conn, &u.org, &u.id, lock, true).await
}
pub(super) async fn user_features(
    conn: &mut PgConnection,
    org: &str,
    id: &str,
    lock: bool,
    actor: bool,
) -> Result<features::State> {
    if lock {
        featureadmin::lock_feature_configuration(conn, org).await?;
    }
    let row = sqlx::query(
        r#"SELECT u."primaryTeamId", t.id AS team, o."messagingEnabled",o."dailyMessagesEnabled",
        o."schoolHolidaysZone" IS NOT NULL AS school, f."legacyDefaults",f."values",f."disabledAt",f.version,
        g.overrides,g."disabledAt" AS disabled,g.version AS revision
        FROM "User" u JOIN "Organization" o ON o.id=u."organizationId"
        LEFT JOIN "OrganizationFeatureConfig" f ON f."organizationId"=o.id
        LEFT JOIN "Team" t ON t.id=u."primaryTeamId" AND t."organizationId"=o.id
        LEFT JOIN "TeamFeatureConfig" g ON g."teamId"=t.id AND g."organizationId"=o.id
        WHERE u.id=$1 AND o.id=$2 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND (NOT $3 OR NOT u."mustChangePassword")"#,
    )
    .bind(id)
    .bind(org).bind(actor)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or_else(|| Problem::denied("Ce compte ne permet plus de nouvelle action."))?;
    let team_id: Option<String> = row.try_get("team")?;
    if team_id != row.try_get::<Option<String>, _>("primaryTeamId")? {
        return Err(Problem::denied("L’équipe principale est introuvable."));
    }
    resolve_features(&row, team_id)
}

pub(super) async fn team_features(conn: &mut PgConnection, org: &str, id: &str) -> Result<features::State> {
    features_by_team(conn, org, &[id.to_owned()])
        .await?
        .remove(id)
        .ok_or_else(|| Problem::denied("Équipe introuvable."))
}
pub(super) async fn features_by_team(
    conn: &mut PgConnection,
    org: &str,
    ids: &[String],
) -> Result<std::collections::HashMap<String, features::State>> {
    let rows = sqlx::query(
        r#"SELECT t.id,o."messagingEnabled",o."dailyMessagesEnabled",o."schoolHolidaysZone" IS NOT NULL AS school,
    f."legacyDefaults",f."values",f."disabledAt",f.version,g.overrides,g."disabledAt" AS disabled,g.version AS revision
    FROM "Organization" o JOIN "Team" t ON t."organizationId"=o.id AND t.id=ANY($2)
    LEFT JOIN "OrganizationFeatureConfig" f ON f."organizationId"=o.id
    LEFT JOIN "TeamFeatureConfig" g ON g."teamId"=t.id AND g."organizationId"=o.id
    WHERE o.id=$1"#,
    )
    .bind(org)
    .bind(ids)
    .fetch_all(conn)
    .await?;
    rows.iter()
        .map(|row| {
            let id: String = row.try_get("id")?;
            let state = resolve_features(row, Some(id.clone()))?;
            Ok((id, state))
        })
        .collect()
}
fn resolve_features(row: &sqlx::postgres::PgRow, team_id: Option<String>) -> Result<features::State> {
    Ok(features::resolve(&feature_snapshot(row, team_id)?).state)
}

pub(super) fn feature_snapshot(row: &sqlx::postgres::PgRow, team_id: Option<String>) -> Result<features::Snapshot> {
    let value = |k: &str| row.try_get::<Option<Value>, _>(k).map(|v| v.unwrap_or_default());
    let defaults = value("legacyDefaults")?;
    let legacy = json!({
        "messaging":defaults["messaging"].as_bool().unwrap_or(row.try_get("messagingEnabled")?),
        "daily_messages":defaults["daily_messages"].as_bool().unwrap_or(row.try_get("dailyMessagesEnabled")?),
        "school_holidays":row.try_get::<bool,_>("school")?,
    });
    let settings = |values, disabled, version: &str| -> Result<features::Settings> {
        Ok(features::Settings {
            values: value(values)?,
            disabled_at: value(disabled)?,
            version: row.try_get::<Option<i32>, _>(version)?.unwrap_or(0),
        })
    };
    Ok(features::Snapshot {
        organization: settings("values", "disabledAt", "version")?,
        legacy,
        team_id,
        team: settings("overrides", "disabled", "revision")?,
    })
}

pub(super) async fn require_personal(conn: &mut PgConnection, u: &User, key: &str) -> Result<()> {
    if personal_features(conn, u, true).await?.enabled.get(key) != Some(&true) {
        let label = features::CATALOG.iter().find(|f| f.key == key).map_or("Cette fonctionnalité", |f| f.label);
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            format!(
                "La fonctionnalité « {label} » est désactivée pour ce périmètre. Les éléments déjà engagés restent consultables."
            ),
        ));
    }
    Ok(())
}

pub(super) async fn calendar(conn: &mut PgConnection, org: &str, user: &str) -> Result<String> {
    let row = sqlx::query(
        r#"SELECT u."siteId",s.name,s."holidayCalendarId",c.id
        FROM "User" u LEFT JOIN "Site" s ON s.id=u."siteId" AND s."organizationId"=u."organizationId"
        LEFT JOIN "HolidayCalendar" c ON c.id=s."holidayCalendarId" AND c."organizationId"=u."organizationId"
        WHERE u.id=$1 AND u."organizationId"=$2"#,
    )
    .bind(user)
    .bind(org)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND, "user_not_found", "Utilisateur introuvable."))?;
    if row.try_get::<Option<String>, _>("siteId")?.is_some() {
        if let Some(id) = row.try_get("id")? {
            return Ok(id);
        }
        if let Some(site) = row.try_get::<Option<String>, _>("name")?
            && row.try_get::<Option<String>, _>("holidayCalendarId")?.is_none()
        {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "site_holiday_calendar_missing",
                format!(
                    "Aucun calendrier de jours fériés n’est associé au site « {site} ». Contactez l’administration avant de calculer cette absence."
                ),
            ));
        }
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "site_holiday_calendar_mismatch",
            "Le calendrier de jours fériés du site appartient à une autre organisation. Corrigez la configuration du site.",
        ));
    }
    organization_calendar(conn, org).await
}
pub(super) async fn organization_calendar(conn: &mut PgConnection, org: &str) -> Result<String> {
    let ids = sqlx::query_scalar::<_, String>(
        r#"SELECT id FROM "HolidayCalendar" WHERE "organizationId"=$1 ORDER BY name LIMIT 2"#,
    )
    .bind(org)
    .fetch_all(&mut *conn)
    .await?;
    match ids.as_slice() {
        [id] => Ok(id.clone()),
        [] => Err(Problem::rule(
            StatusCode::CONFLICT,
            "holiday_calendar_missing",
            "Aucun calendrier de jours fériés n’est configuré. Contactez l’administration avant de calculer cette absence.",
        )),
        _ => Err(Problem::rule(
            StatusCode::CONFLICT,
            "holiday_calendar_ambiguous",
            "Plusieurs calendriers de jours fériés existent : rattachez l’utilisateur à un site pour choisir le bon.",
        )),
    }
}

pub(super) async fn holidays(
    conn: &mut PgConnection,
    org: &str,
    user: &str,
    start: NaiveDate,
    end: NaiveDate,
    required: bool,
) -> Result<BTreeSet<NaiveDate>> {
    let id = calendar(conn, org, user).await?;
    calendar_holidays(conn, org, &id, start, end, required).await
}
pub(super) async fn calendar_holidays(
    conn: &mut PgConnection,
    org: &str,
    id: &str,
    start: NaiveDate,
    end: NaiveDate,
    required: bool,
) -> Result<BTreeSet<NaiveDate>> {
    let rows = sqlx::query_scalar::<_, String>(
        r#"SELECT h.date FROM "Holiday" h JOIN "HolidayCalendar" c ON c.id=h."holidayCalendarId"
        WHERE c."organizationId"=$1 AND c.id=$2 AND h.date BETWEEN $3 AND $4"#,
    )
    .bind(org)
    .bind(id)
    .bind(format!("{:04}-01-01", start.year()))
    .bind(format!("{:04}-12-31", end.year()))
    .fetch_all(&mut *conn)
    .await?;
    let mut years = BTreeSet::new();
    let mut result = BTreeSet::new();
    for row in rows {
        let date = row.parse::<NaiveDate>().map_err(|_| Problem::internal())?;
        years.insert(date.year());
        if (start..=end).contains(&date) {
            result.insert(date);
        }
    }
    if required && let Some(year) = (start.year()..=end.year()).find(|y| !years.contains(y)) {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "holiday_year_missing",
            format!(
                "Les jours fériés de {year} ne sont pas encore générés pour ce calendrier. L’administration doit les générer (Administration → Jours fériés) avant de calculer cette absence."
            ),
        ));
    }
    Ok(result)
}
pub(super) async fn schedule(conn: &mut PgConnection, org: &str, user: &str) -> Result<Vec<duration::ScheduleDay>> {
    Ok(schedule_source(conn, org, user).await?.0)
}
pub(super) async fn schedule_source(
    conn: &mut PgConnection,
    org: &str,
    user: &str,
) -> Result<(Vec<duration::ScheduleDay>, bool)> {
    let rows=sqlx::query(r#"SELECT u."workScheduleId",s.id,d.weekday,d.working,d."morningWorking",d."afternoonWorking"
        FROM "User" u LEFT JOIN "WorkSchedule" s ON s.id=u."workScheduleId" AND s."organizationId"=u."organizationId"
        LEFT JOIN "WorkScheduleDay" d ON d."workScheduleId"=s.id WHERE u.id=$1 AND u."organizationId"=$2 ORDER BY d.weekday"#)
        .bind(user).bind(org).fetch_all(&mut *conn).await?;
    let first = rows
        .first()
        .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND, "user_not_found", "Utilisateur introuvable."))?;
    if first.try_get::<Option<String>, _>("workScheduleId")? != first.try_get::<Option<String>, _>("id")? {
        return Err(Problem::denied("Le rythme de travail ne correspond pas à cette organisation."));
    }
    let mut days = Vec::new();
    for row in rows {
        if let Some(weekday) = row.try_get::<Option<i32>, _>("weekday")? {
            days.push(duration::ScheduleDay {
                weekday: weekday.try_into().map_err(|_| Problem::internal())?,
                working: row.try_get("working")?,
                morning_working: row.try_get("morningWorking")?,
                afternoon_working: row.try_get("afternoonWorking")?,
            });
        }
    }
    let configured = !days.is_empty();
    if !configured {
        days = duration::default_schedule();
    }
    Ok((days, configured))
}

pub(super) async fn organization_features(tx: &mut PgConnection, org: &str) -> Result<features::State> {
    let row=sqlx::query(r#"SELECT o."messagingEnabled",o."dailyMessagesEnabled",o."schoolHolidaysZone" IS NOT NULL AS school,
           f."legacyDefaults",f."values",f."disabledAt",f.version,NULL::jsonb AS overrides,NULL::jsonb AS disabled,NULL::integer AS revision
           FROM "Organization" o LEFT JOIN "OrganizationFeatureConfig" f ON f."organizationId"=o.id WHERE o.id=$1"#).bind(org).fetch_one(&mut *tx).await?;
    resolve_features(&row, None)
}

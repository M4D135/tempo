//! Synchronisation locale des catalogues et saisies manuelles.
use super::*;
use crate::{holidays, school};
use axum::{Form, response::Redirect};
use chrono::{Datelike, NaiveDate, Utc};
use maud::{Markup, html};
use serde::Serialize;
use sqlx::{PgConnection, Row};
use std::collections::BTreeMap;

fn school_year(start: i32) -> Markup {
    html! { time { (start) } "-" time { (start + 1) } }
}

const ZONES: &[(&str, &str)] = &[
    ("metropole", "Métropole"),
    ("alsace-moselle", "Alsace-Moselle"),
    ("guadeloupe", "Guadeloupe"),
    ("guyane", "Guyane"),
    ("la-reunion", "La Réunion"),
    ("martinique", "Martinique"),
    ("mayotte", "Mayotte"),
    ("nouvelle-caledonie", "Nouvelle-Calédonie"),
    ("polynesie-francaise", "Polynésie française"),
    ("saint-barthelemy", "Saint-Barthélemy"),
    ("saint-martin", "Saint-Martin"),
    ("saint-pierre-et-miquelon", "Saint-Pierre-et-Miquelon"),
    ("wallis-et-futuna", "Wallis-et-Futuna"),
];
#[derive(Clone, Debug, Serialize)]
struct HolidaySyncResult {
    pub calendar_name: String,
    pub zone: String,
    pub zone_label: String,
    pub created: i64,
    pub updated: usize,
    pub unchanged: usize,
    pub removed: i64,
}

struct SyncFrenchHolidayInput {
    pub organization_id: String,
    pub actor_id: String,
    pub calendar_id: String,
    pub range: holidays::Years,
    pub zone: String,
}

async fn require_holiday_manager(tx: &mut sqlx::PgConnection, u: &User) -> Result<()> {
    if !super::acl::active_permissions(tx, &u.org, &u.id, true).await?.is_some_and(|p| p.contains("holiday.manage")) {
        return Err(Problem::denied("Gérer les jours fériés et vacances scolaires est réservé à l’administration."));
    }
    Ok(())
}

fn invalid() -> Problem {
    Problem::rule(StatusCode::BAD_REQUEST, "invalid_input", "Vérifiez les dates, la zone et le nom de la période.")
}
fn parse_civil(s: &str) -> Result<NaiveDate> {
    s.parse::<NaiveDate>().ok().filter(|d| s.len() == 10 && s == d.to_string()).ok_or_else(invalid)
}
fn zone_code(z: school::SchoolHolidayZone) -> &'static str {
    match z {
        school::SchoolHolidayZone::A => "A",
        school::SchoolHolidayZone::B => "B",
        school::SchoolHolidayZone::C => "C",
        school::SchoolHolidayZone::Corse => "CORSE",
    }
}

async fn sync_french_holiday_calendar(
    tx: &mut sqlx::PgConnection,
    input: SyncFrenchHolidayInput,
) -> Result<HolidaySyncResult> {
    let expected = holidays::catalogue(input.range, &input.zone)
        .map_err(|e| Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message))?;
    let zone_label = ZONES.iter().find(|(k, _)| *k == input.zone).ok_or_else(invalid)?.1;
    let calendar =
        sqlx::query(r#"SELECT id,name,"countryCode",zone FROM "HolidayCalendar" WHERE id=$1 AND "organizationId"=$2"#)
            .bind(&input.calendar_id)
            .bind(&input.organization_id)
            .fetch_optional(&mut *tx)
            .await?;
    let Some(calendar) = calendar else {
        return Err(Problem::rule(
            StatusCode::NOT_FOUND,
            "holiday_calendar_not_found",
            "Calendrier introuvable dans votre organisation.",
        ));
    };
    let cal_id: String = calendar.try_get("id")?;
    let cal_name: String = calendar.try_get("name")?;
    let country: String = calendar.try_get("countryCode")?;
    let previous_zone: String = calendar.try_get("zone")?;
    if !country.eq_ignore_ascii_case("FR") {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "holiday_calendar_country",
            format!("Le calendrier « {cal_name} » n’est pas configuré pour la France."),
        ));
    }
    let rows = sqlx::query(r#"SELECT id,date,name,source::text FROM "Holiday" WHERE "holidayCalendarId"=$1 AND date>=$2 AND date<=$3 ORDER BY date"#)
        .bind(&cal_id)
        .bind(format!("{:04}-01-01", input.range.start_year))
        .bind(format!("{:04}-12-31", input.range.end_year))
        .fetch_all(&mut *tx)
        .await?;
    let mut existing = Vec::new();
    for row in rows {
        let source_text: String = row.try_get("source")?;
        let source = match source_text.as_str() {
            "OFFICIAL_FR" => holidays::Source::OfficialFr,
            "MANUAL" => holidays::Source::Manual,
            "IMPORT" => holidays::Source::Import,
            _ => return Err(Problem::internal()),
        };
        existing.push(holidays::Existing {
            id: row.try_get("id")?,
            holiday: holidays::Holiday {
                date: parse_civil(&row.try_get::<String, _>("date")?)?,
                name: row.try_get("name")?,
            },
            source,
        });
    }
    let plan = holidays::sync(&existing, &expected, input.range)
        .map_err(|e| Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message))?;
    if !plan.conflicts.is_empty() {
        let preview = plan
            .conflicts
            .iter()
            .take(3)
            .map(|h| format!("{} ({})", h.holiday.date, h.holiday.name))
            .collect::<Vec<_>>()
            .join(", ");
        let suffix = if plan.conflicts.len() > 3 { "…" } else { "" };
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "holiday_sync_conflict",
            format!(
                "Génération interrompue : {} date(s) contiennent un jour manuel ou importé différent ({preview}{suffix}). Retirez ou renommez ces dates avant de relancer.",
                plan.conflicts.len()
            ),
        ));
    }
    let created = sqlx::query(
        r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name,source)
       SELECT id,$1,date,name,'OFFICIAL_FR' FROM unnest($2::text[],$3::text[],$4::text[]) AS days(id,date,name)"#,
    )
    .bind(&cal_id)
    .bind(plan.create.iter().map(|_| Uuid::new_v4().simple().to_string()).collect::<Vec<_>>())
    .bind(plan.create.iter().map(|h| h.date.to_string()).collect::<Vec<_>>())
    .bind(plan.create.iter().map(|h| &h.name).collect::<Vec<_>>())
    .execute(&mut *tx)
    .await?
    .rows_affected() as i64;
    for h in &plan.update {
        sqlx::query(
            r#"UPDATE "Holiday" SET name=$2, source=$3::text::"HolidaySource" WHERE id=$1 AND "holidayCalendarId"=$4"#,
        )
        .bind(&h.id)
        .bind(&h.holiday.name)
        .bind("OFFICIAL_FR")
        .bind(&cal_id)
        .execute(&mut *tx)
        .await?;
    }
    let removed = if plan.remove.is_empty() {
        0
    } else {
        let ids: Vec<String> = plan.remove.iter().map(|h| h.id.clone()).collect();
        let r = sqlx::query(r#"DELETE FROM "Holiday" WHERE id = ANY($1) AND "holidayCalendarId"=$2"#)
            .bind(&ids[..])
            .bind(&cal_id)
            .execute(&mut *tx)
            .await?;
        r.rows_affected() as i64
    };
    sqlx::query(r#"UPDATE "HolidayCalendar" SET zone=$2 WHERE id=$1 AND "organizationId"=$3"#)
        .bind(&cal_id)
        .bind(&input.zone)
        .bind(&input.organization_id)
        .execute(&mut *tx)
        .await?;
    super::notify::audit(
        tx,
        &input.organization_id,
        Some(&input.actor_id),
        "holidays.generate",
        "holiday_calendar",
        &cal_id,
        json!({
            "startYear": input.range.start_year,
            "endYear": input.range.end_year,
            "zone": input.zone,
            "previousZone": previous_zone,
            "created": created,
            "updated": plan.update.len(),
            "unchanged": plan.unchanged.len(),
            "removed": removed
        }),
    )
    .await?;
    Ok(HolidaySyncResult {
        calendar_name: cal_name,
        zone: input.zone.clone(),
        zone_label: zone_label.to_string(),
        created,
        updated: plan.update.len(),
        unchanged: plan.unchanged.len(),
        removed,
    })
}

pub(super) async fn org_zone(tx: &mut PgConnection, org: &str) -> Result<Option<String>> {
    Ok(sqlx::query_scalar(r#"SELECT "schoolHolidaysZone" FROM "Organization" WHERE id=$1"#)
        .bind(org)
        .fetch_one(tx)
        .await?)
}

#[derive(Default, Serialize, Clone, Copy)]
pub(super) struct Counts {
    created: u64,
    updated: u64,
    unchanged: u64,
    removed: u64,
}

pub(super) async fn sync_school(
    tx: &mut PgConnection,
    org: &str,
    zone: school::SchoolHolidayZone,
    year: Option<i32>,
) -> Result<Counts> {
    let mut counts = Counts::default();
    let code = zone_code(zone);
    let years = if let Some(y) = year {
        if !school::available_school_holiday_years(zone).contains(&y) {
            return Err(Problem::rule(
                StatusCode::BAD_REQUEST,
                "school_holidays_year_unavailable",
                "Aucun calendrier embarqué pour cette année scolaire. Ajoutez les périodes manuellement.",
            ));
        }
        vec![y]
    } else {
        counts.removed = sqlx::query(
            r#"DELETE FROM "SchoolHolidayPeriod" WHERE "organizationId"=$1 AND source='official_fr' AND zone<>$2"#,
        )
        .bind(org)
        .bind(code)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        school::available_school_holiday_years(zone)
    };
    for y in years {
        let seeds = school::official_school_holiday_periods(zone, y);
        let rows = sqlx::query_as::<_, (String, String, String, String, String, String)>(
            r#"SELECT id,name,"startDate","endDate",zone,source FROM "SchoolHolidayPeriod"
           WHERE "organizationId"=$1 AND "startDate" BETWEEN $2 AND $3"#,
        )
        .bind(org)
        .bind(format!("{y}-09-01"))
        .bind(format!("{}-08-31", y + 1))
        .fetch_all(&mut *tx)
        .await?;
        let mut existing = rows
            .into_iter()
            .map(|(id, name, start, end, z, source)| ((name, start), (id, end, z, source)))
            .collect::<BTreeMap<_, _>>();
        for seed in seeds {
            let start = seed.start_date.to_string();
            let end = seed.end_date.to_string();
            match existing.remove(&(seed.name.clone(), start.clone())) {
                None => {
                    sqlx::query(r#"INSERT INTO "SchoolHolidayPeriod"(id,"organizationId",name,zone,"startDate","endDate",source,"updatedAt")
                        VALUES($1,$2,$3,$4,$5,$6,'official_fr',now())"#).bind(Uuid::new_v4().simple().to_string()).bind(org)
                        .bind(seed.name).bind(code).bind(start).bind(end).execute(&mut *tx).await?;
                    counts.created += 1;
                }
                Some((id, d, z, s)) if s == "official_fr" && (d != end || z != code) => {
                    counts.updated += sqlx::query(
                        r#"UPDATE "SchoolHolidayPeriod" SET "endDate"=$3,zone=$4,"updatedAt"=now()
                       WHERE id=$1 AND "organizationId"=$2 AND source='official_fr'"#,
                    )
                    .bind(id)
                    .bind(org)
                    .bind(end)
                    .bind(code)
                    .execute(&mut *tx)
                    .await?
                    .rows_affected();
                }
                _ => counts.unchanged += 1,
            }
        }
        if year.is_none() {
            let ids = existing
                .into_values()
                .filter_map(|(id, _, z, s)| (s == "official_fr" && z == code).then_some(id))
                .collect::<Vec<_>>();
            counts.removed+=sqlx::query(r#"DELETE FROM "SchoolHolidayPeriod" WHERE "organizationId"=$1 AND source='official_fr' AND id=ANY($2)"#)
                .bind(org).bind(ids).execute(&mut *tx).await?.rows_affected();
        }
    }
    Ok(counts)
}

async fn set_school_holidays_zone(
    tx: &mut sqlx::PgConnection,
    u: &User,
    zone: Option<school::SchoolHolidayZone>,
) -> Result<()> {
    require_holiday_manager(tx, u).await?;
    let before = org_zone(tx, &u.org).await?;
    let after = zone.map(zone_code);
    sqlx::query(r#"UPDATE "Organization" SET "schoolHolidaysZone"=$2,"updatedAt"=now() WHERE id=$1"#)
        .bind(&u.org)
        .bind(after)
        .execute(&mut *tx)
        .await?;
    let sync = match zone {
        Some(z) => Some(sync_school(tx, &u.org, z, None).await?),
        None => None,
    };
    super::notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "school_holidays.zone",
        "organization",
        &u.org,
        json!({"before": before, "after": after, "sync": sync}),
    )
    .await?;
    Ok(())
}

async fn add_school_holiday_period(
    tx: &mut sqlx::PgConnection,
    u: &User,
    name: &str,
    start_date: &str,
    end_date: &str,
) -> Result<String> {
    require_holiday_manager(tx, u).await?;
    let seed = school::SchoolHolidayPeriodSeed {
        name: name.to_string(),
        start_date: parse_civil(start_date)?,
        end_date: parse_civil(end_date)?,
    };
    if let Err(e) = school::validate_school_holiday_period(&seed) {
        return Err(Problem::rule(StatusCode::BAD_REQUEST, "invalid_school_holiday_period", e.message));
    }
    let zone = org_zone(tx, &u.org)
        .await?
        .map(|z| if school::is_school_holiday_zone(&z) { z } else { "manual".to_string() })
        .unwrap_or_else(|| "manual".to_string());
    let id = Uuid::new_v4().simple().to_string();
    sqlx::query(r#"INSERT INTO "SchoolHolidayPeriod" ("id","organizationId",name,zone,"startDate","endDate",source,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6,'manual',now())"#)
        .bind(&id)
        .bind(&u.org)
        .bind(seed.name.trim())
        .bind(zone)
        .bind(start_date)
        .bind(end_date)
        .execute(&mut *tx)
        .await?;
    super::notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "school_holidays.add",
        "school_holiday_period",
        &id,
        json!({"name": seed.name.trim(), "startDate": start_date, "endDate": end_date}),
    )
    .await?;
    Ok(id)
}

async fn remove_school_holiday_period(tx: &mut sqlx::PgConnection, u: &User, period_id: &str) -> Result<()> {
    require_holiday_manager(tx, u).await?;
    let existing =
        sqlx::query(r#"SELECT id,name,"startDate" FROM "SchoolHolidayPeriod" WHERE id=$1 AND "organizationId"=$2"#)
            .bind(period_id)
            .bind(&u.org)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                Problem::rule(
                    StatusCode::NOT_FOUND,
                    "school_holiday_period_not_found",
                    "Période de vacances scolaires introuvable.",
                )
            })?;
    let id: String = existing.try_get("id")?;
    let name: String = existing.try_get("name")?;
    let start_date: String = existing.try_get("startDate")?;
    sqlx::query(r#"DELETE FROM "SchoolHolidayPeriod" WHERE id=$1 AND "organizationId"=$2"#)
        .bind(&id)
        .bind(&u.org)
        .execute(&mut *tx)
        .await?;
    super::notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "school_holidays.remove",
        "school_holiday_period",
        &id,
        json!({"name": name, "startDate": start_date}),
    )
    .await?;
    Ok(())
}

pub async fn sync_school_catalogs(c: &Config) -> std::result::Result<Value, &'static str> {
    let error = "Impossible de synchroniser les périodes scolaires.";
    let orgs = sqlx::query_scalar::<_, String>(
        r#"SELECT id FROM "Organization" WHERE "schoolHolidaysZone" IS NOT NULL ORDER BY id"#,
    )
    .fetch_all(&c.pool)
    .await
    .map_err(|_| error)?;
    let mut n = 0;
    let mut total = Counts::default();
    for org in orgs {
        let r = store::serializable(&c.pool, &org, |tx, org| {
            Box::pin(async move {
                let Some(zone) = org_zone(tx, org).await?.as_deref().and_then(school::SchoolHolidayZone::parse) else {
                    return Ok(None);
                };
                let counts = sync_school(tx, org, zone, None).await?;
                let mut data = json!(counts);
                data["zone"] = json!(zone_code(zone));
                notify::audit(tx, org, None, "school_holidays.catalog_sync", "organization", org, data).await?;
                Ok(Some(counts))
            })
        })
        .await
        .map_err(|_| error)?;
        if let Some(counts) = r {
            n += 1;
            total.created += counts.created;
            total.updated += counts.updated;
            total.unchanged += counts.unchanged;
            total.removed += counts.removed;
        }
    }
    let mut result = json!(total);
    result["organizations"] = json!(n);
    Ok(result)
}

type Data = BTreeMap<String, String>;
async fn change(tx: &mut PgConnection, u: &User, f: &Data) -> Result<()> {
    require_holiday_manager(tx, u).await?;
    let field = |key: &str| f.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()).ok_or_else(invalid);
    let year = |key| field(key)?.parse::<i32>().map_err(|_| invalid());
    let missing = || Problem::rule(StatusCode::NOT_FOUND, "holiday_not_found", "Jour férié ou calendrier introuvable.");
    match field("operation")? {
        "generate" => {
            let cal = field("calendarId")?;
            let zone = if let Ok(z) = field("zone") {
                z.to_string()
            } else {
                sqlx::query_scalar(r#"SELECT zone FROM "HolidayCalendar" WHERE id=$1 AND "organizationId"=$2"#)
                    .bind(cal)
                    .bind(&u.org)
                    .fetch_optional(&mut *tx)
                    .await?
                    .ok_or_else(missing)?
            };
            let start_year = year("startYear")?;
            let end_year = match (f.get("span").map(String::as_str), f.contains_key("endYear")) {
                (Some("1"), false) => start_year,
                (Some("3"), false) => start_year.checked_add(2).ok_or_else(invalid)?,
                (None, true) => year("endYear")?,
                _ => return Err(invalid()),
            };
            let range = holidays::Years { start_year, end_year };
            sync_french_holiday_calendar(
                tx,
                SyncFrenchHolidayInput {
                    organization_id: u.org.clone(),
                    actor_id: u.id.clone(),
                    calendar_id: cal.into(),
                    range,
                    zone,
                },
            )
            .await?;
        }
        "add" => {
            let cal = field("calendarId")?;
            let date = parse_civil(field("date")?)?;
            let name = field("name")?;
            if name.encode_utf16().count() > 80 {
                return Err(invalid());
            }
            let n = sqlx::query(
                r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name,source)
              SELECT $1,id,$4,$5,'MANUAL' FROM "HolidayCalendar" WHERE id=$2 AND "organizationId"=$3"#,
            )
            .bind(Uuid::new_v4().simple().to_string())
            .bind(cal)
            .bind(&u.org)
            .bind(date.to_string())
            .bind(name)
            .execute(&mut *tx)
            .await?;
            if n.rows_affected() != 1 {
                return Err(missing());
            }
            notify::audit(
                tx,
                &u.org,
                Some(&u.id),
                "holidays.add",
                "holiday_calendar",
                cal,
                json!({"name":name,"date":date}),
            )
            .await?;
        }
        "remove" => {
            let (cal,date)=sqlx::query_as::<_,(String,String)>(r#"DELETE FROM "Holiday" h USING "HolidayCalendar" c WHERE h.id=$1 AND h."holidayCalendarId"=c.id AND c."organizationId"=$2 RETURNING c.id,h.date"#)
                .bind(field("id")?).bind(&u.org).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
            notify::audit(tx, &u.org, Some(&u.id), "holidays.remove", "holiday_calendar", &cal, json!({"date":date}))
                .await?;
        }
        "school-zone" => {
            let value = f.get("zone").ok_or_else(invalid)?;
            let zone = if value.is_empty() {
                None
            } else {
                Some(school::SchoolHolidayZone::parse(value).ok_or_else(invalid)?)
            };
            set_school_holidays_zone(tx, u, zone).await?;
        }
        "school-generate" => {
            let zone =
                org_zone(tx, &u.org).await?.as_deref().and_then(school::SchoolHolidayZone::parse).ok_or_else(|| {
                    Problem::rule(
                        StatusCode::BAD_REQUEST,
                        "school_holidays_zone_required",
                        "Choisissez d’abord une zone scolaire.",
                    )
                })?;
            let y = year("schoolYear")?;
            let counts = sync_school(tx, &u.org, zone, Some(y)).await?;
            notify::audit(tx,&u.org,Some(&u.id),"school_holidays.generate","organization",&u.org,json!({"schoolYear":y,"zone":zone_code(zone),"created":counts.created,"updated":counts.updated,"unchanged":counts.unchanged})).await?;
        }
        "school-add" => {
            add_school_holiday_period(tx, u, field("name")?, field("startDate")?, field("endDate")?).await?;
        }
        "school-remove" => remove_school_holiday_period(tx, u, field("id")?).await?,
        _ => return Err(invalid()),
    }
    Ok(())
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Data>,
) -> Result<Response> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, f), |tx, (u, f)| Box::pin(change(tx, u, f))).await?;
    Ok(Redirect::to("/admin/feries").into_response())
}

pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;
    require_holiday_manager(&mut tx, &u).await?;
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    let y = today.year();
    let calendars = sqlx::query_as::<_, (String, String, String, String, Vec<String>)>(
        r#"SELECT c.id,c.name,c."countryCode",c.zone,
           ARRAY(SELECT s.name FROM "Site" s WHERE s."holidayCalendarId"=c.id
                  AND s."organizationId"=c."organizationId" ORDER BY s.name,s.id)
           FROM "HolidayCalendar" c WHERE c."organizationId"=$1 ORDER BY c.name,c.id"#,
    )
    .bind(&u.org)
    .fetch_all(&mut *tx)
    .await?;
    let days=sqlx::query_as::<_,(String,String,String,String,String)>(r#"SELECT h.id,c.id,h.date,h.name,h.source::text FROM "Holiday" h JOIN "HolidayCalendar" c ON h."holidayCalendarId"=c.id
        WHERE c."organizationId"=$1 AND h.date BETWEEN $2 AND $3 ORDER BY h.date"#)
        .bind(&u.org).bind(format!("{}-01-01",y-1)).bind(format!("{}-12-31",y+3)).fetch_all(&mut *tx).await?;
    let zone = org_zone(&mut tx, &u.org).await?.as_deref().and_then(school::SchoolHolidayZone::parse);
    let periods=sqlx::query_as::<_,(String,String,String,String,String)>(r#"SELECT id,name,"startDate","endDate",source FROM "SchoolHolidayPeriod" WHERE "organizationId"=$1 AND zone=$2 ORDER BY "startDate",name"#)
        .bind(&u.org).bind(zone.map(zone_code)).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let mut by_year = BTreeMap::new();
    for (id, calendar, date, name, source) in days {
        let date = parse_civil(&date).map_err(|_| Problem::internal())?;
        by_year.entry((calendar, date.year())).or_insert_with(Vec::new).push((id, date, name, source));
    }
    Ok(pages::layout(
        "Jours fériés",
        html! {
            (crate::web::pages::back_to_admin()) h1{"Jours fériés"}
            p{"Catalogue local officiel par zone française, sans dépendance réseau. Les dates manuelles restent distinctes et protégées."}
            section.school-holidays{
                div.school-description{
                    div{
                        h2{"Vacances scolaires"}
                        p{"Zones françaises A, B, C et Corse. Les calendriers apparaissent dans la vue calendrier dès qu’une zone est choisie."}
                    }
                    @if let Some(current)=school::SCHOOL_HOLIDAY_ZONES.iter().find(|z|zone==Some(z.id)){
                        span{(current.label)}
                    }
                }
                @if let Some(z)=zone{
                    @let status=school::school_holiday_catalog_status(z,today).map_err(|_|Problem::internal())?;
                    div.info-panel.warning[!status.target_available]{
                        (icons::icon("Info"))
                        div{
                            strong{(if status.target_available{"Catalogue officiel contrôlé"}else{"Mise à jour du catalogue requise"})}
                            p{
                                "L’année "(school_year(status.target_school_year))
                                @if status.target_available{
                                    " est disponible."
                                    @if let Some(year)=status.latest_available_year{" Dernière année embarquée : "(school_year(year))"."}
                                } @else{
                                    " n’est pas encore embarquée. Ajoutez ses périodes manuellement en attendant la prochaine mise à jour officielle."
                                }
                            }
                            @if status.provisional_summer_end{p{"La fin des grandes vacances reste provisoirement fixée au 31 août, jusqu’à la publication de la rentrée suivante."}}
                            @if !status.next_available{p{"L’année suivante n’est pas encore embarquée ; le contrôle de maintenance la signalera dès son apparition dans les données du ministère."}}
                            @if let Some(src)=status.source{p{"Source vérifiée le " time datetime=(src.checked_on){(pages::date_fr(&src.checked_on.to_string()))}" : " a href=(src.url) target="_blank" rel="noreferrer"{(src.label)}}}
                        }
                    }
                }
                div.school-years{
                form method="post"{
                    input type="hidden" name="operation" value="school-zone";
                    label{"Zone de l’organisation" select id="school-zone" name="zone"{
                        option value=""{"Désactivé"}
                        @for z in school::SCHOOL_HOLIDAY_ZONES{option value=(zone_code(z.id)) selected[zone==Some(z.id)]{(z.label)}}
                    }}
                    button id="save-school-zone"{"Enregistrer la zone"}
                }
                    @if let Some(z)=zone{
                        @for year in school::available_school_holiday_years(z){
                            form method="post"{
                                input type="hidden" name="schoolYear" value=(year);
                                button.secondary name="operation" value="school-generate"{(icons::icon("Sparkles")) span{"Générer "(school_year(year))}}
                            }
                        }
                    }
                }
                @if zone.is_some(){
                    form.school-add method="post"{
                        input aria-label="Nom de la période" name="name" placeholder="Nom (ex. Pont de mai)" maxlength="80" required;
                        input aria-label="Premier jour" type="date" name="startDate" required;
                        input aria-label="Dernier jour" type="date" name="endDate" required;
                        button.secondary name="operation" value="school-add"{(icons::icon("Plus"))"Ajouter"}
                    }
                    @if !periods.is_empty(){
                        ul.school-periods{
                            @for (id,name,start,end,source) in periods{
                                li{
                                    (icons::icon("CalendarOff"))
                                    p{(name) span{" · du " time datetime=(&start){(pages::date_fr(&start))}" au " time datetime=(&end){(pages::date_fr(&end))}}}
                                    small{(if source=="manual"{"Manuel"}else{"Officiel"})}
                                    form method="post"{
                                        input type="hidden" name="id" value=(id);
                                        button.secondary name="operation" value="school-remove" aria-label={"Retirer "(name)}{(icons::icon("Trash2"))}
                                    }
                                }
                            }
                        }
                    } @else {
                        p{"Aucune période enregistrée. Générez l’année scolaire courante ou ajoutez des périodes manuellement."}
                    }
                }
            }
            @if calendars.is_empty(){
                p.warning{"Aucun calendrier n’est configuré pour votre organisation. Créez et rattachez d’abord un calendrier à un site."}
            }
            @for (id,name,country,current,sites) in calendars{
                @let known=ZONES.iter().find(|(code,_)|current==*code);
                @let &(zone,label)=known.unwrap_or(&ZONES[0]);
                @let manual_only=!country.eq_ignore_ascii_case("fr");
                section.holiday-card{
                    div.school-description{
                        div{
                            h2{(name)}
                            p{@if sites.is_empty(){"Aucun site rattaché"}@else{"Appliqué aux sites : "(sites.join(", "))}}
                        }
                        div.holiday-tags{span{(country.to_uppercase())}span{(label)}}
                    }
                    @if known.is_none(){
                        p.warning{"La zone enregistrée « "(current)" » n’est pas reconnue. Choisissez une zone avant de synchroniser."}
                    }
                    div.holiday-tools{
                        form method="post"{
                            input type="hidden" name="calendarId" value=(id);
                            label{"Catalogue français" select name="zone" disabled[manual_only]{
                                @for &(code,label) in ZONES{option value=(code) selected[code==zone]{(label)}}
                            }}
                            label{"Dès" select name="startYear" disabled[manual_only]{
                                @for start in y-1..=y+2{option value=(start) selected[start==y]{(start)}}
                            }}
                            label{"Période" select name="span" disabled[manual_only]{
                                option value="1"{"1 an"}option value="3" selected{"3 ans"}
                            }}
                            button.secondary name="operation" value="generate" disabled[manual_only]{(icons::icon("Sparkles"))"Synchroniser"}
                        }
                        form method="post"{
                            input type="hidden" name="calendarId" value=(id);
                            label{"Ajouter un jour" input type="date" name="date" required;}
                            label{"Nom" input name="name" maxlength="80" placeholder="Pont de l’Ascension" required;}
                            button.secondary name="operation" value="add"{(icons::icon("Plus"))"Ajouter"}
                        }
                    }
                    @if manual_only{
                        p.warning{"La synchronisation officielle est réservée aux calendriers dont le pays est FR. Les ajouts manuels restent disponibles."}
                    }
                    p{"Période affichée : "(y-1)"–"(y+3)". La synchronisation met à jour uniquement la période choisie."}
                    div.holiday-years{
                        @for year in y-1..=y+3{
                            div.holiday-year{
                                h3{(year)}
                                @if let Some(entries)=by_year.remove(&(id.clone(),year)){
                                    ul{
                                        @for (key,date,title,source) in entries{
                                            (holiday_row(&key,date,&title,&source))
                                        }
                                    }
                                }@else{p{"Aucune date enregistrée."}}
                            }
                        }
                    }
                }
            }
        },
        true,
    ))
}

fn holiday_row(key: &str, date: NaiveDate, name: &str, source: &str) -> maud::Markup {
    let (label, detail) = match source {
        "OFFICIAL_FR" => ("Officiel", "catalogue officiel"),
        "IMPORT" => ("Import", "import"),
        _ => ("Manuel", "ajout manuel"),
    };
    let panel = format!("remove-holiday-{key}");
    let long = home::long_date(date);
    html! {
        li{
            span.holiday-entry-label title={(long)" — "(name)}{
                (long)" — "span{(name)}span.visually-hidden{" · "(detail)}
            }
            small aria-hidden="true"{(label)}
            button.secondary.holiday-remove type="button" popovertarget=(panel) aria-label={"Retirer "(name)" du "(long)} title="Retirer"{(icons::icon("Trash2"))}
            div.holiday-confirm popover id=(panel) role="dialog" aria-label={"Retirer "(name)" ?"}{
                p{(long)" — "(name)}
                form method="post"{
                    input type="hidden" name="id" value=(key);
                    "Retirer ?"
                    button name="operation" value="remove"{"Oui"}
                    button.secondary type="button" popovertarget=(panel) popovertargetaction="hide"{"Non"}
                }
            }
        }
    }
}

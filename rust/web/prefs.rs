use super::*;
use crate::calendar::{self, CalendarPageAccess as Access};
use axum::body::Bytes;
use chrono::{Datelike, Months, NaiveDate, Utc};
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use sqlx::PgConnection;

const KEYS: &[&str] = &[
    "cal:vue",
    "cal:equipe",
    "cal:annee:mode",
    "cal:annee:densite",
    "sidebar",
    "nav:ordre",
    "theme",
    "police",
    "nav:masques",
    "nav:liens",
    "accueil:ordre",
    "accueil:masques",
    "mes-conges:tab",
];
const INVALID: &str = "Préférence invalide.";
// Même encodage que les valeurs de cookies des clients historiques.
const ESCAPE: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'$')
    .add(b'%')
    .add(b'&')
    .add(b'+')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

fn validate(data: &Value) -> std::result::Result<(&str, &str), &'static str> {
    for (field, limit) in
        [("key", 40), ("value", 512), ("calendarMonth", 7), ("calendarVisibleStart", 10), ("calendarVisibleEnd", 10)]
    {
        if let Some(v) = data.get(field)
            && v.as_str().is_none_or(|v| v.encode_utf16().count() > limit)
        {
            return Err(INVALID);
        }
    }
    let key = data["key"].as_str().ok_or(INVALID)?;
    let value = data["value"].as_str().ok_or(INVALID)?;
    if !KEYS.contains(&key) {
        return Err("Préférence inconnue.");
    }
    if key != "nav:liens" && value.encode_utf16().count() > 400 {
        return Err("Cette préférence est trop longue pour être enregistrée.");
    }
    Ok((key, value))
}

fn dates(data: &Value, today: NaiveDate) -> Option<(NaiveDate, NaiveDate)> {
    let date = |s: &str| s.parse::<NaiveDate>().ok().filter(|d| s.len() == 10 && s == d.to_string());
    if let (Some(a), Some(b)) =
        (data["calendarVisibleStart"].as_str().and_then(date), data["calendarVisibleEnd"].as_str().and_then(date))
        && a <= b
    {
        return Some((a, b));
    }
    let first = match data["calendarMonth"].as_str() {
        Some(m) if m.len() == 7 && m.as_bytes()[4] == b'-' && m.bytes().filter(u8::is_ascii_digit).count() == 6 => {
            date(&format!("{m}-01"))?
        }
        _ => today.with_day(1)?,
    };
    Some((first, first.checked_add_months(Months::new(1))?.pred_opt()?))
}

pub(super) async fn team_scope(
    tx: &mut PgConnection,
    u: &User,
    start: NaiveDate,
    end: NaiveDate,
) -> Result<(Access, Vec<String>)> {
    let p = acl::effective(tx, u).await?;
    let access = calendar::calendar_page_access(p.contains("calendar.view.all"), p.contains("calendar.view.team"));
    if access == Access::None {
        return Ok((access, Vec::new()));
    }
    let ids = sqlx::query_scalar(
        r#"SELECT t.id FROM "Team" t JOIN "User" u ON u.id=$2 AND u."organizationId"=t."organizationId"
    WHERE t."organizationId"=$1 AND t.active AND ($3 OR t.id=u."primaryTeamId" OR t."managerId"=$2
      OR EXISTS(SELECT FROM "TeamRuleEditor" e WHERE e."teamId"=t.id AND e."userId"=$2)
      OR EXISTS(SELECT FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=$2
        AND (m."startDate" IS NULL OR m."startDate"::date<=$5) AND (m."endDate" IS NULL OR m."endDate"::date>=$4)))
    ORDER BY t.name,t.id"#,
    )
    .bind(&u.org)
    .bind(&u.id)
    .bind(access == Access::All)
    .bind(start)
    .bind(end)
    .fetch_all(tx)
    .await?;
    Ok((access, ids))
}

fn reject(reason: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({"ok":false,"error":reason}))).into_response()
}

pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    body: Bytes,
) -> Result<Response> {
    let data: Value = serde_json::from_slice(&body).unwrap_or_default();
    let (key, value) = match validate(&data) {
        Ok(v) => v,
        Err(e) => return Ok(reject(e)),
    };
    let u = User::require(u)?;
    let conf = &app.config;
    let normalized = match key {
        "cal:vue" => {
            let Some(choice) = calendar::parse_calendar_choice(Some(value)) else {
                return Ok(reject("Affichage du calendrier inconnu."));
            };
            let v = calendar::encode_calendar_choice(&choice);
            let result=sqlx::query(r#"UPDATE "User" SET "calendarView"=$3,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL AND NOT "mustChangePassword""#)
                .bind(&u.id).bind(&u.org).bind(&v).execute(&conf.pool).await?;
            if result.rows_affected() != 1 {
                return Err(Problem::denied("Compte inactif."));
            }
            v
        }
        "cal:equipe" => {
            let Some((from, to)) = dates(&data, Utc::now().with_timezone(&u.zone).date_naive()) else {
                return Ok(reject(INVALID));
            };
            let saved=store::serializable(&conf.pool,&(u,from,to,value.to_string()),|tx,(u,a,b,value)|Box::pin(async move{
                let (access,ids)=team_scope(tx,u,*a,*b).await?;
                if access==Access::None{return Ok(None);}
                let (account_team_id,primary_team_id)=sqlx::query_as::<_,(Option<String>,Option<String>)>(r#"SELECT "calendarTeamId","primaryTeamId" FROM "User" WHERE id=$1 AND "organizationId"=$2 FOR UPDATE"#)
                    .bind(&u.id).bind(&u.org).fetch_one(&mut *tx).await?;
                let choice=calendar::resolve_calendar_team(&calendar::ResolveCalendarTeamInput{access,allowed_team_ids:ids,requested_team:Some(value.clone()),account_team_id,primary_team_id,saved_team:None,allow_my_teams:true});
                sqlx::query(r#"UPDATE "User" SET "calendarTeamId"=$3,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2"#)
                    .bind(&u.id).bind(&u.org).bind(&choice.team_id).execute(tx).await?;
                Ok(Some(choice.team_id.unwrap_or_else(||if choice.my_teams{calendar::CALENDAR_MY_TEAMS.into()}else if access==Access::All{"toutes".into()}else{String::new()})))
            })).await?;
            let Some(v) = saved else { return Ok(reject("Aucune équipe accessible pour cette période.")) };
            v
        }
        _ => value.into(),
    };
    let ttl = if key == "cal:equipe" && normalized.is_empty() { 0 } else { 365 * 24 * 3600 };
    let cookie = format!(
        "tempo:pref:{key}={}; Path=/; Max-Age={ttl}; HttpOnly; SameSite=Lax{}",
        utf8_percent_encode(&normalized, ESCAPE),
        if conf.secure { "; Secure" } else { "" }
    );
    Ok(([(header::SET_COOKIE, cookie)], Json(json!({"ok":true}))).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn month_and_explicit_dates() {
        let now = NaiveDate::from_ymd_opt(2024, 2, 7).unwrap();
        assert_eq!(dates(&Value::Null, now).unwrap().1.day(), 29);
        assert!(dates(&json!({"calendarMonth":"2025-13"}), now).is_none());
        let d = dates(&json!({"calendarVisibleStart":"2025-12-29","calendarVisibleEnd":"2026-01-04"}), now).unwrap();
        assert_eq!((d.1 - d.0).num_days(), 6);
        for bad in [
            json!({"key":"sidebar","value":false}),
            json!({"key":"nav:ordre","value":"💡".repeat(201)}),
            json!({"key":"theme","value":"ok","calendarMonth":null}),
        ] {
            assert!(validate(&bad).is_err());
        }
        assert!(validate(&json!({"key":"nav:liens","value":"a".repeat(512)})).is_ok());
    }
}

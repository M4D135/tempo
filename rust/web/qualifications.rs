//! Historique des qualifications. Une suppression dans le formulaire clôture
//! la validité sans réécrire les périodes antérieures au jour de l’opération.
use super::{fields::Fields, *};
use crate::coverage::{SkillValidityPeriod as Period, parse_skill_validity, skill_has_present_or_future_validity};
use axum::{Form, response::Redirect};
use chrono::{NaiveDate, Utc};
use sqlx::{PgConnection, Row};
use std::collections::{BTreeMap, BTreeSet};

mod views;
pub(super) use views::page;
fn invalid(msg: impl Into<String>) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_skill_validity", msg)
}
fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "skill_not_found", "Compétence ou qualification introuvable.")
}
fn stale() -> Problem {
    Problem::rule(
        StatusCode::CONFLICT,
        "stale_skill_validity",
        "Cette qualification a changé. Rechargez ses dates avant de modifier.",
    )
}
fn periods(value: &Value) -> Result<Option<Vec<Period>>> {
    parse_skill_validity(value).map_err(invalid)
}
fn updated(old: &Value, selected: bool, today: NaiveDate) -> Result<Option<Value>> {
    let date = today.to_string();
    if selected {
        if skill_has_present_or_future_validity(old, &date) {
            return Ok(None);
        }
        let mut entries = periods(old)?.unwrap_or_default();
        entries.push(Period { starts_on: Some(date), ends_on: None });
        let value = json!(entries);
        periods(&value)?;
        return Ok(Some(value));
    }
    let yesterday = today.pred_opt().ok_or_else(Problem::internal)?.to_string();
    let mut entries = periods(old)?.unwrap_or_else(|| vec![Period { starts_on: None, ends_on: None }]);
    let previous = entries.clone();
    entries.retain(|p| p.starts_on.as_ref().is_none_or(|s| s <= &yesterday));
    for p in &mut entries {
        if p.ends_on.as_ref().is_none_or(|e| e > &yesterday) {
            p.ends_on = Some(yesterday.clone())
        }
    }
    Ok((entries != previous).then(|| json!(entries)))
}
async fn access(tx: &mut PgConnection, u: &User) -> Result<()> {
    if !acl::effective(tx, u).await?.contains("skill.manage") {
        return Err(Problem::denied("La gestion des compétences nécessite une autorisation."));
    }
    Ok(())
}
async fn lock(tx: &mut PgConnection, u: &User, ids: &[String]) -> Result<BTreeSet<String>> {
    featureadmin::lock_feature_configuration(tx, &u.org).await?;
    let rows=sqlx::query_as::<_,(String,bool)>(r#"SELECT id,status='ACTIVE' AND "deletedAt" IS NULL FROM "User" WHERE "organizationId"=$1 AND (id=$2 OR id=ANY($3)) ORDER BY id FOR UPDATE"#)
        .bind(&u.org).bind(&u.id).bind(ids).fetch_all(&mut *tx).await?;
    access(tx, u).await?;
    Ok(rows.into_iter().filter_map(|(id, active)| active.then_some(id)).collect())
}
async fn revision(
    tx: &mut PgConnection,
    u: &User,
    user: &str,
    skill: &str,
    version: i32,
    value: &Value,
    initial: bool,
) -> Result<()> {
    let n=sqlx::query(r#"INSERT INTO "UserSkillRevision"(id,"organizationId","userId","skillId",version,validity,"changedById") VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT ("userId","skillId",version) DO NOTHING"#)
        .bind(Uuid::new_v4().simple().to_string()).bind(&u.org).bind(user).bind(skill).bind(version).bind((!value.is_null()).then_some(value)).bind(&u.id).execute(tx).await?.rows_affected();
    if n == 0 && !initial {
        return Err(stale());
    }
    Ok(())
}
async fn revise(
    tx: &mut PgConnection,
    u: &User,
    user: &str,
    skill: &str,
    version: i32,
    old: &Value,
    new: &Value,
) -> Result<()> {
    let next = version.checked_add(1).ok_or_else(stale)?;
    revision(tx, u, user, skill, version, old, true).await?;
    let n = sqlx::query(
        r#"UPDATE "UserSkill" SET validity=$4,version=version+1 WHERE "userId"=$1 AND "skillId"=$2 AND version=$3"#,
    )
    .bind(user)
    .bind(skill)
    .bind(version)
    .bind((!new.is_null()).then_some(new))
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if n != 1 {
        return Err(stale());
    }
    revision(tx, u, user, skill, next, new, false).await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "skill.validity_changed",
        "Skill",
        skill,
        json!({"userId":user,"version":next,"periodCount":new.as_array().map(Vec::len)}),
    )
    .await
}
async fn change(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<()> {
    let user = f.text("userId", 128, true)?;
    let skill = f.text("skillId", 128, true)?;
    let expected = f.number("expectedVersion", 1, i32::MAX)?;
    let value = if f.enabled("unbounded") {
        Value::Null
    } else {
        let mut entries = Vec::new();
        let starts = f.all("startsOn");
        let ends = f.all("endsOn");
        if starts.len() != ends.len() {
            return Err(invalid("Dates incomplètes."));
        }
        for (start, end) in starts.into_iter().zip(ends) {
            if start.is_empty() && end.is_empty() {
                continue;
            }
            entries.push(Period {
                starts_on: (!start.is_empty()).then(|| start.to_owned()),
                ends_on: (!end.is_empty()).then(|| end.to_owned()),
            });
        }
        json!(periods(&json!(entries))?)
    };
    lock(tx, u, &[user.to_owned()]).await?;
    let (version,old)=sqlx::query_as::<_,(i32,Option<Value>)>(r#"SELECT a.version,a.validity FROM "UserSkill" a JOIN "Skill" s ON a."skillId"=s.id JOIN "User" p ON p.id=a."userId" AND p."organizationId"=s."organizationId" WHERE s."organizationId"=$1 AND a."userId"=$2 AND a."skillId"=$3 AND p."deletedAt" IS NULL FOR UPDATE OF a"#)
        .bind(&u.org).bind(user).bind(skill).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
    if version != expected {
        return Err(stale());
    }
    revise(tx, u, user, skill, version, &old.unwrap_or(Value::Null), &value).await
}
async fn definition(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<()> {
    let name = f.text("name", 80, true)?;
    let description = f.text("description", 400, false)?;
    let criticality = f.number("criticality", 1, 3)?;
    let minimum = f.number("minimumAvailable", 0, 100)?;
    let mode = periodadmin::mode(f)?;
    let selected = f.ids("holderIds");
    if selected.len() > 1000 {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "too_many_holders",
            "Une compétence accepte au maximum 1 000 détenteurs.",
        ));
    }
    let create = f.get("id").is_empty();
    let id = if create { Uuid::new_v4().simple().to_string() } else { f.get("id").to_owned() };
    let previous=sqlx::query_as::<_,(String,i32,Option<Value>)>(r#"SELECT a."userId",a.version,a.validity FROM "UserSkill" a JOIN "Skill" s ON s.id=a."skillId" JOIN "User" p ON p.id=a."userId" AND p."organizationId"=s."organizationId" WHERE s.id=$1 AND s."organizationId"=$2"#)
        .bind(&id).bind(&u.org).fetch_all(&mut *tx).await?.into_iter().map(|(user,v,data)|(user,(v,data.unwrap_or(Value::Null)))).collect::<BTreeMap<_,_>>();
    let ids = selected.iter().chain(previous.keys()).cloned().collect::<Vec<_>>();
    let active = lock(tx, u, &ids).await?;
    if selected.iter().any(|id| !active.contains(id)) {
        return Err(Problem::denied("Un détenteur est introuvable ou inactif dans cette organisation."));
    }
    let sql = if create {
        r#"INSERT INTO "Skill"(id,"organizationId",name,description,criticality,"minimumAvailable",mode,active) VALUES($1,$2,$3,NULLIF($4,''),$5,$6,$7::text::"RuleMode",$8)"#
    } else {
        r#"UPDATE "Skill" SET name=$3,description=NULLIF($4,''),criticality=$5,"minimumAvailable"=$6,mode=$7::text::"RuleMode",active=$8 WHERE id=$1 AND "organizationId"=$2"#
    };
    let n = sqlx::query(sql)
        .bind(&id)
        .bind(&u.org)
        .bind(name)
        .bind(description)
        .bind(criticality)
        .bind(minimum)
        .bind(mode)
        .bind(f.enabled("active"))
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if n != 1 {
        return Err(missing());
    }
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    for (user, (version, old)) in &previous {
        if active.contains(user)
            && let Some(value) = updated(old, selected.binary_search(user).is_ok(), today)?
        {
            revise(tx, u, user, &id, *version, old, &value).await?;
        }
    }
    let first = json!([{"startsOn":today.to_string(),"endsOn":null}]);
    for user in selected.iter().filter(|s| !previous.contains_key(*s)) {
        sqlx::query(r#"INSERT INTO "UserSkill"("userId","skillId",validity) VALUES($1,$2,$3)"#)
            .bind(user)
            .bind(&id)
            .bind(&first)
            .execute(&mut *tx)
            .await?;
        revision(tx, u, user, &id, 1, &first, false).await?;
    }
    let event = if create { "skill.create" } else { "skill.update" };
    notify::audit(tx, &u.org, Some(&u.id), event, "skill", &id, json!({"name":name,"holders":selected.len()})).await
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    headers: HeaderMap,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let interactive =
        f.get("action") == "validity" && headers.get(header::ACCEPT).is_some_and(|s| s == "application/json");
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, f), |tx, (u, f)| {
        Box::pin(async move {
            match f.get("action") {
                "validity" => change(tx, u, f).await,
                "definition" => definition(tx, u, f).await,
                _ => Err(invalid("Opération inconnue.")),
            }
        })
    })
    .await?;
    if interactive {
        return Ok(Json(json!({"saved":true})).into_response());
    }
    Ok(Redirect::to("/admin/competences").into_response())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn closing_and_renewing_preserves_the_past() {
        let day = NaiveDate::from_ymd_opt(2032, 3, 1).unwrap();
        let old = json!([{"startsOn":null,"endsOn":"2032-01-08"},{"startsOn":"2032-02-01","endsOn":null}]);
        let closed = updated(&old, false, day).ok().flatten().unwrap();
        assert_eq!(closed[0], old[0]);
        assert_eq!(closed[1]["endsOn"], "2032-02-29");
        assert!(updated(&closed, false, day).ok().flatten().is_none());
        let open = updated(&closed, true, day).ok().flatten().unwrap();
        assert_eq!(open[2]["startsOn"], "2032-03-01");
    }
}

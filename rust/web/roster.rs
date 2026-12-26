//! Paramétrage des horaires avec révisions immuables et affectations versionnées.
use super::{
    fields::Fields,
    planstore::{self as db, civil, domain},
    *,
};
use crate::planning::{PlanningCycleAssignment as Assignment, validate_planning_range};
use crate::planning_settings::*;
use axum::{Form, extract::Path, response::Redirect};
use chrono::{NaiveDate, Utc};
use sqlx::PgConnection;
use std::collections::BTreeSet;
pub(super) mod editor;
pub(super) mod groups;
pub(super) mod setup;
mod views;
pub(super) use views::page;
fn invalid(s: impl Into<String>) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_settings", s)
}
fn conflict(code: &'static str, s: &'static str) -> Problem {
    Problem::rule(StatusCode::CONFLICT, code, s)
}
fn route(team: &str) -> String {
    format!("/admin/equipes/{team}/organisation")
}

async fn revision(tx: &mut PgConnection, u: &User, id: &str, f: &Fields) -> Result<Response> {
    db::lock(tx, u, id, &[], None).await?;
    let revs = db::revisions(tx, &u.org, id).await?;
    let head = db::head(&revs);
    if head != f.number("expectedVersion", 0, i32::MAX - 1)? {
        return Err(conflict("stale_config", "Les paramètres ont changé. Rechargez la page."));
    }
    let effective = civil(f.get("effectiveFrom"))?;
    let settings = editor::parse(f)?;
    let today = db::today(&settings.timezone)?;
    validate_planning_range(effective, effective, Some(today)).map_err(domain)?;
    let skills = settings
        .positions
        .iter()
        .flat_map(|p| &p.skill_ids)
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let n = sqlx::query_scalar::<_, i64>(
        r#"SELECT count(*) FROM "Skill" WHERE "organizationId"=$1 AND id=ANY($2) AND active"#,
    )
    .bind(&u.org)
    .bind(&skills)
    .fetch_one(&mut *tx)
    .await?;
    if n != skills.len() as i64 {
        return Err(Problem::denied("Une compétence sélectionnée est absente ou inactive dans l’organisation."));
    }
    let mut warnings = Vec::new();
    if let Some(later) = revs.iter().map(|r| r.effective_from).filter(|d| *d > effective).min() {
        warnings
            .push(format!("Une révision déjà programmée reprendra la main le {}.", pages::date_fr(&later.to_string())));
    }
    if let Ok(before) = planning_settings_at(&revs, effective) {
        let shifted = shifted_cycle_codes(before, &settings);
        if !shifted.is_empty() {
            let assignments = db::assignments(tx, &u.org, id, Some(effective), None).await?;
            let n = assignments.iter().filter(|a| shifted.contains(&a.data.cycle_code)).count();
            if n > 0 {
                warnings.push(format!(
                    "Le changement d’ancre ou de séquence décale {n} affectation(s) à compter du {}.",
                    pages::date_fr(&effective.to_string())
                ))
            }
        }
    }
    let mut audit = json!({"version":head+1,"effectiveFrom":effective});
    if !warnings.is_empty() {
        if !f.enabled("confirm") {
            return Ok(views::confirmation(id, head, effective, &settings, &warnings));
        }
        audit["confirmedWarnings"] = json!(warnings);
    }
    let mode = if settings.mode == PlanningMode::Cycle { "CYCLE" } else { "OFFICE" };
    sqlx::query(r#"INSERT INTO "TeamPlanningConfig"(id,"organizationId","teamId",version,"effectiveFrom",mode,"timeZone",settings,"createdById","updatedAt")
              VALUES($1,$2,$3,$4,$5,$6::text::"TeamPlanningMode",$7,$8,$9,now())"#)
       .bind(Uuid::new_v4().simple().to_string()).bind(&u.org).bind(id).bind(head+1).bind(effective.to_string()).bind(mode).bind(&settings.timezone).bind(json!(settings)).bind(&u.id).execute(&mut *tx).await?;
    notify::audit(tx, &u.org, Some(&u.id), "planning_config_created", "Team", id, audit).await?;
    Ok(Redirect::to(&route(id)).into_response())
}
fn assignment(f: &Fields) -> Result<Assignment> {
    let start_date = civil(f.get("startDate"))?;
    let end_date = (!f.get("endDate").is_empty()).then(|| civil(f.get("endDate"))).transpose()?;
    if end_date.is_some_and(|d| d < start_date) {
        return Err(invalid("La fin de l’affectation précède son début."));
    }
    Ok(Assignment {
        user_id: f.text("userId", 128, true)?.into(),
        start_date,
        end_date,
        offset: f.number("offset", 0, 83)?,
        position_code: f.text("positionCode", 80, true)?.into(),
        cycle_code: (!f.get("cycleCode").is_empty()).then(|| f.get("cycleCode").into()),
    })
}
fn editable(old: &Assignment, new: &Assignment, today: NaiveDate) -> Result<()> {
    if old.start_date > today && new.start_date <= today {
        return Err(Problem::denied("Une affectation future ne peut pas être antidatée."));
    }
    if old.start_date <= today
        && (old.user_id != new.user_id
            || old.start_date != new.start_date
            || old.offset != new.offset
            || old.position_code != new.position_code
            || old.cycle_code != new.cycle_code
            || new.end_date.is_none_or(|d| d < today)
            || old.end_date.is_some_and(|d| d < today))
    {
        return Err(Problem::denied(
            "Une affectation déjà commencée peut seulement être terminée à une date non passée.",
        ));
    }
    Ok(())
}
async fn assign(tx: &mut PgConnection, u: &User, team: &str, f: &Fields) -> Result<Response> {
    let a = assignment(f)?;
    let create = f.get("id").is_empty();
    let id = if create { Uuid::new_v4().simple().to_string() } else { f.get("id").to_owned() };
    if create && a.start_date <= Utc::now().with_timezone(&u.zone).date_naive() {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "past_assignment",
            "Une affectation commence au plus tôt demain.",
        ));
    }
    db::lock(tx, u, team, &[&a.user_id], Some("team_planning")).await?;
    let revs = db::revisions(tx, &u.org, team).await?;
    let settings = planning_settings_at(&revs, a.start_date).map_err(domain)?;
    let cycle = planning_cycle(settings, a.cycle_code.as_deref()).map_err(domain)?;
    for r in &revs {
        if r.effective_from > a.start_date && a.end_date.is_none_or(|e| r.effective_from <= e) {
            planning_cycle(planning_settings_at(&revs, r.effective_from).map_err(domain)?, a.cycle_code.as_deref())
                .map_err(domain)?;
        }
    }
    if create && a.offset as usize >= cycle.days.len() {
        return Err(invalid("Le décalage dépasse la longueur du cycle."));
    }
    if !settings.positions.iter().any(|p| p.code == a.position_code) {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "unknown_position",
            "Choisissez un poste de l’équipe.",
        ));
    }
    if !db::people(tx, &u.org, team).await?.iter().any(|(id, _)| id == &a.user_id) {
        return Err(Problem::denied("La personne ne fait pas partie de cette équipe."));
    }
    let rows = db::assignments(tx, &u.org, team, None, None).await?;
    if rows.iter().any(|r| {
        r.id != id
            && r.data.user_id == a.user_id
            && a.end_date.is_none_or(|e| r.data.start_date <= e)
            && r.data.end_date.is_none_or(|e| e >= a.start_date)
    }) {
        return Err(conflict("overlapping_assignment", "Cette personne a déjà une affectation sur cette période."));
    }
    let (sql, version) = if create {
        (
            r#"INSERT INTO "TeamCycleAssignment"(id,"organizationId","teamId","userId","startDate","endDate","offset","positionCode","cycleCode",version,"updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())"#,
            1,
        )
    } else {
        let old = rows.iter().find(|r| r.id == id).ok_or_else(|| Problem::denied("Rechargez cette affectation."))?;
        editable(&old.data, &a, db::today(&settings.timezone)?)?;
        (
            r#"UPDATE "TeamCycleAssignment" SET "userId"=$4,"startDate"=$5,"endDate"=$6,"offset"=$7,"positionCode"=$8,"cycleCode"=$9,version=version+1,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND "teamId"=$3 AND version=$10"#,
            f.number("expectedVersion", 1, i32::MAX - 1)?,
        )
    };
    let n = sqlx::query(sql)
        .bind(&id)
        .bind(&u.org)
        .bind(team)
        .bind(&a.user_id)
        .bind(a.start_date.to_string())
        .bind(a.end_date.map(|d| d.to_string()))
        .bind(a.offset)
        .bind(&a.position_code)
        .bind(&a.cycle_code)
        .bind(version)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if n != 1 {
        return Err(conflict("stale_assignment", "Cette affectation a changé. Rechargez la page."));
    }
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "planning_cycle_assigned",
        "Team",
        team,
        json!({"assignmentId":id,"userId":a.user_id,"startDate":a.start_date,"endDate":a.end_date}),
    )
    .await?;
    Ok(Redirect::to(&route(team)).into_response())
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(team): Path<String>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, team, f), |tx, (u, team, f)| {
        Box::pin(async move {
            match f.get("action") {
                "revision" => revision(tx, u, team, f).await,
                "assignment" => assign(tx, u, team, f).await,
                _ => Err(invalid("Opération inconnue.")),
            }
        })
    })
    .await
}

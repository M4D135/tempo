//! Les scénarios sont des copies de travail. Le planning actif ne change
//! qu'après le second contrôle des données, dans la transaction de publication.
use super::{
    fields::Fields,
    planstore::{self as db, civil, domain},
    *,
};
use crate::{
    planning::{PlanningMember as Member, PlanningShift as Shift, validate_planning_range},
    planning_settings::{
        TeamPlanningRevision as Revision, planning_settings_at as settings_at, planning_settings_differ_on,
    },
};
use axum::{Form, response::Redirect};
use chrono::{NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, Row};
use std::collections::{BTreeMap, BTreeSet};
mod context;
mod create;
mod current;
mod edit;
pub(super) mod equitypage;
pub(super) mod exchange;
pub(super) mod logbook;
mod publish;
mod workspace;
pub(super) use context::insert_shifts;
use context::*;
pub(super) use workspace::{measure, page};

fn conflict(code: &'static str, msg: &'static str) -> Problem {
    Problem::rule(StatusCode::CONFLICT, code, msg)
}
fn invalid(code: &'static str, msg: &'static str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, code, msg)
}
fn stale() -> Problem {
    conflict("stale_draft", "Ce scénario a changé ou a déjà été publié. Rechargez la liste.")
}
fn changed() -> Problem {
    conflict("planning_changed", "L’équipe ou ses disponibilités ont changé. Relancez le calcul.")
}
fn config_changed() -> Problem {
    conflict("stale_config", "Les paramètres du planning ont changé. Rechargez les horaires.")
}
fn started() -> Problem {
    conflict("started_shift", "Un service a déjà commencé. Il doit être conservé.")
}
fn large() -> Problem {
    invalid("planning_too_large", "Réduisez la période pour ne pas dépasser 12 000 services.")
}
fn route(team: &str, start: NaiveDate, end: NaiveDate, draft: &str) -> String {
    let q = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs([
            ("equipe", team),
            ("debut", &start.to_string()),
            ("fin", &end.to_string()),
            ("brouillon", draft),
        ])
        .finish();
    format!("/planning-equipe?{q}")
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Draft {
    id: String,
    team_id: String,
    version: i32,
    status: String,
    start_date: NaiveDate,
    end_date: NaiveDate,
    config_version: i32,
    settings_snapshot: Snapshot,
    #[serde(skip_serializing)]
    simulation_hash: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    revisions: Vec<Revision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<Source>,
    #[serde(skip_serializing_if = "Option::is_none")]
    today_adjustment: Option<Adjustment>,
}
#[derive(Deserialize, Serialize)]
struct Source {
    kind: String,
    fingerprint: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Adjustment {
    protected_shift_ids: BTreeSet<String>,
    time_zone: Option<String>,
}
impl Draft {
    fn validate(&self, u: &User, version: i32) -> Result<()> {
        if self.version != version || self.status != "DRAFT" {
            return Err(stale());
        }
        let start = self.start_date;
        if let Some(adjustment) = &self.settings_snapshot.today_adjustment {
            let fallback = &settings_at(&self.settings_snapshot.revisions, start).map_err(domain)?.timezone;
            let today = db::today(adjustment.time_zone.as_deref().unwrap_or(fallback))?;
            if self.end_date != today || start != today {
                return Err(conflict(
                    "expired_adjustment",
                    "Cet ajustement concernait une autre journée locale de l’équipe.",
                ));
            }
        } else {
            validate_planning_range(start, self.end_date, Some(Utc::now().with_timezone(&u.zone).date_naive()))
                .map_err(domain)?
        }
        Ok(())
    }
    fn protected(&self, id: &str) -> bool {
        self.settings_snapshot.today_adjustment.as_ref().is_some_and(|a| a.protected_shift_ids.contains(id))
    }
    fn redirect(&self) -> Response {
        Redirect::to(&route(&self.team_id, self.start_date, self.end_date, &self.id)).into_response()
    }
}
async fn draft(tx: &mut PgConnection, u: &User, id: &str, version: i32, extra: Option<&[&str]>) -> Result<Draft> {
    let row:Value=sqlx::query_scalar(r#"SELECT to_jsonb(d) FROM "TeamPlanningDraft" d JOIN "Team" t ON d."teamId"=t.id AND t."organizationId"=d."organizationId" WHERE d.id=$1 AND d."organizationId"=$2"#)
        .bind(id).bind(&u.org).fetch_optional(&mut *tx).await?.ok_or_else(stale)?;
    let d: Draft = serde_json::from_value(row).map_err(|_| stale())?;
    if let Some(extra) = extra {
        let users=sqlx::query_scalar::<_,String>(r#"SELECT DISTINCT "userId" FROM "TeamShift" WHERE "organizationId"=$1 AND "teamId"=$2 AND ("draftId"=$3 OR (active AND date BETWEEN $4 AND $5))"#)
            .bind(&u.org).bind(&d.team_id).bind(id).bind(d.start_date.to_string()).bind(d.end_date.to_string()).fetch_all(&mut *tx).await?;
        let ids = users.iter().map(String::as_str).chain(extra.iter().copied()).collect::<Vec<_>>();
        db::lock(tx, u, &d.team_id, &ids, Some("team_planning")).await?;
        sqlx::query(r#"SELECT id FROM "TeamPlanningDraft" WHERE "organizationId"=$1 AND id=$2 AND version=$3 AND status='DRAFT' FOR UPDATE"#)
          .bind(&u.org).bind(id).bind(version).fetch_optional(&mut *tx).await?.ok_or_else(stale)?;
    } else {
        db::require(tx, u, &d.team_id, true).await?;
        enabled(tx, &u.org, &d.team_id).await?;
    }
    d.validate(u, version)?;
    Ok(d)
}
async fn enabled(tx: &mut PgConnection, org: &str, team: &str) -> Result<()> {
    if store::team_features(tx, org, team).await?.enabled.get("team_planning") != Some(&true) {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "Le planning est désactivé pour cette équipe.",
        ));
    }
    Ok(())
}
async fn manage(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<Response> {
    let team = f.text("teamId", 128, true)?;
    let id = f.text("draftId", 128, true)?;
    let version = f.number("version", 1, i32::MAX - 1)?;
    db::lock(tx, u, team, &[], None).await?;
    let status = match f.get("action") {
        "archive" => Some("ARCHIVED"),
        "restore" => Some("DRAFT"),
        _ => None,
    };
    let name = f.text("name", 100, false)?;
    let (a,b)=sqlx::query_as::<_,(String,String)>(r#"UPDATE "TeamPlanningDraft" SET status=coalesce($5::text::"TeamPlanningDraftStatus",status),
       name=CASE WHEN $5 IS NULL THEN NULLIF($6,'') ELSE name END, version=version+1,"simulationHash"=NULL,"updatedAt"=now()
       WHERE id=$1 AND "organizationId"=$2 AND "teamId"=$3 AND version=$4 AND status IN ('DRAFT','ARCHIVED') RETURNING "startDate","endDate""#)
       .bind(id).bind(&u.org).bind(team).bind(version).bind(status).bind(name).fetch_optional(&mut *tx).await?.ok_or_else(stale)?;
    let mut audit = json!({"previousVersion":version});
    if let Some(s) = status {
        audit["status"] = json!(s)
    } else {
        audit["name"] = json!(name)
    }
    notify::audit(tx, &u.org, Some(&u.id), "planning_draft_managed", "TeamPlanningDraft", id, audit).await?;
    Ok(Redirect::to(&route(team, civil(&a)?, civil(&b)?, if status == Some("ARCHIVED") { "" } else { id }))
        .into_response())
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    let db = &app.config.pool;
    match f.get("action") {
        "rename" | "archive" | "restore" => {
            store::serializable(db, &(u, f), |tx, (u, f)| Box::pin(manage(tx, u, f))).await
        }
        "edit" | "replace" => edit::prepare(db, &u, &f).await,
        "saveShift" | "removeShift" => {
            store::serializable(db, &(u, f), |tx, (u, f)| Box::pin(edit::save(tx, u, f))).await
        }
        "generate" | "copy" | "today" => create::run(db, &u, &f).await,
        "simulate" | "publish" => publish::run(db, &u, &f).await,
        _ => Err(invalid("invalid_action", "Opération de planning inconnue.")),
    }
}

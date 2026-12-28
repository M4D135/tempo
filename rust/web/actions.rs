//! Transitions des demandes et écritures comptables exécutées dans la même transaction.
use super::*;
use crate::state::{Action, Status};
use accounts::Ledger;
use axum::{Form, body::Bytes, extract::Path, response::Redirect};
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, Row};

#[derive(Serialize)]
pub(super) struct Outcome {
    pub id: String,
    pub status: Status,
    pub version: i32,
}
pub(super) fn transition(state: Status, action: Action) -> Result<Status> {
    state.next(action).ok_or_else(|| {
        Problem::rule(
            StatusCode::CONFLICT,
            "invalid_transition",
            "Cette demande a changé d’état entre-temps. Rechargez la page pour voir son état actuel.",
        )
    })
}

pub(super) fn range(start: &str, end: &str) -> Result<String> {
    fn medium(s: &str) -> Result<String> {
        let d = s.parse::<NaiveDate>().map_err(|_| Problem::internal())?;
        Ok(format!("{} {} {}", d.day(), crate::coverage::MONTHS_FR_SHORT[d.month0() as usize], d.year()))
    }
    Ok(if start == end {
        format!("le {}", medium(start)?)
    } else {
        format!("du {} au {}", medium(start)?, medium(end)?)
    })
}

async fn cancel(tx: &mut PgConnection, u: &User, id: &str, expected: Option<i32>) -> Result<Outcome> {
    if !acl::effective(tx, u).await?.contains("request.edit.self") {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", "Vous ne pouvez pas annuler de demande."));
    }
    let row = sqlx::query(
        r#"SELECT r."userId",r.version,r.status::text,r."startDate",r."endDate"
    FROM "LeaveRequest" r JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=r."organizationId"
    JOIN "User" p ON p.id=r."userId" AND p."organizationId"=r."organizationId"
    WHERE r.id=$1 AND r."organizationId"=$2 FOR UPDATE OF r"#,
    )
    .bind(id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND, "not_found", "Demande introuvable."))?;
    if row.try_get::<String, _>("userId")? != u.id {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", "Accès refusé."));
    }
    let status: Status =
        serde_json::from_value(Value::String(row.try_get("status")?)).map_err(|_| Problem::internal())?;
    let target = transition(status, Action::Cancel)?;
    let v = row.try_get::<i32, _>("version")?;
    if expected.is_some_and(|expected| expected != v) {
        return Err(Problem::rule(StatusCode::CONFLICT, "request_changed", "La demande a changé. Actualisez la page."));
    }
    let steps = sqlx::query_as::<_, (String, String)>(
        r#"UPDATE "ApprovalStep" a SET status='OBSOLETE' FROM "LeaveRequest" r
      WHERE r.id=$1 AND r."organizationId"=$2 AND a."leaveRequestId"=r.id AND a.status='PENDING'
      RETURNING a.id,a."approverUserId""#,
    )
    .bind(id)
    .bind(&u.org)
    .fetch_all(&mut *tx)
    .await?;
    let version=sqlx::query_scalar(r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus",version=version+1,"updatedAt"=now() AT TIME ZONE 'UTC'
      WHERE id=$2 AND "organizationId"=$3 AND "userId"=$4 AND version=$5 RETURNING version"#)
      .bind(json!(target).as_str().ok_or_else(Problem::internal)?).bind(id).bind(&u.org).bind(&u.id).bind(v)
      .fetch_one(&mut *tx).await?;
    drafts::changes::invalidate(tx, u, id).await?;
    let mut ledger = Ledger::new(u.org.clone());
    ledger.reverse_outstanding(tx, id, "RESERVATION", "RESERVATION_RELEASE", Some(&u.id), None).await?;
    drafts::event(tx, u, id, "cancelled", &json!({})).await?;
    if status == Status::Pending {
        let body = format!("La demande {} a été retirée.", range(row.try_get("startDate")?, row.try_get("endDate")?)?);
        for (step, approver) in steps {
            notify::notify(
                tx,
                &u.org,
                notify::Notice {
                    user_id: &approver,
                    kind: "request_cancelled",
                    title: "Demande annulée par le collaborateur",
                    body: Some(&body),
                    url: Some("/validations"),
                    key: Some(&format!("cancelled:{id}:step{step}")),
                    ..Default::default()
                },
            )
            .await?;
        }
    }
    notify::audit(tx, &u.org, Some(&u.id), "leave_request.cancel", "leave_request", id, json!({})).await?;
    ledger.settle_closed_accounts(tx).await?;
    Ok(Outcome { id: id.to_owned(), status: target, version })
}

#[derive(Deserialize)]
pub(super) struct Change {
    action: String,
    version: Option<i32>,
    comment: Option<String>,
}
async fn cancel_own(c: &Config, u: &User, id: &str, version: Option<i32>) -> Result<Outcome> {
    store::serializable(&c.pool, &(u, id, version), |tx, (u, id, v)| Box::pin(cancel(tx, u, id, *v))).await
}

pub(super) async fn api(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response> {
    let u = User::require(u)?;
    // Les clients de l’API v1 reçoivent le diagnostic historique du validateur.
    // Les formulaires HTML utilisent toujours les messages français.
    const ACTIONS: [&str; 8] = [
        "submit",
        "cancel",
        "request-cancellation",
        "approve",
        "reject",
        "request-changes",
        "approve-cancellation",
        "reject-cancellation",
    ];
    let value: Value = serde_json::from_slice(&body).map_err(|_| invalid())?;
    if value.is_object() && !value.get("action").and_then(Value::as_str).is_some_and(|s| ACTIONS.contains(&s)) {
        let options = ACTIONS.map(|s| format!("{s:?}")).join("|");
        return Err(Problem(
            StatusCode::BAD_REQUEST,
            "Requête invalide",
            format!("Invalid option: expected one of {options}"),
            Some("validation"),
        ));
    }
    let change: Change = serde_json::from_value(value).map_err(|_| invalid())?;
    Ok(Json(perform(&app.config, &u, &id, change).await?).into_response())
}
fn invalid() -> Problem {
    Problem(
        StatusCode::BAD_REQUEST,
        "Requête invalide",
        "Vérifiez l’action, la version et le commentaire.".into(),
        Some("validation"),
    )
}
async fn perform(config: &Config, u: &User, id: &str, c: Change) -> Result<Outcome> {
    if c.comment.as_deref().is_some_and(|s| s.encode_utf16().count() > 2000) {
        return Err(invalid());
    }
    let action = match c.action.as_str() {
        "submit" => return submit(config, u, id, c.version).await,
        "cancel" => return cancel_own(config, u, id, c.version).await,
        "request-cancellation" => {
            return store::serializable(&config.pool, &(u, id), |tx, (u, id)| Box::pin(revoke::request(tx, u, id)))
                .await;
        }
        "approve" => Action::Approve,
        "reject" => Action::Reject,
        "request-changes" => Action::RequestChanges,
        "approve-cancellation" => Action::ApproveCancellation,
        "reject-cancellation" => Action::RejectCancellation,
        _ => return Err(invalid()),
    };
    let version = c.version.ok_or_else(|| {
        Problem(
            StatusCode::BAD_REQUEST,
            "Requête invalide",
            "Le champ version est requis pour une décision (contrôle de concurrence).".into(),
            Some("version_required"),
        )
    })?;
    store::serializable(&config.pool, &(u, id, version, action, c.comment), |tx, (u, id, v, a, comment)| {
        Box::pin(async move {
            match a {
                Action::ApproveCancellation | Action::RejectCancellation => {
                    revoke::decide(tx, u, id, *v, matches!(a, Action::ApproveCancellation), comment.as_deref()).await
                }
                _ => adjudicate::decide(tx, u, id, *v, *a, comment.as_deref()).await,
            }
        })
    })
    .await
}
pub(super) async fn form(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    Form(change): Form<Change>,
) -> Result<Response> {
    perform(&app.config, &User::require(u)?, &id, change).await?;
    Ok(Redirect::to(&format!("/demandes/{id}")).into_response())
}

pub(super) async fn cancel_form(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    Form(v): Form<drafts::changes::Version>,
) -> Result<Response> {
    cancel_own(&app.config, &User::require(u)?, &id, Some(v.version)).await?;
    Ok(Redirect::to(&format!("/demandes/{id}")).into_response())
}

pub(super) async fn submit(c: &Config, u: &User, id: &str, version: Option<i32>) -> Result<Outcome> {
    store::serializable(&c.pool, &(u, id, version), |tx, (u, id, v)| Box::pin(submission::submit(tx, u, id, *v))).await
}

pub(super) async fn submit_form(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    Form(v): Form<drafts::changes::Version>,
) -> Result<Response> {
    submit(&app.config, &User::require(u)?, &id, Some(v.version)).await?;
    Ok(Redirect::to(&format!("/demandes/{id}")).into_response())
}

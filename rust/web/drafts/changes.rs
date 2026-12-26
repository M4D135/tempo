//! Relecture des droits, de la version et de la provenance des textes sur chaque écriture.
use super::*;
use crate::{
    assistance::Scope,
    privacy::{self, RequestTexts, RequestTextsOnUpdateInput, RequestTextsUpdate},
    state::{Action, Status},
};
use axum::extract::Path;
use sqlx::Row;

struct Snapshot {
    draft: Draft,
    status: Status,
    version: i32,
    transferred: bool,
}
impl Draft {
    fn texts(&self) -> RequestTexts {
        RequestTexts {
            public_comment: self.public_comment.clone(),
            private_reason: self.private_reason.clone(),
            handover_note: self.handover_note.clone(),
        }
    }
    fn scope(&self) -> Result<Scope> {
        Ok(Scope {
            period: self.period()?,
            backup_user_id: self.backup_user_id.clone(),
            handover_note: self.handover_note.clone(),
        })
    }
}
fn stale() -> Problem {
    Problem::rule(StatusCode::CONFLICT, "request_changed", "La demande a changé. Actualisez la page.")
}
fn not_editable() -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "not_editable", "Cette demande ne peut plus être modifiée.")
}

async fn load(tx: &mut PgConnection, u: &User, id: &str) -> Result<Snapshot> {
    if !acl::effective(tx, u).await?.contains("request.edit.self") {
        return Err(Problem::denied("Vous ne pouvez pas modifier de demande."));
    }
    store::require_personal(tx, u, "leave_requests").await?;
    let row=sqlx::query(r#"SELECT r."userId",r.version,r.status::text,
 jsonb_build_object('leaveTypeId',r."leaveTypeId",'startDate',r."startDate",'endDate',r."endDate",
 'startPart',r."startPart",'endPart',r."endPart",'backupUserId',b.id,'publicComment',r."publicComment",
 'handoverNote',r."handoverNote",'privateReason',r."privateReason") AS draft,
 ARRAY(SELECT e.type FROM "LeaveRequestEvent" e WHERE e."requestId"=r.id AND e.type IN ('transferred_on_offboard','transfer_reverted')) AS events
 FROM "LeaveRequest" r JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=r."organizationId"
 LEFT JOIN "User" b ON b.id=r."backupUserId" AND b."organizationId"=r."organizationId"
 WHERE r.id=$1 AND r."organizationId"=$2 FOR UPDATE OF r"#).bind(id).bind(&u.org).fetch_optional(&mut *tx).await?
 .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND,"not_found","Demande introuvable."))?;
    if row.try_get::<String, _>("userId")? != u.id {
        return Err(Problem::denied("Vous ne pouvez pas modifier cette demande."));
    }
    Ok(Snapshot {
        draft: serde_json::from_value(row.try_get("draft")?).map_err(|_| Problem::internal())?,
        status: serde_json::from_value(Value::String(row.try_get("status")?)).map_err(|_| Problem::internal())?,
        version: row.try_get("version")?,
        transferred: privacy::is_transferred_on_offboard(&row.try_get::<Vec<String>, _>("events")?),
    })
}

pub(in crate::web) async fn invalidate(tx: &mut PgConnection, u: &User, id: &str) -> Result<()> {
    let Some((handover,backup,version))=sqlx::query_as::<_,(String,String,i32)>(r#"UPDATE "LeaveHandover" h SET status='INVALIDATED',version=h.version+1,"updatedAt"=now() AT TIME ZONE 'UTC'
 FROM "LeaveRequest" r WHERE r.id=$1 AND r."organizationId"=$2 AND h."requestId"=r.id AND h."organizationId"=r."organizationId"
 AND h.status<>'INVALIDATED' RETURNING h.id,h."backupUserId",h.version"#).bind(id).bind(&u.org).fetch_optional(&mut *tx).await? else{return Ok(())};
    let data = json!({"handoverId":handover,"version":version,"backupUserId":backup});
    event(tx, u, id, "handover_invalidated", &data).await?;
    notify::audit(tx, &u.org, Some(&u.id), "handover.invalidated", "leave_request", id, data).await?;
    notify::notify(
        tx,
        &u.org,
        notify::Notice {
            user_id: &backup,
            kind: "handover_invalidated",
            title: "Une sollicitation de relais n’est plus valable",
            body: Some("La demande ou sa passation a changé. Une nouvelle confirmation sera nécessaire."),
            url: Some("/relais"),
            key: Some(&format!("handover:{handover}:{version}:invalidated")),
            ..Default::default()
        },
    )
    .await?;
    Ok(())
}

async fn change(tx: &mut PgConnection, u: &User, id: &str, version: i32, update: Option<&Draft>) -> Result<()> {
    let prior = load(tx, u, id).await?;
    if prior.version != version {
        return Err(stale());
    }
    let Some(d) = update else {
        let next = prior.status.next(Action::Reopen).ok_or_else(|| {
            Problem::rule(
                StatusCode::CONFLICT,
                "invalid_transition",
                "Cette demande a changé d’état entre-temps. Rechargez la page pour voir son état actuel.",
            )
        })?;
        let changed=sqlx::query(r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus",version=version+1,"updatedAt"=now() AT TIME ZONE 'UTC'
    WHERE id=$2 AND "organizationId"=$3 AND "userId"=$4 AND version=$5"#).bind(json!(next).as_str().ok_or_else(Problem::internal)?).bind(id).bind(&u.org).bind(&u.id).bind(version).execute(&mut *tx).await?;
        if changed.rows_affected() != 1 {
            return Err(stale());
        }
        return event(tx, u, id, "reopened", &json!({})).await;
    };
    if !prior.status.editable() {
        return Err(not_editable());
    }
    let RequestTextsUpdate::Ok { texts, .. } = privacy::request_texts_on_update(&RequestTextsOnUpdateInput {
        transferred: prior.transferred,
        stored: prior.draft.texts(),
        submitted: d.texts(),
    }) else {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "inherited_private_reason",
            "Cette demande vous a été transférée au départ d’une autre personne : son motif privé reste enregistré tel quel et ne peut pas être remplacé. Laissez le motif privé vide, ou posez une nouvelle demande pour indiquer le vôtre.",
        ));
    };
    let days = validate(tx, u, d).await?;
    let mut new_scope = d.scope()?;
    new_scope.handover_note = texts.handover_note.clone();
    let changed=sqlx::query(r#"UPDATE "LeaveRequest" SET "leaveTypeId"=$1,"startDate"=$2,"endDate"=$3,"startPart"=$4::"DayPart","endPart"=$5::"DayPart",
 "chargedQuantity"=$6::float8,"publicComment"=$7,"privateReason"=$8,"backupUserId"=$9,"handoverNote"=$10,version=version+1,"updatedAt"=now() AT TIME ZONE 'UTC'
 WHERE id=$11 AND "organizationId"=$12 AND "userId"=$13 AND version=$14"#)
 .bind(&d.leave_type_id).bind(&d.start_date).bind(&d.end_date).bind(d.start_part.as_str()).bind(d.end_part.as_str()).bind(days.charged_days)
 .bind(texts.public_comment).bind(texts.private_reason).bind(&d.backup_user_id).bind(texts.handover_note)
 .bind(id).bind(&u.org).bind(&u.id).bind(version).execute(&mut *tx).await?;
    if changed.rows_affected() != 1 {
        return Err(stale());
    }
    event(tx, u, id, "updated", &json!({})).await?;
    if prior.draft.scope()? != new_scope {
        invalidate(tx, u, id).await?
    }
    Ok(())
}

pub(in crate::web) async fn edit(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
) -> Result<Response> {
    let u = User::require(u)?;
    let mut s = store::serializable(&app.config.pool, &(&u, &id), |tx, (u, id)| Box::pin(load(tx, u, id))).await?;
    if !s.status.editable() {
        return Err(not_editable());
    }
    if s.transferred {
        s.draft.public_comment = None;
        s.draft.private_reason = None;
        s.draft.handover_note = None;
    }
    editor(&app.config, &u, &s.draft, None, Some((&id, s.version, s.transferred))).await
}

pub(in crate::web) async fn update(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    Form(mut d): Form<Draft>,
) -> Result<Response> {
    let u = User::require(u)?;
    d.normalize();
    let version = d.version.ok_or_else(invalid)?;
    if prepare::apply(&mut d)? {
        let s = store::serializable(&app.config.pool, &(&u, &id), |tx, (u, id)| Box::pin(load(tx, u, id))).await?;
        if !s.status.editable() {
            return Err(not_editable());
        }
        if version != s.version {
            return Err(stale());
        }
        if s.transferred {
            d.private_reason = None
        }
        return editor(&app.config, &u, &d, None, Some((&id, version, s.transferred))).await;
    }
    store::serializable(&app.config.pool, &(&u, &id, &d, version), |tx, (u, id, d, v)| {
        Box::pin(change(tx, u, id, *v, Some(d)))
    })
    .await?;
    if d.command.as_deref() == Some("save") {
        return Ok(saved(&id));
    }
    if d.command.as_deref() == Some("submit") {
        return prepare::send(&app.config, &u, &id, version.checked_add(1).ok_or_else(stale)?).await;
    }
    Ok(Redirect::to(&format!("/demandes/{id}")).into_response())
}

#[derive(Deserialize)]
pub(in crate::web) struct Version {
    pub(in crate::web) version: i32,
}
pub(in crate::web) async fn reopen(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    Form(v): Form<Version>,
) -> Result<Response> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(&u, &id, v.version), |tx, (u, id, v)| {
        Box::pin(change(tx, u, id, *v, None))
    })
    .await?;
    Ok(Redirect::to(&format!("/demandes/{id}/modifier")).into_response())
}

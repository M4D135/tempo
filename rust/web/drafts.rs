use super::*;
pub(super) mod changes;
mod prepare;
use crate::duration::{self, Part, Period};
use axum::{Form, body::Bytes, response::Redirect};
use chrono::NaiveDate;
use maud::html;
use serde::Deserialize;
use sqlx::PgConnection;

#[derive(Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct Draft {
    version: Option<i32>,
    command: Option<String>,
    pub leave_type_id: String,
    start_date: String,
    end_date: String,
    #[serde(default)]
    start_part: Part,
    #[serde(default)]
    end_part: Part,
    public_comment: Option<String>,
    private_reason: Option<String>,
    backup_user_id: Option<String>,
    handover_note: Option<String>,
}
fn invalid() -> Problem {
    Problem(
        StatusCode::BAD_REQUEST,
        "Requête invalide",
        "Vérifiez le type d’absence, les dates et les champs saisis.".into(),
        Some("validation"),
    )
}
fn date(s: &str) -> Result<NaiveDate> {
    s.parse::<NaiveDate>().ok().filter(|d| s.len() == 10 && s == d.to_string()).ok_or_else(|| {
        Problem(StatusCode::BAD_REQUEST, "Requête invalide", "Date invalide (YYYY-MM-DD).".into(), Some("validation"))
    })
}
impl Draft {
    fn normalize(&mut self) {
        for s in [&mut self.public_comment, &mut self.private_reason, &mut self.handover_note, &mut self.backup_user_id]
        {
            if s.as_deref() == Some("") {
                *s = None;
            }
        }
    }

    pub fn period(&self) -> Result<Period> {
        if self.leave_type_id.is_empty()
            || [(&self.public_comment, 2000), (&self.private_reason, 2000), (&self.handover_note, 4000)]
                .iter()
                .any(|(s, max)| s.as_deref().is_some_and(|s| s.encode_utf16().count() > *max))
        {
            return Err(invalid());
        }
        Ok(Period {
            start_date: date(&self.start_date)?,
            end_date: date(&self.end_date)?,
            start_part: self.start_part,
            end_part: self.end_part,
        })
    }
}

async fn validate(tx: &mut PgConnection, u: &User, d: &Draft) -> Result<duration::Duration> {
    let p = d.period()?;
    let found = sqlx::query_scalar::<_, bool>(r#"SELECT active FROM "LeaveType" WHERE id=$1 AND "organizationId"=$2"#)
        .bind(&d.leave_type_id)
        .bind(&u.org)
        .fetch_optional(&mut *tx)
        .await?;
    if found != Some(true) {
        return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Type d’absence introuvable."));
    }
    if let Some(person) = &d.backup_user_id {
        if person == &u.id {
            return Err(Problem::rule(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_backup",
                "Vous ne pouvez pas être votre propre relais.",
            ));
        }
        let backup=sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT 1 FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL)"#)
            .bind(person).bind(&u.org).fetch_one(&mut *tx).await?;
        if !backup {
            return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Personne de relais introuvable."));
        }
    }
    let schedule = store::schedule(tx, &u.org, &u.id).await?;
    let holidays = store::holidays(tx, &u.org, &u.id, p.start_date, p.end_date, true).await?;
    duration::compute(p, &schedule, &holidays).map_err(|e| Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message))
}

pub(super) async fn create(tx: &mut PgConnection, u: &User, d: &Draft) -> Result<String> {
    if !acl::effective(tx, u).await?.contains("request.create.self") {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", "Vous ne pouvez pas créer de demande."));
    }
    store::require_personal(tx, u, "leave_requests").await?;
    let days = validate(tx, u, d).await?;
    let id = Uuid::new_v4().simple().to_string();
    sqlx::query(
        r#"INSERT INTO "LeaveRequest"
        (id,"organizationId","userId","leaveTypeId","startDate","endDate","startPart","endPart","chargedQuantity",
         "publicComment","privateReason","backupUserId","handoverNote","updatedAt")
        VALUES ($1,$2,$3,$4,$5,$6,$7::"DayPart",$8::"DayPart",$9::float8,$10,$11,$12,$13,now() AT TIME ZONE 'UTC')"#,
    )
    .bind(&id)
    .bind(&u.org)
    .bind(&u.id)
    .bind(&d.leave_type_id)
    .bind(&d.start_date)
    .bind(&d.end_date)
    .bind(d.start_part.as_str())
    .bind(d.end_part.as_str())
    .bind(days.charged_days)
    .bind(&d.public_comment)
    .bind(&d.private_reason)
    .bind(&d.backup_user_id)
    .bind(&d.handover_note)
    .execute(&mut *tx)
    .await?;
    event(tx, u, &id, "created", &json!({})).await?;
    Ok(id)
}

pub(super) async fn event(tx: &mut PgConnection, u: &User, id: &str, kind: &str, data: &Value) -> Result<()> {
    let res = sqlx::query(
        r#"INSERT INTO "LeaveRequestEvent"(id,"requestId",type,"actorId",data)
     SELECT $1,id,$3,$4,$5 FROM "LeaveRequest" WHERE id=$2 AND "organizationId"=$6"#,
    )
    .bind(Uuid::new_v4().simple().to_string())
    .bind(id)
    .bind(kind)
    .bind(&u.id)
    .bind(data)
    .bind(&u.org)
    .execute(&mut *tx)
    .await?;
    if res.rows_affected() != 1 {
        return Err(Problem::internal());
    }
    Ok(())
}

async fn save(c: &Config, u: User, d: Draft) -> Result<String> {
    d.period()?;
    store::serializable(&c.pool, &(u, d), |tx, (u, d)| Box::pin(create(tx, u, d))).await
}

pub(super) async fn create_json(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    body: Bytes,
) -> Result<Response> {
    let u = User::require(u)?;
    let value: Value = serde_json::from_slice(&body).map_err(|_| invalid())?;
    if ["backupUserId", "handoverNote"].iter().any(|k| value.get(k).is_some_and(Value::is_null)) {
        return Err(invalid());
    }
    let d: Draft = serde_json::from_value(value).map_err(|_| invalid())?;
    let id = save(&app.config, u, d).await?;
    Ok((StatusCode::CREATED, Json(json!({"id":id,"status":"DRAFT","version":1}))).into_response())
}

pub(super) async fn can_create(c: &Config, u: &User) -> Result<bool> {
    let mut conn = c.pool.acquire().await?;
    Ok(acl::effective(&mut conn, u).await?.contains("request.create.self")
        && store::personal_features(&mut conn, u, false).await?.enabled.get("leave_requests") == Some(&true))
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Initial {
    start: String,
    end: String,
    start_part: Part,
    end_part: Part,
}

pub(super) async fn form(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    axum::extract::Query(q): axum::extract::Query<Initial>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut d = Draft::default();
    if let (Ok(start_date), Ok(end_date)) = (date(&q.start), date(&q.end)) {
        let period = Period { start_date, end_date, start_part: q.start_part, end_part: q.end_part };
        if period.validate().is_ok() {
            d.start_date = q.start;
            d.end_date = q.end;
            d.start_part = q.start_part;
            d.end_part = q.end_part;
        }
    }
    editor(&app.config, &u, &d, None, None).await
}

async fn editor(
    c: &Config,
    u: &User,
    d: &Draft,
    error: Option<&str>,
    edit: Option<(&str, i32, bool)>,
) -> Result<Response> {
    if edit.is_none() && !can_create(c, u).await? {
        return Err(Problem::denied("Vous ne pouvez pas créer de demande."));
    }
    let (assist, panel) = prepare::panel(c, u, d, edit.map(|e| e.0)).await?;
    let types = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,label FROM "LeaveType" WHERE "organizationId"=$1 AND active ORDER BY label,id"#,
    )
    .bind(&u.org)
    .fetch_all(&c.pool)
    .await?;
    let people = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,coalesce(nullif("displayName",''),"firstName" || ' ' || "lastName") AS name
        FROM "User" WHERE "organizationId"=$1 AND id<>$2 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY name,id"#,
    )
    .bind(&u.org)
    .bind(&u.id)
    .fetch_all(&c.pool)
    .await?;
    let parts = |name: &str, current: Part| {
        html! {
            select name=(name){
                @for (p,label) in [(Part::Full,"Journée entière"),(Part::Morning,"Matin"),(Part::Afternoon,"Après-midi")]{
                    option value=(p.as_str()) selected[p==current]{(label)}
                }
            }
        }
    };
    let title = if edit.is_some() { "Modifier la demande" } else { "Poser un congé" };
    let action = edit.map_or_else(|| "/poser".into(), |(id, _, _)| format!("/demandes/{id}/modifier"));
    Ok(pages::layout(
        title,
        html! {
            a href="/mes-conges"{"Retour à mes congés"}
            h1{(title)}
            @if let Some(detail)=error{p.error role="alert"{(detail)}}
            @if types.is_empty(){p{"Aucun type d’absence actif."}}@else{
                form method="post" action=(action){
                    @if let Some((_,version,transferred))=edit{
                     input type="hidden" name="version" value=(version);
                     @if transferred{p{"Demande transférée. Les textes de l’auteur restent masqués. Les champs laissés vides seront conservés."}}
                    }
                    section{
                        label{"Type d’absence" select name="leaveTypeId" required{
                            @for (id,name) in types{option value=(id) selected[id==d.leave_type_id]{(name)}}
                        }}
                        div.cards{
                            label{"Début" input required type="date" name="startDate" value=(d.start_date); (parts("startPart",d.start_part))}
                            label{"Fin" input required type="date" name="endDate" value=(d.end_date); (parts("endPart",d.end_part))}
                        }
                        p.meta{"Pour une demi-journée, sélectionnez la même date et la même demi-journée des deux côtés."}
                        div.actions{button type="submit" name="command" value="preview"{"Simuler le décompte"}
                        @if assist{
                            button.secondary type="submit" name="command" value="alternatives"{"Chercher d’autres dates"}
                            button.secondary type="submit" name="command" value="backups"{"Vérifier les disponibilités de relais"}
                        }
                        }(panel)
                        label{"Commentaire public" textarea maxlength="2000" name="publicComment"{(d.public_comment.as_deref().unwrap_or_default())}}
                        @if !edit.is_some_and(|e|e.2){label{"Motif privé" textarea maxlength="2000" name="privateReason"{(d.private_reason.as_deref().unwrap_or_default())}}}
                        label{"Personne de relais" select name="backupUserId"{
                            option value=""{"Aucune"}
                            @for (id,name) in people{option value=(id) selected[Some(&id)==d.backup_user_id.as_ref()]{(name)}}
                        }}
                        label{"Consignes de relais" textarea maxlength="4000" name="handoverNote"{(d.handover_note.as_deref().unwrap_or_default())}}
                        button type="submit"{"Enregistrer le brouillon"}
                        button type="submit" name="command" value="submit"{"Enregistrer et soumettre"}
                    }
                }
            }
        },
        true,
    ))
}
pub(super) async fn create_form(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(mut d): Form<Draft>,
) -> Result<Response> {
    let u = User::require(u)?;
    d.normalize();
    if prepare::apply(&mut d)? {
        return editor(&app.config, &u, &d, None, None).await;
    }
    match save(&app.config, u.clone(), d.clone()).await {
        Ok(id) if d.command.as_deref() == Some("submit") => prepare::send(&app.config, &u, &id, 1).await,
        Ok(_) => Ok(Redirect::to("/mes-conges").into_response()),
        Err(problem) if problem.0.is_client_error() => editor(&app.config, &u, &d, Some(&problem.2), None).await,
        Err(problem) => Err(problem),
    }
}

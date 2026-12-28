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
    exclude: Option<String>,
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
    // Même premier champ obligatoire et même détail JSON que l’API v1.
    if value.is_object() && value.get("leaveTypeId").is_none() {
        return Err(Problem(
            StatusCode::BAD_REQUEST,
            "Requête invalide",
            "Invalid input: expected string, received undefined".into(),
            Some("validation"),
        ));
    }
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
    reprise: Option<String>,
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
    if let Some(id) = q.reprise {
        return changes::edit(State(app), Extension(Some(u)), axum::extract::Path(id)).await;
    }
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
    let today = chrono::Utc::now().with_timezone(&u.zone).date_naive();
    let period = crate::period::Period::parse(&u.settings);
    let (begin, end) = period.bounds(period.year(today)).map_err(|_| Problem::internal())?;
    let balances = if acl::permissions(c, u).await?.contains("balance.view.self") && !edit.is_some_and(|e| e.2) {
        api::balances_for(c, u, &u.id, begin).await?
    } else {
        Vec::new()
    };
    let types = sqlx::query_as::<_, (String, String,String,String)>(
        r#"SELECT id,label,code,color FROM "LeaveType" WHERE "organizationId"=$1 AND active ORDER BY "sortOrder",label,id"#,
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
    let title = if edit.is_some() { "Reprendre la demande" } else { "Poser un congé" };
    let action = edit.map_or_else(|| "/poser".into(), |(id, _, _)| format!("/demandes/{id}/modifier"));
    Ok(pages::layout(
        title,
        html! {
            h1{(title)}
            p{"Tempo prépare le planning d’équipe. La décision définitive reste enregistrée dans l’outil officiel RH."}
            @if !balances.is_empty(){p.wizard-period{"Soldes de l’exercice du "(home::short_date(begin))" au "(home::short_date(end))". Montants indicatifs selon les règles paramétrées."}}
            @if let Some(detail)=error{p.error role="alert"{(detail)}}
            @if types.is_empty(){p{"Aucun type d’absence actif."}}@else{
                form id="wizard" data-exclude=(edit.map(|e|e.0).unwrap_or_default()) data-initial=(if error.is_some(){2}else if d.command.is_some(){3}else{1}) method="post" action=(action){
                    @if let Some((_,version,transferred))=edit{
                     input type="hidden" name="version" value=(version);
                     @if transferred{p{"Demande transférée. Les textes de l’auteur restent masqués. Les champs laissés vides seront conservés."}}
                    }
                    div id="steps" hidden aria-label="Progression de la demande"{
                        @for (i,label) in ["Type","Dates","Équipe","Détails","Récapitulatif"].into_iter().enumerate(){
                            @if i>0{(icons::icon("ChevronRight"))}
                            button.secondary type="button" data-go=(i+1){(label)}
                        }
                    }
                    section data-step="1"{
                        h2 tabindex="-1"{"Étape 1 sur 5 : Type"}
                        div.cards{
                            @for (id,name,code,color) in types{
                                @let tint=if color.len()==7 && color.starts_with('#') && color[1..].bytes().all(|c|c.is_ascii_hexdigit()){color.as_str()}else{"#5457d6"};
                                label.choice{
                                    input type="radio" name="leaveTypeId" value=(id) checked[id==d.leave_type_id] required;
                                    span{(name)}
                                    svg width="36" height="36" viewBox="0 0 36 36" aria-hidden="true"{
                                        rect width="36" height="36" rx="11" fill=(tint) fill-opacity=".18"{}
                                        text x="18" y="23" text-anchor="middle" fill=(tint){(code.chars().take(2).collect::<String>())}
                                    }
                                    @if let Some(b)=balances.iter().find(|b|b.required&&b.leave_type.id==id){
                                        small{(b.summary.available.to_string().replace('.',",")) (if b.leave_type.unit=="DAYS"{" j"}else{" h"})" disponibles"}
                                    }
                                }
                            }
                        }
                    }
                    section data-step="2"{
                        h2 tabindex="-1"{"Étape 2 sur 5 · Dates"}
                        div.cards{
                            div{label{"Premier jour" input required type="date" name="startDate" value=(d.start_date);}
                                label{"Début de l’absence" (parts("startPart",d.start_part))}}
                            div{label{"Dernier jour" input required type="date" name="endDate" value=(d.end_date);}
                                label{"Fin de l’absence" (parts("endPart",d.end_part))}}
                        }
                        p.meta{"Pour une demi-journée, sélectionnez la même date et la même demi-journée des deux côtés."}
                        button.fallback type="submit" name="command" value="preview"{"Simuler le décompte"}
                        p id="estimate" aria-live="polite"{}
                    }
                    section data-step="3"{
                        h2 tabindex="-1"{"Étape 3 sur 5 · Équipe"}
                        h3{"Impact sur l’équipe"}
                        div id="impact"{}
                        @if assist{
                            button.secondary type="submit" name="command" value="alternatives"{"Chercher d’autres dates"}
                            div id="alternatives" aria-live="polite"{}
                        }
                        (panel)
                    }
                    section data-step="4"{
                        h2 tabindex="-1"{"Étape 4 sur 5 · Détails"}
                        label{"Personne de relais" select name="backupUserId"{
                            option value=""{"Aucune"}
                            @for (id,name) in people{option value=(id) data-name=(&name) selected[Some(&id)==d.backup_user_id.as_ref()]{(name)}}
                        }}
                        @if assist{
                            button.secondary.fallback type="submit" name="command" value="backups"{"Vérifier les disponibilités de relais"}
                            p id="availability" aria-live="polite"{}
                        }
                        label{"Consignes de relais" textarea maxlength="4000" name="handoverNote"{(d.handover_note.as_deref().unwrap_or_default())}}
                        label{"Commentaire pour le responsable" textarea maxlength="2000" name="publicComment"{(d.public_comment.as_deref().unwrap_or_default())}}
                        @if !edit.is_some_and(|e|e.2){label{"Motif privé" textarea maxlength="2000" name="privateReason"{(d.private_reason.as_deref().unwrap_or_default())}}}
                    }
                    section data-step="5"{
                        h2 tabindex="-1"{"Étape 5 sur 5 · Envoi"}
                        div id="summary"{}
                        button type="submit" name="command" value="submit"{"Envoyer en pré-validation"}
                    }
                    div.actions{
                        button.secondary type="button" id="prev" hidden{"Retour"}
                        button type="button" id="next" hidden{"Continuer"(icons::icon("ArrowRight"))}
                        a href="/mes-conges"{"Retour à mes congés"}
                        button.secondary type="submit" name="command" value="save" id="save-later"{"Enregistrer et reprendre plus tard"}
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
        Ok(id) if d.command.as_deref() == Some("save") => Ok(saved(&id)),
        Ok(_) => Ok(Redirect::to("/mes-conges").into_response()),
        Err(problem) if problem.0.is_client_error() => editor(&app.config, &u, &d, Some(&problem.2), None).await,
        Err(problem) => Err(problem),
    }
}

fn saved(id: &str) -> Response {
    pages::layout(
        "Brouillon enregistré",
        html! {
            section{
                h1{"Brouillon enregistré"}
                p{"La demande n’a pas été envoyée. Vous pouvez la retrouver dans Mes congés."}
                div.actions{a href={"/poser?reprise="(clocking::url_encode(id))}{"Reprendre la demande"}
                a href={"/demandes/"(clocking::url_encode(id))}{"Voir le brouillon"} a href="/mes-conges"{"Mes congés"}}
            }
        },
        true,
    )
}

pub(super) async fn help(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(d): Form<Draft>,
) -> Result<Json<Value>> {
    let u = User::require(u)?;
    let c = &app.config;
    let period = d.period()?;
    let exclude = d.exclude.as_deref().filter(|s| !s.is_empty());
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    if store::personal_features(&mut tx, &u, false).await?.enabled.get("leave_requests") != Some(&true) {
        return Err(Problem::denied("La préparation des demandes de congés est désactivée."));
    }
    if let Some(id) = exclude
        && (!acl::effective(&mut tx,&u).await?.contains("request.edit.self")||!sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "LeaveRequest" WHERE id=$1 AND "organizationId"=$2 AND "userId"=$3 AND version=$4 AND status IN ('DRAFT','CHANGES_REQUESTED'))"#)
           .bind(id).bind(&u.org).bind(&u.id).bind(d.version.ok_or_else(invalid)?).fetch_one(&mut *tx).await?){
              return Err(Problem::rule(StatusCode::CONFLICT,"request_changed","La demande a changé. Actualisez la page."))
        }
    let params = suggestions::Input { period, leave_type_id: &d.leave_type_id, exclude };
    let data = match d.command.as_deref() {
        Some("preview") => {
            tx.commit().await?;
            return preview::simulate(c, &u, &d, period, exclude).await.map(Json);
        }
        Some("alternatives") => {
            json!(suggestions::suggest_alternatives(&mut tx, &u, &params, chrono::Utc::now()).await?)
        }
        Some("backups") => json!(suggestions::backup_suggestions(&mut tx, &u, &params).await?),
        _ => return Err(invalid()),
    };
    tx.commit().await?;
    Ok(Json(data))
}

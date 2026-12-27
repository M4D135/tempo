//! Une confirmation porte sur les dates, les demi-journées, le relais et le texte partagés.
use super::*;
use crate::{
    assistance::{Handover, Request as Absence, Response as Answer},
    state::Status,
};
use axum::{Form, extract::Path, response::Redirect};
use chrono::{NaiveDateTime, Utc};
use maud::{Markup, html};
use serde::Deserialize;
use sqlx::{PgConnection, Row};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Leave {
    id: String,
    #[serde(flatten)]
    data: Absence,
    version: i32,
    submitted_at: Option<NaiveDateTime>,
}
#[derive(Deserialize)]
struct Relay {
    id: String,
    version: i32,
    #[serde(flatten)]
    data: Handover,
}
struct Details {
    leave: Leave,
    previous: Option<Relay>,
    inherited: bool,
}
fn decode<T: serde::de::DeserializeOwned>(v: Value) -> Result<T> {
    serde_json::from_value(v).map_err(|_| Problem::internal())
}
fn stale() -> Problem {
    Problem::rule(
        StatusCode::CONFLICT,
        "handover_changed",
        "Cette sollicitation a changé, a déjà reçu une réponse ou concerne une période terminée. Actualisez la page.",
    )
}
fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "not_found", "Passation introuvable.")
}
fn label(s: Answer) -> &'static str {
    match s {
        Answer::Requested => "En attente",
        Answer::Accepted => "Confirmée",
        Answer::Declined => "Déclinée",
        Answer::Invalidated => "Invalidée",
    }
}

async fn load(tx: &mut PgConnection, org: &str, id: &str, lock: bool) -> Result<Details> {
    if lock {
        sqlx::query(r#"SELECT id FROM "LeaveRequest" WHERE id=$1 AND "organizationId"=$2 FOR UPDATE"#)
            .bind(id)
            .bind(org)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(missing)?;
    }
    let row=sqlx::query(r#"SELECT jsonb_build_object('id',r.id,'userId',r."userId",'version',r.version,'status',r.status,'submittedAt',r."submittedAt",
    'startDate',r."startDate",'endDate',r."endDate",'startPart',r."startPart",'endPart',r."endPart",'backupUserId',r."backupUserId",'handoverNote',r."handoverNote") AS request,
    to_jsonb(h) AS relay,ARRAY(SELECT type FROM "LeaveRequestEvent" WHERE "requestId"=r.id) AS events
    FROM "LeaveRequest" r JOIN "User" p ON p.id=r."userId" AND p."organizationId"=$2
    JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$2
    LEFT JOIN "LeaveHandover" h ON h."requestId"=r.id AND h."organizationId"=$2
    WHERE r.id=$1 AND r."organizationId"=$2"#).bind(id).bind(org).fetch_optional(tx).await?.ok_or_else(missing)?;
    Ok(Details {
        leave: decode(row.try_get("request")?)?,
        previous: row.try_get::<Option<Value>, _>("relay")?.map(decode).transpose()?,
        inherited: crate::privacy::is_transferred_on_offboard(&row.try_get::<Vec<String>, _>("events")?),
    })
}

async fn allowed(tx: &mut PgConnection, u: &User, d: &Details, lock: bool) -> Result<bool> {
    if d.previous.is_some() {
        return Ok(true);
    }
    let flags = store::personal_features(tx, u, lock).await?;
    let cutoff = flags
        .disabled_since
        .get("handovers")
        .and_then(Option::as_ref)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.naive_utc());
    Ok(flags.enabled.get("handovers") == Some(&true) || d.leave.submitted_at.zip(cutoff).is_some_and(|(a, b)| a < b))
}

async fn event(tx: &mut PgConnection, u: &User, id: &str, kind: &str, data: Value) -> Result<()> {
    drafts::event(tx, u, id, kind, &data).await?;
    notify::audit(tx, &u.org, Some(&u.id), &kind.replacen('_', ".", 1), "leave_request", id, data).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Change {
    version: i32,
    action: String,
    backup_user_id: Option<String>,
    handover_note: Option<String>,
}
async fn edit(tx: &mut PgConnection, u: &User, id: &str, c: &Change) -> Result<()> {
    if !acl::effective(tx, u).await?.contains("request.edit.self") {
        return Err(Problem::denied("Accès refusé."));
    }
    let d = load(tx, &u.org, id, true).await?;
    let r = &d.leave;
    if r.data.user_id != u.id {
        return Err(Problem::denied("Accès refusé."));
    }
    if d.inherited {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "inherited_handover",
            "Cette demande provient d’un ancien transfert. Demandez à l’administration de la rendre à son auteur avant de modifier ou partager sa passation.",
        ));
    }
    if r.version != c.version {
        return Err(Problem::rule(StatusCode::CONFLICT, "request_changed", "La demande a changé. Actualisez la page."));
    }
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    let s = &r.data.scope;
    if !r.data.status.active() || s.period.end_date < today {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "handover_unavailable",
            "La demande doit être soumise et la période ne doit pas être terminée.",
        ));
    }
    if !allowed(tx, u, &d, true).await? {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "Les nouvelles passations sont désactivées. Les passations déjà engagées restent traitables.",
        ));
    }
    let ask = match c.action.as_str() {
        "request" => true,
        "update" => false,
        _ => return Err(Problem::rule(StatusCode::BAD_REQUEST, "validation", "Action invalide.")),
    };
    let (backup, note) = if ask {
        (s.backup_user_id.as_deref(), s.handover_note.as_deref())
    } else {
        (c.backup_user_id.as_deref().filter(|v| !v.is_empty()), c.handover_note.as_deref())
    };
    if note.is_some_and(|n| n.encode_utf16().count() > 2000) {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            if ask { "handover_note_too_long" } else { "invalid_handover_note" },
            "La note de passation est limitée à 2 000 caractères.",
        ));
    }
    if let Some(b) = backup {
        if b == u.id || b.encode_utf16().count() > 200 {
            return Err(Problem::rule(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_backup",
                "Choisissez un autre collègue pour assurer le relais.",
            ));
        }
        if sqlx::query(
            r#"SELECT id FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL"#,
        )
        .bind(b)
        .bind(&u.org)
        .fetch_optional(&mut *tx)
        .await?
        .is_none()
        {
            return Err(Problem::rule(
                StatusCode::UNPROCESSABLE_ENTITY,
                "unavailable_backup",
                "Cette personne n’est plus disponible comme relais. Choisissez un autre collègue.",
            ));
        }
    }
    if !ask {
        let next_note = note.map(str::trim).filter(|n| !n.is_empty());
        if backup == s.backup_user_id.as_deref() && s.handover_note.as_deref() == next_note {
            return Ok(());
        }
        let version = c.version;
        let now = Utc::now().naive_utc();
        let request = &r.data;
        let res = sqlx::query(r#"UPDATE "LeaveRequest" SET "backupUserId"=$1,"handoverNote"=$2,version=$3,"updatedAt"=$4 WHERE id=$5 AND "organizationId"=$6 AND "userId"=$7 AND version=$8"#).bind(backup).bind(next_note).bind(version + 1).bind(PgCivil(now)).bind(id).bind(&u.org).bind(&u.id).bind(version).execute(&mut *tx).await?;
        if res.rows_affected() != 1 {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "request_changed",
                "La demande a changé. Actualisez la page avant de modifier la passation.",
            ));
        }
        sqlx::query(r#"UPDATE "ApprovalStep" SET "requestVersion"=$1 WHERE "leaveRequestId"=$2 AND status='PENDING'::text::"ApprovalStepStatus" AND "requestVersion"=$3"#).bind(version + 1).bind(id).bind(version).execute(&mut *tx).await?;
        if request.status == Status::Pending {
            let cnt = sqlx::query(r#"UPDATE "EmailOutbox" SET "requestVersion"=$1 WHERE "organizationId"=$2 AND "requestId"=$3 AND "eventType"='approval_requested' AND status='PENDING'::text::"EmailOutboxStatus" AND "requestVersion"=$4"#).bind(version + 1).bind(&u.org).bind(id).bind(version).execute(&mut *tx).await?.rows_affected();
            if cnt > 0 {
                notify::audit(
                    tx,
                    &u.org,
                    Some(&u.id),
                    "handover.approval_email_version_updated",
                    "leave_request",
                    id,
                    json!({"count": cnt, "fromVersion": version, "toVersion": version + 1}),
                )
                .await?;
            }
        }
        drafts::changes::invalidate(tx, u, id).await?;

        return event(tx, u, id, "handover_updated", json!({})).await;
    }
    let Some(backup_id) = backup else {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "handover_unavailable",
            "Choisissez une personne de relais.",
        ));
    };
    if d.previous
        .as_ref()
        .is_some_and(|h| matches!(r.data.effective_status(&h.data), Answer::Requested | Answer::Accepted))
    {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "handover_already_requested",
            "Cette passation a déjà été envoyée ou confirmée. Actualisez la page pour voir son état.",
        ));
    }
    let previous = d.previous;
    let new_version = previous.as_ref().map_or(1, |p| p.version + 1);
    let now = Utc::now().naive_utc();
    let handover_id = if let Some(prev) = &previous {
        let res = sqlx::query(r#"UPDATE "LeaveHandover" SET "backupUserId"=$1,"startDate"=$2,"endDate"=$3,"startPart"=$4::text::"DayPart","endPart"=$5::text::"DayPart","handoverNote"=$6,status='REQUESTED'::text::"LeaveHandoverStatus","requestedAt"=$7,"respondedAt"=NULL,version=$8,"updatedAt"=$7 WHERE id=$9 AND "organizationId"=$10 AND version=$11"#).bind(backup_id).bind(s.period.start_date.to_string()).bind(s.period.end_date.to_string()).bind(s.period.start_part.as_str()).bind(s.period.end_part.as_str()).bind(&s.handover_note).bind(PgCivil(now)).bind(new_version).bind(&prev.id).bind(&u.org).bind(prev.version).execute(&mut *tx).await?;
        if res.rows_affected() != 1 {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "handover_changed",
                "La passation a changé. Actualisez la page.",
            ));
        }
        prev.id.clone()
    } else {
        let nid = Uuid::new_v4().simple().to_string();
        sqlx::query(r#"INSERT INTO "LeaveHandover"(id,"organizationId","requestId","backupUserId",status,version,"startDate","endDate","startPart","endPart","handoverNote","requestedAt","respondedAt","createdAt","updatedAt") VALUES ($1,$2,$3,$4,'REQUESTED'::text::"LeaveHandoverStatus",$5,$6,$7,$8::text::"DayPart",$9::text::"DayPart",$10,$11,NULL,$11,$11)"#).bind(&nid).bind(&u.org).bind(id).bind(backup_id).bind(new_version).bind(s.period.start_date.to_string()).bind(s.period.end_date.to_string()).bind(s.period.start_part.as_str()).bind(s.period.end_part.as_str()).bind(&s.handover_note).bind(PgCivil(now)).execute(&mut *tx).await?;
        nid
    };

    event(
        tx,
        u,
        id,
        "handover_requested",
        json!({"handoverId":handover_id,"version":new_version,"backupUserId":backup_id}),
    )
    .await?;
    notify::notify(
        tx,
        &u.org,
        notify::Notice {
            user_id: backup_id,
            kind: "handover_requested",
            title: "Une confirmation de relais vous est demandée",
            body: Some("Consultez les dates et la note de passation avant de répondre."),
            url: Some(&format!("/relais#{handover_id}")),
            key: Some(&format!("handover:{handover_id}:{new_version}:requested")),
            ..Default::default()
        },
    )
    .await?;
    Ok(())
}
async fn respond(tx: &mut PgConnection, u: &User, handover_id: &str, c: &Change) -> Result<()> {
    acl::effective(tx, u).await?;
    let accept = match c.action.as_str() {
        "accept" => true,
        "decline" => false,
        _ => {
            return Err(Problem::rule(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_response",
                "Choisissez de confirmer ou de refuser ce relais.",
            ));
        }
    };
    let id: String = sqlx::query_scalar(
        r#"SELECT "requestId" FROM "LeaveHandover" WHERE id=$1 AND "organizationId"=$2 AND "backupUserId"=$3"#,
    )
    .bind(handover_id)
    .bind(&u.org)
    .bind(&u.id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;
    let d = load(tx, &u.org, &id, true).await?;
    let h = d.previous.ok_or_else(missing)?;
    let request = d.leave.data;
    if h.id != handover_id || h.data.scope.backup_user_id.as_deref() != Some(&u.id) {
        return Err(missing());
    }
    let version = c.version;
    if d.inherited
        || h.version != version
        || !request.can_respond(&h.data, Utc::now().with_timezone(&u.zone).date_naive())
    {
        return Err(stale());
    }
    if request.user_id == u.id {
        return Err(Problem::denied("Accès refusé."));
    }
    let status = if accept { "ACCEPTED" } else { "DECLINED" };
    let new_version = version + 1;
    let now = chrono::Utc::now().naive_utc();
    let res = sqlx::query(r#"UPDATE "LeaveHandover" SET status=$1::text::"LeaveHandoverStatus",version=$2,"respondedAt"=$3,"updatedAt"=$3 WHERE id=$4 AND "organizationId"=$5 AND "backupUserId"=$6 AND status='REQUESTED'::text::"LeaveHandoverStatus" AND version=$7"#).bind(status).bind(new_version).bind(PgCivil(now)).bind(handover_id).bind(&u.org).bind(&u.id).bind(version).execute(&mut *tx).await?;
    if res.rows_affected() != 1 {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "handover_changed",
            "Une réponse a déjà été enregistrée. Actualisez la page.",
        ));
    }
    let kind = if accept { "handover_accepted" } else { "handover_declined" };
    let (title, body) = if accept {
        ("Votre relais a confirmé la passation", "Son accord concerne les dates et la note partagées.")
    } else {
        ("Votre relais a décliné la passation", "Prévoyez une autre personne ou adaptez la passation.")
    };
    notify::notify(
        tx,
        &u.org,
        notify::Notice {
            user_id: &request.user_id,
            kind,
            title,
            body: Some(body),
            url: Some(&format!("/demandes/{}", id)),
            key: Some(&format!(
                "handover:{handover_id}:{new_version}:{}",
                if accept { "accepted" } else { "declined" }
            )),
            ..Default::default()
        },
    )
    .await?;

    event(tx, u, &id, kind, json!({"handoverId":handover_id,"version":new_version,"backupUserId":u.id})).await?;
    Ok(())
}

pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    path: MatchedPath,
    Path(id): Path<String>,
    headers: HeaderMap,
    Form(c): Form<Change>,
) -> Result<Response> {
    let u = User::require(u)?;
    let answering = path.as_str().starts_with("/relais/");
    if c.version < 1 {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_version",
            "Actualisez la page avant de réessayer.",
        ));
    }
    store::serializable(&app.config.pool, &(u, &id, c, answering), |tx, (u, id, c, answering)| {
        Box::pin(async move { if *answering { respond(tx, u, id, c).await } else { edit(tx, u, id, c).await } })
    })
    .await?;
    if headers.get(header::ACCEPT).is_some_and(|s| s == "application/json") {
        return Ok(axum::Json(json!({"ok":true})).into_response());
    }
    Ok(if answering { Redirect::to("/relais") } else { Redirect::to(&format!("/demandes/{id}")) }.into_response())
}

// Après vérification du droit de lecture de la demande par detail::page.
pub(super) async fn panel(c: &Config, u: &User, id: &str, version: i32, show_link: bool) -> Result<Markup> {
    let mut tx = c.pool.begin().await?;
    let d = load(&mut tx, &u.org, id, false).await?;
    let r = &d.leave;
    if r.version != version || r.id != id {
        return Err(Problem::rule(StatusCode::CONFLICT, "request_changed", "La demande a changé. Actualisez la page."));
    }
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    let s = &r.data.scope;
    let status = d.previous.as_ref().map(|h| r.data.effective_status(&h.data));
    let manage = !d.inherited
        && r.data.user_id == u.id
        && r.data.status.active()
        && s.period.end_date >= today
        && acl::effective(&mut tx, u).await?.contains("request.edit.self")
        && allowed(&mut tx, u, &d, false).await?;
    let users = if manage {
        sqlx::query_as::<_,(String,String)>(r#"SELECT id,coalesce("displayName","firstName"||' '||"lastName") FROM "User"
     WHERE "organizationId"=$1 AND id<>$2 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY "firstName","lastName",id"#)
     .bind(&u.org).bind(&u.id).fetch_all(&mut *tx).await?
    } else {
        vec![]
    };
    tx.commit().await?;
    let ask = manage
        && status.is_none_or(|a| matches!(a, Answer::Invalidated | Answer::Declined))
        && users.iter().any(|(id, _)| Some(id) == s.backup_user_id.as_ref())
        && s.handover_note.as_deref().is_none_or(|s| s.encode_utf16().count() <= 2000);
    let url = format!("/demandes/{id}/relais");
    Ok(html! {
      @let link = html! { @if show_link {a.handover-link href="/relais"{"Voir les relais qui me sont demandés"}} };
      @if !d.inherited && (manage || status.is_some() || s.handover_note.is_some()){
        section.leave-handover{
         div.handover-heading{
             h2{"Relais et passation"}
             span{(status.map_or("Confirmation non demandée",label))}
         }
         @if manage{
           p{span{"Personne choisie : "}(users.iter().find(|(id,_)| Some(id)==s.backup_user_id.as_ref()).map_or("Aucune personne choisie",|(_,name)|name.as_str()))}
           p{span{"Choisir une personne ne vaut pas accord. Elle doit recevoir une sollicitation et confirmer elle-même."}}
           details{
           summary{"Préparer la passation"}
           form.handover method="post" action=(url){
             input type="hidden" name="version" value=(r.version);
             label{"Personne de relais" select name="backupUserId"{
                option value=""{"Aucune"}
                @for (id,name) in users{option value=(id) selected[Some(&id)==s.backup_user_id.as_ref()]{(name)}}
             }}
             label{"Note partagée" textarea name="handoverNote" rows="3" maxlength="2000"{(s.handover_note.as_deref().unwrap_or_default())}}
             button name="action" value="update"{"Enregistrer la passation"}
           }
           }
           @if ask{
              form.handover method="post" action=(url){
                input type="hidden" name="version" value=(r.version);
                button name="action" value="request"{"Demander la confirmation du relais enregistré"}
              }
           }
         } @else if let Some(note)=&s.handover_note {p{(note)}}
         (link)
        }
      } @else {(link)}
    })
}
pub(super) async fn inbox(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    let rows=sqlx::query(r#"WITH inbox AS (
    SELECT h.id,to_jsonb(h) AS relay, h."requestedAt",h."startDate",
       jsonb_build_object('userId',r."userId",'status',r.status,'startDate',r."startDate",'endDate',r."endDate",
           'startPart',r."startPart",'endPart',r."endPart",'backupUserId',r."backupUserId",'handoverNote',r."handoverNote") AS request,
       coalesce(p."displayName",p."firstName"||' '||p."lastName") AS name,
       row_number() OVER (ORDER BY h."requestedAt" DESC,h.id DESC) AS recent,
       h.status='REQUESTED' AND r.status IN ('PENDING','APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING') AND h."endDate">=$3
       AND r."backupUserId"=h."backupUserId" AND r."startDate"=h."startDate" AND r."endDate"=h."endDate"
       AND r."startPart"=h."startPart" AND r."endPart"=h."endPart" AND r."handoverNote" IS NOT DISTINCT FROM h."handoverNote" AS pending
    FROM "LeaveHandover" h JOIN "LeaveRequest" r ON r.id=h."requestId" AND r."organizationId"=$1
    JOIN "User" p ON p.id=r."userId" AND p."organizationId"=$1
    WHERE h."organizationId"=$1 AND h."backupUserId"=$2 AND p.id<>$2
 ) SELECT *,count(*) FILTER(WHERE pending) OVER() AS total FROM inbox WHERE recent<=100 OR pending
 ORDER BY pending DESC NULLS LAST, CASE WHEN pending THEN "startDate" END,"requestedAt" DESC,id LIMIT 200"#)
 .bind(&u.org).bind(&u.id).bind(today.to_string()).fetch_all(&app.config.pool).await?;
    let mut total = 0;
    let mut items = Vec::new();
    for row in rows {
        let h: Relay = decode(row.try_get("relay")?)?;
        let r: Absence = decode(row.try_get("request")?)?;
        let answer = r.effective_status(&h.data);
        let respond = r.can_respond(&h.data, today);
        total = row.try_get::<i64, _>("total")?;
        let recent: i64 = row.try_get("recent")?;
        let period = h.data.scope.period;
        items.push((
            !respond,
            period.start_date,
            row.civil::<NaiveDateTime>("requestedAt")?,
            recent,
            html! {
              section id=(h.id){
               h2{(row.try_get::<&str,_>("name")?)}
               p{(actions::range(&period.start_date.to_string(),&period.end_date.to_string())?)" · "(label(answer))}
               @if answer!=Answer::Invalidated { @if let Some(note)=h.data.scope.handover_note{p{(note)}} }
               @if respond{
                  form.handover method="post" action={"/relais/"(h.id)}{
                     input type="hidden" name="version" value=(h.version);
                     button name="action" value="accept"{"Je confirme le relais"}
                     button.secondary name="action" value="decline"{"Je ne peux pas assurer ce relais"}
                  }
               }
            }},
        ));
    }
    items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| if a.0 { b.2.cmp(&a.2) } else { a.1.cmp(&b.1) }));
    Ok(pages::layout(
        "Mes relais",
        html! {
           h1{"Mes relais"}
           p{"Les collègues qui vous demandent d’assurer leur relais. Consultez leur passation, puis confirmez ou déclinez."}
           @if items.is_empty(){
               section.empty-handover{div.empty-mail{div.empty-icon{(icons::icon("Users"))} h2{"Aucun relais demandé"}
                   p{"Les sollicitations qui vous sont adressées apparaîtront ici. Choisir votre nom dans une demande ne vaut jamais votre accord."}}
               }
           }@else{p.meta{(total)" en attente de réponse"}}
           @for (i,(_,_,_,recent,content)) in items.into_iter().enumerate(){@if i<100||recent<=100{(content)}}
        },
        true,
    ))
}

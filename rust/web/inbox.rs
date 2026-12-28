use super::*;
use axum::{Form, extract::Path, response::Redirect};
use chrono::NaiveDateTime;
use maud::{Markup, html};
use pages::{layout, signed};
use serde::Deserialize;
use sqlx::Row;

fn destination(value: Option<&str>) -> &str {
    value
        .filter(|v| {
            v.starts_with('/')
                && !v.starts_with("//")
                && !v.contains('\\')
                && !v.chars().any(char::is_control)
                && v.is_ascii()
        })
        .unwrap_or("/notifications")
}
fn when(date: NaiveDateTime, u: &User) -> String {
    date.and_utc().with_timezone(&u.zone).format("%d/%m/%Y à %H:%M").to_string()
}
fn missing() -> Problem {
    Problem(StatusCode::NOT_FOUND, "Introuvable", "Cet élément est introuvable.".into(), None)
}

fn notification_date(date: NaiveDateTime) -> String {
    use chrono::Datelike;
    let local = date.and_utc().with_timezone(&chrono_tz::Europe::Paris);
    let day = ["Lun.", "Mar.", "Mer.", "Jeu.", "Ven.", "Sam.", "Dim."][local.weekday().num_days_from_monday() as usize];
    let month = crate::coverage::MONTHS_FR_SHORT[local.month0() as usize];
    format!("{day} {} {month}, {}", local.day(), local.format("%H:%M"))
}

pub(super) async fn notifications(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let rows = sqlx::query_as::<_, (String, String, Option<String>, bool, PgCivil<NaiveDateTime>, bool)>(
        r#"
        SELECT n.id,n.title,n.body,n."actionUrl" IS NOT NULL,n."createdAt",n."readAt" IS NULL
        FROM "Notification" n JOIN "User" u ON n."userId"=u.id WHERE u.id=$1 AND u."organizationId"=$2
        ORDER BY n."createdAt" DESC,n.id LIMIT 100"#,
    )
    .bind(&u.id)
    .bind(&u.org)
    .fetch_all(&app.config.pool)
    .await?;
    let unread_count = rows.iter().filter(|r| r.5).count();
    Ok(layout(
        "Notifications",
        html! {
            div.notifications{
                div.inbox-heading{
                    div{
                        h1{"Notifications"}
                        p{@if unread_count>0{(unread_count)" non lue"@if unread_count>1{"s"}"."}@else{"Tout est lu."}}
                    }
                    @if unread_count>0{form method="post" action="/notifications"{
                        button.secondary name="action" value="all"{(icons::icon("Check"))"Tout marquer comme lu"}
                    }}
                }
                section.notification-list{
                    @if rows.is_empty(){div.empty-mail{
                        (icons::icon("BellOff"))
                        h2{"Aucune notification"}
                        p{"Les décisions et demandes qui vous concernent apparaîtront ici."}
                    }}
                    @for (id,title,body,link,at,unread) in rows{
                        article.unread[unread]{
                            div{
                                h3{@if unread{span.visually-hidden{"Non lue · "}}(title)}
                                @if let Some(body)=body{p{(body)}}
                                time datetime=(at.0.and_utc().to_rfc3339()) title=(when(at.0,&u)){(notification_date(at.0))}
                            }
                            form method="post" action="/notifications"{
                                input type="hidden" name="id" value=(id);
                                @if link{button name="action" value="open"{"Ouvrir"}}
                                @if unread{button name="action" value="read" title="Marquer comme lu"{
                                    (icons::icon("Check"))span.visually-hidden{"Marquer comme lu"}
                                }}
                            }
                        }
                    }
                }
            }
        },
        true,
    ))
}

#[derive(Deserialize)]
pub(super) struct Action {
    action: String,
    id: Option<String>,
}
impl Action {
    fn identifier(&self) -> Result<&str> {
        self.id.as_deref().filter(|s| !s.is_empty() && s.len() <= 100).ok_or_else(missing)
    }
}
pub(super) async fn read_notification(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(action): Form<Action>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    let id = match action.action.as_str() {
        "all" => None,
        "read" | "open" => Some(action.identifier()?),
        _ => return Err(missing()),
    };
    let targets: Vec<Option<String>> = sqlx::query_scalar(
        r#"UPDATE "Notification" n SET "readAt"=now() AT TIME ZONE 'UTC'
        FROM "User" u WHERE u.id=$1 AND u."organizationId"=$2 AND n."userId"=u.id
        AND ($3::text IS NULL OR n.id=$3) AND n."readAt" IS NULL RETURNING n."actionUrl""#,
    )
    .bind(&u.id)
    .bind(&u.org)
    .bind(id)
    .fetch_all(&app.config.pool)
    .await?;
    if action.action == "open" {
        let target=match targets.first(){
            Some(t)=>t.clone(),
            None=>sqlx::query_scalar::<_,Option<String>>(r#"SELECT n."actionUrl" FROM "Notification" n JOIN "User" u ON u.id=n."userId" WHERE u.id=$1 AND u."organizationId"=$2 AND n.id=$3"#).bind(&u.id).bind(&u.org).bind(id).fetch_optional(&app.config.pool).await?.flatten()
        };
        return Ok(Redirect::to(destination(target.as_deref())));
    }
    Ok(Redirect::to("/notifications"))
}

fn thread(id: &str) -> String {
    format!("/messagerie/{}", percent_encoding::utf8_percent_encode(id, percent_encoding::NON_ALPHANUMERIC))
}
async fn can_send(c: &Config, u: &User) -> Result<bool> {
    Ok(u.messaging && acl::permissions(c, u).await?.contains("message.send"))
}

type Thread = (String, String, String, Option<PgCivil<NaiveDateTime>>, i64);
pub(super) async fn threads(tx: &mut sqlx::PgConnection, u: &User) -> Result<Vec<Thread>> {
    let rows=sqlx::query_as::<_,Thread>(r#"WITH conversations AS (
        SELECT DISTINCT ON (p.id) p.id,coalesce(p."displayName",p."firstName"||' '||p."lastName") AS name,
            left(m.body,120) AS preview,m."sentAt",count(*) FILTER(WHERE m."recipientId"=$1 AND m."readAt" IS NULL) OVER (PARTITION BY p.id) AS unread
        FROM "Message" m JOIN "User" p ON p.id=CASE WHEN m."senderId"=$1 THEN m."recipientId" ELSE m."senderId" END AND p."organizationId"=$2
        WHERE m."organizationId"=$2 AND (m."senderId"=$1 OR m."recipientId"=$1)
        ORDER BY p.id,m."sentAt" DESC NULLS LAST,m.id DESC)
        SELECT * FROM conversations ORDER BY "sentAt" DESC NULLS LAST,id LIMIT 500"#)
        .bind(&u.id).bind(&u.org).fetch_all(tx).await?;
    Ok(rows)
}
pub(super) async fn conversations(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let c = &app.config;
    let mut conn = c.pool.acquire().await?;
    let permissions = acl::effective(&mut conn, &u).await?;
    let allowed = u.messaging && permissions.contains("message.send");
    let module = if permissions.contains("user.manage") {
        Some(store::organization_features(&mut conn, &u.org).await?)
    } else {
        None
    };
    let rows = threads(&mut conn, &u).await?;
    Ok(layout(
        "Messagerie",
        html! {
            div.inbox-heading{
                div{h1{"Messagerie"}
                    p{"Échangez avec votre équipe et l'administration."}
                }
                @if allowed{a href="/messagerie/envoyer"{(icons::icon("Plus"))"Nouveau message"}}
            }
            @if !u.messaging{p{"La messagerie est désactivée. Vous pouvez consulter vos conversations et les marquer comme lues ; les nouveaux envois sont arrêtés."}}
            @if let Some(state) = module {
                @let enabled = state.enabled["messaging"];
                section.inbox-module {
                    div {
                        span{(icons::icon(if enabled {"Mail"} else {"MailX"}))}
                        div {
                            p{"Messagerie interne"}
                            p{@if enabled{"Activée pour toute l’organisation."}
                              @else{"Désactivée : les conversations restent consultables, les nouveaux envois sont arrêtés."}}
                        }
                    }
                    form method="post" action="/admin/fonctionnalites" aria-label="Messagerie interne" {
                        input type="hidden" name="fromInbox" value="true";
                        input type="hidden" name="expectedVersion" value=(state.version);
                        button name="messaging" value="true" disabled[enabled]{"Activée"}
                        button name="messaging" value="false" disabled[!enabled]{"Désactivée"}
                    }
                    small{"L’historique existant est conservé : une réactivation le remet à disposition."}
                }
            }
            @if rows.iter().any(|r|r.4>0){form method="post" action="/messagerie"{button name="action" value="all"{"Tout marquer comme lu"}}}
            section.empty-mail[rows.is_empty()]{
                @if rows.is_empty(){div.empty-icon{(icons::icon("Send"))}h2{"Aucun message"}
                    p{@if u.messaging{"Votre messagerie est vide. Les échanges avec votre équipe apparaîtront ici."}
                      @else{"Aucune conversation enregistrée."}}
                    @if allowed{a href="/messagerie/envoyer"{(icons::icon("Plus"))"Premier message"}}
                }
                @for (other,name,preview,at,count) in rows{
                    article{div{a href=(thread(&other)){(name)} @if let Some(at)=at{small{(when(at.0,&u))}} p{(preview)}}
                    @if count>0{b{(count)" non lu(s)"}}}
                }
            }
        },
        true,
    ))
}
fn editor(options: Markup) -> Markup {
    html! {form method="post" action="/messagerie/envoyer"{
        (options)
        label{"Objet (optionnel)" input name="subject" maxlength="200" placeholder="Objet du message";}
        label{"Message" textarea name="body" maxlength="5000" rows="5" placeholder="Votre message…" required{}}
        button type="submit"{(icons::icon("Send"))"Envoyer"}
    }}
}

pub(super) async fn compose(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let c = &app.config;
    if !u.messaging {
        return Ok(Redirect::to("/messagerie").into_response());
    }
    if !can_send(c, &u).await? {
        return Ok(layout(
            "Nouveau message",
            html! {
                h1{"Nouveau message"} a href="/messagerie"{"Retour"}
                p role="alert"{"Votre compte ne permet pas l’envoi de messages."}
            },
            true,
        ));
    }
    let users=sqlx::query(r#"SELECT id,coalesce("displayName","firstName"||' '||"lastName") AS name,email,
      concat_ws(' ',"firstName","lastName","displayName",email) AS search,
      "avatarColor" AS color,"avatarEmoji" AS value,"avatarZoom","avatarOffsetX","avatarOffsetY",
      CASE WHEN "avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind FROM "User" WHERE "organizationId"=$1 AND id<>$2 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY "firstName","lastName",id"#)
        .bind(&u.org).bind(&u.id).fetch_all(&c.pool).await?;
    Ok(layout(
        "Nouveau message",
        html! {
            h1{"Nouveau message"}
            a.back.message-return href="/messagerie"{(icons::icon("ArrowLeft"))"Retour"}
            @if users.is_empty(){p{"Aucun destinataire disponible."}}
            @else{section.compose-message{(editor(html!{
                fieldset id="recipients"{
                    legend{"Destinataire"}
                    input type="search" aria-label="Rechercher une personne" placeholder="Rechercher une personne…" autocomplete="off" hidden;
                    div.selected-person hidden{span{}button.secondary type="button" aria-label="Retirer le destinataire"{(icons::icon("X"))}}
                    div.recipient-list id="recipient-options"{
                        @for (i,row) in users.iter().enumerate(){
                            label id={"recipient-"(i)} data-search=(row.try_get::<&str,_>("search")?){
                                input type="radio" name="recipientId" required value=(row.try_get::<&str,_>("id")?);
                                (profile::menu_portrait(row)?)
                                span{(row.try_get::<&str,_>("name")?)}
                                small{(row.try_get::<&str,_>("email")?)}
                            }
                        }
                        p role="status" hidden{"Aucune personne ne correspond à cette recherche."}
                    }
                }
            }))}}
        },
        true,
    ))
}
pub(super) async fn conversation(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(other): Path<String>,
) -> Result<Response> {
    let u = match signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let c = &app.config;
    let (name,active,roles)=sqlx::query_as::<_,(String,bool,String)>(r#"SELECT coalesce("displayName","firstName"||' '||"lastName"),status='ACTIVE' AND "deletedAt" IS NULL,
        coalesce((SELECT string_agg(r.name,' · ' ORDER BY r."sortOrder",r.name,r.id) FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId"
                  WHERE a."userId"=$1 AND r."organizationId"=$2),
                 CASE WHEN role='ADMIN' AND NOT EXISTS(SELECT FROM "AclRole" WHERE "organizationId"=$2)
                      THEN 'Administration' ELSE 'Collaborateur' END)
        FROM "User" WHERE id=$1 AND "organizationId"=$2"#)
        .bind(&other).bind(&u.org).fetch_optional(&c.pool).await?.ok_or_else(missing)?;
    let rows = sqlx::query_as::<_, (String, String, String, String, Option<PgCivil<NaiveDateTime>>, bool)>(
        r#"
        SELECT id,"senderId",subject,body,"sentAt","readAt" IS NULL FROM "Message"
        WHERE "organizationId"=$1 AND (("senderId"=$2 AND "recipientId"=$3) OR ("senderId"=$3 AND "recipientId"=$2))
        ORDER BY "sentAt",id"#,
    )
    .bind(&u.org)
    .bind(&u.id)
    .bind(&other)
    .fetch_all(&c.pool)
    .await?;
    if !active && rows.is_empty() {
        return Err(missing());
    }
    let allowed = active && can_send(c, &u).await?;
    Ok(layout(
        "Conversation",
        html! {
            h1{(name)}
            p{(roles)}
            a.back.message-return href="/messagerie"{(icons::icon("ArrowLeft"))"Retour"}
            @if rows.iter().any(|r|r.1==other && r.5){
                form method="post" action="/messagerie"{
                    input type="hidden" name="id" value=(other);
                    button name="action" value="thread"{"Marquer la conversation comme lue"}
                }
            }
            section.conversation{
                @if rows.is_empty(){p{"Aucun message. Commencez la conversation ci-dessous."}}
                @for (id,sender,subject,body,at,unread) in rows{
                    article{div{
                        small{(if sender==u.id{"Moi"}else{&name}) @if let Some(at)=at{" · "(when(at.0,&u))} @if unread && sender!=u.id {" · Non lu"}}
                        @if !subject.is_empty(){h3{(subject)}}
                        p.message{(body)}
                    }
                    details{summary{"Options"}form method="post" action="/messagerie"{
                        input type="hidden" name="id" value=(id);
                        @if unread && sender!=u.id{button name="action" value="read"{"Marquer comme lu"}}
                        button.secondary name="action" value="delete"{"Supprimer pour les deux personnes"}
                    }}}
                }
            }
            @if allowed{
                form.reply-message method="post" action="/messagerie/envoyer"{
                    input type="hidden" name="recipientId" value=(other);
                    label{"Objet (optionnel)" input name="subject" maxlength="200" placeholder="Objet de votre réponse";}
                    label{"Message" textarea name="body" maxlength="5000" rows="3" placeholder="Votre message…" required{}}
                    button type="submit" aria-label="Envoyer"{(icons::icon("Send"))}
                }
            }
        },
        true,
    ))
}

pub(super) async fn manage(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(action): Form<Action>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    let pool = &app.config.pool;
    if action.action == "delete" {
        let other: Option<String> = sqlx::query_scalar(
            r#"DELETE FROM "Message" WHERE "organizationId"=$1 AND ("recipientId"=$2 OR "senderId"=$2) AND id=$3
            RETURNING CASE WHEN "senderId"=$2 THEN "recipientId" ELSE "senderId" END"#,
        )
        .bind(&u.org)
        .bind(&u.id)
        .bind(action.identifier()?)
        .fetch_optional(pool)
        .await?
        .ok_or_else(missing)?;
        if let Some(other) = other {
            return Ok(Redirect::to(&thread(&other)));
        }
    } else {
        let (sender, id) = match action.action.as_str() {
            "thread" => (Some(action.identifier()?), None),
            "all" => (None, None),
            "read" => (None, Some(action.identifier()?)),
            _ => return Err(missing()),
        };
        let row: Vec<String> = sqlx::query_scalar(
            r#"UPDATE "Message" SET "readAt"=now() AT TIME ZONE 'UTC'
            WHERE "organizationId"=$1 AND "recipientId"=$2 AND "readAt" IS NULL AND ($3::text IS NULL OR "senderId"=$3)
            AND ($4::text IS NULL OR id=$4) RETURNING "senderId""#,
        )
        .bind(&u.org)
        .bind(&u.id)
        .bind(sender)
        .bind(id)
        .fetch_all(pool)
        .await?;
        if let Some(id) = id {
            // Le rejeu par le destinataire garde la première date de lecture.
            // Le même refus couvre un message absent, hors organisation ou destiné à un tiers.
            let author = match row.into_iter().next() {
                Some(author) => author,
                None => sqlx::query_scalar::<_, String>(
                    r#"SELECT "senderId" FROM "Message" WHERE "organizationId"=$1 AND "recipientId"=$2 AND id=$3"#,
                )
                .bind(&u.org)
                .bind(&u.id)
                .bind(id)
                .fetch_optional(pool)
                .await?
                .ok_or_else(missing)?,
            };
            return Ok(Redirect::to(&thread(&author)));
        }
        if let Some(author) = sender {
            return Ok(Redirect::to(&thread(author)));
        }
    }
    Ok(Redirect::to("/messagerie"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Message {
    recipient_id: String,
    #[serde(default)]
    subject: String,
    body: String,
}
pub(super) async fn send(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(msg): Form<Message>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    let c = &app.config;
    if msg.body.trim().is_empty()
        || msg.body.encode_utf16().count() > 5000
        || msg.subject.encode_utf16().count() > 200
        || msg.recipient_id.is_empty()
        || msg.recipient_id.len() > 100
    {
        return Err(Problem(
            StatusCode::BAD_REQUEST,
            "Requête invalide",
            "Vérifiez le destinataire, l’objet et le corps du message.".into(),
            Some("validation"),
        ));
    }
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE").execute(&mut *tx).await?;
    deliver(&mut tx, &u, &msg).await?;
    tx.commit().await?;
    Ok(Redirect::to(&thread(&msg.recipient_id)))
}
pub(super) async fn deliver(tx: &mut sqlx::PgConnection, u: &User, msg: &Message) -> Result<String> {
    let enabled = store::personal_features(tx, u, true).await?.enabled.get("messaging") == Some(&true);
    if !enabled || !acl::effective(tx, u).await?.contains("message.send") {
        return Err(Problem::denied("Vous ne pouvez pas envoyer de message."));
    }
    let recipient = &msg.recipient_id;
    let row=sqlx::query(r#"SELECT id FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL FOR SHARE"#)
        .bind(recipient).bind(&u.org).fetch_optional(&mut *tx).await?;
    if row.is_none() {
        return Err(missing());
    }
    let id = Uuid::new_v4().simple().to_string();
    sqlx::query(
        r#"INSERT INTO "Message"(id,"organizationId","senderId","recipientId",subject,body,"sentAt")
        VALUES ($1,$2,$3,$4,$5,$6,now() AT TIME ZONE 'UTC')"#,
    )
    .bind(&id)
    .bind(&u.org)
    .bind(&u.id)
    .bind(recipient)
    .bind(msg.subject.trim())
    .bind(msg.body.trim())
    .execute(&mut *tx)
    .await?;
    let preview = msg
        .body
        .chars()
        .scan(0, |n, ch| {
            *n += ch.len_utf16();
            (*n <= 100).then_some(ch)
        })
        .collect::<String>();
    let body = if msg.subject.is_empty() { preview } else { format!("{} — {preview}", msg.subject) };
    let title = format!("Nouveau message de {}", u.display.as_ref().unwrap_or(&u.first));
    sqlx::query(
        r#"INSERT INTO "Notification"(id,"userId",type,title,body,"actionUrl","sourceKey")
        VALUES ($1,$2,'new_message',$3,$4,'/messagerie',$5) ON CONFLICT ("userId","sourceKey") DO NOTHING"#,
    )
    .bind(Uuid::new_v4().simple().to_string())
    .bind(recipient)
    .bind(title)
    .bind(body)
    .bind(format!("message:{id}"))
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        r#"INSERT INTO "AuditEvent"(id,"organizationId","actorId",action,"subjectType","subjectId",data)
        VALUES ($1,$2,$3,'message.send','message',$4,$5)"#,
    )
    .bind(Uuid::new_v4().simple().to_string())
    .bind(&u.org)
    .bind(&u.id)
    .bind(&id)
    .bind(json!({"recipientId":recipient,"hasSubject":!msg.subject.is_empty()}))
    .execute(&mut *tx)
    .await?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn internal_only() {
        for v in [
            "https://example.invalid",
            "//example.invalid",
            "/\\example.invalid",
            "/\r\n",
            "/\t/host",
            "javascript:x",
            "",
        ] {
            assert_eq!(destination(Some(v)), "/notifications");
        }
        assert_eq!(destination(Some("/mes-conges?etat=ok")), "/mes-conges?etat=ok");
    }
}

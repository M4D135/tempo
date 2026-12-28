//! Lecture d'une demande. Le motif d'un tiers ne sort qu'après validation de la trace d'audit.
use super::icons::icon;
use super::*;
use crate::privacy::{self, PrivateReasonChannel, RequestEvent};
use axum::extract::Path;
use chrono::Datelike;
use chrono::{NaiveDateTime, SecondsFormat};
use maud::{Markup, html};
use serde::Serialize;
use sqlx::{PgConnection, Row};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Person {
    id: String,
    first_name: String,
    last_name: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Backup {
    id: String,
    first_name: String,
}
#[derive(Serialize)]
struct Type {
    #[serde(skip)]
    color: Option<String>,
    id: String,
    code: String,
    label: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    sequence: i32,
    status: String,
    approver: Person,
    #[serde(skip)]
    portrait: Markup,
    #[serde(skip)]
    assigned: bool,
    #[serde(skip)]
    version: i32,
    delegated: bool,
    comment: Option<String>,
    acted_at: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    r#type: String,
    created_at: String,
    #[serde(skip)]
    actor: Option<String>,
    #[serde(skip)]
    comment: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Detail {
    id: String,
    user: Person,
    leave_type: Type,
    start_date: String,
    end_date: String,
    start_part: String,
    end_part: String,
    charged_quantity: f64,
    status: String,
    version: i32,
    public_comment: Option<String>,
    private_reason: Option<String>,
    backup_user: Option<Backup>,
    approval_steps: Vec<Step>,
    events: Vec<Event>,
    #[serde(skip)]
    can_read_balance: bool,
    #[serde(skip)]
    profile: Markup,
    #[serde(skip)]
    display_name: Option<String>,
}
fn instant(date: NaiveDateTime) -> String {
    date.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true)
}

async fn audit_read(
    conn: &mut PgConnection,
    u: &User,
    id: &str,
    request: privacy::PrivateReasonRequest,
    channel: PrivateReasonChannel,
) -> Result<()> {
    let day = chrono::Utc::now().with_timezone(&u.zone).date_naive().to_string();
    let key = privacy::private_reason_read_key(&privacy::PrivateReasonReadKeyInput {
        organization_id: u.org.clone(),
        reader_id: u.id.clone(),
        request_id: id.into(),
        day: day.clone(),
    });
    let mut data = serde_json::to_value(privacy::private_reason_subject(&request)).map_err(|_| Problem::internal())?;
    data["channel"] = json!(channel);
    data["day"] = json!(day);
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))").bind(key).execute(&mut *conn).await?;
    sqlx::query(
        r#"INSERT INTO "AuditEvent"(id,"organizationId","actorId",action,"subjectType","subjectId",data)
        SELECT $1,$2,$3,$4,'leave_request',$5,$6 WHERE NOT EXISTS(
        SELECT FROM "AuditEvent" WHERE "organizationId"=$2 AND "actorId"=$3 AND action=$4
        AND "subjectType"='leave_request' AND "subjectId"=$5 AND data->>'day'=$7)"#,
    )
    .bind(Uuid::new_v4().simple().to_string())
    .bind(&u.org)
    .bind(&u.id)
    .bind(privacy::PRIVATE_REASON_READ_ACTION)
    .bind(id)
    .bind(data)
    .bind(day)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

async fn read(c: &Config, u: &User, id: &str, channel: PrivateReasonChannel) -> Result<Detail> {
    // READ COMMITTED permet au second lecteur de voir la trace après le verrou consultatif.
    let mut tx = c.pool.begin().await?;
    let permissions = acl::effective(&mut tx, u).await?;
    let row=sqlx::query(r#"SELECT r."userId",r."leaveTypeId",r."startDate",r."endDate",r."startPart"::text,r."endPart"::text,
        r."chargedQuantity"::float8,r.status::text,r.version,r."publicComment",r."privateReason",
        p."firstName",p."lastName",p."displayName",l.code,l.label,l.color AS leave_color,l."requiresBalance",b.id AS backup,b."firstName" AS backup_name,
        p.id,p."firstName" AS name,p."avatarColor" as color,CASE WHEN p."avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,
        p."avatarEmoji" AS value,p."avatarZoom",p."avatarOffsetX",p."avatarOffsetY",
        (p."managerId" IS NOT DISTINCT FROM $3 OR EXISTS (
            SELECT FROM "Team" t LEFT JOIN "TeamMembership" m ON m."teamId"=t.id AND m."userId"=p.id
            WHERE t."organizationId"=r."organizationId" AND t."managerId"=$3 AND
            (p."primaryTeamId"=t.id OR (m.id IS NOT NULL AND (m."startDate" IS NULL OR m."startDate"::date<=r."endDate"::date)
            AND (m."endDate" IS NULL OR m."endDate"::date>=r."startDate"::date))))) AS managed,
        (p."managerId" IS NOT DISTINCT FROM $3 OR EXISTS (
            SELECT FROM "Team" t LEFT JOIN "TeamMembership" m ON m."teamId"=t.id AND m."userId"=p.id
            WHERE t."organizationId"=r."organizationId" AND t."managerId"=$3 AND t.active AND
            (p."primaryTeamId"=t.id OR (m.id IS NOT NULL AND (m."startDate" IS NULL OR m."startDate"::date<=r."startDate"::date)
            AND (m."endDate" IS NULL OR m."endDate"::date>=r."endDate"::date))))) AS recordable,
        EXISTS(SELECT FROM "ApprovalStep" a JOIN "User" ap ON ap.id=a."approverUserId" AND ap."organizationId"=r."organizationId"
            WHERE a."leaveRequestId"=r.id AND a.status<>'OBSOLETE' AND (a."approverUserId"=$3 OR a."delegatedFromUserId"=$3)) AS approver,
        EXISTS(SELECT FROM "LeaveRequestEvent" e WHERE e."requestId"=r.id AND e.type='recorded_by_manager') AS recorded
        FROM "LeaveRequest" r JOIN "User" p ON p.id=r."userId" AND p."organizationId"=r."organizationId"
        JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=r."organizationId"
        LEFT JOIN "User" b ON b.id=r."backupUserId" AND b."organizationId"=r."organizationId"
        WHERE r.id=$1 AND r."organizationId"=$2 FOR SHARE OF r"#)
        .bind(id).bind(&u.org).bind(&u.id).fetch_optional(&mut *tx).await?
        .ok_or_else(||Problem::rule(StatusCode::NOT_FOUND,"not_found","Demande introuvable."))?;
    let owner: String = row.try_get("userId")?;
    let status: String = row.try_get("status")?;
    let all = permissions.contains("request.view.all");
    let can_read = owner == u.id
        || all
        || row.try_get::<bool, _>("approver")?
        || (permissions.contains("request.view.team") && row.try_get::<bool, _>("managed")?)
        || (status != "DRAFT"
            && row.try_get::<bool, _>("recorded")?
            && permissions.contains("request.record.team")
            && (permissions.contains("request.approve.any") || row.try_get::<bool, _>("recordable")?));
    if !can_read {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", "Vous n’avez pas accès à cette demande."));
    }
    let mut approval_steps = Vec::new();
    for step in sqlx::query(r#"SELECT a.sequence,a."requestVersion",a."delegatedFromUserId",a.status::text,p.id,p."firstName",p."lastName",
        coalesce(p."displayName",p."firstName") AS name,p."avatarColor" as color,p."avatarEmoji" AS value,
        CASE WHEN p."avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,
        p."avatarZoom",p."avatarOffsetX",p."avatarOffsetY",a."delegatedFromUserId" IS NOT NULL AS delegated,a.comment,a."actedAt"
        FROM "ApprovalStep" a JOIN "LeaveRequest" r ON r.id=a."leaveRequestId"
        JOIN "User" p ON p.id=a."approverUserId" AND p."organizationId"=r."organizationId"
        WHERE r.id=$1 AND r."organizationId"=$2 ORDER BY a.sequence,a.id"#).bind(id).bind(&u.org).fetch_all(&mut *tx).await?{
        approval_steps.push(Step{sequence:step.try_get("sequence")?,status:step.try_get("status")?,
            portrait:if channel==PrivateReasonChannel::Page{profile::menu_portrait(&step)?}else{html!{}},
            approver:Person{id:step.try_get("id")?,first_name:step.try_get("firstName")?,last_name:step.try_get("lastName")?},
            assigned:step.try_get::<Option<&str>,_>("delegatedFromUserId")?==Some(&u.id),version:step.try_get("requestVersion")?,delegated:step.try_get("delegated")?,comment:step.try_get("comment")?,acted_at:step.optional_civil::<NaiveDateTime>("actedAt")?.map(instant)});
    }
    let mut events = Vec::new();
    let mut history = Vec::new();
    for event in sqlx::query(r#"SELECT e.type,e."createdAt",
        CASE WHEN jsonb_typeof(e.data->'fromUserId')='string' THEN e.data->>'fromUserId' END AS source,
        CASE WHEN jsonb_typeof(e.data->'comment')='string' THEN e.data->>'comment' END AS comment,
        COALESCE(p."displayName",p."firstName" || ' ' || p."lastName") AS actor
        FROM "LeaveRequestEvent" e JOIN "LeaveRequest" r ON r.id=e."requestId"
        LEFT JOIN "User" p ON starts_with(e.type,'handover_') AND p.id=e."actorId" AND p."organizationId"=r."organizationId"
        WHERE r.id=$1 AND r."organizationId"=$2 ORDER BY e."createdAt""#).bind(id).bind(&u.org).fetch_all(&mut *tx).await?{
        let event_type: String = event.try_get("type")?;
        let source: Option<String> = event.try_get("source")?;
        events.push(Event{r#type:event_type.clone(),created_at:instant(event.civil("createdAt")?),actor:event.try_get("actor")?,comment:event.try_get("comment")?});
        history.push(RequestEvent{event_type,data:source.map(|s|json!({"fromUserId":s}))});
    }
    let transferred = privacy::is_transferred_on_offboard(&events.iter().map(|e| e.r#type.clone()).collect::<Vec<_>>());
    let private_reason: Option<String> = row.try_get("privateReason")?;
    let visibility = privacy::private_reason_disclosure(&privacy::PrivateReasonDisclosureInput {
        is_owner: u.id == owner && !transferred,
        can_view_all: all,
        private_reason: private_reason.clone(),
    });
    if visibility.audit {
        audit_read(&mut tx, u, id, privacy::PrivateReasonRequest { user_id: owner.clone(), events: history }, channel)
            .await?;
    }
    if transferred && u.id == owner {
        for event in &mut events {
            event.comment = None;
        }
    }
    let public_comment = if transferred && u.id == owner { None } else { row.try_get("publicComment")? };
    let backup_user = match row.try_get::<Option<String>, _>("backup")? {
        Some(id) => Some(Backup { id, first_name: row.try_get("backup_name")? }),
        None => None,
    };
    // La lecture d’une demande seule ne donne pas accès au solde du titulaire.
    let can_read_balance = row.try_get::<bool, _>("requiresBalance")?
        && (u.id == owner
            || permissions.contains("balance.adjust")
            || permissions.contains("balance.allocate")
            || permissions.contains("request.approve.any")
            || (permissions.contains("balance.view.team") || permissions.contains("request.approve.team"))
                && row.try_get::<bool, _>("managed")?
            || permissions.contains("request.approve.team") && row.try_get::<bool, _>("approver")?);
    let detail = Detail {
        can_read_balance,
        profile: if channel == PrivateReasonChannel::Page {
            profile::menu_portrait(&row)?
        } else {
            html! {}
        },
        display_name: row.try_get("displayName")?,
        id: id.into(),
        user: Person { id: owner, first_name: row.try_get("firstName")?, last_name: row.try_get("lastName")? },
        leave_type: Type {
            color: crate::daily::normalize_hex_color(row.try_get("leave_color")?).ok().flatten(),
            id: row.try_get("leaveTypeId")?,
            code: row.try_get("code")?,
            label: row.try_get("label")?,
        },
        start_date: row.try_get("startDate")?,
        end_date: row.try_get("endDate")?,
        start_part: row.try_get("startPart")?,
        end_part: row.try_get("endPart")?,
        charged_quantity: row.try_get("chargedQuantity")?,
        status,
        version: row.try_get("version")?,
        public_comment,
        private_reason: private_reason.filter(|_| visibility.visible),
        backup_user,
        approval_steps,
        events,
    };
    tx.commit().await?;
    Ok(detail)
}

pub(super) async fn api(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
) -> Result<Json<Detail>> {
    Ok(Json(read(&app.config, &User::require(u)?, &id, PrivateReasonChannel::Api).await?))
}
pub(super) async fn page(
    path: axum::extract::MatchedPath,
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let d = read(&app.config, &u, &id, PrivateReasonChannel::Page).await?;
    let review = path.as_str().starts_with("/validations/");
    let handover = handovers::panel(&app.config, &u, &id, d.version, !review && d.user.id == u.id).await?;
    let perms = acl::permissions(&app.config, &u).await?;
    let team_cancel = if d.user.id != u.id && d.status == "APPROVED" && perms.contains("request.record.team") {
        teamrecord::cancel_panel(&app.config, &u, &id, d.version).await?
    } else {
        html! {}
    };
    let may_change = d.user.id == u.id && perms.contains("request.edit.self");
    let before_start = chrono::Utc::now().with_timezone(&u.zone).date_naive().to_string() < d.start_date;
    let can_decide = d.user.id != u.id
        && d.approval_steps.iter().find(|s| s.version == d.version && s.status == "PENDING").is_some_and(|s| {
            perms.contains("request.approve.any")
                || perms.contains("request.approve.team")
                    && (s.approver.id == u.id || d.status == "PENDING" && s.assigned)
        });
    let shorter = if d.status == "SHORTEN_PENDING" {
        sqlx::query_as::<_, (String, String, f64)>(
            r#"SELECT e.data->>'newEndDate',e.data->>'newEndPart',(e.data->>'newChargedQuantity')::float8
       FROM "LeaveRequestEvent" e JOIN "LeaveRequest" r ON r.id=e."requestId"
       WHERE r.id=$1 AND r."organizationId"=$2 AND r.version=$3 AND e.type='shorten_requested'
       ORDER BY e."createdAt" DESC,e.id DESC LIMIT 1"#,
        )
        .bind(&id)
        .bind(&u.org)
        .bind(d.version)
        .fetch_optional(&app.config.pool)
        .await?
    } else {
        None
    };
    let can_cancel = may_change && matches!(d.status.as_str(), "DRAFT" | "PENDING" | "CHANGES_REQUESTED");
    let can_edit = may_change
        && matches!(d.status.as_str(), "DRAFT" | "CHANGES_REQUESTED")
        && store::personal_features(&mut *app.config.pool.acquire().await?, &u, false)
            .await?
            .enabled
            .get("leave_requests")
            == Some(&true);
    let summary = summary(&app.config, &u, &d, review, can_cancel).await?;
    Ok(pages::layout(
        if review { "Pré-valider une demande" } else { "Détail de la demande" },
        html! {
            div.leave-detail.review[review]{
            @if review || d.user.id != u.id {
                a.back href="/validations"{(icon("ArrowLeft"))"Pré-validations"}
            }@else{
                a.back href="/mes-conges"{(icon("ArrowLeft"))"Mes congés"}
            }
            div.info-panel{(icon("Info"))"Tempo prépare le planning d’équipe. La décision définitive reste enregistrée dans l’outil officiel RH."}
            (summary)
            (team_cancel)
            @if may_change && before_start && d.status=="APPROVED"{
                form method="post" action=(format!("/demandes/{id}/action")){
                    input type="hidden" name="version" value=(d.version);
                    button name="action" value="request-cancellation"{"Demander l’annulation"}
                }
            }
            @if may_change && before_start && d.status=="APPROVED" && d.start_date<d.end_date{
                @let yesterday=chrono::NaiveDate::parse_from_str(&d.end_date,"%Y-%m-%d").ok().and_then(|d|d.pred_opt()).ok_or_else(Problem::internal)?;
                section{
                    button.secondary id="shorten-open" type="button" aria-haspopup="dialog" hidden{"Raccourcir"}
                    details id="shorten-fallback"{
                        summary{"Raccourcir cette absence"}
                        form id="shorten-form" method="post" action=(format!("/demandes/{id}/raccourcir")) data-end=(d.end_date) data-part=(d.end_part){
                            input type="hidden" name="version" value=(d.version);
                            input type="hidden" name="action" value="request";
                            label{"Nouvelle date de fin" input required type="date" name="newEndDate" id="shorten-date" value=(yesterday) min=(d.start_date) max=(d.end_date);}
                            label{"Dernier jour" select id="shorten-part" name="newEndPart"{
                              option value="FULL"{"Journée entière"}option value="MORNING"{"Matin"}@if d.start_part=="AFTERNOON"{option value="AFTERNOON"{"Après-midi seul"}}
                            }}
                            p.error id="shorten-error" role="alert" hidden{}
                            button id="shorten-submit" type="submit"{"Demander le raccourcissement"}
                        }
                    }
                    dialog id="shorten" aria-labelledby="shorten-title"{
                        h2 id="shorten-title"{"Raccourcir cette absence"}
                        div id="shorten-fields"{}
                        form method="dialog"{button.secondary{"Fermer"}}
                    }
                }
            }
            @if let Some((date,part,qty))=shorter{
                section{ h2{"Raccourcissement proposé"}
                   p{"Nouvelle fin le "(pages::date_fr(&date))" "(match part.as_str(){"MORNING"=>"le matin","AFTERNOON"=>"l’après-midi",_=>"en fin de journée"})" · "(qty.to_string().replace('.',","))" j"}
                   @if can_decide{
                      form method="post" action=(format!("/demandes/{id}/raccourcir")){
                        input type="hidden" name="version" value=(d.version);
                        label{"Commentaire obligatoire en cas de refus" textarea name="comment" maxlength="2000" rows="3"{}}
                        button name="action" value="approve"{"Pré-valider le raccourcissement"}
                        button.secondary name="action" value="reject"{"Refuser"}
                      }
                   }
                }
            }
            @if can_decide && matches!(d.status.as_str(),"PENDING"|"CANCELLATION_PENDING"){
                section.leave-decision{h2{(if d.status=="PENDING"{"Votre pré-validation"}else{"Décision sur l’annulation"})}
                    form method="post" action=(format!("/demandes/{id}/action")){
                        input type="hidden" name="version" value=(d.version);
                        label for="decision-comment"{"Commentaire " span{"(visible du collaborateur)"}}
                        textarea id="decision-comment" rows="2" maxlength="2000" name="comment" aria-describedby="decision-hint"
                            placeholder=(if d.status=="PENDING"{"Un mot pour accompagner votre décision…"}else{"Motif de votre décision…"}){}
                        span hidden id="decision-hint"{"Commentaire obligatoire pour refuser ou demander une modification."}
                        div.decision-options{
                            @if d.status=="PENDING"{
                                button name="action" value="approve"{(icon("Check"))"Pré-valider"}
                                button.secondary name="action" value="request-changes"{(icon("MessageSquare"))"Demander une modification"}
                                button.reject name="action" value="reject"{(icon("X"))"Ne pas pré-valider"}
                            }@else{
                                @if before_start {button name="action" value="approve-cancellation"{(icon("Check"))"Accepter l’annulation"}}
                                button.reject name="action" value="reject-cancellation"{(icon("X"))"Refuser l’annulation"}
                            }
                        }
                    }
                }
            }
            @if can_edit{
                form method="post" action=(format!("/demandes/{id}/soumettre")){
                   input type="hidden" name="version" value=(d.version);button type="submit"{"Soumettre la demande"}
                }
                a href=(format!("/demandes/{id}/modifier")){"Modifier la demande"}
                @if d.status=="CHANGES_REQUESTED"{form method="post" action=(format!("/demandes/{id}/rouvrir")){
                  input type="hidden" name="version" value=(d.version);button type="submit"{"Repasser en brouillon"}
                }}
            }
            (handover)
            @if review && !can_decide && matches!(d.status.as_str(),"PENDING"|"CANCELLATION_PENDING"|"SHORTEN_PENDING"){
                @let step=d.approval_steps.iter().find(|s|s.version==d.version&&s.status=="PENDING");
                div.info-panel{(icon("Info"))"Cette demande attend la pré-validation de "(step.map_or("quelqu’un d’autre",|s|&s.approver.first_name))"."}
            }
            @if !review && !d.approval_steps.is_empty(){
                section.approval-steps{h2{"Pré-validation"}
                    ul{@for step in d.approval_steps.into_iter().filter(|s|s.status!="OBSOLETE"){
                        li{(step.portrait)
                            div{(step.approver.first_name)" "(step.approver.last_name)
                                @if let Some(comment)=step.comment{p{(comment)}}
                            }
                            span data-status=(&step.status){
                                @match step.status.as_str(){
                                    "PENDING"=>{(icon("Clock3"))"À pré-valider"},
                                    "APPROVED"=>{(icon("CircleCheck"))"Pré-validé"},
                                    "REJECTED"=>{(icon("X"))"Non pré-validé"},
                                    _=>(pages::status(&step.status)),
                                }
                            }
                        }
                    }}
                }
            }
            @if review{
                a.history-link href=(format!("/demandes/{id}")){"Voir la chronologie complète"(icon("ArrowRight"))}
            }@else{
                (timeline(&d.events))
            }
            }
        },
        true,
    ))
}

async fn summary(c: &Config, u: &User, d: &Detail, review: bool, can_cancel: bool) -> Result<Markup> {
    let period = crate::duration::Period {
        start_date: d.start_date.parse().map_err(|_| Problem::internal())?,
        end_date: d.end_date.parse().map_err(|_| Problem::internal())?,
        start_part: eventstore::parse_part(&d.start_part)?,
        end_part: eventstore::parse_part(&d.end_part)?,
    };
    let balance = if review && d.can_read_balance {
        let today = chrono::Utc::now().with_timezone(&u.zone).date_naive();
        let cfg = crate::period::Period::parse(&u.settings);
        let (start, _) = cfg.bounds(cfg.year(today)).map_err(|_| Problem::internal())?;
        api::balances_of_type(&mut *c.pool.acquire().await?, u, &d.user.id, start, Some(&d.leave_type.id))
            .await?
            .into_iter()
            .next()
    } else {
        None
    };
    let impact = if review && d.status == "PENDING" {
        Some(capacity::simulate(&mut *c.pool.acquire().await?, &u.org, &d.user.id, period, Some(&d.id)).await?)
    } else {
        None
    };
    let number = |n: f64| n.to_string().replace('.', ",");
    let days = format!("{} {}", number(d.charged_quantity), if d.charged_quantity > 1. { "jours" } else { "jour" });
    let range = if period.start_date == period.end_date {
        home::short_date(period.start_date)
    } else {
        format!("du {} au {}", home::short_date(period.start_date), home::short_date(period.end_date))
    };
    let owner = d.display_name.clone().unwrap_or_else(|| format!("{} {}", d.user.first_name, d.user.last_name));
    let part = |p| match p {
        crate::duration::Part::Morning => " (matin)",
        crate::duration::Part::Afternoon => " (après-midi)",
        _ => "",
    };
    let status = pages::leave_status(&d.status);
    Ok(html! {
        section.leave-card{
            div.leave-who{
                @if review{(&d.profile)}
                @else{span.leave-type data-color=[d.leave_type.color.as_deref()] aria-hidden="true"{(d.leave_type.code.chars().take(2).collect::<String>())}}
                div{
                    h1{@if review{(owner)}@else{(range)}}
                    p{
                       (d.leave_type.label)" · "
                       @if review{(range)" · "}
                       (days)
                       @if !review && d.user.id!=u.id{" · "(owner)}
                    }
                }
            }
            span.leave-status data-status=(d.status){(status)}
            @if !review{
                dl{
                    div{dt{"Début"}dd{(home::short_date(period.start_date))(part(period.start_part))}}
                    div{dt{"Fin"}dd{(home::short_date(period.end_date))(part(period.end_part))}}
                    div{dt{"Décompté"}dd.leave-days{(days)}}
                    @if let Some(person)=&d.backup_user{div{dt{"Relais"}dd{(person.first_name)}}}
                }
            }
            @if let Some(comment)=&d.public_comment {div.leave-note{span{@if review{"Commentaire du collaborateur"}@else{"Commentaire"}}(comment)}}
            @if let Some(reason)=&d.private_reason {div.leave-note{span{"Motif privé" @if d.user.id==u.id{" (visible de vous et de l’administration)"}@else{" · Votre consultation est enregistrée dans le journal d’audit"}}(reason)}}
            @if can_cancel{
                form.leave-cancel method="post" action=(format!("/demandes/{}/annuler",d.id)){
                    input type="hidden" name="version" value=(d.version);
                    button.secondary type="submit"{(icon("Trash2"))"Annuler la demande"}
                }
            }
            @if review && let Some(person)=&d.backup_user {p{"Relais proposé "(person.first_name)}}
            @if review{
                dl{
                    @if let Some(b)=balance{
                        div{dt{"Solde disponible"}dd.leave-days{(number(b.summary.available))" j"}}
                        div{dt{"Dont réservé"}dd.leave-days{(number(b.summary.reserved))" j"}}
                    }
                    div{dt{"Demandé"}dd.leave-days{(days)}}
                }
            }
        }
        @if let Some(coverage)=impact{
            section.leave-impact{
                h2{(icon("Users"))"Impact sur l’équipe"}
                @for a in coverage.alerts{
                    @let style=match a.level{crate::coverage::AlertLevel::Warn=>"warn",crate::coverage::AlertLevel::Block=>"error",_=>"info-panel"};
                    div class=(style){@if style=="info-panel"{(icon("Info"))}(a.message)}
                }
                @if let Some(low)=coverage.worst{
                    @let suffix=if low.available>1{"s"}else{""};
                    p{"Point bas : "(low.available)" personne"(suffix)" disponible"(suffix)" sur "(low.scheduled)
                    @if !low.absent_names.is_empty(){" · Déjà absents " (low.absent_names.join(", "))}"."}
                }
            }
        }
    })
}

fn timeline(events: &[Event]) -> Markup {
    html! {
        section.leave-timeline{
            h2{"Chronologie"}
            ol{
                @for e in events{
                    @let label=match e.r#type.as_str(){
                        "created"=>"Demande créée",
                        "updated"=>"Demande modifiée",
                        "submitted"=>"Envoyée en pré-validation",
                        "step_approved"=>"Étape pré-validée",
                        "approved"=>"Demande pré-validée",
                        "rejected"=>"Demande non pré-validée",
                        "changes_requested"=>"Modifications demandées",
                        "reopened"=>"Reprise en brouillon",
                        "cancelled"=>"Demande annulée",
                        "cancellation_requested"=>"Annulation demandée",
                        "cancellation_approved"=>"Annulation acceptée",
                        "cancellation_rejected"=>"Annulation refusée",
                        "shorten_requested"=>"Raccourcissement demandé",
                        "shorten_approved"=>"Raccourcissement appliqué",
                        "shorten_rejected"=>"Raccourcissement refusé",
                        "approval_reassigned"=>"Pré-validation réaffectée",
                        "transferred_on_offboard"=>"Demande transférée (offboarding)",
                        "transfer_reverted"=>"Demande rendue à la personne qui l’a posée",
                        "cancelled_on_offboard"=>"Annulée au départ de la personne",
                        "handover_requested"=>"Confirmation de relais demandée",
                        "handover_accepted"=>"Relais confirmé",
                        "handover_declined"=>"Relais décliné",
                        "handover_invalidated"=>"Confirmation de relais retirée après modification",
                        "handover_updated"=>"Passation préparée",
                        "recorded_by_manager"=>"Absence enregistrée par un responsable",
                        k=>k,
                    };
                    li{
                        (label)
                        time datetime=(e.created_at){
                            @if let Ok(date)=chrono::DateTime::parse_from_rfc3339(&e.created_at){
                                @let local=date.with_timezone(&chrono_tz::Europe::Paris);
                                (local.day())" "(crate::coverage::MONTHS_FR_SHORT[local.month0() as usize])", "(local.format("%H:%M"))
                            }
                            @if let Some(actor)=&e.actor{" · "(actor)}
                        }
                        @if let Some(comment)=&e.comment{p{"« "(comment)" »"}}
                    }
                }
            }
        }
    }
}

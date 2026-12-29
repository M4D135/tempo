//! L'ordre des départs consigne une décision humaine. Il ne modifie ni les soldes ni les congés.
use super::*;
use crate::{decisions, rules};
use axum::{Form, extract::Path, response::Redirect};
use chrono::Utc;
use maud::html;
use sqlx::{PgConnection, Row};
use std::collections::{BTreeMap, HashSet};

const BASE: &str = "/admin/ordre-departs";
type Fields = BTreeMap<String, String>;
fn link(id: &str) -> String {
    format!("{BASE}/{}", clocking::url_encode(id))
}
fn domain(e: crate::DomainError) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, e.code, e.message)
}
fn invalid() -> Problem {
    Problem::rule(
        StatusCode::UNPROCESSABLE_ENTITY,
        "invalid_entries",
        "Vérifiez les lignes de la décision et la version affichée.",
    )
}
fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "not_found", "Décision d’ordre des départs introuvable.")
}
fn conflict(code: &'static str, msg: &'static str) -> Problem {
    Problem::rule(StatusCode::CONFLICT, code, msg)
}
fn stale() -> Problem {
    conflict("stale_version", "La décision a changé depuis son affichage. Rechargez la page.")
}
fn status(s: &str) -> &'static str {
    match s {
        "PUBLISHED" => "Publié",
        "ARCHIVED" => "Archivé",
        _ => "Brouillon",
    }
}
async fn access(tx: &mut PgConnection, u: &User) -> Result<()> {
    if !acl::effective(tx, u).await?.contains("departureorder.manage") {
        return Err(Problem::denied("Consigner l’ordre des départs demande le droit correspondant."));
    }
    Ok(())
}
async fn regime(tx: &mut PgConnection, org: &str) -> Result<Value> {
    let settings =
        sqlx::query_scalar::<_, Value>(r#"SELECT settings FROM "Organization" WHERE id=$1 FOR NO KEY UPDATE"#)
            .bind(org)
            .fetch_one(tx)
            .await?;
    let rules = rules::parse_leave_rules(&settings);
    if !rules::subject_is_defined(&rules, "departureOrder") {
        return Err(conflict(
            "rules_not_defined",
            "Définissez d’abord le régime de l’ordre des départs dans Règles de congés applicables.",
        ));
    }
    Ok(json!({"departureOrder":rules.departure_order,"dayUnit":rules.day_unit}))
}
async fn create(tx: &mut PgConnection, u: &User, d: &decisions::NormalizedDepartureOrderDraft) -> Result<String> {
    access(tx, u).await?;
    regime(tx, &u.org).await?;
    let existing=sqlx::query_as::<_,(String,bool)>(r#"SELECT id,"teamId"=$3 AND "periodStart"=$4 AND "periodEnd"=$5 AND criteria=$6 AND "consultationReference" IS NOT DISTINCT FROM $7
       FROM "DepartureOrder" WHERE "organizationId"=$1 AND "clientRequestId"=$2"#)
        .bind(&u.org).bind(&d.client_request_id).bind(&d.team_id).bind(&d.period_start).bind(&d.period_end).bind(&d.criteria).bind(&d.consultation_reference)
        .fetch_optional(&mut *tx).await?;
    if let Some((id, same)) = existing {
        if same {
            return Ok(id);
        }
        return Err(conflict("idempotency_mismatch", "Cette soumission a déjà été utilisée avec un autre contenu."));
    }
    if !sqlx::query_scalar::<_, bool>(
        r#"SELECT EXISTS(SELECT FROM "Team" WHERE id=$1 AND "organizationId"=$2 AND active)"#,
    )
    .bind(&d.team_id)
    .bind(&u.org)
    .fetch_one(&mut *tx)
    .await?
    {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_team",
            "Choisissez une équipe active de votre organisation.",
        ));
    }
    let id = Uuid::new_v4().simple().to_string();
    let n=sqlx::query(r#"INSERT INTO "DepartureOrder"(id,"organizationId","teamId","periodStart","periodEnd",criteria,"consultationReference","clientRequestId","createdById","updatedAt")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now()) ON CONFLICT ("organizationId","clientRequestId") DO NOTHING"#)
        .bind(&id).bind(&u.org).bind(&d.team_id).bind(&d.period_start).bind(&d.period_end).bind(&d.criteria).bind(&d.consultation_reference)
        .bind(&d.client_request_id).bind(&u.id).execute(&mut *tx).await?;
    if n.rows_affected() != 1 {
        return Err(conflict("concurrent_update", "Création concurrente."));
    }
    notify::audit(tx,&u.org,Some(&u.id),"departure_order.create","departure_order",&id,
        json!({"teamId":d.team_id,"periodStart":d.period_start,"periodEnd":d.period_end,"criteriaLength":d.criteria.encode_utf16().count(),"referenceLength":d.consultation_reference.as_ref().map_or(0,|s|s.encode_utf16().count())})).await?;
    Ok(id)
}

struct Candidate {
    id: String,
    person: String,
    period: String,
    kind: String,
}
async fn eligible(tx: &mut PgConnection, u: &User, id: &str) -> Result<Vec<Candidate>> {
    let rows=sqlx::query_as::<_,(String,String,String,String,String)>(r#"SELECT r.id,coalesce(p."displayName",concat_ws(' ',p."firstName",p."lastName")),r."startDate",r."endDate",l.label
      FROM "DepartureOrder" o JOIN "Team" t ON t.id=o."teamId" AND t."organizationId"=$1
      JOIN "LeaveRequest" r ON r."organizationId"=$1 AND r.status='APPROVED' AND r."startDate"<=o."periodEnd" AND r."endDate">=o."periodStart"
      JOIN "User" p ON p.id=r."userId" AND p."organizationId"=$1 JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
      WHERE o.id=$2 AND o."organizationId"=$1 AND (p."primaryTeamId"=t.id OR EXISTS(
         SELECT FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=p.id AND (m."startDate" IS NULL OR m."startDate"::date<=o."periodEnd"::date)
         AND (m."endDate" IS NULL OR m."endDate"::date>=o."periodStart"::date))) ORDER BY r."startDate",r.id"#)
         .bind(&u.org).bind(id).fetch_all(tx).await?;
    rows.into_iter()
        .map(|(id, person, start, end, kind)| Ok(Candidate { id, person, period: actions::range(&start, &end)?, kind }))
        .collect()
}

fn positions(f: &Fields) -> Result<Vec<String>> {
    let mut entries = Vec::new();
    for id in f.get("eligibleRequestIds").ok_or_else(invalid)?.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if f.get(&format!("include-{id}")).is_some_and(|s| s == "on") {
            let n = f.get(&format!("position-{id}")).and_then(|v| v.parse::<i64>().ok()).ok_or_else(invalid)?;
            entries.push(json!({"leaveRequestId":id,"position":n}));
        }
    }
    Ok(decisions::validate_entry_positions(&Value::Array(entries))
        .map_err(domain)?
        .into_iter()
        .map(|e| e.leave_request_id)
        .collect())
}

async fn change(tx: &mut PgConnection, u: &User, id: &str, f: &Fields) -> Result<()> {
    access(tx, u).await?;
    let op = f.get("operation").ok_or_else(invalid)?.as_str();
    let version =
        f.get("expectedVersion").and_then(|s| s.parse::<i32>().ok()).filter(|v| *v > 0).ok_or_else(invalid)?;
    let rules = if op == "publish" { Some(regime(tx, &u.org).await?) } else { None };
    let (state,current,criteria,zone)=sqlx::query_as::<_,(String,i32,String,String)>(r#"SELECT o.status::text,o.version,o.criteria,org.timezone
      FROM "DepartureOrder" o JOIN "Organization" org ON org.id=o."organizationId" JOIN "Team" t ON t.id=o."teamId" AND t."organizationId"=org.id
      WHERE org.id=$1 AND o.id=$2 FOR UPDATE OF o"#).bind(&u.org).bind(id).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
    if current != version {
        return Err(stale());
    }
    if matches!(op, "archive" | "publish") && f.get("confirm").is_none_or(|s| s != "on") {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "confirmation_required",
            "Confirmez cette décision.",
        ));
    }
    let (action, data) = match op {
        "entries" | "publish" => {
            if state != "DRAFT" {
                return Err(conflict("not_draft", "Seul un brouillon peut être modifié ou publié."));
            }
            let ids = if op == "entries" {
                positions(f)?
            } else {
                sqlx::query_scalar::<_, String>(
                    r#"SELECT "leaveRequestId" FROM "DepartureOrderEntry" WHERE "orderId"=$1 ORDER BY position"#,
                )
                .bind(id)
                .fetch_all(&mut *tx)
                .await?
            };
            let allowed = eligible(tx, u, id).await?.into_iter().map(|p| p.id).collect::<HashSet<_>>();
            let rejected = ids.iter().filter(|k| !allowed.contains(*k)).count();
            if rejected > 0 {
                return Err(Problem::rule(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "ineligible_request",
                    format!("{rejected} demande(s) ne sont plus éligibles."),
                ));
            }
            if op == "entries" {
                sqlx::query(r#"DELETE FROM "DepartureOrderEntry" WHERE "orderId"=$1"#)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                sqlx::query(r#"INSERT INTO "DepartureOrderEntry"(id,"orderId","leaveRequestId",position)
                    SELECT entry_id,$1,request_id,ord::int FROM unnest($2::text[],$3::text[]) WITH ORDINALITY AS lines(entry_id,request_id,ord)"#)
                    .bind(id).bind(ids.iter().map(|_|Uuid::new_v4().simple().to_string()).collect::<Vec<_>>()).bind(&ids).execute(&mut *tx).await?;
                ("departure_order.update_entries", json!({"entryCount":ids.len()}))
            } else {
                if ids.is_empty() {
                    return Err(Problem::rule(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "no_entries",
                        "Ajoutez au moins une demande avant publication.",
                    ));
                }
                (
                    "departure_order.publish",
                    json!({"entryCount":ids.len(),"criteriaLength":criteria.encode_utf16().count()}),
                )
            }
        }
        "inform" => {
            if state != "PUBLISHED" {
                return Err(conflict("not_published", "L’information individuelle se consigne après publication."));
            }
            let entry = f.get("entryId").ok_or_else(invalid)?;
            let today =
                Utc::now().with_timezone(&zone.parse::<chrono_tz::Tz>().map_err(|_| Problem::internal())?).date_naive();
            let date =
                decisions::validate_informed_on(&json!(f.get("informedOn")), &today.to_string()).map_err(domain)?;
            let exists=sqlx::query_scalar::<_,bool>(r#"SELECT e."informedOn" IS NULL FROM "DepartureOrderEntry" e JOIN "LeaveRequest" r ON r.id=e."leaveRequestId" AND r."organizationId"=$3 WHERE e.id=$1 AND e."orderId"=$2"#)
                .bind(entry).bind(id).bind(&u.org).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
            if !exists {
                return Err(conflict("already_recorded", "Cette information individuelle a déjà été consignée."));
            }
            let n = sqlx::query(
                r#"UPDATE "DepartureOrderEntry" SET "informedOn"=$3,"informedById"=$4,"informedRecordedAt"=now()
                WHERE id=$1 AND "orderId"=$2 AND "informedOn" IS NULL"#,
            )
            .bind(entry)
            .bind(id)
            .bind(&date)
            .bind(&u.id)
            .execute(&mut *tx)
            .await?;
            if n.rows_affected() != 1 {
                return Err(stale());
            }
            ("departure_order.record_information", json!({"entryId":entry,"informedOn":date}))
        }
        "archive" => {
            if state == "ARCHIVED" {
                return Err(conflict("already_archived", "Cette décision est déjà archivée."));
            }
            ("departure_order.archive", json!({"previousStatus":state}))
        }
        _ => return Err(invalid()),
    };
    let n = sqlx::query(
        r#"UPDATE "DepartureOrder" SET version=version+1,"updatedAt"=now(),
       status=CASE WHEN $4='publish' THEN 'PUBLISHED' WHEN $4='archive' THEN 'ARCHIVED' ELSE status END,
       "publishedById"=CASE WHEN $4='publish' THEN $5 ELSE "publishedById" END,
       "publishedAt"=CASE WHEN $4='publish' THEN now() ELSE "publishedAt" END,
       "archivedById"=CASE WHEN $4='archive' THEN $5 ELSE "archivedById" END,
       "archivedAt"=CASE WHEN $4='archive' THEN now() ELSE "archivedAt" END,
       "rulesSnapshot"=coalesce($6::jsonb,"rulesSnapshot")
       WHERE id=$1 AND "organizationId"=$2 AND version=$3"#,
    )
    .bind(id)
    .bind(&u.org)
    .bind(version)
    .bind(op)
    .bind(&u.id)
    .bind(rules)
    .execute(&mut *tx)
    .await?;
    if n.rows_affected() != 1 {
        return Err(stale());
    }
    notify::audit(tx, &u.org, Some(&u.id), action, "departure_order", id, data).await?;
    Ok(())
}

pub(super) async fn open(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    let d = decisions::validate_departure_order_draft(&json!(f)).map_err(domain)?;
    let id = store::serializable(&app.config.pool, &(u, d), |tx, (u, d)| Box::pin(create(tx, u, d))).await?;
    Ok(Redirect::to(&link(&id)).into_response())
}
pub(super) async fn edit(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, &id, f), |tx, (u, id, f)| Box::pin(change(tx, u, id, f))).await?;
    Ok(Redirect::to(&link(&id)).into_response())
}

pub(super) async fn list(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    access(&mut tx, &u).await?;
    let rules = entitlements::organization_leave_rules(&mut tx, &u.org).await?;
    let defined = rules::subject_is_defined(&rules, "departureOrder");
    let teams = if defined {
        sqlx::query_as::<_, (String, String)>(
            r#"SELECT id,name FROM "Team" WHERE "organizationId"=$1 AND active ORDER BY name,id"#,
        )
        .bind(&u.org)
        .fetch_all(&mut *tx)
        .await?
    } else {
        Vec::new()
    };
    let rows = sqlx::query(
        r#"SELECT o.id,t.name,o."periodStart",o."periodEnd",o.status::text,o."publishedAt",
        (SELECT count(*) FROM "DepartureOrderEntry" e WHERE e."orderId"=o.id) AS n
        FROM "DepartureOrder" o JOIN "Team" t ON t.id=o."teamId" AND t."organizationId"=$1
        WHERE o."organizationId"=$1 ORDER BY o."createdAt" DESC,o.id"#,
    )
    .bind(&u.org)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(pages::layout(
        "Ordre des départs",
        html! {
            (crate::web::pages::back_to_admin()) h1{"Ordre des départs"}
            p{"Consigne une décision humaine et la date d’information individuelle déclarée. Tempo ne classe personne et n’envoie aucune information."}
            @if !defined{
                div.rules-notice{
                    (icons::icon("Info"))
                    span{"Le régime de l’ordre des départs n’est pas défini. "
                        a href="/admin/regles-conges"{"Définissez-le dans Règles de congés applicables"}
                        " avant de créer une décision."}
                }
            }@else{section.record{
                h2{"Nouvelle décision"}
                form method="post"{
                    input type="hidden" name="clientRequestId" value=(Uuid::new_v4().to_string());
                    label{"Équipe" select name="teamId" required{@for (id,name) in teams{option value=(id){(name)}}}}
                    label{"Du" input type="date" name="periodStart" required;}
                    label{"Au" input type="date" name="periodEnd" required;}
                    label{"Critères retenus" textarea maxlength="2000" name="criteria" required{}}
                    label{"Référence de consultation" input name="consultationReference" maxlength="300";}
                    button{"Ouvrir un brouillon"}
                }
            }}
            section.record{
                h2{"Décisions consignées"}
                @if rows.is_empty(){p{"Aucune décision d’ordre des départs n’a encore été enregistrée pour cette organisation."}}
                @else{div.scroll.order-list{table{
                    thead{tr{
                        @for label in ["Équipe","Période","Statut","Lignes","Publication"]{th scope="col"{(label)}}
                    }}
                    tbody{@for row in rows{
                        tr{
                            td{a href=(link(row.try_get("id")?)){(row.try_get::<&str,_>("name")?)}}
                            td{(actions::range(row.try_get("periodStart")?,row.try_get("periodEnd")?)?)}
                            td{(status(row.try_get("status")?))}
                            td.entry-count{(row.try_get::<i64,_>("n")?)}
                            td{(row.optional_civil::<chrono::NaiveDateTime>("publishedAt")?.map_or_else(||"—".into(),|dt|pages::instant_fr(dt.and_utc(),u.zone)))}
                        }
                    }}
                }}}
            }
        },
        true,
    ))
}

pub(super) async fn detail(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;
    access(&mut tx, &u).await?;
    let row=sqlx::query(r#"SELECT o.status::text,o.version,t.name,o."periodStart",o."periodEnd",o.criteria,o."consultationReference",o."publishedAt",o."archivedAt",o."rulesSnapshot",
       coalesce(p."displayName",concat_ws(' ',p."firstName",p."lastName")) AS author
       FROM "DepartureOrder" o JOIN "Team" t ON t.id=o."teamId" AND t."organizationId"=$1
       JOIN "User" p ON p.id=o."createdById" AND p."organizationId"=$1 WHERE o."organizationId"=$1 AND o.id=$2"#)
        .bind(&u.org).bind(&id).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
    let state = row.try_get::<&str, _>("status")?;
    let version = row.try_get::<i32, _>("version")?;
    let requests = if state == "DRAFT" { eligible(&mut tx, &u, &id).await? } else { Vec::new() };
    let entries=sqlx::query(r#"SELECT e.id,e.position,e."informedOn",e."leaveRequestId",r."startDate",r."endDate",l.label,
       r.status='APPROVED' AS approved,
       coalesce(nullif(trim(actor."displayName"),''),nullif(trim(concat_ws(' ',actor."firstName",actor."lastName")),''),'Personne inconnue') AS declarant,
       coalesce(p."displayName",concat_ws(' ',p."firstName",p."lastName")) AS person FROM "DepartureOrderEntry" e
       JOIN "LeaveRequest" r ON r.id=e."leaveRequestId" AND r."organizationId"=$1
       JOIN "User" p ON p.id=r."userId" AND p."organizationId"=$1 JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
       LEFT JOIN "User" actor ON actor.id=e."informedById" AND actor."organizationId"=$1
       WHERE e."orderId"=$2 ORDER BY e.position"#).bind(&u.org).bind(&id).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let mut selected = BTreeMap::new();
    for e in &entries {
        selected.insert(e.try_get::<String, _>("leaveRequestId")?, e.try_get::<i32, _>("position")?);
    }
    let form = html! {input type="hidden" name="expectedVersion" value=(version);};
    Ok(pages::layout(
        "Décision d’ordre des départs",
        html! {
            a.back href=(BASE){(icons::icon("ArrowLeft"))"Ordre des départs"} h1{"Décision d’ordre des départs"}
            p{"Tempo n’envoie aucune information et ne classe personne. La décision et sa communication relèvent de l’organisation."}
            div.info-panel{(icons::icon("Info"))"L’information individuelle est une déclaration de l’employeur. Tempo ne conserve aucune preuve de réception."}
            section.record.order-summary{
                h2{"Décision"}
                p{"Période : " strong{(actions::range(row.try_get("periodStart")?,row.try_get("periodEnd")?)?)}}
                p{"Statut : " strong{(status(state))}}
                p{"Critères : " strong{(row.try_get::<&str,_>("criteria")?)}}
                @if let Some(reference)=row.try_get::<Option<&str>,_>("consultationReference")?{p{"Référence : " strong{(reference)}}}
                p{"Publication : " strong{(row.optional_civil::<chrono::NaiveDateTime>("publishedAt")?.map_or_else(||"—".into(),|dt|pages::instant_fr(dt.and_utc(),u.zone)))}}
                @if let Some(dt)=row.optional_civil::<chrono::NaiveDateTime>("archivedAt")?{p{"Archivage : " strong{(pages::instant_fr(dt.and_utc(),u.zone))}}}
                @if let Some(snapshot)=row.try_get::<Option<Value>,_>("rulesSnapshot")?{details{summary{"Règles à la publication"}pre{(snapshot)}}}
            }
            @if state!="DRAFT" || !entries.is_empty(){h2{"Ordre enregistré"}}
            @if entries.is_empty() && state=="PUBLISHED"{
                p role="alert"{"Aucune ligne n’est présente. La décision peut avoir été purgée partiellement."}
            }@else if entries.is_empty() && state=="ARCHIVED"{p{"Aucune ligne n’est conservée pour cette décision."}}
            @for e in &entries{
                article{
                    p{(e.try_get::<i32,_>("position")?)". "(e.try_get::<&str,_>("person")?)" · "(e.try_get::<&str,_>("label")?)" · "(actions::range(e.try_get("startDate")?,e.try_get("endDate")?)?)}
                    @if state=="PUBLISHED" && !e.try_get::<bool,_>("approved")?{
                        p role="alert"{"La demande n’est plus validée depuis la publication."}
                    }
                    @if let Some(date)=e.try_get::<Option<&str>,_>("informedOn")?{
                        @let day=home::long_date(date.parse().map_err(|_|Problem::internal())?);
                        p{
                            "Information individuelle déclarée le " strong{(day)}
                            @if state=="PUBLISHED"{
                                " par " strong{(e.try_get::<&str,_>("declarant")?)}" — sans preuve de réception."
                            }
                        }
                    }
                    @else if state=="PUBLISHED"{
                        form method="post"{
                            (&form) input type="hidden" name="entryId" value=(e.try_get::<&str,_>("id")?);
                            label{"Information individuelle donnée le"
                                input type="date" name="informedOn" aria-label={"Date d’information individuelle de "(e.try_get::<&str,_>("person")?)} required;
                            }
                            button name="operation" value="inform"{"Consigner l’information"}
                        }
                    }
                }
            }
            @if state=="DRAFT"{
                section.record{
                    h2{"Ordre des demandes"}
                    @let stale=selected.len()-requests.iter().filter(|r|selected.contains_key(&r.id)).count();
                    @if stale>0{
                        p role="alert"{
                            @if stale==1{"Une demande enregistrée n’est plus éligible. Elle sera retirée au prochain enregistrement."}
                            @else{(stale)" demandes enregistrées ne sont plus éligibles. Elles seront retirées au prochain enregistrement."}
                        }
                    }
                    @if requests.is_empty(){p{"Aucune demande approuvée éligible."}}
                    form.ranking method="post"{
                        (&form) input type="hidden" name="eligibleRequestIds" value=(requests.iter().map(|r|r.id.as_str()).collect::<Vec<_>>().join(","));
                        @for r in requests{
                            article{
                                label{input type="checkbox" name=(format!("include-{}",r.id)) checked[selected.contains_key(&r.id)];span{strong{(r.person)}br;(r.kind)" · "(r.period)}}
                                label{"Position" input type="number" aria-label={"Position de "(r.person)} min="1" name=(format!("position-{}",r.id)) value=[selected.get(&r.id)];}
                            }
                        }
                        button name="operation" value="entries"{"Enregistrer l’ordre"}
                    }
                }
                section.record.order-action{
                    h2{"Publication"}
                    form method="post"{
                        (&form)
                        label{input type="checkbox" name="confirm" required;
                            span{"Je confirme publier cette décision. Après publication, elle ne sera plus modifiable : pour corriger, il faudra l’archiver puis créer une nouvelle décision."}
                        }
                        button name="operation" value="publish"{"Publier"}
                    }
                }
            }
            @if state!="ARCHIVED"{
                section.record.order-action{
                    h2{"Archivage"}
                    form method="post"{
                        (&form)
                        label{input type="checkbox" name="confirm" required;
                            span{"Je confirme l’archivage. Une décision archivée n’est plus modifiable. Une correction passe par une nouvelle décision."}
                        }
                        button name="operation" value="archive"{"Archiver"}
                    }
                }
            }
            p.meta{(row.try_get::<&str,_>("name")?)" · "(row.try_get::<&str,_>("author")?)}
        },
        true,
    ))
}

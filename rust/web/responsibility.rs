//! Responsabilité opérationnelle d'une équipe. Les rattachements et les
//! responsables hiérarchiques des salariés restent indépendants.
use super::{fields::Fields, *};
use axum::{Form, response::Redirect};
use maud::html;
use sqlx::{PgConnection, Row};

fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "not_found", "Équipe ou proposition introuvable.")
}
fn conflict(code: &'static str, detail: &'static str) -> Problem {
    Problem::rule(StatusCode::CONFLICT, code, detail)
}
async fn require(tx: &mut PgConnection, u: &User) -> Result<()> {
    if !acl::effective(tx, u).await?.contains("team.assign.self") {
        return Err(Problem::denied("Vous ne pouvez pas gérer vos responsabilités d’équipe."));
    }
    Ok(())
}
async fn eligible(tx: &mut PgConnection, org: &str, id: &str) -> Result<bool> {
    Ok(acl::active_permissions(tx, org, id, false)
        .await?
        .is_some_and(|p| p.contains("team.assign.self") || p.contains("team.manage")))
}
pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    if !acl::effective(&mut tx, &u).await?.contains("team.assign.self") {
        return Ok(Redirect::temporary("/accueil").into_response());
    }
    let today = chrono::Utc::now().with_timezone(&u.zone).date_naive();
    let teams=sqlx::query(r#"SELECT t.id,t.name,CASE WHEN t."managerId"=$2 THEN 0 WHEN t."managerId" IS NULL THEN 3 WHEN e.id IS NOT NULL THEN 1 ELSE 2 END AS category,
         concat_ws(' ',m."firstName",m."lastName") AS manager,
         (SELECT count(*) FROM "User" p WHERE p."primaryTeamId"=t.id AND p."organizationId"=$1)
           +(SELECT count(*) FROM "TeamMembership" a JOIN "User" p ON p.id=a."userId" AND p."organizationId"=$1 WHERE a."teamId"=t.id) AS members
        FROM "Team" t LEFT JOIN "User" m ON m.id=t."managerId" AND m."organizationId"=t."organizationId"
        LEFT JOIN "TeamRuleEditor" e ON e."teamId"=t.id AND e."userId"=$2 AND e.role IN ('OWNER','DEPUTY')
        WHERE t."organizationId"=$1 AND t.active AND (t."managerId"=$2 OR t."managerId" IS NULL OR e.id IS NOT NULL
          OR EXISTS(SELECT FROM "TeamMembership" a WHERE a."userId"=$2 AND a."teamId"=t.id AND (a."startDate" IS NULL OR a."startDate"::date<=$3) AND (a."endDate" IS NULL OR a."endDate"::date>=$3)))
        ORDER BY category,t.name,t.id"#).bind(&u.org).bind(&u.id).bind(PgCivil(today)).fetch_all(&mut *tx).await?;
    let pending=sqlx::query(r#"SELECT r.id,t.name,r.message,r."toManagerId"=$2 AS incoming,concat_ws(' ',p."firstName",p."lastName") AS person,to_char(r."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE $3,'DD/MM/YYYY HH24:MI') AS created
        FROM "TeamResponsibilityRequest" r JOIN "Team" t ON r."teamId"=t.id AND t."organizationId"=r."organizationId" AND t.active
        JOIN "User" p ON p."organizationId"=r."organizationId" AND p.id=CASE WHEN r."toManagerId"=$2 THEN r."fromManagerId" ELSE r."toManagerId" END
        WHERE r."organizationId"=$1 AND r.status='PENDING' AND $2 IN (r."fromManagerId",r."toManagerId") ORDER BY r."createdAt",r.id"#)
        .bind(&u.org).bind(&u.id).bind(u.zone.name()).fetch_all(&mut *tx).await?;
    let mut candidates = Vec::new();
    if teams.iter().any(|r| r.get::<i32, _>("category") == 0) {
        let rows=sqlx::query_as::<_,(String,String)>(r#"SELECT id,concat_ws(' ',"firstName","lastName") FROM "User" WHERE "organizationId"=$1 AND id<>$2 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY "firstName","lastName",id LIMIT 200"#)
          .bind(&u.org).bind(&u.id).fetch_all(&mut *tx).await?;
        for (id, name) in rows {
            if eligible(&mut tx, &u.org, &id).await? {
                candidates.push((id, name))
            }
        }
    }
    tx.commit().await?;
    Ok(pages::layout(
        "Mes équipes",
        html! {
            h1{"Mes équipes"}
            @if !pending.is_empty(){h2{"Cessions en cours"}}
            @for row in &pending{
                @let incoming=row.try_get::<bool,_>("incoming")?;
                section{h3{(row.try_get::<&str,_>("name")?)}
                    p{@if incoming{"Proposition reçue de "}@else{"Proposition envoyée à "}(row.try_get::<&str,_>("person")?)" · "(row.try_get::<&str,_>("created")?)}
                    @if let Some(msg)=row.try_get::<Option<&str>,_>("message")?{p{(msg)}}
                    form method="post" action="/mes-equipes"{
                        input type="hidden" name="requestId" value=(row.try_get::<&str,_>("id")?);
                        @if incoming{
                            label{"Note facultative" textarea name="note" maxlength="500"{}}
                            button name="action" value="accept"{"Accepter la responsabilité"}
                            button.secondary name="action" value="decline"{"Décliner"}
                        }@else{button.secondary name="action" value="cancel"{"Retirer la proposition"}}
                    }
                }
            }
            @for (i,label) in ["Sous ma responsabilité","En cogestion","Mes rattachements","Sans responsable"].iter().enumerate(){
                @let group=teams.iter().filter(|r|r.get::<i32,_>("category")==i as i32).collect::<Vec<_>>();
                @if !group.is_empty(){
                    h2{(label)}
                    @for row in group{
                        @let id=row.try_get::<&str,_>("id")?;
                        section{h3{(row.try_get::<&str,_>("name")?)}
                           p{(row.try_get::<i64,_>("members")?)" rattachement(s)" @if i==1||i==2{" · "(row.try_get::<&str,_>("manager")?)}}
                           @if i==0 && !candidates.is_empty(){
                               details{summary{"Proposer une cession"}form method="post" action="/mes-equipes"{
                                  input type="hidden" name="teamId" value=(id);
                                  label{"Responsable" select name="toManagerId" required{option value=""{"Choisir"} @for (person,name) in &candidates{option value=(person){(name)}}}}
                                  label{"Message facultatif" textarea name="message" maxlength="500"{}}
                                  button name="action" value="propose"{"Envoyer la proposition"}
                               }}
                           }
                           @if i==0 || i==3{form method="post" action="/mes-equipes"{
                               input type="hidden" name="teamId" value=(id);
                               @if i==0{label{input type="checkbox" required; " Confirmer la restitution"}button.secondary name="action" value="release"{"Rendre la responsabilité"}}
                               @else{button name="action" value="claim"{"Prendre la responsabilité"}}
                           }}
                        }
                    }
                }
            }
            @if teams.is_empty() && pending.is_empty(){p{"Aucune équipe disponible."}}
        },
        true,
    ))
}
async fn cancel_pending(tx: &mut PgConnection, org: &str, team: &str, reason: &str) -> Result<()> {
    sqlx::query(r#"UPDATE "TeamResponsibilityRequest" SET status='CANCELLED',"decisionNote"=$3,"decidedAt"=now(),"updatedAt"=now() WHERE "teamId"=$1 AND "organizationId"=$2 AND status='PENDING'"#)
      .bind(team).bind(org).bind(reason).execute(tx).await?;
    Ok(())
}

async fn team_action(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<()> {
    let id = f.text("teamId", 128, true)?;
    let (active, owner, name) = sqlx::query_as::<_, (bool, Option<String>, String)>(
        r#"SELECT active,"managerId",name FROM "Team" WHERE id=$1 AND "organizationId"=$2 FOR NO KEY UPDATE"#,
    )
    .bind(id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;
    let action = f.get("action");
    if !active && action != "release" {
        return Err(conflict("team_inactive", "Cette équipe est désactivée."));
    }
    if action == "claim" {
        if owner.is_some() {
            return Err(conflict("team_already_managed", "Cette équipe a déjà un responsable."));
        }
    } else if owner.as_deref() != Some(&u.id) {
        return Err(Problem::denied("Vous n’êtes pas responsable de cette équipe."));
    }
    if action == "propose" {
        let target = f.text("toManagerId", 128, true)?;
        if target == u.id {
            return Err(Problem::rule(StatusCode::BAD_REQUEST, "transfer_to_self", "Choisissez un autre responsable."));
        }
        if !eligible(tx, &u.org, target).await? {
            return Err(Problem::rule(
                StatusCode::BAD_REQUEST,
                "transfer_target_not_eligible",
                "Ce compte ne peut pas recevoir une équipe.",
            ));
        }
        let exists=sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "TeamResponsibilityRequest" WHERE "organizationId"=$1 AND "teamId"=$2 AND "toManagerId"=$3 AND status='PENDING')"#)
            .bind(&u.org).bind(id).bind(target).fetch_one(&mut *tx).await?;
        if exists {
            return Err(conflict("transfer_already_pending", "Une proposition identique attend déjà une réponse."));
        }
        let request = Uuid::new_v4().simple().to_string();
        sqlx::query(r#"INSERT INTO "TeamResponsibilityRequest"(id,"organizationId","teamId","fromManagerId","toManagerId",message,"updatedAt") VALUES($1,$2,$3,$4,$5,NULLIF($6,''),now())"#)
            .bind(&request).bind(&u.org).bind(id).bind(&u.id).bind(target).bind(f.text("message",500,false)?).execute(&mut *tx).await?;
        let body = format!("{} {} vous propose de prendre la responsabilité de « {name} ».", u.first, u.last);
        notify::notify(
            tx,
            &u.org,
            notify::Notice {
                user_id: target,
                kind: "team_transfer_requested",
                title: "Cession d’équipe proposée",
                body: Some(&body),
                url: Some("/mes-equipes"),
                key: Some(&format!("team-transfer:{request}")),
                ..Default::default()
            },
        )
        .await?;
        return notify::audit(
            tx,
            &u.org,
            Some(&u.id),
            "team.transfer_propose",
            "team_responsibility_request",
            &request,
            json!({"teamId":id,"toManagerId":target}),
        )
        .await;
    }
    let claim = action == "claim";
    sqlx::query(r#"UPDATE "Team" SET "managerId"=$3 WHERE id=$1 AND "organizationId"=$2"#)
        .bind(id)
        .bind(&u.org)
        .bind(claim.then_some(&u.id))
        .execute(&mut *tx)
        .await?;
    if !claim {
        cancel_pending(tx, &u.org, id, "Responsabilité rendue par le manager sortant.").await?
    }
    notify::audit(tx, &u.org, Some(&u.id), if claim { "team.claim" } else { "team.release" }, "team", id, Value::Null)
        .await
}

// Une proposition périmée doit rester annulée même si la réponse HTTP est un conflit.
async fn decide(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<bool> {
    let id = f.text("requestId", 128, true)?;
    let cancel = f.get("action") == "cancel";
    let accept = f.get("action") == "accept";
    let r=sqlx::query(r#"SELECT r."teamId",r."fromManagerId",r.status::text,t.name,t.active,t."managerId"
       FROM "TeamResponsibilityRequest" r JOIN "Team" t ON r."teamId"=t.id AND t."organizationId"=r."organizationId"
       JOIN "User" p ON p.id=r."fromManagerId" AND p."organizationId"=r."organizationId"
       WHERE r.id=$1 AND r."organizationId"=$2 AND CASE WHEN $4 THEN r."fromManagerId" ELSE r."toManagerId" END=$3 FOR NO KEY UPDATE OF t,r"#)
       .bind(id).bind(&u.org).bind(&u.id).bind(cancel).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
    if r.try_get::<&str, _>("status")? != "PENDING" {
        return Err(conflict("transfer_already_decided", "Cette proposition a déjà été traitée."));
    }
    let from: &str = r.try_get("fromManagerId")?;
    let team: &str = r.try_get("teamId")?;
    let name: &str = r.try_get("name")?;
    let stale = accept && r.try_get::<Option<&str>, _>("managerId")? != Some(from);
    if accept && !r.try_get::<bool, _>("active")? {
        return Err(conflict("team_inactive", "Cette équipe est désactivée."));
    }
    let (state, note) = if stale {
        ("CANCELLED", "Le responsable a changé avant la décision.")
    } else if cancel {
        ("CANCELLED", "Retirée par l’émetteur.")
    } else {
        (if accept { "ACCEPTED" } else { "DECLINED" }, f.text("note", 500, false)?)
    };
    sqlx::query(r#"UPDATE "TeamResponsibilityRequest" SET status=$3::text::"TeamResponsibilityRequestStatus","decisionNote"=NULLIF($4,''),"decidedAt"=now(),"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND status='PENDING'"#)
      .bind(id).bind(&u.org).bind(state).bind(note).execute(&mut *tx).await?;
    if cancel || stale {
        notify::audit(
            tx,
            &u.org,
            Some(&u.id),
            "team.transfer_cancel",
            "team_responsibility_request",
            id,
            json!({"teamId":team,"stale":stale}),
        )
        .await?;
        return Ok(stale);
    }
    let (event, kind, title, body, key) = if accept {
        sqlx::query(r#"UPDATE "Team" SET "managerId"=$3 WHERE id=$1 AND "organizationId"=$2 AND "managerId"=$4"#)
            .bind(team)
            .bind(&u.org)
            .bind(&u.id)
            .bind(from)
            .execute(&mut *tx)
            .await?;
        cancel_pending(tx, &u.org, team, "Équipe cédée à un autre manager.").await?;
        (
            "team.transfer_accept",
            "team_transfer_accepted",
            "Cession acceptée",
            format!("« {name} » est désormais gérée par {} {}.", u.first, u.last),
            format!("team-transfer-accepted:{id}"),
        )
    } else {
        (
            "team.transfer_decline",
            "team_transfer_declined",
            "Cession refusée",
            format!("« {name} » · le manager destinataire a décliné votre proposition."),
            format!("team-transfer-declined:{id}"),
        )
    };
    notify::notify(
        tx,
        &u.org,
        notify::Notice {
            user_id: from,
            kind,
            title,
            body: Some(&body),
            url: Some("/mes-equipes"),
            key: Some(&key),
            ..Default::default()
        },
    )
    .await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        event,
        "team_responsibility_request",
        id,
        json!({"teamId":team,"fromManagerId":from}),
    )
    .await?;
    Ok(false)
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    let stale = store::serializable(&app.config.pool, &(u, f), |tx, (u, f)| {
        Box::pin(async move {
            require(tx, u).await?;
            match f.get("action") {
                "claim" | "release" | "propose" => {
                    team_action(tx, u, f).await?;
                    Ok(false)
                }
                "cancel" | "accept" | "decline" => decide(tx, u, f).await,
                _ => Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_action", "Opération inconnue.")),
            }
        })
    })
    .await?;
    if stale {
        return Err(conflict("transfer_stale", "Le responsable a changé entre-temps. La proposition est annulée."));
    }
    Ok(Redirect::to("/mes-equipes"))
}

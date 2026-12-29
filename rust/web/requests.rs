//! Les demandes publiques ne créent jamais de compte. Les doublons et les
//! adresses déjà inscrites reçoivent la même réponse qu’un premier envoi.
use super::*;
use axum::{
    Form,
    extract::{Path, Query},
    response::Redirect,
};
use maud::html;
use serde::Deserialize;
use sqlx::{PgConnection, Row};

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Input {
    workspace: String,
    first_name: String,
    last_name: String,
    email: String,
    message: String,
}
pub(super) async fn page(State(app): State<App>, Query(q): Query<legal::Space>) -> Result<Response> {
    let space: String = q.espace.chars().take(64).collect();
    let mut conn = app.config.pool.acquire().await?;
    let org = legal::organization(&mut conn, &space).await?;
    Ok(pages::layout(
        "Demander un compte",
        html! {
            section.form.auth.signup{
                h1{"Demander un accès"} p{"Dites-nous qui vous êtes — un administrateur valide chaque compte."}
                form method="post" action="/demande-compte"{
                    label{"Code de votre espace"
                        input name="workspace" maxlength="64" value=(space) autocomplete="organization" placeholder="ex. service-sauge" aria-describedby="workspace-hint";
                        small id="workspace-hint"{"Ce code figure dans le lien transmis par votre administrateur."}
                    }
                    div.request-name{
                        label{"Prénom" input name="firstName" required maxlength="80" autocomplete="given-name";}
                        label{"Nom" input name="lastName" required maxlength="80" autocomplete="family-name";}
                    }
                    label{"Email professionnel" input type="email" name="email" required maxlength="200" autocomplete="email" placeholder="prenom.nom@entreprise.fr";}
                    label{span{"Contexte " span{"(facultatif)"}} textarea name="message" maxlength="1000" rows="3" placeholder="Équipe, poste, date d’arrivée…"{}}
                    button{"Envoyer la demande"}
                    small{"Votre demande sera validée par un administrateur avant toute création de compte."}
                }
                @if let Some(ref o)=org{ (legal::links(o)) }
            }
            p{"Déjà un compte ? " a href="/login"{"Se connecter"}}
        },
        false,
    ))
}
fn invalid(msg: &'static str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_input", msg)
}
pub(super) async fn submit(State(app): State<App>, h: HeaderMap, Form(mut f): Form<Input>) -> Result<Response> {
    let key = limit::key("account-request", &limit::ip(&h), "");
    if let Err(s) = app.limits.take(key, 10, std::time::Duration::from_secs(900)) {
        return Ok(limited(s));
    }
    f.email = f.email.trim().to_lowercase();
    f.workspace = f.workspace.trim().to_lowercase();
    for (s, max) in [(&mut f.workspace, 64), (&mut f.first_name, 80), (&mut f.last_name, 80), (&mut f.message, 1000)] {
        *s = s.trim().to_owned();
        if s.contains('\0') || s.encode_utf16().count() > max {
            return Err(invalid("Vérifiez la longueur des champs."));
        }
    }
    if f.first_name.is_empty() || f.last_name.is_empty() {
        return Err(invalid("Prénom et nom requis."));
    }
    if f.email.len() > 200 || !crate::setup::valid_email(&f.email) {
        return Err(invalid("Adresse e-mail invalide."));
    }
    store::serializable(&app.config.pool,&f,|tx,f|Box::pin(async move{
        let org=legal::organization(tx,&f.workspace).await?.ok_or_else(||{
            if f.workspace.is_empty(){Problem::rule(StatusCode::BAD_REQUEST,"organization_required","Indiquez le code de votre espace Tempo.")}
            else{Problem::rule(StatusCode::NOT_FOUND,"organization_not_found","Code espace inconnu. Vérifiez le lien transmis par votre administrateur.")}
        })?.id;
        let duplicate:bool=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "User" WHERE email=$2) OR EXISTS(SELECT FROM "AccountRequest" WHERE "organizationId"=$1 AND email=$2 AND status='PENDING')"#).bind(&org).bind(&f.email).fetch_one(&mut *tx).await?;
        if duplicate{return Ok(())}
        let id=Uuid::new_v4().simple().to_string();
        sqlx::query(r#"INSERT INTO "AccountRequest"(id,"organizationId",email,"firstName","lastName",message) VALUES($1,$2,$3,$4,$5,NULLIF($6,''))"#)
          .bind(&id).bind(&org).bind(&f.email).bind(&f.first_name).bind(&f.last_name).bind(&f.message).execute(&mut *tx).await?;
        notify::audit(tx,&org,None,"account_request.create","account_request",&id,json!({"email":f.email})).await?;
        let recipients=sqlx::query_scalar::<_,String>(r#"SELECT u.id FROM "User" u WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND (u."isSuperAdmin" OR EXISTS(SELECT FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" WHERE a."userId"=u.id AND r."organizationId"=$1 AND r.permissions @> '["account.manage"]'::jsonb)) ORDER BY u.id"#)
          .bind(&org).fetch_all(&mut *tx).await?;
        let message=format!("{} {} ({}) demande un accès à Tempo.",f.first_name,f.last_name,f.email);
        let source=format!("account-request:{id}");
        for recipient in recipients{
            if acl::active_permissions(tx,&org,&recipient,false).await?.is_some_and(|p|p.contains("account.manage")){
                notify::notify(tx,&org,notify::Notice{user_id:&recipient,kind:"account_request",title:"Nouvelle demande de compte",body:Some(&message),url:Some("/admin/comptes"),key:Some(&source),..Default::default()}).await?;
            }
        }
        Ok(())
    })).await?;
    Ok(pages::layout(
        "Demande envoyée",
        html! {section.form{h1{"Demande envoyée"}p{"Votre organisation peut maintenant examiner votre demande."}a href="/login"{"Retour à la connexion"}}},
        false,
    ))
}
async fn access(tx: &mut PgConnection, u: &User) -> Result<()> {
    if !acl::effective(tx, u).await?.contains("account.manage") {
        return Err(Problem::denied("La gestion des demandes de compte est réservée aux personnes habilitées."));
    }
    Ok(())
}
pub(super) async fn queue(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    access(&mut tx, &u).await?;
    let pending=sqlx::query(r#"SELECT id,"firstName","lastName",email,message,"createdAt" AS created FROM "AccountRequest" WHERE "organizationId"=$1 AND status='PENDING' ORDER BY "createdAt",id"#)
        .bind(&u.org).fetch_all(&mut *tx).await?;
    let decided=sqlx::query_as::<_,(String,String,Option<String>)>(r#"SELECT email,status::text,"decisionNote" FROM "AccountRequest" WHERE "organizationId"=$1 AND status<>'PENDING' ORDER BY "decidedAt" DESC,id LIMIT 15"#)
        .bind(&u.org).fetch_all(&mut *tx).await?;
    let teams = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,name FROM "Team" WHERE "organizationId"=$1 AND active ORDER BY name,id"#,
    )
    .bind(&u.org)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(pages::layout(
        "Demandes de compte",
        html! {
            (crate::web::pages::back_to_admin()) h1{"Demandes de compte"}
            p{"Chaque compte est créé par validation — jamais automatiquement."}
            @if pending.is_empty(){p{"Aucune demande en attente."}}
            @for row in pending {
                section.account-request{
                    div{
                        div.request-identity{
                            div{
                                h2{(row.try_get::<&str,_>("firstName")?)" "(row.try_get::<&str,_>("lastName")?)}
                                p{(row.try_get::<&str,_>("email")?)}
                            }
                            @let created=row.civil::<chrono::NaiveDateTime>("created")?.and_utc().with_timezone(&u.zone);
                            p{(created.format("%-d"))" "(crate::calendar::MONTH_NAMES[chrono::Datelike::month0(&created) as usize])" à "(created.format("%H:%M"))}
                        }
                        @if let Some(message)=row.try_get::<Option<&str>,_>("message")?{blockquote{"« "(message)" »"}}
                    }
                    @let action=format!("/admin/comptes/{}",row.try_get::<&str,_>("id")?);
                    form method="post" action=(&action){
                        label{"Équipe : " select name="teamId"{option value=""{"— À rattacher plus tard —"} @for (id,name) in &teams{option value=(id){(name)}}}}
                        button name="decision" value="approve"{(icons::icon("Check"))"Approuver et créer le compte"}
                        button.secondary.open-refusal type="button" aria-haspopup="dialog" hidden{(icons::icon("X"))"Refuser"}
                        details{summary{"Note de décision"}label{"Note" textarea name="note" maxlength="2000"{}}}
                    }
                    details.refusal-fallback{
                        summary{"Refuser"}
                        form.refusal-form method="post" action=(&action){
                            h3{"Refuser cette demande de compte ?"}
                            p{"La personne ne recevra aucun accès à Tempo."}
                            label{"Note interne (facultative)" textarea name="note" maxlength="2000" rows="2"{}}
                            div{
                                button.secondary.cancel-refusal type="button" hidden{"Annuler"}
                                button.danger name="decision" value="reject" type="submit"{"Confirmer le refus"}
                            }
                        }
                    }
                    dialog.account-refusal aria-label="Confirmer le refus de la demande de compte"{}
                }
            }
            @if !decided.is_empty(){h2{"Décisions récentes"}ul{@for (email,state,note) in decided{li{(email)" · "@if state=="APPROVED"{"Acceptée"}@else{"Refusée"}@if let Some(n)=note{" · "(n)}}}}}
        },
        true,
    ))
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Decision {
    decision: String,
    team_id: String,
    note: String,
}
pub(super) async fn decide(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    Form(f): Form<Decision>,
) -> Result<Response> {
    let u = User::require(u)?;
    let c = &app.config;
    let approve = match f.decision.as_str() {
        "approve" => true,
        "reject" => false,
        _ => return Err(invalid("Décision inconnue.")),
    };
    if f.note.encode_utf16().count() > 2000 || f.note.contains('\0') {
        return Err(invalid("Note invalide."));
    }
    let mut conn = c.pool.acquire().await?;
    access(&mut conn, &u).await?;
    drop(conn);
    let credential = if approve { Some(provision::Credential::prepare(c.authority).await?) } else { None };
    let args = (u, id, f, credential, c.authority);
    let login=store::serializable(&c.pool,&args,|tx,(u,id,f,credential,authority)|Box::pin(async move{
        access(tx,u).await?;
        let (email,first,last)=sqlx::query_as::<_,(String,String,String)>(r#"SELECT email,"firstName","lastName" FROM "AccountRequest" WHERE id=$1 AND "organizationId"=$2 AND status='PENDING' FOR UPDATE"#)
          .bind(id).bind(&u.org).fetch_optional(&mut *tx).await?.ok_or_else(||Problem::rule(StatusCode::CONFLICT,"already_decided","Cette demande a déjà été traitée."))?;
        let state=if let Some(credential)=credential{
            let team=(!f.team_id.is_empty()).then_some(f.team_id.as_str());
            let manager=if let Some(t)=team{
                sqlx::query_scalar::<_,Option<String>>(r#"SELECT m.id FROM "Team" t LEFT JOIN "User" m ON m.id=t."managerId" AND m."organizationId"=t."organizationId" AND m.status='ACTIVE' AND m."deletedAt" IS NULL WHERE t.id=$1 AND t."organizationId"=$2 AND t.active"#)
                    .bind(t).bind(&u.org).fetch_optional(&mut *tx).await?.ok_or_else(||invalid("Équipe indisponible dans cet espace."))?
            }else{None};
            let account=provision::NewAccount{email:&email,first:&first,last:&last,team,manager:manager.as_deref(),roles:vec!["EMPLOYEE".into()],..Default::default()};
            let user=account.create(tx,&u.org,*authority,credential).await?;
            notify::audit(tx,&u.org,Some(&u.id),"account_request.approve","user",&user,json!({"email":email,"systemRoles":["EMPLOYEE"]})).await?;
            "APPROVED"
        }else{
            notify::audit(tx,&u.org,Some(&u.id),"account_request.reject","account_request",id,Value::Null).await?;
            "REJECTED"
        };
        sqlx::query(r#"UPDATE "AccountRequest" SET status=$3::text::"AccountRequestStatus","decidedAt"=now(),"decidedById"=$4,"decisionNote"=NULLIF($5,'') WHERE id=$1 AND "organizationId"=$2"#).bind(id).bind(&u.org).bind(state).bind(&u.id).bind(&f.note).execute(&mut *tx).await?;
        Ok(email)
    })).await?;
    if let Some(credential) = args.3 {
        Ok(provision::receipt(&login, &credential, "/admin/comptes"))
    } else {
        Ok(Redirect::to("/admin/comptes").into_response())
    }
}

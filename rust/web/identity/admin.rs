use super::*;
use crate::web::fields::Fields;
use axum::Form;
use maud::html;
const PATH: &str = "/admin/identite";
fn denied() -> Problem {
    Problem::denied("La gestion de l’identité commune est réservée à l’administration habilitée.")
}
async fn require(tx: &mut PgConnection, u: &User) -> Result<bool> {
    let p = acl::effective(tx, u).await?;
    if !p.contains("user.manage") || !p.contains("role.manage") {
        return Err(denied());
    }
    Ok(sqlx::query_scalar(r#"SELECT "isSuperAdmin" FROM "User" WHERE "organizationId"=$1 AND id=$2 AND status='ACTIVE' AND "deletedAt" IS NULL"#).bind(&u.org).bind(&u.id).fetch_one(tx).await?)
}
async fn display(c: &Config, u: &User, message: Option<&str>) -> Result<Response> {
    let mut tx = c.pool.begin().await?;
    let founder = require(&mut tx, u).await?;
    let (total,linked)=sqlx::query_as::<_,(i64,i64)>(r#"SELECT count(*),count(*) FILTER(WHERE "identitySource"='shared') FROM "User" WHERE "organizationId"=$1 AND "deletedAt" IS NULL"#)
        .bind(&u.org).fetch_one(&mut *tx).await?;
    let sample=sqlx::query_as::<_,(String,String,PgCivil<chrono::NaiveDateTime>)>(r#"SELECT id,coalesce("displayName",'—'),"updatedAt" FROM "User" WHERE "organizationId"=$1 AND "identitySource"<>'shared' AND "deletedAt" IS NULL ORDER BY "createdAt" LIMIT 10"#)
        .bind(&u.org).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let status = match c.authority {
        Authority::Local => "Locale — chaque environnement garde ses propres comptes",
        Authority::Host => "Cet environnement héberge l’autorité commune.",
        Authority::Client if c.client()?.reachable().await => "Autorité joignable.",
        Authority::Client => "Autorité injoignable. Les nouvelles connexions partagées sont refusées.",
    };
    Ok(pages::layout(
        "Identité commune",
        html! {
            (crate::web::pages::back_to_admin())
            h1{"Identité commune"}
            p{"Comptes et mots de passe partagés entre l’environnement principal et l’environnement de test. Les données métier, les droits et les soldes restent propres à chaque environnement."}
            @if let Some(msg)=message{p role="status"{(msg)}}
            section.record.identity-state{
                h2{"État de l’autorité"}
                dl{
                    div{dt{"Mode"}dd role=[message.is_none().then_some("status")]{(status)}}
                    div{dt{"Comptes de l’organisation"}dd{(total)}}
                    div{dt{"Rattachés à une identité partagée"}dd{(linked)}}
                    div{dt{"Non rattachés"}dd{(total-linked)}}
                }
            @if c.authority!=Authority::Local{
                @if c.identity.read.is_none(){p role="alert"{"La clé d’accès en lecture manque."}}
                @if c.identity.read.is_some() && c.identity.read==c.identity.write{p role="alert"{"Les accès en lecture et en écriture doivent être distincts. Les modifications distantes sont bloquées."}}
            }
                form method="post" action=(PATH){
                    button.secondary name="action" value="probe"{(crate::web::icons::icon("RadioTower"))"Tester la connexion à l’autorité"}
                }
            }
            section.record.identity-state{
                h2{"Comptes non rattachés"}
                @if sample.is_empty(){
                    p{(if total==0{"Aucun compte dans cette organisation."}else{"Tous les comptes de cette organisation sont rattachés à une identité partagée."})}
                }@else{
                    ul{@for (id,name,updated) in &sample{
                        li{
                            a href=(format!("/admin/utilisateurs?personne={id}")){(name)}
                            @let date=updated.0.and_utc().with_timezone(&u.zone).date_naive();
                            span{"Dernière activité : " time datetime=(date.to_string()){(crate::web::home::short_date(date))}}
                        }
                    }}
                    @if total-linked>10{p{(total-linked-10)" autre(s) compte(s) non rattaché(s), liste limitée aux dix premiers."}}
                }
            }
            @if c.environment=="dev"&&!c.identity.host&&founder{
                section.record.identity-state{
                    h2{"Compte admin local de développement"}
                    p{"Ce compte reste utilisable quand l’autorité partagée est injoignable. Le provisionnement utilise les paramètres de l’environnement et déconnecte les sessions du compte local existant."}
                    form method="post" action=(PATH){
                        button.secondary name="action" value="provision"{(crate::web::icons::icon("KeyRound"))"Provisionner le compte admin local"}
                    }
                    p{"Réservé au développement. Le mot de passe est fourni hors dépôt."}
                }
            }
        },
        true,
    ))
}
pub(in crate::web) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    display(&app.config, &User::require(u)?, None).await
}
pub(in crate::web) async fn rotate(tx: &mut PgConnection, c: &Config, u: &User, proof: &str) -> Result<bool> {
    let login = &c.admin_login;
    sqlx::query(r#"SELECT id FROM "User" WHERE "organizationId"=$1 AND (id=$2 OR email=$3) ORDER BY id FOR UPDATE"#)
        .bind(&u.org)
        .bind(&u.id)
        .bind(login)
        .fetch_all(&mut *tx)
        .await?;
    if !require(tx, u).await? {
        return Err(denied());
    }
    if !sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT FROM "Organization" WHERE id=$1 AND $2 IN (id,slug))"#)
        .bind(&u.org)
        .bind(&c.admin_org)
        .fetch_one(&mut *tx)
        .await?
    {
        return Err(denied());
    }
    let old=sqlx::query_as::<_,(String,bool)>(r#"SELECT id,("organizationId"=$2 AND "identitySource"='dev-local' AND "identitySubjectId" IS NULL AND "isSuperAdmin" AND "deletedAt" IS NULL) FROM "User" WHERE email=$1"#)
        .bind(login).bind(&u.org).fetch_optional(&mut *tx).await?;
    let created = old.is_none();
    let target = match old {
        Some((_, false)) => {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "dev_admin_collision",
                "Cet identifiant appartient déjà à un autre compte.",
            ));
        }
        Some((id, true)) => {
            sqlx::query(r#"UPDATE "User" SET "passwordHash"=$3,status='ACTIVE',"mustChangePassword"=false,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2"#)
                .bind(&id).bind(&u.org).bind(proof).execute(&mut *tx).await?;
            sqlx::query(r#"DELETE FROM "Session" WHERE "userId"=$1"#).bind(&id).execute(&mut *tx).await?;
            id
        }
        None => {
            let id = Uuid::new_v4().simple().to_string();
            sqlx::query(r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","displayName",role,status,"passwordHash","mustChangePassword","isSuperAdmin","identitySource","updatedAt")
              VALUES($1,$2,$3,'Admin','local','Admin local (développement)','ADMIN','ACTIVE',$4,false,true,'dev-local',now())"#)
                .bind(&id).bind(&u.org).bind(login).bind(proof).execute(&mut *tx).await?;
            id
        }
    };
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        "identity.dev_admin_provisioned",
        "user",
        &target,
        json!({"created":created}),
    )
    .await?;
    Ok(created)
}
pub(in crate::web) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    let c = &app.config;
    match f.get("action") {
        "probe" => {
            let local = (c.authority == Authority::Local)
                .then_some("Aucune autorité commune n’est active dans cet environnement.");
            display(c, &u, local).await
        }
        "provision" => {
            if c.environment != "dev" || c.identity.host {
                return Err(denied());
            }
            let mut conn = c.pool.acquire().await?;
            if !require(&mut conn, &u).await? {
                return Err(denied());
            }
            drop(conn);
            if c.admin_login.len() < 2 || !crate::people::is_login_handle(&c.admin_login) || c.admin_org.is_empty() {
                return Err(Problem::rule(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "dev_admin_config",
                    "Vérifiez l’identifiant et l’organisation de développement.",
                ));
            }
            let password = c.identity.dev_proof_input().ok_or_else(|| {
                Problem::rule(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "dev_admin_secret",
                    "L’accès local doit être configuré avec au moins 12 caractères.",
                )
            })?;
            let proof = hash(password).await?;
            let created =
                store::serializable(&c.pool, &(c, &u, proof), |tx, (c, u, proof)| Box::pin(rotate(tx, c, u, proof)))
                    .await?;
            display(c, &u, Some(if created { "Compte local créé." } else { "Accès local renouvelé." })).await
        }
        _ => Err(denied()),
    }
}

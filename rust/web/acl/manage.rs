//! Les changements sont évalués dans la transaction avant sa validation.
//! Les permissions héritées se calculent avec le même moteur que la session.
use super::*;
use crate::web::{fields::Fields, icons::icon};
use axum::{Form, extract::Path, response::Redirect};
use maud::{Markup, html};
use sqlx::PgConnection;
const PATH: &str = "/admin/roles";
fn bad() -> Problem {
    Problem::rule(
        StatusCode::UNPROCESSABLE_ENTITY,
        "invalid_role",
        "Vérifiez les données du rôle et les permissions choisies.",
    )
}
fn denied() -> Problem {
    Problem::denied("La gestion de ces permissions est réservée à l’administration habilitée.")
}
fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "not_found", "Profil ou personne introuvable.")
}
fn conflict(s: &'static str) -> Problem {
    Problem::rule(StatusCode::CONFLICT, "role_conflict", s)
}
fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
fn known(key: &str) -> bool {
    PERMISSIONS.iter().any(|(k, _)| *k == key)
}
async fn require(tx: &mut PgConnection, u: &User, personal: bool) -> Result<bool> {
    let p = effective(tx, u).await?;
    if !p.contains("role.manage") || personal && !p.contains("user.manage") {
        return Err(denied());
    }
    Ok(sqlx::query_scalar(r#"SELECT "isSuperAdmin" FROM "User" WHERE "organizationId"=$1 AND id=$2"#)
        .bind(&u.org)
        .bind(&u.id)
        .fetch_one(tx)
        .await?)
}
async fn validate_assignments(tx: &mut PgConnection, u: &User, person: &str, founder: bool) -> Result<()> {
    let responsible = has_responsibilities(tx, &u.org, person).await?;
    if !responsible && person != u.id {
        return Ok(());
    }
    let roles = assigned(tx, &u.org, person).await?;
    let grants = resolve(&roles, None, &[], false);
    if !founder && person == u.id && !grants.contains("role.manage") {
        return Err(conflict("Cette modification retirerait votre accès à la gestion des rôles."));
    }
    if responsible && !grants.contains("request.approve.team") {
        return Err(conflict(
            "Cette personne est encore responsable d’une équipe, d’une suppléance ou de collaborateurs. Maintenez sa capacité de validation.",
        ));
    }
    Ok(())
}
async fn assign(tx: &mut PgConnection, u: &User, founder: bool, role: &str, person: &str, add: bool) -> Result<()> {
    let target=sqlx::query_as::<_,(bool,bool)>(r#"SELECT a."isSuperAdmin",EXISTS(SELECT FROM "UserAclRole" WHERE "userId"=a.id AND "roleId"=$3)
       FROM "User" a WHERE a."organizationId"=$1 AND a.id=$2 AND (NOT $4 OR (a.status='ACTIVE' AND a."deletedAt" IS NULL)) FOR UPDATE"#)
       .bind(&u.org).bind(person).bind(role).bind(add).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
    if target.0 && !founder {
        return Err(denied());
    }
    if add {
        if target.1 {
            return Ok(());
        }
        sqlx::query(r#"INSERT INTO "UserAclRole"(id,"userId","roleId") VALUES($1,$2,$3)"#)
            .bind(id())
            .bind(person)
            .bind(role)
            .execute(&mut *tx)
            .await?;
    } else {
        if !target.1 {
            return Err(missing());
        }
        sqlx::query(r#"DELETE FROM "UserAclRole" WHERE "userId"=$1 AND "roleId"=$2"#)
            .bind(person)
            .bind(role)
            .execute(&mut *tx)
            .await?;
    }
    validate_assignments(tx, u, person, founder).await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        if add { "role.assign" } else { "role.unassign" },
        "user",
        person,
        json!({"roleId":role}),
    )
    .await
}
async fn mutate(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<()> {
    let founder = require(tx, u, false).await?;
    let action = f.get("action");
    if action == "create"
        && !sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT FROM "AclRole" WHERE "organizationId"=$1)"#)
            .bind(&u.org)
            .fetch_one(&mut *tx)
            .await?
    {
        onboarding::initialize_roles(tx, &u.org, None).await?;
    }
    let key = if action == "create" { id() } else { f.text("roleId", 191, true)?.into() };
    let old = if action == "create" {
        Value::Null
    } else {
        sqlx::query_scalar::<_, Value>(
            r#"SELECT to_jsonb(r) FROM "AclRole" r WHERE "organizationId"=$1 AND id=$2 FOR UPDATE"#,
        )
        .bind(&u.org)
        .bind(&key)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(missing)?
    };
    let system = old["isSystem"] == true;
    let (event, data) = match action {
        "assign" | "unassign" => {
            return assign(tx, u, founder, &key, f.text("userId", 191, true)?, action == "assign").await;
        }
        "delete" if !system => {
            let used = sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT FROM "UserAclRole" WHERE "roleId"=$1)"#)
                .bind(&key)
                .fetch_one(&mut *tx)
                .await?;
            if used {
                return Err(conflict("Ce rôle est encore attribué. Retirez les attributions avant de le supprimer."));
            }
            sqlx::query(r#"DELETE FROM "AclRole" WHERE "organizationId"=$1 AND id=$2 AND NOT "isSystem""#)
                .bind(&u.org)
                .bind(&key)
                .execute(&mut *tx)
                .await?;
            ("role.delete", json!({"name":old["name"]}))
        }
        "grade" if system && old["kind"] == "GRADE" => {
            let level = f.number("level", 0, 1000)?;
            sqlx::query(r#"UPDATE "AclRole" SET level=$3,"updatedAt"=now() WHERE "organizationId"=$1 AND id=$2"#)
                .bind(&u.org)
                .bind(&key)
                .bind(level)
                .execute(&mut *tx)
                .await?;
            ("role.grade_level.update", json!({"name":old["name"],"previousLevel":old["level"],"level":level}))
        }
        "calendar" if system => {
            let mut keys: Vec<String> = serde_json::from_value(old["permissions"].clone()).map_err(|_| bad())?;
            let enable = f.enabled("enabled");
            if enable == keys.iter().any(|k| k == "calendar.view.all") {
                return Ok(());
            }
            if enable {
                keys.push("calendar.view.all".into())
            } else {
                keys.retain(|k| k != "calendar.view.all")
            }
            sqlx::query(r#"UPDATE "AclRole" SET permissions=$3,"updatedAt"=now() WHERE "organizationId"=$1 AND id=$2"#)
                .bind(&u.org)
                .bind(&key)
                .bind(json!(keys))
                .execute(&mut *tx)
                .await?;
            (
                "role.calendar_visibility.update",
                json!({"name":old["name"],"enabled":enable,"permission":"calendar.view.all"}),
            )
        }
        "create" | "update" if !system => {
            let name = f.text("name", 80, true)?;
            let description = f.text("description", 400, false)?;
            let icon = f.text("icon", 40, false)?;
            let color = f.get("color");
            let kind = f.get("kind");
            let level = f.number("level", 0, 1000)?;
            let level = if kind == "GRADE" { level } else { 0 };
            let permissions = f.ids("permissions");
            if !matches!(kind, "GRADE" | "APP")
                || color.len() != 7
                || !color.starts_with('#')
                || !color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
                || !permissions.iter().all(|s| known(s))
            {
                return Err(bad());
            }
            let sql = if action == "create" {
                r#"INSERT INTO "AclRole"(id,"organizationId",name,description,icon,color,kind,level,permissions,"updatedAt")
                   VALUES($1,$2,$3,nullif($4,''),$5,$6,$7::text::"AclRoleKind",$8,$9,now())"#
            } else {
                r#"UPDATE "AclRole" SET name=$3,description=nullif($4,''),icon=$5,color=$6,kind=$7::text::"AclRoleKind",level=$8,permissions=$9,"updatedAt"=now()
                    WHERE id=$1 AND "organizationId"=$2 AND NOT "isSystem""#
            };
            sqlx::query(sql)
                .bind(&key)
                .bind(&u.org)
                .bind(name)
                .bind(description)
                .bind(if icon.is_empty() { "shield" } else { icon })
                .bind(color)
                .bind(kind)
                .bind(level)
                .bind(json!(permissions))
                .execute(&mut *tx)
                .await?;
            let previous =
                (!old.is_null()).then(|| json!({"name":old["name"],"kind":old["kind"],"level":old["level"]}));
            (
                if action == "create" { "role.create" } else { "role.update" },
                json!({"name":name,"kind":kind,"level":level,"permissions":permissions.len(),"previous":previous}),
            )
        }
        _ => return Err(bad()),
    };
    if matches!(action, "update" | "grade") {
        let people=sqlx::query_scalar::<_,String>(r#"SELECT u.id FROM "User" u JOIN "UserAclRole" a ON a."userId"=u.id WHERE u."organizationId"=$1 AND a."roleId"=$2 ORDER BY u.id"#)
            .bind(&u.org).bind(&key).fetch_all(&mut *tx).await?;
        for person in people {
            validate_assignments(tx, u, &person, founder).await?
        }
    }
    notify::audit(tx, &u.org, Some(&u.id), event, "role", &key, data).await
}
pub(in crate::web) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, f), |tx, (u, f)| Box::pin(mutate(tx, u, f))).await?;
    Ok(Redirect::to(PATH))
}
pub(in crate::web) async fn override_key(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(person): Path<String>,
    Form(f): Form<Fields>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    let args = (u, person, f);
    store::serializable(&app.config.pool,&args,|tx,(u,person,f)|Box::pin(async move{
        require(tx,u,true).await?;
        let key=f.text("permission",200,true)?;
        if !known(key){return Err(bad())}
        let effect=match f.get("effect"){
            "ALLOW"=>Some("ALLOW"),"DENY"=>Some("DENY"),"INHERIT"=>None,_=>return Err(bad())
        };
        let protected=sqlx::query_scalar::<_,bool>(r#"SELECT "isSuperAdmin" FROM "User" WHERE "organizationId"=$1 AND id=$2 AND "deletedAt" IS NULL FOR UPDATE"#)
          .bind(&u.org).bind(person).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
        if protected{return Err(Problem::denied("Les dérogations ne s’appliquent pas au compte fondateur."))}
        let before=sqlx::query_scalar::<_,String>(r#"SELECT effect::text FROM "UserPermissionOverride" WHERE "userId"=$1 AND permission=$2"#)
          .bind(person).bind(key).fetch_optional(&mut *tx).await?;
        if let Some(effect)=effect{
            sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"createdById","updatedAt")
              VALUES($1,$2,$3,$4::text::"PermissionOverrideEffect",$5,now())
              ON CONFLICT ("userId",permission) DO UPDATE SET effect=excluded.effect,"createdById"=excluded."createdById","updatedAt"=now()"#)
               .bind(id()).bind(person).bind(key).bind(effect).bind(&u.id).execute(&mut *tx).await?;
        }else{
            sqlx::query(r#"DELETE FROM "UserPermissionOverride" WHERE "userId"=$1 AND permission=$2"#).bind(person).bind(key).execute(&mut *tx).await?;
        }
        notify::audit(tx,&u.org,Some(&u.id),"user.permission_override","user",person,json!({"permission":key,"before":before,"after":effect})).await
    })).await?;
    Ok(Redirect::to(&format!("/admin/utilisateurs/{}/permissions", args.1)))
}
fn permission_group(key: &str) -> &'static str {
    match key.split('.').next().unwrap_or_default() {
        "request" => "Demandes",
        "balance" => "Soldes",
        "calendar" | "daily-message" | "message" => "Calendrier & messagerie",
        "delegation" | "leaveperiod" | "leaverules" | "departureorder" | "leaveentitlement" | "accrual"
        | "retention" | "projection" => "Pilotage avancé",
        _ => "Administration",
    }
}
pub(in crate::web) async fn overrides(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(person): Path<String>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    require(&mut tx, &u, true).await?;
    use sqlx::Row;
    let account=sqlx::query(r#"SELECT id, coalesce("displayName",trim("firstName"||' '||"lastName")) AS name,
        email, role::text, "isSuperAdmin", "avatarColor" AS color, "avatarEmoji" AS value,
        CASE WHEN "avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,
        "avatarZoom","avatarOffsetX","avatarOffsetY",
        NOT EXISTS(SELECT FROM "AclRole" WHERE "organizationId"=$1) AND NOT EXISTS(SELECT FROM "UserAclRole" WHERE "userId"=$2) AS legacy
        FROM "User" WHERE "organizationId"=$1 AND id=$2 AND "deletedAt" IS NULL"#)
        .bind(&u.org).bind(&person).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
    let name: &str = account.try_get("name")?;
    let email: &str = account.try_get("email")?;
    let role: &str = account.try_get("role")?;
    let protected: bool = account.try_get("isSuperAdmin")?;
    let legacy: bool = account.try_get("legacy")?;
    let avatar = crate::web::profile::menu_portrait(&account)?;
    let roles = assigned(&mut tx, &u.org, &person).await?;
    let override_list = sqlx::query_as::<_, (String, String)>(
        r#"SELECT permission,effect::text FROM "UserPermissionOverride" WHERE "userId"=$1"#,
    )
    .bind(&person)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let base = legacy.then_some(role);
    let inherited = resolve(&roles, base, &[], protected);
    let active = resolve(&roles, base, &override_list, protected);
    Ok(pages::layout(
        "Permissions individuelles",
        html! {
            a.back href="/admin/utilisateurs"{(crate::web::icons::icon("ArrowLeft"))" Utilisateurs"}
            h1{"Permissions individuelles"}
            p{"Autorisez ou refusez une fonctionnalité pour ce compte, indépendamment de ses rôles."}
            div.permission-account{(avatar) div{strong{(name)}p{(email)}}}
            div id="permissions"{
                div.filter-row{
                    input hidden type="search" aria-label="Filtrer les fonctionnalités" placeholder="Filtrer les fonctionnalités…";
                    @let n=override_list.len();
                    span.active[n>0]{(n) (if n>1{" surcharges individuelles"}else{" surcharge individuelle"})}
                }
                div.permission-info{(icon("Info"))div{
                    @if protected{"Ce compte fondateur dispose de toutes les permissions."}
                    @else{
                        strong{"Hérité"} " suit les rôles du compte. " strong{"Autoriser"} " accorde la fonctionnalité à ce compte seul ; "
                        strong{"Refuser"} " la lui retire quels que soient ses rôles — comme une entrée de refus Active Directory. Les équipes restent toujours cloisonnées à l’organisation."
                    }
                }}
                p role="status" hidden{"Aucune fonctionnalité ne correspond à la recherche."}
                @for group in PERMISSIONS.chunk_by(|a,b|permission_group(a.0)==permission_group(b.0)){
                    section{
                        h2{(permission_group(group[0].0))}
                        @for (key,label) in group{
                            @let value=override_list.iter().find(|r|r.0==*key).map_or("INHERIT",|r|r.1.as_str());
                            article{
                                div{(label) code{(key)}}
                                span.granted[active.contains(key)].denied[value=="DENY"]{
                                    @if protected{(icon("CircleCheck"))"Accordé au fondateur"}
                                    @else if value=="ALLOW"{(icon("ShieldCheck"))" Autorisé pour ce compte"}
                                    @else if value=="DENY"{(icon("ShieldX"))" Refusé pour ce compte"}
                                    @else if inherited.contains(key){(icon("CircleCheck"))"Accordé par rôle"}
                                    @else{(icon("Minus"))"Non accordé"}
                                }
                                @if !protected{form method="post" aria-label=(label){
                                    input type="hidden" name="permission" value=(key);
                                    @for (k,text) in [("INHERIT","Hérité"),("ALLOW","Autoriser"),("DENY","Refuser")]{
                                        button.secondary type="submit" name="effect" value=(k) aria-pressed=((k==value).to_string()) disabled[k==value]{(text)}
                                    }
                                }}
                            }
                        }
                    }
                }
            }
            p{a href=(PATH){"Rôles"}}
        },
        true,
    ))
}
type RoleMember = (String, String, bool, Vec<String>);

fn assignment(member: &RoleMember, role_id: &str, label: &str, founder: bool) -> Markup {
    let (person, _, protected, ids) = member;
    let has = ids.iter().any(|id| id == role_id);
    html! {
        form method="post" action=(PATH){
            input type="hidden" name="roleId" value=(role_id);
            input type="hidden" name="userId" value=(person);
            (label)" "
            @if !protected || founder {
                @if has{button name="action" value="unassign"{"Retirer"}}@else{button name="action" value="assign"{"Attribuer"}}
            }@else if has{"Attribué"}
        }
    }
}

fn role_card(role: &Value, people: &[RoleMember], founder: bool) -> Markup {
    let id = role["id"].as_str().unwrap_or_default();
    let panel = format!("assign-{id}");
    let color = crate::daily::normalize_hex_color(role["color"].as_str()).ok().flatten();
    let glyph = match role["icon"].as_str() {
        Some("users") => "Users",
        Some("user") => "User",
        Some("scroll") => "ScrollText",
        _ => "Shield",
    };
    let name = role["name"].as_str().unwrap_or_default();
    let grade = role["kind"] == "GRADE";
    let system = role["isSystem"] == true;
    let grants = role["permissions"].as_array().map(Vec::as_slice).unwrap_or_default();
    let assignments = role["assignments"].as_i64().unwrap_or_default();
    let all = grants.iter().any(|key| key == "calendar.view.all");
    html! {
        section.role-card{
            div.role-heading{
                div.role-emblem data-color=[color.as_deref()]{(icon(glyph))}
                div{
                    h3{(name)
                        span{@if grade{"Grade · niveau "(role["level"].as_i64().unwrap_or_default())}@else{"Responsabilité"}}
                        @if system{span.system{"Système"}}
                    }
                    @if let Some(description)=role["description"].as_str(){p{(description)}}
                    p{(grants.len())" permission"@if grants.len()>1{"s"}" · "(assignments)" assignation"@if assignments>1{"s"}}
                }
            }
            button.role-assign type="button" popovertarget=(&panel) title="Assigner aux utilisateurs" aria-label=(format!("Assigner {name}")){(icon("Users"))}
            div.role-members popover id=(&panel) role="dialog" aria-label=(format!("Assigner {name}")){
                button.secondary type="button" popovertarget=(&panel) popovertargetaction="hide" aria-label="Fermer"{(icon("X"))}
                h3{"Assigner "(name)}
                @for member in people{(assignment(member,id,&member.1,founder))}
            }
            details.role-edit{summary aria-label=(format!("Modifier le rôle {name}")) title="Modifier le rôle"{(icon("Pencil"))}
                (role_form(role))}
            div.role-counts{
                @for group in PERMISSIONS.chunk_by(|x,y|permission_group(x.0)==permission_group(y.0)){
                    @let count=group.iter().filter(|(k,_)|grants.iter().any(|v|v==*k)).count();
                    @if count>0{
                        @let domain=permission_group(group[0].0);
                        @let total=group.len();
                        span title={(domain)" · "(count)" sur "(total)" permissions accordées"}{
                            span{(domain)}" (" data value=(count){(count)}"/" data value=(total){(total)}")"
                        }
                    }
                }
            }
            @if system{
                form.role-calendar method="post" action=(PATH){
                    input type="hidden" name="roleId" value=(role["id"].as_str().unwrap_or_default());
                    @if !all{input type="hidden" name="enabled" value="1";}
                    (icon("CalendarRange"))
                    div{strong{"Calendriers de toutes les équipes"}
                        p{@if all{"Les membres de ce profil voient toutes les équipes actives."}
                          @else if grants.iter().any(|key|key=="calendar.view.team"){"Le calendrier reste borné aux équipes liées à chaque membre."}
                          @else{"Ce profil n’a plus accès aux calendriers d’équipe."}}}
                    button.secondary name="action" value="calendar" aria-pressed=(all.to_string()){(if all{"Désactiver"}else{"Activer"})}
                }
            }
        }
    }
}

fn role_form(r: &Value) -> Markup {
    let key = r["id"].as_str();
    let system = r["isSystem"] == true;
    let grants = r["permissions"].as_array().map(Vec::as_slice).unwrap_or_default();
    html! {
        @if system{
            @if r["kind"]=="GRADE"{
                form method="post" action=(PATH){
                    input type="hidden" name="roleId" value=[key];
                    label{"Niveau du grade" input type="number" min="0" max="1000" name="level" required value=(r["level"].as_i64().unwrap_or_default());}
                    button name="action" value="grade"{"Modifier le niveau"}
                }
            }
            ul{@for (k,label) in PERMISSIONS{@if grants.iter().any(|v|v==*k){li{(label)}}}}
        }@else{
            @let grade=key.is_none()||r["kind"]=="GRADE";
            form.role-fields method="post" action=(PATH){
                @if let Some(id)=key{input type="hidden" name="roleId" value=(id);}
                @else{h3{"Nouveau grade ou responsabilité"}}
                div.role-info{
                    label{"Nom" input type="text" name="name" maxlength="80" required placeholder="Ex : Chef d’activité" value=(r["name"].as_str().unwrap_or_default());}
                    label.role-description{"Description"
                        @let text=r["description"].as_str().unwrap_or_default();
                        @if text.contains(['\n','\r']){textarea name="description" maxlength="400"{(text)}}
                        @else{input type="text" name="description" maxlength="400" value=(text) placeholder="Optionnelle";}
                    }
                    label{"Type" select name="kind"{option value="GRADE" selected[grade]{"Grade hiérarchique"}option value="APP" selected[!grade]{"Responsabilité application"}}}
                    label.role-level{"Niveau" input type="number" min="0" max="1000" name="level" value=(if grade{r["level"].as_i64().unwrap_or(10)}else{0});}
                    label.role-color{"Couleur" input name="color" type="color" value=(r["color"].as_str().unwrap_or("#5b5bd6"));}
                    p.meta.grade-help{"Seules les permissions du ou des grades au niveau maximal seront actives."}
                    p.meta.app-help{"Une responsabilité application a toujours le niveau 0 et se cumule au grade actif."}
                }
                details.role-icon{summary{"Icône"}label{"Nom de l’icône" input name="icon" maxlength="40" value=(r["icon"].as_str().unwrap_or("shield"));}}
                p.meta{"Permissions"}
                @for group in PERMISSIONS.chunk_by(|x,y|permission_group(x.0)==permission_group(y.0)){
                    fieldset{
                        legend{(permission_group(group[0].0))}
                        div.role-options{
                            @for (k,label) in group{
                                label{input type="checkbox" name="permissions" value=(k) checked[grants.iter().any(|v|v==*k)];span{(label)}}
                            }
                        }
                    }
                }
                div.role-save{
                    button.secondary type="reset" hidden{(icon("X"))"Annuler"}
                    button name="action" value=(if key.is_some(){"update"}else{"create"}){(icon("Save"))"Enregistrer"}
                }
                @if key.is_some(){details{summary{"Supprimer ce rôle"}button name="action" value="delete" formnovalidate{"Confirmer la suppression"}}}
            }
        }
    }
}
pub(in crate::web) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let founder = require(&mut tx, &u, false).await?;
    let personal = effective(&mut tx, &u).await?.contains("user.manage");
    let roles = sqlx::query_scalar::<_, Value>(
        r#"SELECT to_jsonb(r) || jsonb_build_object('assignments',(
          SELECT count(*) FROM "UserAclRole" a JOIN "User" u ON u.id=a."userId"
          WHERE a."roleId"=r.id AND u."organizationId"=$1))
          FROM "AclRole" r WHERE r."organizationId"=$1 ORDER BY kind,level DESC,"sortOrder",name"#,
    )
    .bind(&u.org)
    .fetch_all(&mut *tx)
    .await?;
    let people=sqlx::query_as::<_,RoleMember>(r#"SELECT u.id,coalesce(u."displayName",trim(u."firstName"||' '||u."lastName")),u."isSuperAdmin",
        ARRAY(SELECT a."roleId" FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" WHERE a."userId"=u.id AND r."organizationId"=$1)
        FROM "User" u WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL ORDER BY u."firstName",u."lastName",u.id"#)
        .bind(&u.org).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(pages::layout(
        "Grades & responsabilités",
        html! {
            h1{"Grades & responsabilités"}
            p{"Le grade le plus élevé définit les droits hiérarchiques ; les responsabilités application se cumulent."}
            a.return-link href="/admin"{(crate::web::icons::icon("ArrowLeft"))"Administration"}
            section.role-guide{
                div{h2{(icon("GraduationCap"))"Grades hiérarchiques"}
                    p{"Une personne peut recevoir plusieurs grades, mais seul le niveau le plus élevé s’applique. Les grades ex æquo se cumulent."}}
                div{h2{(icon("BriefcaseBusiness"))"Responsabilités application"}
                    p{"Elles ajoutent des capacités précises et se cumulent toujours au grade effectif, sans modifier la position hiérarchique."}}
            }
            div.role-intro{div{h2.role-config{"Configuration des accès"}
            p{"Créez un grade ou une responsabilité, puis assignez-le aux personnes concernées."}}
            details.role-new{summary{(icon("Plus"))"Nouveau"}(role_form(&Value::Null))}}
            @for (kind,title) in [("GRADE","Grades"),("APP","Responsabilités application")]{
                h2.role-category{(icon(if kind=="GRADE"{"GraduationCap"}else{"BriefcaseBusiness"}))(title)span{(roles.iter().filter(|r| r["kind"]==kind).count())}}
                @for r in roles.iter().filter(|r| r["kind"]==kind){(role_card(r,&people,founder))}
            }
            h2{"Attributions"}
            @for member in &people{
                @let (person,name,_,ids)=member;
                details{summary{(name)" · "(ids.len())" rôle(s)"}
                    @if personal{a href=(format!("/admin/utilisateurs/{person}/permissions")){"Permissions individuelles"}}
                    @for r in &roles{
                        @let key=r["id"].as_str().unwrap_or_default();
                        (assignment(member,key,r["name"].as_str().unwrap_or_default(),founder))
                    }
                }
            }
        },
        true,
    ))
}

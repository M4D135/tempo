use super::*;
type Options = Vec<(String, String)>;
#[derive(Default, serde::Deserialize)]
#[serde(default)]
pub(in crate::web) struct List {
    q: String,
    personne: String,
}
fn value<'a>(r: &'a Value, k: &str) -> &'a str {
    r[k].as_str().unwrap_or_default()
}
fn select(r: &Value, k: &str, label: &str, opts: &Options) -> Markup {
    html! {label{(label)select name=(k){option value=""{"Aucun"}@for (id,name) in opts{
        @if k!="managerId"||id!=value(r,"id"){option value=(id) selected[id==value(r,k)]{(name)}}
    }}}}
}
struct Catalog {
    team: Options,
    manager: Options,
    site: Options,
    schedule: Options,
}
impl Catalog {
    async fn load(tx: &mut PgConnection, org: &str) -> Result<Self> {
        let team =
            sqlx::query_as(r#"SELECT id,name FROM "Team" WHERE "organizationId"=$1 AND active ORDER BY name,id"#)
                .bind(org)
                .fetch_all(&mut *tx)
                .await?;
        let site =
            sqlx::query_as(r#"SELECT id,name FROM "Site" WHERE "organizationId"=$1 AND active ORDER BY name,id"#)
                .bind(org)
                .fetch_all(&mut *tx)
                .await?;
        let schedule = sqlx::query_as(
            r#"SELECT id,name FROM "WorkSchedule" WHERE "organizationId"=$1 AND active ORDER BY name,id"#,
        )
        .bind(org)
        .fetch_all(&mut *tx)
        .await?;
        let manager=sqlx::query_as(r#"WITH roles AS (SELECT a."userId",r.kind,r.level,r.permissions,max(r.level) FILTER(WHERE r.kind='GRADE') OVER (PARTITION BY a."userId") AS grade
         FROM "AclRole" r JOIN "UserAclRole" a ON a."roleId"=r.id WHERE r."organizationId"=$1)
         SELECT u.id,coalesce(u."displayName",u."firstName"||' '||u."lastName") FROM "User" u WHERE u."organizationId"=$1 AND u."deletedAt" IS NULL AND u.status='ACTIVE' AND
         ((u.role='MANAGER' AND NOT EXISTS(SELECT FROM "AclRole" WHERE "organizationId"=$1)) OR EXISTS(SELECT FROM roles r WHERE r."userId"=u.id
          AND (r.kind='APP' OR (r.kind='GRADE' AND r.level=r.grade)) AND r.permissions @> '["request.approve.team"]'::jsonb)) ORDER BY 2,1"#)
          .bind(org).fetch_all(tx).await?;
        Ok(Self { team, site, schedule, manager })
    }
    fn form(&self, r: &Value, client: bool) -> Markup {
        let id = value(r, "id");
        let create = id.is_empty();
        html! {form method="post" action=(PATH) {
            input type="hidden" name="userId" value=(id);
            label{"Prénom" input name="firstName" required maxlength="80" value=(value(r,"firstName"));}
            label{"Nom" input name="lastName" maxlength="80" value=(value(r,"lastName"));}
            label{"Adresse e-mail" input type="email" name="email" required maxlength="320" readonly[client&&r["shared"]==true] value=(value(r,"email"));}
            label{"Date de naissance" input type="date" name="birthDate" value=(value(r,"birthDate"));}
            label{input type="checkbox" name="birthdayVisible" checked[r["birthdayVisible"]==true];"Afficher le jour et le mois de l’anniversaire"}
            fieldset{legend{"Profils système"}
            @for (key,label) in [("ADMIN","Administration"),("MANAGER","Manager"),("AUDITOR","Auditeur"),("EMPLOYEE","Employé")]{
                @let selected=if create{key=="EMPLOYEE"}else if r["legacy"]==true{value(r,"role")==key}else{r["ranks"].as_array().is_some_and(|v|v.contains(&json!(onboarding::sort_order(key))))};
                label{input type="checkbox" name="systemRoles" value=(key) checked[selected];(label)}
            }}
            (select(r,"primaryTeamId","Équipe principale",&self.team))
            (select(r,"managerId","Responsable hiérarchique",&self.manager))
            (select(r,"workScheduleId","Rythme de travail",&self.schedule))
            (select(r,"siteId","Site",&self.site))
            label{input type="checkbox" name="autoApprove" checked[r["autoApprove"]==true];"Approbation automatique des demandes"}
            label{input type="checkbox" name="temporaryContract" checked[r["temporaryContract"]==true];"Contrat temporaire"}
            input type="hidden" name="temporaryContract" value="false";
            button name="action" value=(if create{"create"}else{"update"}){(if create{"Créer le compte"}else{"Enregistrer"})}
        }}
    }
}
fn tools(r: &Value, mine: bool, client: bool) -> Markup {
    let id = value(r, "id");
    let active = r["status"] == "ACTIVE";
    let local = client && r["shared"] == true;
    html! {
        @if r["isSuperAdmin"]!=true{p{a href=(format!("{PATH}/{id}/permissions")){"Permissions individuelles"}}}
        @if !local{
            details{summary{"Changer le mot de passe"}
                form method="post" action=(PATH){input type="hidden" name="userId" value=(id);
                label{"Nouveau mot de passe" input type="password" name="password" required minlength="10" maxlength="128" autocomplete="new-password";}
                p{"Toutes les sessions de ce compte seront déconnectées."}
                button name="action" value="password"{"Définir le mot de passe"}}
            }
        }@else{p{"Les identifiants sont gérés sur l’environnement principal. La désactivation reste locale."}}
        @if !mine&&r["isSuperAdmin"]!=true{
            @if r["processed"]!=true{
               details{summary{"Organiser le départ"}form method="post" action=(PATH){
                input type="hidden" name="userId" value=(id);
                label{"Date d’effet" input type="date" name="effectiveDate";}
                p{"Une date vide correspond à aujourd’hui."}
                button name="action" value="preview"{"Examiner les conséquences"}
               }}
            }
            @if !active{
                details{summary{"Supprimer définitivement"}
                p{"Les accès et les données personnelles seront effacés. L’historique métier restera anonymisé."}
                form method="post" action=(PATH){
                    input type="hidden" name="userId" value=(id);
                    label{"Recopiez « "(value(r,"name"))" »" input name="confirmation" required autocomplete="off";}
                    button name="action" value="delete"{"Supprimer définitivement"}
                }}
            }
        }
        @if !mine{
            form method="post" action=(PATH){
                input type="hidden" name="userId" value=(id);
                button name="action" value=(if active{"deactivate"}else{"reactivate"}){(if active{"Désactiver l’accès"}else{"Réactiver l’accès"})}
            }
        }
    }
}
fn role_dot(role: &Value) -> Markup {
    let color = value(role, "color");
    let fill = if color.len() == 7 && color.starts_with('#') && color[1..].bytes().all(|c| c.is_ascii_hexdigit()) {
        color
    } else {
        "currentColor"
    };
    html! {svg.role-dot width="6" height="6" aria-hidden="true"{circle cx="3" cy="3" r="3" fill=(fill){}}}
}

fn account_summary(row: &sqlx::postgres::PgRow, account: &Value, can_edit: bool) -> Result<Markup> {
    let name = value(account, "name");
    let email = value(account, "email");
    let roles = account["roles"].as_array().map_or(&[][..], Vec::as_slice);
    let grade = roles.iter().find(|r| r["kind"] == "GRADE");
    let title = html! {
        (profile::portrait(row, false)?)
        span.account-name{
            strong{(name)}
            span{
                (email)
                @for field in ["site","team"]{
                    @if let Some(label)=account[field].as_str(){" · "(label)}
                }
            }
        }
        span.account-tags{
            @if !can_edit{span{"Compte protégé"}}
            @if let Some(role) = grade{span.grade{(role_dot(role))(value(role,"name"))" · N"(role["level"])}}
            @else if account["legacy"]==true{
                @match value(account,"role"){
                    "EMPLOYEE"=>span.grade{"Employé · N10"},
                    "MANAGER"=>span.grade{"Manager · N50"},
                    _=>{}
                }
            }
            @for role in roles.iter().filter(|r| r["kind"] == "APP"){span{(role_dot(role))(value(role,"name"))}}
            @if account["temporaryContract"]==true{span.neutral{"Contrat temporaire"}}
            @if account["status"]!="ACTIVE"{span.inactive{"Désactivé"}}
            @else if account["mustChangePassword"]==true{span.neutral{"Mot de passe provisoire"}}
            @if account["isSuperAdmin"]==true{span{"Plateforme"}}
        }
    };
    Ok(html! {
        li{
            @if can_edit{
                a href=(format!("{PATH}?personne={}",value(account,"id"))) title=(format!("Gérer le compte de {name}")){(title)}
            }@else{div{(title)}}
        }
    })
}

pub(in crate::web) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<List>,
) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    let founder = require(&mut tx, &u, true).await?;
    let client = app.config.authority == Authority::Client;
    let users=sqlx::query(r#"SELECT to_jsonb(p) AS account,p.id,p.name,p."avatarColor" AS color,p."avatarEmoji" AS value,
        CASE WHEN p.image THEN 'IMAGE' ELSE 'EMOJI' END AS kind,p."avatarZoom",p."avatarOffsetX",p."avatarOffsetY"
        FROM (SELECT u."avatarColor",u."avatarEmoji",u."avatarImage" IS NOT NULL AS image,u."avatarZoom",u."avatarOffsetX",u."avatarOffsetY",
        u.id,u."firstName",u."lastName",u.email,u.status,u."isSuperAdmin",u."mustChangePassword",u.role,
       coalesce(u."displayName",u."firstName"||' '||u."lastName") AS name,u."birthDate",u."birthdayVisible",u."autoApprove",u."temporaryContract",
       u."primaryTeamId",u."managerId",u."workScheduleId",u."siteId",t.name AS team,site.name AS site,u."identitySubjectId" IS NOT NULL AS shared,
       u."offboardingProcessedAt" IS NOT NULL AS processed, NOT EXISTS(SELECT FROM "AclRole" WHERE "organizationId"=$1) AS legacy,
       (SELECT jsonb_agg(jsonb_build_object('name',r.name,'kind',r.kind,'level',r.level,'color',r.color)
         ORDER BY r.level DESC,r.name,r.id) FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId"
         WHERE a."userId"=u.id AND r."organizationId"=$1) AS roles,
       ARRAY(SELECT r."sortOrder" FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" WHERE a."userId"=u.id AND r."organizationId"=$1 AND r."isSystem") AS ranks
       FROM "User" u LEFT JOIN "Site" site ON site.id=u."siteId" AND site."organizationId"=$1 LEFT JOIN "Team" t ON t.id=u."primaryTeamId" AND t."organizationId"=$1 WHERE u."organizationId"=$1 AND u."deletedAt" IS NULL
       AND ($2='' OR u.id=$2) AND strpos(lower(concat_ws(' ',u."firstName",u."lastName",u.email,t.name)),lower($3))>0 ORDER BY u.status,u."firstName",u."lastName",u.id) p"#)
       .bind(&u.org).bind(&q.personne).bind(q.q.trim()).fetch_all(&mut *tx).await?;
    let catalog = Catalog::load(&mut tx, &u.org).await?;
    tx.commit().await?;
    let list = q.personne.is_empty();
    if !list && users.is_empty() {
        return Err(missing());
    }
    Ok(pages::layout(
        "Utilisateurs",
        html! {
            (crate::web::pages::back_to_admin())
            h1{"Utilisateurs"}
            @if list{
                p{"Les accès globaux et les responsabilités d’équipe sont indépendants et peuvent se cumuler."}
                div.accounts-search{
                    form method="get" action=(PATH) role="search"{
                        input type="search" name="q" value=(&q.q) aria-label="Nom, adresse ou équipe" placeholder="Rechercher un nom ou un email…";
                    }
                    @if !client{details{
                        summary{(icons::icon("Plus"))"Nouvel utilisateur"}
                        (catalog.form(&Value::Null,false))
                    }}
                }
                @if users.is_empty(){p{"Aucun utilisateur ne correspond à la recherche."}}
                @else{ul.account-directory{
                    @for row in &users{
                        @let r=row.try_get::<Value,_>("account")?;
                        (account_summary(row,&r,founder||r["isSuperAdmin"]!=true)?)
                    }
                }}
            }@else{
                p{a href=(PATH){"Tous les comptes"}}
                @let r=users[0].try_get::<Value,_>("account")?;
                article{
                    h2{(value(&r,"name"))}p{(value(&r,"email"))" · "(if r["status"]=="ACTIVE"{"Actif"}else{"Désactivé"})" "(value(&r,"team"))}
                    @if founder||r["isSuperAdmin"]!=true{
                        (catalog.form(&r,client))(tools(&r,value(&r,"id")==u.id,client))
                    }@else{p{"Compte protégé"}}
                }
            }
        },
        true,
    ))
}

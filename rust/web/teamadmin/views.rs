use super::*;
use axum::extract::Query;
use maud::{Markup, html};
#[derive(Deserialize, Default)]
#[serde(default)]
pub(in crate::web) struct Options {
    modifier: String,
    q: String,
    statut: String,
}
pub(super) fn coverage(team: Option<&Team>) -> Markup {
    let percent = team.is_some_and(|t| t.coverage_threshold_type == "PERCENT");
    html! {
            fieldset.team-thresholds{
                legend{"Couverture minimale"}
                label{"Type de seuil" select name="coverageThresholdType"{
                    option value="ABSOLUTE" selected[!percent]{"Nombre de personnes"}
                    option value="PERCENT" selected[percent]{"Pourcentage de l’effectif planifié"}
                }}
                label{"Minimum de personnes disponibles" input type="number" min="0" max="500" name="minimumAvailable" required value=(team.map_or(0,|t|t.minimum_available));}
                label{"Pourcentage minimum disponible" input type="number" min="0" max="100" name="minimumAvailablePercent" required value=(team.map_or(0,|t|t.minimum_available_percent));}
                label{"Contrôle" select name="coverageMode"{@for (code,title) in [("OFF","Désactivé"),("WARN","Avertissement"),("BLOCK","Blocage")]{
                    option value=(code) selected[team.map_or("WARN",|t|t.coverage_mode.as_str())==code]{(title)}
                }}}
            }
    }
}
pub(super) fn badge(team: &Team) -> Markup {
    html! {@if team.avatar_kind=="IMAGE"{img src=(format!("/team-avatars/{}",team.id)) alt="" width="42" height="42";}
    @else if let Some(emoji)=&team.avatar_value{span aria-hidden="true"{(emoji)" "}}}
}
fn form(team: Option<&Team>, people: &[(String, String, bool)]) -> Markup {
    let editor = |role: &str| team.and_then(|t| t.editors.iter().find(|e| e.role == role).map(|e| e.user_id.as_str()));
    let person = |field: &str, title: &str, current: Option<&str>| {
        let allowed = |eligible: bool| field != "managerId" || eligible;
        let unavailable = current.filter(|id| !people.iter().any(|(p, _, ok)| p == *id && allowed(*ok)));
        html! {
            label{(title) select name=(field){
                option value=""{"Aucun"}
                @if let Some(id)=unavailable{
                    option value=(id) selected{"Affectation à revoir"}
                }
                @for (id,name,eligible) in people{
                    @if allowed(*eligible){option value=(id) selected[current==Some(id)]{(name)}}
                }
            }
                @if unavailable.is_some(){
                    small role="alert"{"Le compte affecté ne remplit plus les conditions. Choisissez un remplaçant ou « Aucun » pour retirer cette affectation."}
                }
            }
        }
    };

    html! {
        form method="post" action=(BASE){
            @if let Some(t)=team{input type="hidden" name="teamId" value=(&t.id);}
            label{"Nom" input name="name" maxlength="80" required value=(team.map_or("",|t|&t.name));}
            label{"Description" textarea name="description" placeholder="Optionnel" maxlength="400"{(team.and_then(|t|t.description.as_deref()).unwrap_or_default())}}
            div{
                (person("managerId","Responsable d’équipe",team.and_then(|t|t.manager_id.as_deref())))
                p{"Ce rattachement opérationnel est indépendant de l’accès Administration."
                    @if navigation::current(|p|p.home.permissions.contains("user.manage")&&p.home.permissions.contains("role.manage")).unwrap_or(false){
                        " " a href="/admin/utilisateurs"{"Attribuer le grade Manager"} " sur le compte si nécessaire."
                    }
                }
            }
            fieldset.continuity{
                legend{"Responsables de continuité"}
                p{"Le référent et son suppléant peuvent régler les seuils de cette activité. Leur accès effectif dépend aussi de leur grade et de leur niveau d’accès."}
                (person("continuityOwnerId","Référent",editor("OWNER")))
                (person("continuityDeputyId","Suppléant",editor("DEPUTY")))
            }
            @let color=team.map_or("#3b82f6",|t|&t.color);
            div.team-color{
                label for="team-color"{"Couleur"}
                div{input id="team-color" name="color" type="color" value=(color);
                    output for="team-color"{(color.to_ascii_uppercase())}}
            }
            (coverage(team))
            label{input name="active" type="checkbox" checked[team.is_none_or(|t|t.active)];" Équipe active"}
            button{@if team.is_some(){"Enregistrer les modifications"}@else{"Créer l’équipe"}}
        }
    }
}
pub(in crate::web) async fn index(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Options>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    require(&mut tx, &u).await?;
    let teams = load(&mut tx, &u, None).await?;
    let people = candidates(&mut tx, &u.org).await?;
    tx.commit().await?;
    let edit = if q.modifier.is_empty() {
        None
    } else {
        Some(teams.iter().find(|t| t.id == q.modifier).ok_or_else(planstore::missing)?)
    };
    Ok(pages::layout(
        "Équipes",
        html! {
            (crate::web::pages::back_to_admin())h1{"Équipes"}
            p{"Composition, responsables, continuité et seuils de chaque activité."}
            nav.editor-pick aria-label="Équipe à modifier"{
                a href=(BASE) aria-current=[edit.is_none().then_some("page")]{"Nouvelle équipe"}
                @for t in &teams{
                    a href=(format!("{BASE}?modifier={}",t.id)) aria-current=[edit.is_some_and(|e|e.id==t.id).then_some("page")]{(&t.name)}
                }
            }
            section.editor-card{
                h3{@if let Some(t)=edit{"Modifier "(&t.name)}@else{"Nouvelle équipe"}}
                (form(edit,&people))
                @if edit.is_some(){p{a href=(BASE){"Annuler"}}}
            }
            @for t in &teams{
                @let path=format!("{BASE}/{}",t.id);
                section{
                    h2{(badge(t))(&t.name) @if !t.active{" · inactive"}}
                    @if let Some(description)=&t.description{p{(description)}}
                    p{(t.count)" membres actifs aujourd’hui · "(t.manager.as_deref().unwrap_or("Sans responsable"))}
                    @for e in &t.editors{
                        p{@if e.role=="OWNER"{"Référent"}@else{"Suppléant"}" · "(people.iter().find(|p|p.0==e.user_id).map_or("Compte inactif",|p|p.1.as_str()))}
                    }
                    nav{
                        a href=(format!("{BASE}?modifier={}",t.id)){"Modifier"}
                        a href=(&path){"Gérer les membres"}
                        a href=(format!("{path}/avatar")){"Avatar"}
                        @if t.active{a href=(format!("{path}/configuration")){"Configurer"}a href=(format!("{path}/organisation")){"Horaires"}
            a href=(format!("{path}/rotations")){"Groupes de rotation"}}
                    }
                }
            }
        },
        true,
    ))
}
pub(in crate::web) async fn members(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    Query(q): Query<Options>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    require(&mut tx, &u).await?;
    let t = load(&mut tx, &u, Some(&id)).await?.pop().ok_or_else(planstore::missing)?;
    let search = q.q.trim().chars().take(120).collect::<String>();
    let day = chrono::Utc::now().with_timezone(&u.zone).date_naive();
    let rows=sqlx::query(r#"SELECT p.id,p.email,p.status::text AS status,coalesce(p."displayName",concat_ws(' ',p."firstName",p."lastName")) AS name,
       p."avatarColor" as color,p."avatarEmoji" as value,p."avatarZoom",p."avatarOffsetX",p."avatarOffsetY",
       CASE WHEN p."avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,
       g.name AS current_team,CASE WHEN g.id=$2 THEN 'PRIMARY' WHEN m.id IS NOT NULL THEN 'SECONDARY' ELSE 'NONE' END AS membership,
       m."startDate"::date AS a,m."endDate"::date AS b FROM "User" p LEFT JOIN "Team" g ON g.id=p."primaryTeamId" AND g."organizationId"=p."organizationId"
       LEFT JOIN "TeamMembership" m ON m."teamId"=$2 AND m."userId"=p.id WHERE p."organizationId"=$1
        AND ($3='' OR position(lower($3) IN lower(concat_ws(' ',p."firstName",p."lastName",p."displayName",p.email,g.name)))>0)
       ORDER BY (g.id=$2) DESC NULLS LAST,(m.id IS NOT NULL) DESC,p.status,p."firstName",p."lastName",p.id"#).bind(&u.org).bind(&id).bind(&search).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let path = format!("{BASE}/{id}");
    let members = q.statut.is_empty() || q.statut == "MEMBERS";
    let mut matching = Vec::new();
    for row in &rows {
        let kind = row.try_get::<&str, _>("membership")?;
        let a = row.optional_civil::<NaiveDate>("a")?;
        let b = row.optional_civil::<NaiveDate>("b")?;
        let active = row.try_get::<&str, _>("status")? == "ACTIVE";
        let current = active
            && (kind == "PRIMARY" || kind == "SECONDARY" && a.is_none_or(|d| d <= day) && b.is_none_or(|d| d >= day));
        if (members && kind != "NONE") || q.statut == "ALL" || q.statut == kind || q.statut == "ACTIVE" && current {
            matching.push((row, kind, a, b, active));
        }
    }
    let found = !matching.is_empty();
    Ok(pages::layout(
        "Membres de l’équipe",
        html! {
            a.back href=(BASE){(icons::icon("ArrowLeft"))"Équipes"}h1{"Membres · "(&t.name)}
            p{"Gérez l’équipe principale et les participations secondaires sans compter deux fois une même personne."}
            section.member-total{
                div.member-face{
                    @if let Ok(Some(color))=crate::daily::normalize_hex_color(Some(&t.color)){
                        svg.badge-tint width="48" height="48" aria-hidden="true"{circle cx="24" cy="24" r="24" fill=(color) fill-opacity="0.3"{}}
                    }
                    (badge(&t))
                }
                div{h2{(t.count)" membres aujourd’hui"}p{"Effectif unique : principaux + secondaires actifs."}}
                a href=(format!("{path}/avatar")){(icons::icon("Palette"))"Avatar de l’équipe"}
            }
            section.member-filter{form id="member-search" method="get" action=(&path){
                (icons::icon("Search"))
                input type="search" aria-label="Rechercher une personne par nom, adresse ou équipe" placeholder="Rechercher une personne…" name="q" value=(&search);
                button hidden name="statut" value=(&q.statut){"Rechercher"}
                div.member-scope{
                    button name="statut" value="MEMBERS" aria-pressed=(members){"Membres"}
                    button name="statut" value="ALL" aria-pressed=(q.statut=="ALL"){"Toute l’organisation"}
                }
            }
            p{"Une personne peut participer à plusieurs équipes. Son équipe principale reste distincte ; les rattachements secondaires peuvent être bornés dans le temps."}}
            section.member-list id="member-list"{
                @for (row,kind,a,b,active) in matching{
                    div.member-row{details{
                        summary{(profile::menu_portrait(row)?)
                            span{(row.try_get::<&str,_>("name")?)small{(row.try_get::<&str,_>("email")?)}}
                            @if kind=="PRIMARY"{
                                small.current-team{(icons::icon("UserRoundCheck"))"repère principal"}
                            }@else if kind=="SECONDARY"{
                                small.current-team{
                                    (icons::icon("CalendarRange"))
                                    @if let Some(start)=a{(start)}@else{"sans début"}
                                    " → "
                                    @if let Some(end)=b{(end)}@else{"sans fin"}
                                }
                            }
                            span.member-kind.neutral[kind!="PRIMARY"]{(match kind{"PRIMARY"=>"Principale","SECONDARY"=>"Secondaire",_=>"Hors équipe"}) @if !active{" · compte inactif"}}}
                        p{(row.try_get::<Option<&str>,_>("current_team")?.unwrap_or("Sans équipe principale"))}
                        form method="post" action=(&path){
                            input type="hidden" name="userId" value=(row.try_get::<&str,_>("id")?);
                            label{"Rattachement" select name="kind"{@for (v,label) in [("NONE","Aucun"),("PRIMARY","Principal"),("SECONDARY","Secondaire")]{option value=(v) selected[kind==v]{(label)}}}}
                            label{"Début du rattachement secondaire" input type="date" name="startDate" value=(a.map(|d|d.to_string()).unwrap_or_default());}
                            label{"Fin incluse" input type="date" name="endDate" value=(b.map(|d|d.to_string()).unwrap_or_default());}
                            button{"Enregistrer"}
                        }
                    }}
                }
                p role="status" hidden[found]{"Aucune personne dans cette sélection."}
            }
            details.member-more{
                summary{"Filtrer par rattachement"}
                form method="get" action=(&path){
                    input type="hidden" name="q" value=(&search);
                    label{"Rattachement" select name="statut"{
                        @for (value,label) in [("ALL","Tous"),("ACTIVE","Dans l’équipe aujourd’hui"),("PRIMARY","Principal"),("SECONDARY","Secondaire"),("NONE","Hors de l’équipe")]{
                            option value=(value) selected[value==q.statut]{(label)}
                        }
                    }}
                    button{"Filtrer"}
                }
            }
        },
        true,
    ))
}
pub(in crate::web) async fn avatar(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    let scope = pictures::Scope::load(&mut tx, &u).await?;
    let row = scope.teams(&mut tx, &u, Some(&id)).await?.pop().ok_or_else(planstore::missing)?;
    tx.commit().await?;
    Ok(pages::layout(
        "Avatar de l’équipe",
        html! {
            div.team-avatar{
                @if scope.all{a.back href=(format!("{BASE}/{id}")){(icons::icon("ArrowLeft"))"Équipe "(row.try_get::<&str,_>("name")?)}}@else{a.back href="/profil"{(icons::icon("ArrowLeft"))"Mon profil"}}
                h1{"Avatar · "(row.try_get::<&str,_>("name")?)}
                p{"Un repère commun, visible dans les vues d’équipe. Emoji, image et cadrage restent modifiables."}
                section{(profile::avatar(&row,true,true)?)}
                p.avatar-privacy{"Les images sont privées à l’organisation et servies sans cache persistant. Le fichier original est conservé pour préserver les GIF et WebP animés."}
                @if scope.all{a href=(BASE){"Équipes"}}
            }
        },
        true,
    ))
}

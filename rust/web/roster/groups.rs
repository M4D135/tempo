//! Un groupe simplifie la saisie des affectations individuelles. La composition
//! et la règle utilisées restent consultables après un changement du groupe.
use super::*;
use crate::{
    membership::TeamMembershipPeriod,
    rotation::{
        ApplyTeamRotationGroupInput, RotationMembershipInput, SaveTeamRotationGroupInput,
        normalize_rotation_application, normalize_rotation_group, rotation_application_offset,
        rotation_membership_covers,
    },
};
use maud::{Markup, html};
use sqlx::Row;
use std::collections::{BTreeMap, BTreeSet};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
const KEY: &str = "rotation_groups";
fn stale() -> Problem {
    conflict("stale_rotation_group", "Le groupe a changé ou a déjà été appliqué. Rechargez sa composition.")
}
fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "not_found", "Groupe de rotation introuvable.")
}
fn limit() -> Problem {
    invalid("Limite atteinte. Une équipe accepte 100 groupes de 500 personnes au maximum et 1 000 révisions.")
}
fn path(team: &str) -> String {
    format!("/admin/equipes/{team}/rotations")
}
struct Group {
    id: String,
    name: String,
    active: bool,
    version: i32,
    users: Vec<String>,
}
async fn groups(tx: &mut PgConnection, org: &str, team: &str, group: Option<&str>) -> Result<Vec<Group>> {
    let rows=sqlx::query(r#"SELECT g.id,g.name,g.active,g.version,
       ARRAY(SELECT m."userId" FROM "TeamRotationGroupMember" m JOIN "User" u ON u.id=m."userId" AND u."organizationId"=g."organizationId" WHERE m."groupId"=g.id ORDER BY m."userId") AS users
       FROM "TeamRotationGroup" g WHERE g."organizationId"=$1 AND g."teamId"=$2 AND ($3::text IS NULL OR g.id=$3)
       ORDER BY g.active DESC,g.name,g.id LIMIT 101"#).bind(org).bind(team).bind(group).fetch_all(tx).await?;
    if rows.len() > 100 {
        return Err(limit());
    }
    rows.into_iter()
        .map(|r| {
            Ok(Group {
                id: r.try_get("id")?,
                name: r.try_get("name")?,
                version: r.try_get("version")?,
                active: r.try_get("active")?,
                users: r.try_get("users")?,
            })
        })
        .collect()
}
async fn edit(tx: &mut PgConnection, u: &User, team: &str, f: &Fields) -> Result<()> {
    let id = f.text("id", 128, false)?;
    let v = normalize_rotation_group(SaveTeamRotationGroupInput {
        id: (!id.is_empty()).then(|| id.to_owned()),
        expected_version: if id.is_empty() { None } else { Some(f.number("expectedVersion", 1, i32::MAX - 1)?) },
        name: f.get("name").to_owned(),
        user_ids: f.all("userIds").into_iter().map(str::to_owned).collect(),
        active: Some(f.enabled("active")),
    })
    .map_err(domain)?;
    let ids = v.user_ids.iter().map(String::as_str).collect::<Vec<_>>();
    db::lock(tx, u, team, &ids, Some(KEY)).await?;
    let old = if let Some(id) = v.id.as_deref() {
        let g = groups(tx, &u.org, team, Some(id)).await?.pop().ok_or_else(missing)?;
        if Some(g.version) != v.expected_version {
            return Err(stale());
        }
        Some(g)
    } else {
        let n: i64 =
            sqlx::query_scalar(r#"SELECT count(*) FROM "TeamRotationGroup" WHERE "organizationId"=$1 AND "teamId"=$2"#)
                .bind(&u.org)
                .bind(team)
                .fetch_one(&mut *tx)
                .await?;
        if n >= 100 {
            return Err(limit());
        }
        None
    };
    let duplicate:bool=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "TeamRotationGroup" WHERE "organizationId"=$1 AND "teamId"=$2 AND "normalizedName"=$3 AND id IS DISTINCT FROM $4::text)"#)
       .bind(&u.org).bind(team).bind(&v.normalized_name).bind(&v.id).fetch_one(&mut *tx).await?;
    if duplicate {
        return Err(conflict("rotation_group_name_used", "Ce nom est déjà utilisé par un groupe actif ou archivé."));
    }
    let former = old.as_ref().map_or(&[][..], |g| g.users.as_slice());
    let n:i64=sqlx::query_scalar(r#"SELECT count(*) FROM "User" p WHERE p."organizationId"=$1 AND p.id=ANY($2) AND (NOT $3 OR (p.status='ACTIVE' AND p."deletedAt" IS NULL))
       AND (p."primaryTeamId"=$4 OR EXISTS(SELECT FROM "TeamMembership" m WHERE m."userId"=p.id AND m."teamId"=$4) OR (NOT $3 AND p.id=ANY($5)))"#)
       .bind(&u.org).bind(&ids).bind(v.active).bind(team).bind(former).fetch_one(&mut *tx).await?;
    if n != ids.len() as i64 {
        return Err(Problem::denied("Vérifiez l’appartenance à l’équipe et l’activité de chaque compte."));
    }
    let (id, version, action) = if let Some(g) = old {
        let n=sqlx::query(r#"UPDATE "TeamRotationGroup" SET name=$4,"normalizedName"=$5,active=$6,version=version+1,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND "teamId"=$3 AND version=$7"#)
           .bind(&g.id).bind(&u.org).bind(team).bind(&v.name).bind(&v.normalized_name).bind(v.active).bind(g.version).execute(&mut *tx).await?.rows_affected();
        if n != 1 {
            return Err(stale());
        }
        sqlx::query(r#"DELETE FROM "TeamRotationGroupMember" m USING "TeamRotationGroup" g WHERE m."groupId"=g.id AND g.id=$1 AND g."organizationId"=$2 AND g."teamId"=$3"#)
           .bind(&g.id).bind(&u.org).bind(team).execute(&mut *tx).await?;
        (g.id, g.version + 1, "rotation_group.updated")
    } else {
        let id = Uuid::new_v4().simple().to_string();
        sqlx::query(r#"INSERT INTO "TeamRotationGroup"(id,"organizationId","teamId",name,"normalizedName",active,"updatedAt") VALUES($1,$2,$3,$4,$5,$6,now())"#)
          .bind(&id).bind(&u.org).bind(team).bind(&v.name).bind(&v.normalized_name).bind(v.active).execute(&mut *tx).await?;
        (id, 1, "rotation_group.created")
    };
    sqlx::query(r#"INSERT INTO "TeamRotationGroupMember"("groupId","userId") SELECT $1,id FROM "User" WHERE "organizationId"=$2 AND id=ANY($3)"#)
       .bind(&id).bind(&u.org).bind(&ids).execute(&mut *tx).await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        action,
        "TeamRotationGroup",
        &id,
        json!({"teamId":team,"version":version,"active":v.active,"userIds":ids}),
    )
    .await
}
async fn apply(tx: &mut PgConnection, u: &User, team: &str, f: &Fields) -> Result<()> {
    let raw = ApplyTeamRotationGroupInput {
        group_id: f.text("groupId", 128, true)?.to_owned(),
        expected_version: f.number("expectedVersion", 1, i32::MAX - 1)?,
        config_version: f.number("configVersion", 1, i32::MAX)?,
        start_date: civil(f.get("startDate"))?,
        end_date: if f.get("endDate").is_empty() { None } else { Some(civil(f.get("endDate"))?) },
        first_cycle_day: f.number("firstCycleDay", 1, 84)?,
        position_code: f.get("positionCode").into(),
        cycle_code: (!f.get("cycleCode").is_empty()).then(|| f.get("cycleCode").into()),
    };
    let v = normalize_rotation_application(raw).map_err(domain)?;
    let g = groups(tx, &u.org, team, Some(&v.group_id)).await?.pop().ok_or_else(missing)?;
    let ids = g.users.iter().map(String::as_str).collect::<Vec<_>>();
    db::lock(tx, u, team, &ids, Some(KEY)).await?;
    if g.version != v.expected_version {
        return Err(stale());
    }
    if !g.active {
        return Err(Problem::denied("Réactivez le groupe avant de l’appliquer."));
    }
    if ids.is_empty() {
        return Err(invalid("Ajoutez au moins une personne au groupe."));
    }
    let revs = db::revisions(tx, &u.org, team).await?;
    if ids.len() > 500 || revs.len() > 1000 {
        return Err(limit());
    }
    if db::head(&revs) != v.config_version {
        return Err(conflict("stale_config", "Les horaires ont changé. Rechargez les cycles."));
    }
    let today = db::today(&planning_settings_at(&revs, v.start_date).map_err(domain)?.timezone)?;
    let offset = rotation_application_offset(&v, &revs, today).map_err(domain)?;
    let people=sqlx::query(r#"SELECT p.id,p."primaryTeamId",m.id AS membership,m."startDate"::date AS a,m."endDate"::date AS b FROM "User" p
       LEFT JOIN "TeamMembership" m ON m."userId"=p.id AND m."teamId"=$3 WHERE p."organizationId"=$1 AND p.id=ANY($2) AND p.status='ACTIVE' AND p."deletedAt" IS NULL"#)
       .bind(&u.org).bind(&ids).bind(team).fetch_all(&mut *tx).await?;
    let mut coverage = BTreeMap::<String, (Option<String>, Vec<(TeamMembershipPeriod, String)>)>::new();
    for row in people {
        let (_, periods) = coverage.entry(row.try_get("id")?).or_insert((row.try_get("primaryTeamId")?, vec![]));
        if row.try_get::<Option<&str>, _>("membership")?.is_some() {
            periods.push((
                TeamMembershipPeriod { start_date: row.optional_civil("a")?, end_date: row.optional_civil("b")? },
                team.to_owned(),
            ))
        }
    }
    if coverage.len() != ids.len()
        || coverage.values().any(|(primary, memberships)| {
            !rotation_membership_covers(
                &RotationMembershipInput { primary_team_id: primary.as_deref(), memberships },
                team,
                v.start_date,
                v.end_date,
            )
        })
    {
        return Err(Problem::denied("Chaque membre doit être actif et rattaché à l’équipe sur toute la période."));
    }
    let a = v.start_date.to_string();
    let b = v.end_date.map(|d| d.to_string());
    let any:bool=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "TeamCycleAssignment" WHERE "organizationId"=$1 AND "teamId"=$2 AND "userId"=ANY($3) AND ($5::text IS NULL OR "startDate"<=$5) AND ("endDate" IS NULL OR "endDate">=$4))"#)
      .bind(&u.org).bind(team).bind(&ids).bind(&a).bind(&b).fetch_one(&mut *tx).await?;
    if any {
        return Err(conflict(
            "overlapping_assignment",
            "Au moins une affectation existante couvre cette période. Aucune affectation du groupe n’a été créée.",
        ));
    }
    let n=sqlx::query(r#"UPDATE "TeamRotationGroup" SET version=version+1,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND "teamId"=$3 AND active AND version=$4"#)
       .bind(&g.id).bind(&u.org).bind(team).bind(g.version).execute(&mut *tx).await?.rows_affected();
    if n != 1 {
        return Err(stale());
    }
    let app = Uuid::new_v4().simple().to_string();
    sqlx::query(r#"INSERT INTO "TeamRotationApplication"(id,"organizationId","teamId","groupId","groupVersion","configVersion","startDate","endDate","firstCycleDay","offset","positionCode","cycleCode",snapshot,"createdById")
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)"#).bind(&app).bind(&u.org).bind(team).bind(&g.id).bind(g.version).bind(v.config_version)
        .bind(&a).bind(&b).bind(v.first_cycle_day).bind(offset).bind(&v.position_code).bind(&v.cycle_code).bind(json!({"groupName":g.name,"userIds":ids})).bind(&u.id).execute(&mut *tx).await?;
    let keys = ids.iter().map(|_| Uuid::new_v4().simple().to_string()).collect::<Vec<_>>();
    sqlx::query(r#"INSERT INTO "TeamCycleAssignment"(id,"organizationId","teamId","userId","startDate","endDate","offset","cycleCode","positionCode","rotationApplicationId","updatedAt")
       SELECT k.id,$1,$2,k.person,$3,$4,$5,$6,$7,$8,now() FROM unnest($9::text[],$10::text[]) k(id,person)"#)
       .bind(&u.org).bind(team).bind(a).bind(b).bind(offset).bind(&v.cycle_code).bind(&v.position_code).bind(&app).bind(&keys).bind(&ids).execute(&mut *tx).await?;
    notify::audit(tx,&u.org,Some(&u.id),"rotation_group.applied","TeamRotationApplication",&app,json!({"teamId":team,"groupId":g.id,"groupVersion":g.version,"configVersion":v.config_version,"startDate":v.start_date,"endDate":v.end_date,"firstCycleDay":v.first_cycle_day,"offset":offset,"cycleCode":v.cycle_code,"positionCode":v.position_code,"count":ids.len()})).await
}
pub(in crate::web) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(team): Path<String>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, f, team), |tx, (u, f, team)| {
        Box::pin(async move {
            match f.get("action") {
                "apply" => apply(tx, u, team, f).await?,
                "save" => edit(tx, u, team, f).await?,
                _ => return Err(invalid("Action de rotation inconnue.")),
            }
            Ok(Redirect::to(&path(team)).into_response())
        })
    })
    .await
}
fn next_group_name<'a>(names: impl Iterator<Item = &'a str>) -> String {
    let used = names
        .map(|name| name.to_lowercase().nfd().filter(|ch| !is_combining_mark(*ch)).collect::<String>())
        .collect::<BTreeSet<_>>();
    ('A'..='Z')
        .map(|letter| format!("Groupe {letter}"))
        .find(|name| !used.contains(&name.to_lowercase()))
        .unwrap_or_else(|| "Nouveau groupe".to_owned())
}

fn form(team: &str, people: &[(String, String)], g: Option<&Group>, name: &str) -> Markup {
    html! {
        form.rotation method="post" action=(path(team)){
            @if let Some(row)=g{
                input type="hidden" name="id" value=(&row.id);
                input type="hidden" name="expectedVersion" value=(row.version);
            }
            label{"Nom du groupe" input name="name" required maxlength="60" value=(name);}
            fieldset aria-label="Membres"{
                div.members-tools hidden{
                    div.member-search{
                    label{"Rechercher dans les membres" input type="search" placeholder="Nom ou prénom" autocomplete="off";}
                    output aria-live="polite"{}
                    }
                    button.secondary type="button" data-members="all"{"Sélectionner les résultats"}
                    button.secondary type="button" data-members="clear"{"Vider la sélection"}
                }
                fieldset.member-picker{
                    legend{"Membres du groupe"}
                    div.group-members{
                    @for (id,name) in people{label.member{input type="checkbox" name="userIds" value=(id) checked[g.is_some_and(|r|r.users.contains(id))];span{(name)}}}
                    }
                    p.no-members{(if people.is_empty(){"Aucun membre actif disponible dans cette équipe."}else{"Aucune personne ne correspond à cette recherche."})}
                }
                @if let Some(row)=g{@for old in &row.users{@if !people.iter().any(|(id,_)|id==old){
                    label{input type="checkbox" name="userIds" value=(old) checked;" Ancien membre à conserver lors de l’archivage"}
                }}}
            }
            p.group-help{"La composition peut être préparée vide. Une personne peut appartenir à plusieurs groupes ; des affectations qui se chevauchent seront refusées lors de l’application."}
            label{input type="checkbox" name="active" checked[g.is_none_or(|r|r.active)];" Groupe actif"}
            button name="action" value="save"{(if g.is_some(){"Enregistrer la composition"}else{"Créer le groupe"})}
        }
    }
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct History {
    group_version: i32,
    config_version: i32,
    start_date: String,
    end_date: Option<String>,
    position_code: String,
    cycle_code: Option<String>,
    first_cycle_day: i32,
    offset: i32,
    snapshot: Snapshot,
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    group_name: String,
    user_ids: Vec<String>,
}
pub(in crate::web) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(team): Path<String>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let body = content(&app, u, team, true).await?;
    Ok(pages::layout("Groupes de rotation", body, true))
}
pub(in crate::web) async fn content(app: &App, u: User, team: String, standalone: bool) -> Result<maud::Markup> {
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let t = db::require(&mut tx, &u, &team, true).await?;
    let enabled = store::team_features(&mut tx, &u.org, &team).await?.enabled.get(KEY) == Some(&true);
    let list = groups(&mut tx, &u.org, &team, None).await?;
    let people = db::group_members(&mut tx, &u.org, &team).await?;
    let revs = db::revisions(&mut tx, &u.org, &team).await?;
    if people.len() > 500 || revs.len() > 1000 {
        return Err(limit());
    }
    let history=sqlx::query_scalar::<_,Value>(r#"SELECT to_jsonb(a) FROM "TeamRotationApplication" a WHERE "organizationId"=$1 AND "teamId"=$2 ORDER BY "createdAt" DESC,id DESC LIMIT 51"#)
        .bind(&u.org).bind(&team).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let mut positions = BTreeMap::new();
    let mut cycles = BTreeMap::new();
    for r in &revs {
        if r.settings.mode != PlanningMode::Cycle {
            continue;
        }
        for p in &r.settings.positions {
            positions.insert(&p.code, &p.label);
        }
        for c in r.settings.named_cycles.iter().flatten() {
            cycles.insert(&c.code, &c.label);
        }
    }
    let head = db::head(&revs);
    let history_problem = || invalid("Cet historique de rotation nécessite une vérification.");
    let truncated = history.len() > 50;
    let history = history
        .into_iter()
        .take(50)
        .map(|v| serde_json::from_value::<History>(v).map_err(|_| history_problem()))
        .collect::<Result<Vec<_>>>()?;
    if history.iter().any(|h| h.snapshot.user_ids.len() > 500) {
        return Err(history_problem());
    }
    Ok(html! {
        @if standalone{a.back href=(route(&team)){(crate::web::icons::icon("ArrowLeft"))"Organisation de l’équipe"}}
        @if standalone{h1{"Groupes de rotation"}
            p{(&t.name)" · Préparez les groupes, leur décalage et leurs périodes de travail."}}
            @if standalone{nav.rotation-links{a href=(format!("/admin/equipes/{team}/configuration")){"Configuration guidée"} a href=(format!("/planning-equipe?equipe={team}")){"Ouvrir le planning"}}}
        @if standalone{
            section.rotation-summary{
                h2{"Les groupes de "(&t.name)}
                p{"Une composition enregistrée, plusieurs périodes possibles et un historique conservé."}
                @if enabled{a href="#rotation-create"{(crate::web::icons::icon("Plus"))"Nouveau groupe"}}
                @if list.is_empty(){
                    p{(if enabled{"Créez le premier groupe, par exemple A, B ou C, puis sélectionnez ses membres."}else{"Aucun groupe enregistré."})}
                } @else{
                    ul{@for g in &list{li{a href={"#rotation-"(&g.id)}{(&g.name)} " · "(g.users.len())" membres"}}}
                }
            }
        }
        @if enabled{
            section id="rotation-create" tabindex="-1"{
                h2{(crate::web::icons::icon("UsersRound"))"Créer un groupe"}
                p{"Les personnes choisies recevront le même jour de cycle et le même poste lors d’une application."}
                (form(&team,&people,None,&next_group_name(list.iter().map(|g|g.name.as_str()))))
            }
        }
        @else{p{"Les modifications des groupes de rotation sont désactivées."}}
        @for g in &list{
            section id={"rotation-"(&g.id)}{h2{(&g.name)@if !g.active{" · archivé"}}
                p{(g.users.len())" membres · version "(g.version)}
                @if enabled{details{summary{"Modifier la composition ou archiver"}(form(&team,&people,Some(g),&g.name))}}
                @else{ul{@for (id,name) in &people{@if g.users.contains(id){li{(name)}}}}}
                @if g.active&&enabled&&!g.users.is_empty(){
                    @if positions.is_empty(){p{"Configurez un cycle pour appliquer ce groupe."}}
                    @else{details{summary{"Appliquer aux membres"}
                        p{"Les affectations existantes sont conservées. Un chevauchement annule l’opération pour le groupe entier."}
                        form method="post" action=(path(&team)){
                            input type="hidden" name="groupId" value=(&g.id);
                            input type="hidden" name="expectedVersion" value=(g.version);
                            input type="hidden" name="configVersion" value=(head);
                            label{"Du" input type="date" name="startDate" required;}
                            label{"Au (facultatif)" input type="date" name="endDate";}
                            label{"Cycle" select name="cycleCode"{option value=""{"Cycle par défaut"}@for (code,name) in &cycles{option value=(code){(name)}}}}
                            label{"Poste" select name="positionCode" required{@for (code,name) in &positions{option value=(code){(name)}}}}
                            label{"Premier jour du cycle" input name="firstCycleDay" type="number" min="1" max="84" value="1" required;}
                            button name="action" value="apply"{"Créer les affectations"}
                        }
                    }}
                }
            }
        }
        section{h2{"Historique des applications"}
            p{"La composition et le décalage retenus à chaque application restent conservés, même si le groupe change ensuite."}
            @if history.is_empty(){
                h3{"Aucune application enregistrée"}
                p{(if enabled{"Appliquez un groupe à une période pour préparer les affectations de ses membres."}else{"Aucune période n’a été appliquée à un groupe de cette équipe."})}
            }
            @if truncated{p{"Les 50 dernières opérations sont affichées."}}
            @for h in history{

                details{summary{(&h.snapshot.group_name)" · "(pages::date_fr(&h.start_date))" · "(h.snapshot.user_ids.len())" membres"}
                    p{"Fin "(h.end_date.as_deref().map_or_else(||"non définie".to_owned(),pages::date_fr))" · groupe v"(h.group_version)" · horaires v"(h.config_version)}
                    p{(&h.position_code)" · "(h.cycle_code.as_deref().unwrap_or("Cycle par défaut"))" · jour "(h.first_cycle_day)" · décalage "(h.offset)}
                    ul{@for id in &h.snapshot.user_ids{li{(people.iter().find(|p|p.0==*id).map_or("Ancien membre",|p|p.1.as_str()))}}}
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::next_group_name;

    #[test]
    fn suggests_first_free_letter_for_rotation_groups() {
        assert_eq!(next_group_name(std::iter::empty()), "Groupe A");
        assert_eq!(next_group_name(["gROUPE a", "Groupé B", "Groupe D"].into_iter()), "Groupe C");
        let all: Vec<_> = ('A'..='Z').map(|c| format!("Groupe {c}")).collect();
        assert_eq!(next_group_name(all.iter().map(String::as_str)), "Nouveau groupe");
    }
}

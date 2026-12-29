//! Interrupteurs d’entreprise et d’équipe, vérifiés sous le même verrou que les actes métier.
use super::*;
use crate::features;
use axum::{Form, extract::Query, response::Redirect};
use chrono::{DateTime, Utc};
use maud::html;
use serde::Deserialize;
use sqlx::{PgConnection, Row};
use std::collections::BTreeMap;

struct TeamDto {
    id: String,
    name: String,
}

pub(super) struct UpdateInput {
    pub team_id: Option<String>,
    pub expected_version: i32,
    pub expected_organization_version: Option<i32>,
    pub changes: Value,
}

fn err(code: &'static str, status: StatusCode, msg: &str) -> Problem {
    Problem::rule(status, code, msg.to_string())
}

fn valid_id(v: &str) -> bool {
    !v.is_empty() && v.len() <= 128 && v.trim() == v
}

fn valid_version(v: i32) -> bool {
    v >= 0
}

fn obj(v: &Value) -> BTreeMap<String, Value> {
    v.as_object().map(|m| m.iter().map(|(k, x)| (k.clone(), x.clone())).collect()).unwrap_or_default()
}

async fn lock_org_row(tx: &mut PgConnection, org: &str, exclusive: bool) -> Result<()> {
    let sql = if exclusive {
        r#"SELECT id FROM "Organization" WHERE id=$1 FOR NO KEY UPDATE"#
    } else {
        r#"SELECT id FROM "Organization" WHERE id=$1 FOR SHARE"#
    };
    let row = sqlx::query(sql).bind(org).fetch_optional(&mut *tx).await?;
    if row.is_none() {
        return Err(err("not_found", StatusCode::NOT_FOUND, "Organisation introuvable."));
    }
    Ok(())
}

pub(super) async fn lock_feature_configuration(tx: &mut PgConnection, org: &str) -> Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))")
        .bind(format!("tempo:features:{org}"))
        .execute(&mut *tx)
        .await?;
    lock_org_row(tx, org, false).await
}

async fn lock_configuration_write(tx: &mut PgConnection, org: &str) -> Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("tempo:features:{org}"))
        .execute(&mut *tx)
        .await?;
    lock_org_row(tx, org, true).await
}

async fn managed_teams(
    tx: &mut PgConnection,
    actor: &User,
    perms: &std::collections::HashSet<&'static str>,
) -> Result<Vec<TeamDto>> {
    if !perms.contains("team.manage") && !perms.contains("coverage.rule.manage.assigned") {
        return Ok(Vec::new());
    }
    let all = perms.contains("team.manage");
    let sql = if all {
        r#"SELECT id,name FROM "Team" WHERE "organizationId"=$1 AND active ORDER BY name ASC,id ASC LIMIT 1001"#
    } else {
        r#"SELECT id,name FROM "Team" WHERE "organizationId"=$1 AND active AND ( "managerId"=$2 OR EXISTS(SELECT 1 FROM "TeamRuleEditor" e WHERE e."teamId"="Team".id AND e."userId"=$2 AND e.role::text IN ('OWNER','DEPUTY')) ) ORDER BY name ASC,id ASC LIMIT 1001"#
    };
    let q = sqlx::query(sql);
    let q = if all { q.bind(&actor.org) } else { q.bind(&actor.org).bind(&actor.id) };
    let rows = q.fetch_all(&mut *tx).await?;
    let mut out = Vec::new();
    for r in rows {
        out.push(TeamDto { id: r.try_get("id")?, name: r.try_get("name")? });
    }
    if out.len() > 1000 {
        return Err(err(
            "feature_scope_limit",
            StatusCode::UNPROCESSABLE_ENTITY,
            "Plus de 1 000 équipes à administrer. Contactez un administrateur.",
        ));
    }
    Ok(out)
}

const OUTSIDE: &str = "Cette équipe ne fait pas partie de votre périmètre de responsabilité.";

async fn read(
    tx: &mut PgConnection,
    actor: &User,
    team: Option<&str>,
    legacy_daily: bool,
) -> Result<(String, features::Snapshot)> {
    let permissions = acl::effective(tx, actor).await?;
    if team.is_none()
        && !(permissions.contains("user.manage") || legacy_daily && permissions.contains("daily-message.manage.all"))
    {
        return Err(Problem::denied("La configuration de l’entreprise est réservée à son administration."));
    }
    let row=sqlx::query(r#"SELECT coalesce(t.name,o.name) AS name,o."messagingEnabled",o."dailyMessagesEnabled",o."schoolHolidaysZone" IS NOT NULL AS school,
       f."legacyDefaults",f."values",f."disabledAt",f.version,g.overrides,g."disabledAt" AS disabled,g.version AS revision
       FROM "Organization" o LEFT JOIN "OrganizationFeatureConfig" f ON f."organizationId"=o.id
       LEFT JOIN "Team" t ON t.id=$2 AND t."organizationId"=o.id AND t.active
       LEFT JOIN "TeamFeatureConfig" g ON g."teamId"=t.id
       WHERE o.id=$1 AND ($2::text IS NULL OR (t.id IS NOT NULL AND (g.id IS NULL OR g."organizationId"=o.id) AND
         ($3 OR ($4 AND (t."managerId"=$5 OR EXISTS(SELECT FROM "TeamRuleEditor" e WHERE e."teamId"=t.id AND e."userId"=$5 AND e.role IN ('OWNER','DEPUTY')))))))"#)
        .bind(&actor.org).bind(team).bind(permissions.contains("team.manage")).bind(permissions.contains("coverage.rule.manage.assigned"))
        .bind(&actor.id).fetch_optional(tx).await?.ok_or_else(||Problem::denied(OUTSIDE))?;
    Ok((row.try_get("name")?, store::feature_snapshot(&row, team.map(String::from))?))
}

pub(super) async fn save_configuration(
    tx: &mut PgConnection,
    actor: &User,
    input: &UpdateInput,
    now: DateTime<Utc>,
    legacy_daily: bool,
) -> Result<()> {
    let is_team = input.team_id.is_some();
    if input.team_id.as_deref().is_some_and(|id| !valid_id(id)) {
        return Err(err("invalid_feature_scope", StatusCode::BAD_REQUEST, "Équipe invalide."));
    }
    if !valid_version(input.expected_version)
        || (is_team && input.expected_organization_version.is_none_or(|v| !valid_version(v)))
    {
        return Err(err(
            "invalid_feature_version",
            StatusCode::BAD_REQUEST,
            "Rechargez la configuration avant de l’enregistrer.",
        ));
    }
    let changes = features::changes(&input.changes, is_team)
        .map_err(|e| Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message))?;
    lock_configuration_write(tx, &actor.org).await?;
    let (_, mut snapshot) = read(tx, actor, input.team_id.as_deref(), legacy_daily).await?;
    let before = features::resolve(&snapshot);
    if before.state.version != input.expected_version
        || is_team && Some(before.state.organization_version) != input.expected_organization_version
    {
        return Err(err(
            "stale_feature_configuration",
            StatusCode::CONFLICT,
            "La configuration a changé. Rechargez la page avant d’appliquer vos choix.",
        ));
    }
    // Le bouton du catalogue demande un état effectif. Un rejeu ne doit
    // ni figer la valeur héritée, ni incrémenter la version ou l’audit.
    if legacy_daily && changes.iter().all(|(key, value)| before.state.enabled.get(key) == value.as_ref()) {
        return Ok(());
    }
    if is_team
        && changes
            .iter()
            .any(|(key, value)| *value == Some(true) && before.organization_enabled.get(key) != Some(&true))
    {
        return Err(err(
            "organization_feature_disabled",
            StatusCode::BAD_REQUEST,
            "L’entreprise a désactivé cette fonctionnalité. Choisissez l’héritage ou la désactivation pour cette équipe.",
        ));
    }
    let existing = if is_team { &snapshot.team } else { &snapshot.organization };
    let prior = obj(&existing.values);
    let mut values = prior.clone();
    let mut disabled_at = obj(&existing.disabled_at);
    let mut changed = false;
    for (key, value) in &changes {
        if value.is_none() {
            if !values.contains_key(*key) {
                continue;
            }
        } else if values.get(*key).and_then(Value::as_bool) == *value {
            continue;
        }
        changed = true;
        let previous = before.features.iter().find(|f| f.feature.key == *key).ok_or_else(Problem::internal)?;
        match value {
            None => {
                values.remove(*key);
                disabled_at.remove(*key);
            }
            Some(true) => {
                values.insert((*key).to_string(), json!(true));
                disabled_at.remove(*key);
            }
            Some(false) => {
                values.insert((*key).to_string(), json!(false));
                if is_team || previous.organization_enabled {
                    disabled_at
                        .insert((*key).to_string(), json!(now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)));
                }
            }
        }
    }
    if !changed {
        return Ok(());
    }
    let version = input.expected_version.checked_add(1).ok_or_else(Problem::internal)?;
    let values_json = Value::Object(serde_json::Map::from_iter(values.iter().map(|(k, v)| (k.clone(), v.clone()))));
    let disabled_json =
        Value::Object(serde_json::Map::from_iter(disabled_at.iter().map(|(k, v)| (k.clone(), v.clone()))));
    if let Some(tid) = &input.team_id {
        if existing.version > 0 {
            let res = sqlx::query(r#"UPDATE "TeamFeatureConfig" SET version=$1, overrides=$2::jsonb, "disabledAt"=$3::jsonb, "updatedAt"=now() WHERE "organizationId"=$4 AND "teamId"=$5 AND version=$6"#)
                .bind(version).bind(&values_json).bind(&disabled_json).bind(&actor.org).bind(tid).bind(input.expected_version)
                .execute(&mut *tx).await?;
            if res.rows_affected() != 1 {
                return Err(err(
                    "stale_feature_configuration",
                    StatusCode::CONFLICT,
                    "La configuration a changé. Rechargez la page.",
                ));
            }
        } else {
            sqlx::query(r#"INSERT INTO "TeamFeatureConfig" (id,"organizationId","teamId",version,overrides,"disabledAt","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,now(),now())"#)
                .bind(Uuid::new_v4().simple().to_string()).bind(&actor.org).bind(tid).bind(version).bind(&values_json).bind(&disabled_json)
                .execute(&mut *tx).await?;
        }
    } else {
        if existing.version > 0 {
            let res = sqlx::query(r#"UPDATE "OrganizationFeatureConfig" SET version=$1, "values"=$2::jsonb, "disabledAt"=$3::jsonb, "updatedAt"=now() WHERE "organizationId"=$4 AND version=$5"#)
                .bind(version).bind(&values_json).bind(&disabled_json).bind(&actor.org).bind(input.expected_version)
                .execute(&mut *tx).await?;
            if res.rows_affected() != 1 {
                return Err(err(
                    "stale_feature_configuration",
                    StatusCode::CONFLICT,
                    "La configuration a changé. Rechargez la page.",
                ));
            }
        } else {
            sqlx::query(r#"INSERT INTO "OrganizationFeatureConfig" (id,"organizationId",version,"values","disabledAt","legacyDefaults","createdAt","updatedAt") VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,now(),now())"#)
                .bind(Uuid::new_v4().simple().to_string()).bind(&actor.org).bind(version).bind(&values_json).bind(&disabled_json)
                .bind(json!({"messaging": snapshot.legacy["messaging"], "daily_messages": snapshot.legacy["daily_messages"]}))
                .execute(&mut *tx).await?;
        }

        snapshot.organization.values = values_json.clone();
        let enabled = features::resolve(&snapshot).state.enabled;
        sqlx::query(r#"UPDATE "Organization" SET "messagingEnabled"=coalesce($2,"messagingEnabled"),"dailyMessagesEnabled"=coalesce($3,"dailyMessagesEnabled") WHERE id=$1"#)
          .bind(&actor.org).bind(changes.contains_key("messaging").then(||enabled["messaging"]))
          .bind(changes.contains_key("daily_messages").then(||enabled["daily_messages"])).execute(&mut *tx).await?;
    }
    // Témoin permanent pour les transactions en attente lors de la première création.
    sqlx::query(r#"UPDATE "Organization" SET "updatedAt"=now() WHERE id=$1"#)
        .bind(&actor.org)
        .execute(&mut *tx)
        .await?;
    notify::audit(tx,&actor.org,Some(&actor.id),"features.configuration.updated",
       if is_team{"TeamFeatureConfig"}else{"OrganizationFeatureConfig"},input.team_id.as_deref().unwrap_or(&actor.org),
       json!({"teamId":input.team_id,"previousVersion":before.state.version,"version":version,"changes":changes,"before":prior,"after":values_json})).await?;
    Ok(())
}

#[derive(Deserialize)]
pub(super) struct Filter {
    groupe: Option<String>,
    #[serde(rename = "teamId")]
    team: Option<String>,
}

fn path(team: Option<&str>) -> String {
    let base = "/admin/fonctionnalites";
    team.map_or_else(|| base.to_string(), |id| format!("{base}?teamId={}", clocking::url_encode(id)))
}

pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(f): Query<Filter>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let body = content(&app, u, f.team.filter(|v| !v.is_empty()), true, f.groupe.as_deref(), None).await?;
    Ok(pages::layout("Fonctionnalités", body, true))
}
pub(in crate::web) async fn content(
    app: &App,
    u: User,
    wanted: Option<String>,
    standalone: bool,
    group: Option<&str>,
    date: Option<chrono::NaiveDate>,
) -> Result<maud::Markup> {
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;
    let permissions = acl::effective(&mut tx, &u).await?;
    let company = permissions.contains("user.manage");
    let teams = managed_teams(&mut tx, &u, &permissions).await?;
    let team = wanted.as_deref().or_else(|| if company { None } else { teams.first().map(|t| t.id.as_str()) });
    let (name, snapshot) = read(&mut tx, &u, team, false).await?;
    let resolved = features::resolve(&snapshot);
    tx.commit().await?;
    let mut groups: Vec<_> = features::CATALOG.iter().map(|f| f.group).collect();
    groups.dedup();
    let group = group.filter(|g| groups.contains(g));
    Ok(html! {
        @if standalone{
            (pages::back_to_admin())h1{"Fonctionnalités"}
            p{"Choisissez les outils utiles à l’entreprise, puis adaptez chaque équipe. Les données et les dossiers engagés restent conservés."}
            section.record.scope{
                form method="get"{
                    label{"Périmètre des réglages" select name="teamId"{
                        @if company{option value="" selected[team.is_none()]{"Toute l’entreprise"}}
                        @for t in &teams{option value=(t.id) selected[team==Some(&t.id)]{(&t.name)}}
                    }}
                    button.secondary{"Afficher les réglages"}
                }
                p{"Les choix d’équipe héritent de l’entreprise. Une équipe peut désactiver un outil ; son activation reste soumise au choix de l’entreprise et aux droits de chaque personne."}
            }
        }
        form.calfilters.feature-filter id="feature-filter" method="get"{
            @if standalone{
                @if let Some(team)=team{input type="hidden" name="teamId" value=(team);}
            }@else{
                input type="hidden" name="step" value="tools";
                @if let Some(date)=date{input type="hidden" name="date" value=(date.to_string());}
            }
            label{"Filtrer les fonctionnalités"
                select name="groupe"{
                   option value=""{"Tous les groupes"}
                   @for g in &groups{option value=(g) selected[group==Some(g)]{(g)}}
                }
            }
            button.secondary{"Filtrer"}
        }
        form.features method="post" action=(path(None)){
            @if let Some(team)=team{input type="hidden" name="teamId" value=(team);}
            input type="hidden" name="expectedVersion" value=(resolved.state.version);
            input type="hidden" name="expectedOrganizationVersion" value=(resolved.state.organization_version);
            section.record.feature-intro{
                h2{(icons::icon("Layers3"))(name)}
                p{(if team.is_some(){"Réglages de l’équipe"}else{"Réglages de l’entreprise"})" · version "(resolved.state.version)
                   @if team.is_some(){" · entreprise v"(resolved.state.organization_version)}}
                @if group.is_none(){
                    span.feature-count aria-live="polite"{(resolved.features.iter().filter(|r|r.effective).count())" outils actifs dans l’aperçu"}
                    div.presets hidden{
                        p{"Partez d’un profil ou ajustez les choix ci-dessous. Un profil propose des outils ; il ne crée aucun horaire ni aucune règle de pointage."}
                        div.profile-buttons{
                            @for (id,label,description) in [
                                ("leave","Congés et relais","Congés, soldes et continuité, sans gestion des horaires ni pointage."),
                                ("office","Bureau et planning","Congés et préparation des horaires, sans groupes de rotation ni badgeuse."),
                                ("cycles","Cycles sans badgeuse","Planning, rotations et remplacements, sans suivi du temps."),
                                ("complete","Cycles et badgeuse","Congés, cycles, remplacements et suivi du temps."),
                                ("attendance","Pointage uniquement","Badgeuse et suivi du temps, sans congés ni planning. Les règles de pointage restent à configurer.")
                            ]{
                                button.secondary type="button" data-feature=(id) data-description=(description) aria-pressed="false"{(label)}
                            }
                        }
                        div.profile-preview aria-label="Aperçu du profil" role="region" hidden{
                            h3{}p.description{}
                            p{"Communication, calendriers, décors et exports sont conservés. Les paramètres métier restent inchangés."}
                            ul{}p.blocked{}
                            button type="button" data-profile-action="apply"{"Utiliser ces choix dans le formulaire"}
                            button.secondary type="button" data-profile-action="close"{"Fermer l’aperçu"}
                        }
                        p.profile-result role="status"{}
                    }
                }@else{p{a href=(path(team)){"Afficher tous les réglages et les modèles"}}}
            }
            div.feature-tools hidden{
                label{"Filtrer les fonctionnalités" select id="feature-group"{
                    option value=""{"Tous les groupes"}
                    @for g in &groups{option value=(g){(g)}}
                }}
                span role="status"{}
                button{(crate::web::icons::icon("Check"))"Enregistrer les fonctionnalités"}
            }
            @for rows in resolved.features.chunk_by(|a,b| a.feature.group==b.feature.group){
                @if group.is_none_or(|g|g==rows[0].feature.group){
                    h2.feature-section{(rows[0].feature.group)}
                    @for row in rows{
                        @let item=row.feature;
                        section data-group=(item.group) data-key=(item.key) data-parent=[item.parent_key] data-label=(item.label)
                            data-initial=(if team.is_some(){row.organization_enabled}else{row.initial_enabled})
                            data-current=(row.configured.map(|v|v.to_string()).unwrap_or_else(||"inherit".into())){
                            h3{(item.label)span.active[row.effective]{(if row.effective{"Actif"}else{"Désactivé"})}}
                            p{(item.description)}
                            @if item.key=="attendance"{
                                p{"Une règle de badgeuse activée reste nécessaire par équipe."}
                            }
                            @if team.is_some() && !row.organization_enabled{
                                p data-company-block hidden[row.configured==Some(false)]{"L’entreprise a désactivé cet outil. L’équipe ne peut pas l’activer seule."}
                            }
                            @if let Some(parent)=item.parent_key.and_then(|key|features::CATALOG.iter().find(|f|f.key==key)){
                                p data-parent-block hidden[resolved.state.enabled.get(parent.key)==Some(&true)]{
                                    "Dépend de « "(parent.label)" », actuellement désactivé."
                                }
                            }
                            @if team.is_none()||item.team_scoped{
                                @let source=match row.source{
                                    "TEAM"=>"Cette équipe","ORGANIZATION"=>"Entreprise","LEGACY"=>"Réglage existant",_=>"Choix initial"
                                };
                                @let inherit=if team.is_some(){"Hériter de l’entreprise"}else{"Réglage initial"};
                                div.feature-choice{
                                    label{"Choix · "(item.label)
                                        select name=(item.key){
                                            option value="keep"{(match row.configured{Some(true)=>"Conserver · Activé",Some(false)=>"Conserver · Désactivé",None=>inherit})}
                                            @if row.configured.is_some(){option value="inherit"{(inherit)}}
                                            @if team.is_none()||row.organization_enabled{option value="true"{"Activer"}}
                                            option value="false"{"Désactiver"}
                                        }
                                    }
                                    span data-source=(source){(source)}
                                }
                            }@else{p.meta{"Réglage réservé à l’entreprise."}}
                        }
                    }
                }
            }
            button.save-features{"Enregistrer les modifications"}
        }
            nav aria-label="Réglages associés"{
            @if let Some(team)=team{
                a href=(format!("/admin/equipes/{team}/organisation")){"Horaires, cycles et postes"}
            }@else if permissions.contains("team.manage"){a href="/admin/equipes"{"Horaires, cycles et postes"}}
            @if !teams.is_empty(){a href=(team.map_or_else(||"/admin/badgeuses".to_string(),|t|format!("/admin/badgeuses?teamId={t}"))){"Règles datées de la badgeuse"}}
            @if permissions.contains("holiday.manage"){a href="/admin/feries"{"Zone et calendrier scolaires"}}
            @if permissions.contains("daily-message.manage.all")||permissions.contains("daily-message.manage.team"){
                a href="/admin/messages-du-jour"{"Contenu et apparence des messages"}
            }
            @if company{a href="/admin/ambiances"{"Célébrations et confidentialité"}}
        }
        p{"La désactivation bloque les nouvelles utilisations. Les présences ouvertes et les dossiers en cours restent accessibles pour être terminés."}

    })
}

pub(super) async fn update(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(mut f): Form<BTreeMap<String, String>>,
) -> Result<Response> {
    let u = User::require(u)?;
    if let Err(delay) =
        app.limits.take(limit::key("feature-settings", &u.id, ""), 30, std::time::Duration::from_secs(60))
    {
        return Ok(limited(delay));
    }
    let invalid = || err("invalid_features", StatusCode::BAD_REQUEST, "Vérifiez les valeurs avant d’enregistrer.");
    let team_id = f.remove("teamId");
    let expected_version = f.remove("expectedVersion").and_then(|v| v.parse().ok()).ok_or_else(invalid)?;
    let expected_organization_version =
        f.remove("expectedOrganizationVersion").map(|v| v.parse().map_err(|_| invalid())).transpose()?;
    let target = match f.remove("fromInbox").as_deref() {
        None => path(team_id.as_deref()),
        Some("true")
            if team_id.is_none()
                && expected_organization_version.is_none()
                && f.len() == 1
                && matches!(f.get("messaging").map(String::as_str), Some("true" | "false")) =>
        {
            "/messagerie".to_owned()
        }
        _ => return Err(invalid()),
    };
    let mut changes = serde_json::Map::new();
    for (key, value) in f {
        let v = match value.as_str() {
            "true" => Value::Bool(true),
            "false" => Value::Bool(false),
            "inherit" => Value::Null,
            "keep" if features::CATALOG.iter().any(|i| i.key == key) => continue,
            _ => return Err(invalid()),
        };
        changes.insert(key, v);
    }
    let input =
        UpdateInput { team_id, expected_version, expected_organization_version, changes: Value::Object(changes) };
    store::serializable(&app.config.pool, &(u, input, Utc::now()), |tx, (u, input, now)| {
        Box::pin(async move {
            if input.changes == json!({}) {
                read(tx, u, input.team_id.as_deref(), false).await?;
                return Ok(());
            }
            save_configuration(tx, u, input, *now, false).await
        })
    })
    .await?;
    Ok(Redirect::to(&target).into_response())
}

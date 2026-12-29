use super::db::RowAssignment;
use super::*;
use axum::extract::Query;
use maud::{Markup, html};

pub(super) fn confirmation(
    id: &str,
    head: i32,
    date: NaiveDate,
    s: &TeamPlanningSettings,
    warnings: &[String],
) -> Response {
    let mut r = pages::layout(
        "Confirmer les horaires",
        html! {
            h1{"Confirmer la révision"}
            section{ul{@for w in warnings{li{(w)}}}
                form method="post" action=(route(id)){
                    input type="hidden" name="action" value="revision";
                    input type="hidden" name="effectiveFrom" value=(date.to_string());
                    input type="hidden" name="expectedVersion" value=(head);
                    input type="hidden" name="settings" value=(json!(s).to_string());
                    button name="confirm" value="true"{"Confirmer et enregistrer"}
                }
                p{a href=(route(id)){"Revenir sans enregistrer"}}
            }
        },
        true,
    );
    *r.status_mut() = StatusCode::CONFLICT;
    r
}
fn assignment_form(
    team: &str,
    people: &[(String, String)],
    settings: &TeamPlanningSettings,
    start: NaiveDate,
    existing: Option<&RowAssignment>,
) -> Markup {
    let a = existing.map(|row| &row.data);
    html! {
        form method="post" action=(route(team)){
            @if let Some(row)=existing{
                input type="hidden" name="id" value=(&row.id);
                input type="hidden" name="expectedVersion" value=(row.version);
            }
            label{"Personne" select name="userId" required{
                option value=""{"Choisir"}
                @for (id,name) in people{option value=(id) selected[a.is_some_and(|a|&a.user_id==id)]{(name)}}
            }}
            label{"Du" input type="date" name="startDate" value=(start.to_string()) required;}
            label{"Au inclus, facultatif" input type="date" name="endDate" value=[a.and_then(|a|a.end_date).map(|d|d.to_string())];}
            label{"Poste" select name="positionCode" required{
                @for p in &settings.positions{option value=(&p.code) selected[a.is_some_and(|a|a.position_code==p.code)]{(&p.label)}}
            }}
            label{"Cycle" select name="cycleCode"{
                option value=""{"Cycle par défaut"}
                @for cycle in settings.named_cycles.iter().flatten(){option value=(&cycle.code) selected[a.is_some_and(|a|a.cycle_code.as_ref()==Some(&cycle.code))]{(&cycle.label)}}
            }}
            label{"Décalage en jours depuis le début du cycle" input name="offset" type="number" min="0" max="83" value=(a.map_or(0,|a|a.offset)) required;}
            button name="action" value="assignment"{"Enregistrer l’affectation"}
        }
    }
}
#[derive(serde::Deserialize)]
pub(in crate::web) struct Options {
    date: Option<String>,
}
pub(in crate::web) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(team): Path<String>,
    Query(q): Query<Options>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let body = content(&app, u, team, q.date, true).await?;
    Ok(pages::layout("Organisation de l’équipe", body, true))
}
pub(in crate::web) async fn content(
    app: &App,
    u: User,
    team: String,
    date: Option<String>,
    standalone: bool,
) -> Result<maud::Markup> {
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let access = db::require(&mut tx, &u, &team, true).await?;
    let features = store::team_features(&mut tx, &u.org, &team).await?;
    let revs = db::revisions(&mut tx, &u.org, &team).await?;
    let assignments = db::assignments(&mut tx, &u.org, &team, None, None).await?;
    let people = db::people(&mut tx, &u.org, &team).await?;
    let skills = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,name FROM "Skill" WHERE "organizationId"=$1 AND active ORDER BY name,id"#,
    )
    .bind(&u.org)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let tomorrow = Utc::now().with_timezone(&u.zone).date_naive().succ_opt().ok_or_else(Problem::internal)?;
    let start = date.as_deref().filter(|s| !s.is_empty()).map(civil).transpose()?.unwrap_or(tomorrow);
    let default = default_team_planning_settings(start, Some(u.zone.name()));
    let settings = planning_settings_at(&revs, start).unwrap_or(&default);
    let enabled = features.enabled.get("team_planning") == Some(&true);
    Ok(html! {
        @if standalone{
            a.back href="/admin/equipes"{(icons::icon("ArrowLeft"))"Équipes"}
            h1{"Organisation · "(&access.name)}
            p{"Horaires, cycles, postes et besoins de couverture, applicables à partir d’une date choisie."}
            nav.rotation-links aria-label="Réglages de l’équipe"{
                a href=(format!("/admin/equipes/{team}/configuration")){"Configuration guidée"}
                a href=(format!("/admin/equipes/{team}/rotations")){"Groupes de rotation"}
                a href=(format!("/planning-equipe?equipe={team}")){"Ouvrir le planning"}
            }
            nav.roster-steps aria-label="Étapes de l’organisation"{
                a href="#organisation"{span{"1"}"Organisation"} a href="#horaires"{span{"2"}"Horaires et rotation"} a href="#besoins"{span{"3"}"Besoins et repères"}
            }
        }@else{p{a href=(format!("/admin/equipes/{team}/rotations")){"Groupes de rotation"}}}
        section.roster-editor id="organisation"{
            @let with_history=!revs.is_empty() || date.is_some();
            @let history=html!{details.revision-history open[with_history]{
            summary{"Horaires et couverture"}
            form method="get" action=(route(&team)){
                label{"Réglages applicables au" input name="date" type="date" value=(start.to_string()) required;}
                button.secondary{"Afficher"}
            }
            @if !revs.is_empty(){
                h3{"Historique des révisions"}
                ul{@for r in revs.iter().rev(){
                    li{a href=(format!("{}?date={}",route(&team),r.effective_from)){"Version "(r.version)" · "(pages::date_fr(&r.effective_from.to_string()))}}
                }}
            }
            @if planning_settings_at(&revs,start).is_err(){p{"Aucune révision à cette date. Le formulaire propose les horaires de bureau."}}
            }};
            @if with_history{(&history)}
            (editor::form(&team,db::head(&revs),start.max(tomorrow),settings,&skills))
            @if !with_history{(&history)}
            p{a href=(format!("/admin/badgeuses?teamId={team}")){"Paramètres de la badgeuse"}}
        }
        section{
            h2{"Affectations aux cycles"}
            @if enabled{
                p id="roster-pending" role="status" hidden{"Enregistrez les horaires modifiés avant de mettre à jour les affectations. Les affectations utilisent les horaires déjà enregistrés."}
            }
            @if !enabled{p{"Le planning est désactivé pour cette équipe."}}
            @else if let Ok(config)=planning_settings_at(&revs,start.max(tomorrow)){
                details{summary{"Nouvelle affectation"}(assignment_form(&team,&people,config,start.max(tomorrow),None))}
            }@else{p{"Enregistrez d’abord les horaires applicables au début du cycle."}}
            @for row in &assignments{
                @let person=people.iter().find(|p|p.0==row.data.user_id);
                details{
                    summary{(person.map_or("Ancien membre",|p|&p.1))" · "(&row.data.position_code)" · "(pages::date_fr(&row.data.start_date.to_string()))
                       @if let Some(end)=row.data.end_date{" – "(pages::date_fr(&end.to_string()))}
                    }
                    p{"Cycle "(row.data.cycle_code.as_deref().unwrap_or("par défaut"))" · Décalage de "(row.data.offset)" jour(s)"}
                    @if enabled && person.is_some() && let Ok(config)=planning_settings_at(&revs,row.data.start_date){
                       (assignment_form(&team,&people,config,row.data.start_date,Some(row)))
                    }
                }
            }
        }
    })
}

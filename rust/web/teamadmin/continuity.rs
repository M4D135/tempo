use super::*;
use maud::html;
const PATH: &str = "/admin/continuite";
async fn assigned(tx: &mut PgConnection, u: &User, id: Option<&str>) -> Result<Vec<Team>> {
    if !acl::effective(tx, u).await?.contains("coverage.rule.manage.assigned") {
        return Err(Problem::denied("La gestion des règles de continuité nécessite une autorisation."));
    }
    Ok(load(tx, u, id)
        .await?
        .into_iter()
        .filter(|t| {
            t.active
                && crate::teams::can_manage_assigned_team_rule_ids(
                    &u.id,
                    t.manager_id.as_deref(),
                    &t.editors.iter().map(|e| e.user_id.clone()).collect::<Vec<_>>(),
                )
        })
        .collect())
}
pub(in crate::web) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    let teams = assigned(&mut tx, &u, None).await?;
    tx.commit().await?;
    Ok(pages::layout(
        "Continuité d’activité",
        html! {
            (crate::web::pages::back_to_admin())h1{"Continuité d’activité"}
            p{"Réglez les seuils des activités dont vous êtes responsable ou suppléant."}
            @if teams.is_empty(){
                div.empty-mail.continuity-empty{
                    div.empty-icon{(crate::web::icons::icon("ShieldCheck"))}
                    h2{"Aucune activité assignée"}
                    p{"Un administrateur peut vous désigner responsable ou suppléant d’une activité."}
                }
            }
            @for t in &teams{
                section{h2{(views::badge(t))(&t.name)}
                    @if t.manager_id.as_deref()==Some(&u.id){p{"Responsable de l’équipe"}}
                    @for e in &t.editors{@if e.user_id==u.id{p{@if e.role=="OWNER"{"Référent de continuité"}@else{"Suppléant de continuité"}}}}
                    form method="post" action=(PATH){
                        input type="hidden" name="teamId" value=(&t.id);
                        (views::coverage(Some(t)))
                        button{"Enregistrer la règle"}
                    }
                }
            }
        },
        true,
    ))
}
pub(in crate::web) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool,&(u,f),|tx,(u,f)|Box::pin(async move{
        let team=f.text("teamId",128,true)?;
        let (n,pct,threshold,mode)=rule(f)?;
        clocking::lock_team_operations(tx,&u.org,team,&[&u.id]).await?;
        if assigned(tx,u,Some(team)).await?.is_empty(){return Err(Problem::denied("Cette équipe ne vous est pas assignée ou n’est plus active."))}
        let count=sqlx::query(r#"UPDATE "Team" SET "minimumAvailable"=$3,"minimumAvailablePercent"=$4,"coverageThresholdType"=$5::text::"CoverageThresholdType","coverageMode"=$6::text::"RuleMode" WHERE id=$1 AND "organizationId"=$2 AND active"#)
            .bind(team).bind(&u.org).bind(n).bind(pct).bind(threshold).bind(mode).execute(&mut *tx).await?.rows_affected();
        if count!=1{return Err(planstore::missing())}
        notify::audit(tx,&u.org,Some(&u.id),"team.continuity_rule.update","team",team,json!({"minimumAvailable":n,"minimumAvailablePercent":pct,"thresholdType":threshold,"mode":mode})).await?;
        Ok(Redirect::to(PATH).into_response())
    })).await
}

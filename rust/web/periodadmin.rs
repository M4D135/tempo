use super::fields::Fields;
use super::*;
use axum::{Form, response::Redirect};
use maud::{Markup, html};
use sqlx::{PgConnection, Row};

const MODES: [(&str, &str); 3] = [("OFF", "Désactivé"), ("WARN", "Avertir"), ("BLOCK", "Bloquer")];
pub(super) fn modes(mode: &str) -> Markup {
    html! {label{"Mode de couverture" select name="mode"{
        @for (key,label) in MODES{
            option value=(key) selected[mode==key]{(label)}
        }
    }}}
}
pub(super) fn mode(f: &Fields) -> Result<&str> {
    match f.get("mode") {
        m @ ("OFF" | "WARN" | "BLOCK") => Ok(m),
        _ => Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_mode", "Règle inconnue.")),
    }
}
async fn access(tx: &mut PgConnection, u: &User) -> Result<()> {
    if !acl::effective(tx, u).await?.contains("period.manage") {
        return Err(Problem::denied("La gestion des périodes sensibles nécessite une autorisation."));
    }
    Ok(())
}
#[derive(Default)]
struct Period {
    id: String,
    title: String,
    description: String,
    start: String,
    end: String,
    mode: String,
    active: bool,
    teams: Vec<String>,
}
fn summary(p: &Period, teams: &[(String, String, bool)]) -> Markup {
    let names =
        teams.iter().filter(|(id, _, _)| p.teams.contains(id)).map(|(_, name, _)| name.as_str()).collect::<Vec<_>>();
    let mode = MODES.iter().find(|(code, _)| p.mode == *code).map_or(p.mode.as_str(), |(_, label)| *label);
    html! {
        section.period-summary {
            div.period-title{
                h3{(&p.title)}
                @if !p.active{span.period-status{"Inactive"}}
                span{(pages::date_fr(&p.start))" — "(pages::date_fr(&p.end))}
            }
            @if !p.description.is_empty(){p{(&p.description)}}
            div.period-scope {
                div{"Couverture : " span.period-status data-mode=(&p.mode){(mode)}}
                div{"Équipes : "
                    @if names.is_empty(){em{"Toutes"}}
                    @else{span{(names[..names.len().min(3)].join(", "))@if names.len()>3{" +"(names.len()-3)}}}
                }
            }
        }
    }
}
pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    access(&mut tx, &u).await?;
    let teams = sqlx::query_as::<_, (String, String, bool)>(
        r#"SELECT id,name,active FROM "Team" WHERE "organizationId"=$1 ORDER BY name,id"#,
    )
    .bind(&u.org)
    .fetch_all(&mut *tx)
    .await?;
    let rows=sqlx::query(r#"SELECT p.id,p.title,coalesce(p.description,'') description,p."startDate",p."endDate",p.mode::text,p.active,ARRAY(SELECT t.id FROM "SensitivePeriodTeam" a JOIN "Team" t ON a."teamId"=t.id WHERE a."sensitivePeriodId"=p.id AND t."organizationId"=p."organizationId") teams FROM "SensitivePeriod" p WHERE p."organizationId"=$1 ORDER BY p."startDate",p.id"#).bind(&u.org).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let mut periods = vec![Period { mode: "WARN".to_owned(), active: true, ..Default::default() }];
    for r in rows {
        periods.push(Period {
            id: r.try_get("id")?,
            title: r.try_get("title")?,
            description: r.try_get("description")?,
            start: r.try_get("startDate")?,
            end: r.try_get("endDate")?,
            mode: r.try_get("mode")?,
            active: r.try_get("active")?,
            teams: r.try_get("teams")?,
        })
    }
    Ok(pages::layout(
        "Périodes sensibles",
        html! {
            (crate::web::pages::back_to_admin()) h1{"Périodes sensibles"}
            p{"Définissez les périodes où la couverture est renforcée."}
            div.editor-pick.sensitive-periods role="group" aria-label="Période à modifier"{
            @for p in &periods{
                label{input type="radio" name="sensitive-panel" checked[p.id.is_empty()] value=(&p.id);
                    @if p.id.is_empty(){"Nouvelle période sensible"}@else{(&p.title)}
                }
                section.editor-card{
                    h3{@if p.id.is_empty(){"Nouvelle période sensible"}@else{(&p.title)" · "(pages::date_fr(&p.start))" – "(pages::date_fr(&p.end))}}
                    form method="post" action="/admin/periodes"{
                        input type="hidden" name="id" value=(&p.id);
                        label{"Titre" input name="title" value=(&p.title) maxlength="120" required;}
                        label{"Description" textarea name="description" maxlength="600" placeholder="Optionnel"{(&p.description)}}
                        div.dates-pair{label{"Début" input type="date" name="startDate" value=(&p.start) required;}
                        label{"Fin" input type="date" name="endDate" value=(&p.end) required;}}
                        (modes(&p.mode))
                        label{input type="checkbox" name="active" checked[p.active];"Active"}
                        fieldset.holders{legend{"Équipes concernées"}
                            @for (id,name,active) in &teams{
                               @if *active || p.teams.contains(id){label{input type="checkbox" name="teamIds" value=(id) checked[p.teams.contains(id)];" "(name)@if !*active{" · inactive"}}}
                            }
                            p{"Laissez vide pour appliquer à toutes les équipes."}
                        }
                        div.period-actions{
                            button type="submit"{(if p.id.is_empty(){"Créer"}else{"Enregistrer"})}
                            a href="/admin/periodes"{"Annuler"}
                        }
                    }
                }}
            }
            @if periods.len()==1{
                section.period-summary.empty{
                    h3{"Aucune période sensible"}
                    p{"Ajoutez vos premières périodes ci-dessus : mise en production, gel des changements, clôture…"}
                }
            } @else{
                @for period in &periods[1..]{(summary(period,&teams))}
            }
        },
        true,
    ))
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool,&(u,f),|tx,(u,f)|Box::pin(async move{
        access(tx,u).await?;
        let title=f.text("title",120,true)?;
        let description=f.text("description",600,false)?;
        let (start,end)=(f.get("startDate"),f.get("endDate"));
        if !crate::people::is_valid_iso_date(start)||!crate::people::is_valid_iso_date(end)||start>end{
            return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY,"invalid_period","Vérifiez la période et l’ordre des dates."))
        }
        let teams=f.ids("teamIds");
        let n=sqlx::query_scalar::<_,i64>(r#"SELECT count(*) FROM "Team" WHERE "organizationId"=$1 AND id=ANY($2)"#).bind(&u.org).bind(&teams).fetch_one(&mut *tx).await?;
        if n!=teams.len() as i64{return Err(Problem::denied("Une équipe est introuvable dans cette organisation."))}
        let (sql,id,event)=if f.get("id").is_empty(){
          (r#"INSERT INTO "SensitivePeriod"(id,"organizationId",title,description,"startDate","endDate",mode,active) VALUES($1,$2,$3,NULLIF($4,''),$5,$6,$7::text::"RuleMode",$8)"#,Uuid::new_v4().simple().to_string(),"sensitive_period.create")
        }else{
          (r#"UPDATE "SensitivePeriod" SET title=$3,description=NULLIF($4,''),"startDate"=$5,"endDate"=$6,mode=$7::text::"RuleMode",active=$8 WHERE id=$1 AND "organizationId"=$2"#,f.get("id").to_owned(),"sensitive_period.update")
        };
        let n=sqlx::query(sql).bind(&id).bind(&u.org).bind(title).bind(description).bind(start).bind(end).bind(mode(f)?).bind(f.enabled("active")).execute(&mut *tx).await?.rows_affected();
        if n!=1{return Err(Problem::rule(StatusCode::NOT_FOUND,"not_found","Période introuvable."))}
        sqlx::query(r#"DELETE FROM "SensitivePeriodTeam" WHERE "sensitivePeriodId"=$1"#).bind(&id).execute(&mut *tx).await?;
        sqlx::query(r#"INSERT INTO "SensitivePeriodTeam"("sensitivePeriodId","teamId") SELECT $1,id FROM "Team" WHERE "organizationId"=$2 AND id=ANY($3)"#).bind(&id).bind(&u.org).bind(teams).execute(&mut *tx).await?;
        notify::audit(tx,&u.org,Some(&u.id),event,"sensitive_period",&id,json!({"title":title})).await
    })).await?;
    Ok(Redirect::to("/admin/periodes"))
}

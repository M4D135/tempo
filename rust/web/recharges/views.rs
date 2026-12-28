use super::preview::{Preview, Target};
use super::*;
fn targets(list: &[Target], qty: f64) -> Markup {
    let count = list.iter().filter(|t| t.reason.is_none()).count();
    html! {
        p{(count)" bénéficiaire(s) × "(qty)" jour(s) · "(count as f64*qty)" j"}
        ul{@for t in list{li{(&t.name) @if let Some(reason)=t.reason{" · ignoré, "(reason)}}}}
    }
}
pub(super) fn catchup(p: &Program, date: NaiveDate, c: &run::CatchUp) -> Markup {
    html! {
        h1{"Rattraper la recharge du "(date)}p{(&p.draft.name)" · exercice "(c.year)" · "(c.count)" déjà crédité(s)"}
        (targets(&c.targets,c.quantity))
        @if c.targets.iter().any(|t|t.reason.is_none()){
            form.form.recharge-form method="post" action=(PATH){
                input type="hidden" name="action" value="catchup";
                input type="hidden" name="id" value=(&p.id);
                input type="hidden" name="occurrenceDate" value=(date);
                input type="hidden" name="previewHash" value=(&c.hash);
                label{"Motif du rattrapage" textarea name="reason" maxlength="500"{}}
                button name="confirm" value="1"{"Confirmer le rattrapage"}
            }
        }
    }
}
pub(super) fn preview(kind: &str, p: Option<&Program>, d: &Draft, c: &Preview, reason: Option<&str>) -> Markup {
    html! {
        h1{"Aperçu de la recharge"}h2{(&d.name)}
        @if let Some(day)=c.next{p{"Prochaine échéance le "(day)" · exercice "(c.set.year)}}
        @if let Some(msg)=&c.blocked{p{(msg)}}
        @if !c.locked.is_empty(){p{"Exécution déjà enregistrée. Impossible de changer " (c.locked.join(", "))"."}}
        @if c.warning{p{"Ce type bénéficie déjà d’une acquisition mensuelle. Vérifiez le cumul."}}
        @if c.set.closeout.as_deref()==Some("PENDING"){p{"La clôture est en cours. Les crédits seront différés."}}
        (targets(&c.set.recipients,d.quantity))
        @for (_,name) in &c.set.inactive{p{(name)" · compte inactif"}}
        details{summary{"Échéances sur les 400 prochains jours"}ul{@for day in &c.dates{
            li{(day) @if let Ok(Some(note))=day_clamp_note(&d.spec,chrono::Datelike::year(day),chrono::Datelike::month(day)){" · "(note)}}
        }}}
        @if c.past_count>0{p{(c.past_count)" échéance(s) passée(s), sans crédit automatique."}ul{@for d in &c.past{li{(d)}}}}
        @if c.locked.is_empty() && (kind!="activation" || c.blocked.is_none()){
            form method="post" action=(PATH){
                input type="hidden" name="action" value=(kind);
                input type="hidden" name="previewHash" value=(&c.hash);
                @if let Some(p)=p{input type="hidden" name="id" value=(&p.id);}
                @if kind=="activation"{
                    @if let Some(s)=reason{input type="hidden" name="reason" value=(s);}
                }@else if let Value::Object(data)=d.canonical(){
                    @for (k,v) in data{@match v{
                        Value::String(s)=>input type="hidden" name=(k) value=(s);,
                        Value::Number(n)=>input type="hidden" name=(k) value=(n);,
                        Value::Array(ids)=>{@for id in ids{input type="hidden" name=(k) value=(id.as_str().unwrap_or_default());}},
                        _=>{}
                    }}
                }
                button name="confirm" value="1"{@match kind{"activation"=>"Activer le programme","edit"=>"Confirmer les modifications",_=>"Créer en pause"}}
            }
        }
    }
}
struct Options {
    types: Vec<(String, String)>,
    teams: Vec<(String, String)>,
    users: Vec<(String, String)>,
}
fn editor(o: &Options, old: Option<&Program>) -> Markup {
    let draft = old.map(|p| &p.draft);
    let spec = draft.map(|d| &d.spec);
    let selected = draft.and_then(|d| d.user_ids.as_deref()).unwrap_or_default();
    html! {
        form.form.recharge-form method="post" action=(PATH){
            @if let Some(p)=old{input type="hidden" name="id" value=(&p.id);}
            label{"Nom" input required maxlength="120" name="name" value=(draft.map_or("",|d|&d.name));}
            label{"Type de congé" select name="leaveTypeId" required{@for (id,name) in &o.types{
                option value=(id) selected[draft.is_some_and(|d|d.leave_type_id==*id)]{(name)}
            }}}
            @let reason=draft.and_then(|d|d.reason.as_deref()).unwrap_or_default();
            label.recharge-reason{"Motif (visible dans le grand livre)"
                @if reason.contains(['\n','\r']){
                    textarea rows="3" maxlength="500" name="reason"{(reason)}
                }@else{
                    input name="reason" placeholder="Ex. : solde initial 2026, accord d’entreprise…" maxlength="500" value=(reason);
                }
            }
            label{"Cadence" select name="cadence"{
                @for (k,name) in [("ONCE","Ponctuelle"),("MONTHLY","Mensuelle"),("YEARLY","Annuelle")]{
                    option value=(k) selected[spec.map_or(k=="MONTHLY",|s|json!(s.cadence)==k)]{(name)}
                }
            }}
            label{"Première attribution" input type="date" name="firstDate" value=[spec.map(|s|s.first_date)] required;}
            label{"Fin (optionnelle)" input type="date" name="endDate" value=[spec.and_then(|s|s.end_date)];}
            label{span.month-day{"Jour du mois (1–31)"} span.year-day{"Jour annuel (1–31)"} input type="number" name="dayOfMonth" min="1" max="31" value=[spec.map_or(Some(15),|s|s.day_of_month)];}
            label{"Mois de la recharge annuelle" input type="number" name="monthOfYear" min="1" max="12" value=[spec.map_or(Some(1),|s|s.month_of_year)];}
            label{"Quantité (jours)" input type="number" step="0.5" min="0.5" max="365" required name="quantity" value=(draft.map_or(2.,|d|d.quantity));}
            label{"Portée" select name="scope"{
                @for (k,name) in [("ALL_ACTIVE","Tous les actifs"),("TEAM","Une équipe"),("USERS","Personnes choisies")]{
                    option value=(k) selected[draft.is_some_and(|d|json!(d.scope)==k)]{(name)}
                }
            }}
            label{"Équipe" select name="teamId"{option value=""{"Choisir"}@for (id,name) in &o.teams{
                option value=(id) selected[draft.and_then(|d|d.team_id.as_ref())==Some(id)]{(name)}
            }}}
            details{summary{"Sélection de personnes"}@for (id,name) in &o.users{
                label{input type="checkbox" name="userIds" value=(id) checked[selected.contains(id)];(name)}
            }}
            div.recharge-actions{
                button.secondary name="action" value=(if old.is_some(){"edit"}else{"create"}){"Prévisualiser"}
                button type="button" disabled { @if old.is_some(){"Enregistrer les modifications"}@else{"Créer (en pause)"} }
                p{"Lancez ou relancez l’aperçu : la confirmation est verrouillée sur la saisie exacte."}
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
    rights(&mut tx, &u.org, &u.id, true).await?;
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    let options=Options{
        types:sqlx::query_as(r#"SELECT id,label FROM "LeaveType" WHERE "organizationId"=$1 AND active ORDER BY label"#).bind(&u.org).fetch_all(&mut *tx).await?,
        teams:sqlx::query_as(r#"SELECT id,name FROM "Team" WHERE "organizationId"=$1 AND active ORDER BY name"#).bind(&u.org).fetch_all(&mut *tx).await?,
        users:sqlx::query_as(r#"SELECT id,coalesce("displayName",trim("firstName"||' '||"lastName")) FROM "User" WHERE "organizationId"=$1 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY "firstName","lastName""#).bind(&u.org).fetch_all(&mut *tx).await?,
    };
    let programs=sqlx::query_as::<_,(Value,String)>(r#"SELECT to_jsonb(p),t.label FROM "RechargeProgram" p JOIN "LeaveType" t ON t.id=p."leaveTypeId" AND t."organizationId"=p."organizationId"
        WHERE p."organizationId"=$1 ORDER BY p."createdAt" DESC,p.id"#)
        .bind(&u.org).fetch_all(&mut *tx).await?.into_iter().map(|(v,label)|serde_json::from_value::<Program>(v).map(|p|(p,label)).map_err(|_|Problem::internal())).collect::<Result<Vec<_>>>()?;
    let runs = sqlx::query_as::<_, (String, String, String, i32, i32, i32, i32)>(
        r#"SELECT "programId","occurrenceDate",status,posted,skipped,failed,"programVersion" FROM "RechargeRun"
        WHERE "organizationId"=$1 ORDER BY "occurrenceDate" DESC,id DESC LIMIT 200"#,
    )
    .bind(&u.org)
    .fetch_all(&mut *tx)
    .await?;
    let admin =
        sqlx::query_scalar::<_, bool>(r#"SELECT "isSuperAdmin" FROM "User" WHERE "organizationId"=$1 AND id=$2"#)
            .bind(&u.org)
            .bind(&u.id)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    let timer = if admin { crate::web::jobalerts::get_scheduled_tasks(&app.config.pool, &u).await.ok() } else { None };
    Ok(pages::layout(
        "Programmes de recharge",
        html! {
            h1{"Programmes de recharge"}
            p{"Crédits récurrents planifiés. OFF par défaut : un programme ne crédite qu’une fois activé, et le minuteur reste non activé tant que l’exploitation ne l’a pas allumé."}
            section.recharge-state{
                h2{"Minuteur d’exécution"}
                @if let Some(view)=timer{
                    @if let Some(task)=view.tasks.iter().find(|t| t.job == crate::jobs::JobName::Recharge && t.available) {
                        @if task.enabled && task.active{
                            p{"Minuteur activé : les occurrences échues sont exécutées automatiquement."}
                        } @else {
                            p{"Minuteur désactivé ("(&task.state)") : les programmes actifs ne créditeront qu’après activation explicite du minuteur."}
                        }
                    } @else{
                        p{"Minuteur non installé ou verrouillé : les programmes actifs ne seront pas exécutés tant que l’unité tempo-recharge.timer n’est pas installée."}
                    }
                } @else {
                    p{"État du minuteur indisponible dans cet environnement. Seule l’exploitation peut activer le minuteur de recharge."}
                }
                @if admin{a href="/admin/taches"{"Piloter les tâches"}}
            }
            h2.recharge-heading{"Nouveau programme"}
            section.recharge-editor{(editor(&options,None))}
            h2.recharge-heading{"Programmes"}
            @if programs.is_empty(){
                div.empty-mail{
                    (crate::web::icons::icon("EmptyTray"))
                    h2{"Aucun programme"}
                    p{"Créez un premier programme ci-dessus, vérifiez l’aperçu serveur, puis activez-le."}
                }
            }
            @for (p,label) in &programs{
                @let active=p.status=="ACTIVE";
                section{
                    h2{(&p.draft.name)" · "@if active{"Actif"}@else{"En pause"}}
                    p{(label)" · "(p.draft.quantity)" j · version "(p.version)}
                    @if let Ok(Some(next))=next_occurrence(&p.draft.spec,today,None){p{"Prochaine échéance le "(next)}}
                    details{summary{"Modifier le programme"}(editor(&options,Some(p)))}
                    form method="post" action=(PATH){
                        input type="hidden" name="id" value=(&p.id);
                        label{"Motif facultatif" input name="reason" maxlength="500";}
                        @if active{button name="action" value="pause"{"Mettre en pause"}}
                        @else{button name="action" value="activation"{"Prévisualiser l’activation"}}
                    }
                    details{summary{"Historique des échéances"}
                        @for (_,day,status,n,skipped,failed,version) in runs.iter().filter(|r|r.0==p.id){
                            p{(day)" · version "(version)" · "(status)" · "(n)" crédit(s), "(skipped)" ignoré(s), "(failed)" échec(s)"}
                            @if active && is_recharge_run_replayable(status){
                                form method="post" action=(PATH){
                                    input type="hidden" name="id" value=(&p.id);
                                    input type="hidden" name="occurrenceDate" value=(day);
                                    button name="action" value="catchup"{"Prévisualiser le rattrapage"}
                                }
                            }
                        }
                    }
                }
            }
            p{a href="/admin/soldes"{"Gestion des soldes"}}
        },
        true,
    ))
}

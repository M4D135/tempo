//! Administration des exercices, de l’acquisition et des clôtures.
use super::*;
use crate::{accrual::Catchup, period::Period};
use axum::{Form, response::Redirect};
use chrono::{NaiveDate, Utc};
use maud::{Markup, html};
use serde::Deserialize;
use sqlx::{PgConnection, Row};

const POLICY: &str = "/admin/periode-conges";
const CLOSE: &str = "/admin/cloture";
fn invalid(code: &'static str, text: &'static str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, code, text)
}
async fn has_history(tx: &mut PgConnection, org: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "LeaveBalanceAccount" a JOIN "User" u ON u.id=a."userId" WHERE u."organizationId"=$1)
    OR EXISTS(SELECT FROM "CloseoutRun" WHERE "organizationId"=$1)
    OR EXISTS(SELECT FROM "LeaveEntitlementCase" WHERE "organizationId"=$1)"#).bind(org).fetch_one(tx).await?)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Settings {
    start_month: u32,
    start_day: u32,
    inactivity_projection_months: u32,
    confirm_period_change: Option<String>,
}
pub(super) async fn save_period(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Settings>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    let period = Period { start_month: f.start_month, start_day: f.start_day };
    if !period.valid() {
        return Err(invalid("invalid_period", "Choisissez une date valable chaque année, hors 29 février."));
    }
    if !(1..=12).contains(&f.inactivity_projection_months) {
        return Err(invalid("invalid_projection", "L’alerte sans congé se règle de 1 à 12 mois."));
    }
    store::serializable(&app.config.pool,&(u,f,period),|tx,(u,f,period)|Box::pin(async move{
        let mut data:Value=sqlx::query_scalar(r#"SELECT settings FROM "Organization" WHERE id=$1 FOR UPDATE"#)
          .bind(&u.org).fetch_one(&mut *tx).await?;
        if !acl::effective(tx,u).await?.contains("leaveperiod.manage"){return Err(Problem::denied("Accès refusé."));}
        if *period!=Period::parse(&data){
            if f.confirm_period_change.as_deref()!=Some("on"){return Err(invalid("confirmation_required","Confirmez cette période commune à tous les types de congés."));}
            if has_history(tx,&u.org).await?{return Err(Problem::rule(StatusCode::CONFLICT,"period_has_history","Des comptes, clôtures ou dossiers de droits existent déjà. Un changement nécessite une migration contrôlée des droits."));}
        }
        let limited=|s:&Value|json!({"leavePeriod":s["leavePeriod"],"inactivityProjectionMonths":s["inactivityProjectionMonths"]});
        let before=limited(&data);
        if !data.is_object(){data=json!({});}
        data["leavePeriod"]=json!(period);
        data["inactivityProjectionMonths"]=json!(f.inactivity_projection_months);
        sqlx::query(r#"UPDATE "Organization" SET settings=$2,"updatedAt"=now() AT TIME ZONE 'UTC' WHERE id=$1"#).bind(&u.org).bind(&data).execute(&mut *tx).await?;
        notify::audit(tx,&u.org,Some(&u.id),"period.update","organization",&u.org,json!({"before":before,"after":limited(&data)})).await
    })).await?;
    Ok(Redirect::to(POLICY))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Rate {
    policy_id: String,
    accrual_rate: f64,
    valid_from: NaiveDate,
    valid_to: String,
    confirm_validity: Option<String>,
}
pub(super) async fn save_rate(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Rate>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    if !accrual::valid_rate(f.accrual_rate) {
        return Err(invalid("invalid_accrual_rate", "Le taux doit être compris entre 0 et 31 jours, par pas de 0,5."));
    }
    let end = if f.valid_to.is_empty() {
        None
    } else {
        Some(f.valid_to.parse::<NaiveDate>().map_err(|_| invalid("invalid_date", "Date invalide."))?)
    };
    if end.is_some_and(|d| d < f.valid_from) {
        return Err(invalid("invalid_range", "La fin précède le début."));
    }
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    if (f.valid_from > today || end.is_some_and(|e| e < today)) && f.confirm_validity.as_deref() != Some("on") {
        return Err(invalid(
            "confirmation_required",
            "Cette période exclut aujourd’hui. Confirmez le refus des absences hors période.",
        ));
    }
    store::serializable(&app.config.pool, &(u, f, end), |tx, (u, f, end)| {
        Box::pin(async move {
            if !acl::effective(tx, u).await?.contains("accrual.manage") {
                return Err(Problem::denied("Accès refusé."));
            }
            let res = sqlx::query(
                r#"UPDATE "LeavePolicy" p SET "accrualRate"=NULLIF($3::float8,0)::numeric,"validFrom"=$4,"validTo"=$5
           FROM "LeaveType" l WHERE p.id=$1 AND p."leaveTypeId"=l.id AND l."organizationId"=$2"#,
            )
            .bind(&f.policy_id)
            .bind(&u.org)
            .bind(f.accrual_rate)
            .bind(f.valid_from.to_string())
            .bind(end.map(|d| d.to_string()))
            .execute(&mut *tx)
            .await?;
            if res.rows_affected() != 1 {
                return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Politique inconnue."));
            }
            notify::audit(
                tx,
                &u.org,
                Some(&u.id),
                "policy.accrual.update",
                "leave_policy",
                &f.policy_id,
                json!({"accrualRate":f.accrual_rate,"validFrom":f.valid_from,"validTo":end}),
            )
            .await
        })
    })
    .await?;
    Ok(Redirect::to(POLICY))
}
async fn period_forms(c: &Config, u: &User) -> Result<Markup> {
    let mut conn = c.pool.acquire().await?;
    let permissions = acl::effective(&mut conn, u).await?;
    let edit = permissions.contains("leaveperiod.manage");
    let credit = permissions.contains("accrual.manage");
    if !edit && !credit {
        return Err(Problem::denied("Accès refusé."));
    }
    let (data, zone): (Value, String) = sqlx::query_as(r#"SELECT settings,timezone FROM "Organization" WHERE id=$1"#)
        .bind(&u.org)
        .fetch_one(&mut *conn)
        .await?;
    let today = Utc::now().with_timezone(&zone.parse::<chrono_tz::Tz>().map_err(|_| Problem::internal())?).date_naive();
    let period = Period::parse(&data);
    let (start, end) = period.bounds(period.year(today)).map_err(|_| Problem::internal())?;
    let locked = has_history(&mut conn, &u.org).await?;
    let mut options = Vec::new();
    let mut policies = Vec::new();
    let mut people = Vec::new();
    if credit {
        let rows = sqlx::query(
            r#"SELECT p.id,p.name,p."validFrom",p."validTo",p."accrualRate"::float8,l.label,l.code,l.id AS kind,l.active
            FROM "LeavePolicy" p JOIN "LeaveType" l ON l.id=p."leaveTypeId" WHERE l."organizationId"=$1 AND p.active
            ORDER BY l."sortOrder",l.id,p.id"#,
        )
        .bind(&u.org)
        .fetch_all(&mut *conn)
        .await?;
        for r in rows {
            let kind: String = r.try_get("kind")?;
            let label: String = r.try_get("label")?;
            if r.try_get::<bool, _>("active")? && options.last().is_none_or(|(id, _): &(String, String)| id != &kind) {
                options.push((kind, label.clone()));
            }
            policies.push(html!{
                div.rate-line{
                    form method="post" action="/admin/periode-conges/taux"{
                        h3 title=(&label){(r.try_get::<&str,_>("code")?)" · "(r.try_get::<&str,_>("name")?)}
                        input type="hidden" name="policyId" value=(r.try_get::<&str,_>("id")?);
                        label{"Jours/mois" input type="number" step="0.5" min="0" max="31" name="accrualRate" value=(r.try_get::<Option<f64>,_>("accrualRate")?.unwrap_or_default()) required;}
                        label{"Valide depuis" input type="date" name="validFrom" value=(r.try_get::<Option<&str>,_>("validFrom")?.unwrap_or("1970-01-01")) required;}
                        label{"Jusqu’au" input type="date" name="validTo" value=(r.try_get::<Option<&str>,_>("validTo")?.unwrap_or(""));}
                        button{"Mettre à jour"}
                        label{input type="checkbox" name="confirmValidity";span{"Je confirme une période qui n’inclut pas aujourd’hui."}}
                    }
                }
            });
        }
        people=sqlx::query_as::<_,(String,String)>(r#"SELECT id,"firstName"||' '||"lastName" FROM "User" WHERE "organizationId"=$1 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY "lastName",id"#)
            .bind(&u.org).fetch_all(&mut *conn).await?;
    }
    let month = today.format("%Y-%m").to_string();
    Ok(html! {
        (crate::web::pages::back_to_admin())
            h1{"Période CP et acquisitions"}
        p{"Configure la période de référence et l’acquisition mensuelle des droits."}
        section.record.leave-period{
            h2{"Période de congés"}
            p.period-summary{
                "Exercice courant : " strong{(actions::range(&start.to_string(),&end.to_string())?)} ". "
                "Cette période est commune à tous les types de congés de l’organisation. Les soldes restent indicatifs et dépendent des règles paramétrées."
            }
            @if edit{
                form action=(POLICY) method="post"{
                    label{"Mois de début commun"
                        select name="startMonth" disabled[locked] required{
                            @for (month,name) in (1u32..).zip(crate::calendar::MONTH_NAMES){
                                option value=(month) selected[period.start_month==month]{(name)}
                            }
                        }
                    }
                    @if locked{input type="hidden" name="startMonth" value=(period.start_month);}
                    label{"Jour de début commun" input type="number" min="1" max="31" name="startDay" value=(period.start_day) readonly[locked] required;}
                    @if locked{p.meta{"Des comptes ou clôtures existent : la période est conservée. Un changement demande une migration contrôlée des droits."}}
                    @else{label{input type="checkbox" name="confirmPeriodChange";"Je confirme ce début commun à tous les types de congés (CP, RTT et autres), selon les règles applicables à mon organisation. Le 29 février n’est pas possible."}}
                    label{"Alerte sans congé (mois)" input type="number" min="1" max="12" name="inactivityProjectionMonths" value=(data["inactivityProjectionMonths"].as_u64().unwrap_or(3)) required;}
                    button{"Enregistrer"}
                }
            }
        }
        @if credit{
            section.record.acquisition{
                h2{"Acquisition mensuelle"}
                p{"La période de validité s’applique à toute la politique du type (prévenance, durée maximale, découvert, plafond de report) : une absence hors de cette période sera refusée."}
                @for form in policies{(form)}
            }
            section{
                h2{"Rattrapage des acquisitions"}
                p{"Le calcul utilise les personnes et types actuellement actifs et le taux en vigueur le premier jour de chaque mois. Il ne reconstitue ni les dates d’embauche, ni les temps partiels, ni les absences passées. Vérifiez les droits avant de confirmer."}
                p.meta{"12 mois et 500 lignes maximum. L’aperçu ne modifie aucun solde. Le rattrapage conserve les crédits existants et n’active aucune tâche automatique."}
                form method="post" action="/admin/periode-conges/rattrapage"{
                    label{"Du mois de" input type="month" name="fromMonth" value=(month) min="1970-01" max=(month) required;}
                    label{"Au mois de" input type="month" name="toMonth" value=(month) min="1970-01" max=(month) required;}
                    label{"Personne" select name="userId"{option value=""{"Toutes les personnes actives"}@for (id,name) in people{option value=(id){(name)}}}}
                    label{"Type" select name="leaveTypeId"{option value=""{"Tous les types avec acquisition"}@for (id,name) in options{option value=(id){(name)}}}}
                    button name="action" value="preview"{"Calculer l’aperçu"}
                }
            }
        }
    })
}
pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    Ok(pages::layout("Période CP et acquisitions", period_forms(&app.config, &u).await?, true))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreditForm {
    action: String,
    from_month: String,
    to_month: String,
    user_id: Option<String>,
    leave_type_id: Option<String>,
    hash: Option<String>,
    environment: Option<String>,
    confirmed: Option<String>,
}
pub(super) async fn catchup(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<CreditForm>,
) -> Result<Response> {
    let u = User::require(u)?;
    let c = &app.config;
    let input = Catchup {
        from_month: f.from_month,
        to_month: f.to_month,
        user_id: f.user_id.filter(|v| !v.is_empty()),
        leave_type_id: f.leave_type_id.filter(|v| !v.is_empty()),
    };
    let body = match f.action.as_str() {
        "preview" => {
            let p = accrual::preview_accrual_catchup(&c.pool, &u, &input, c.environment).await?;
            html! {
                h1{"Aperçu du rattrapage"}
                p role="status"{(p.ready)" crédits pour "(p.days.to_string().replace('.', ","))" jours · "(p.already_posted)" déjà inscrits · "(p.excluded)" exclus · Environnement "(&p.environment)}
                @if p.rows.is_empty(){p{"Aucune acquisition pour cette sélection."}}
                section aria-label="Détail des acquisitions à examiner"{
                    @for row in p.rows{
                        article{
                            div{
                                h3{(row.user_name)" · "(row.leave_type_label)}
                                p{(row.month)" · Taux "(row.quantity.to_string().replace('.', ","))" j"}
                                p{"Période de solde du "(row.period_start)" au "(row.period_end)}
                                @if row.policy_id.is_some(){
                                    p.meta{"Politique applicable · "(row.policy_valid_from.as_deref().unwrap_or("sans début"))" → "(row.policy_valid_to.as_deref().unwrap_or("sans fin"))}
                                }
                            }
                            b{(row.status.label())}
                        }
                    }
                }
                @if p.ready>0{
                    form method="post" action="/admin/periode-conges/rattrapage"{
                        input type="hidden" name="hash" value=(p.hash);
                        input type="hidden" name="environment" value=(p.environment);
                        input type="hidden" name="fromMonth" value=(input.from_month);
                        input type="hidden" name="toMonth" value=(input.to_month);
                        @if let Some(id)=input.user_id{input type="hidden" name="userId" value=(id);}
                        @if let Some(id)=input.leave_type_id{input type="hidden" name="leaveTypeId" value=(id);}
                        label{input type="checkbox" name="confirmed" required;"J’ai vérifié ces crédits pour l’environnement "(p.environment)"."}
                        button name="action" value="apply"{"Confirmer le rattrapage"}
                    }
                }
            }
        }
        "apply" => {
            let result = accrual::apply_accrual_catchup(
                &c.pool,
                &u,
                &input,
                f.hash.as_deref().unwrap_or_default(),
                f.environment.as_deref().unwrap_or_default(),
                f.confirmed.as_deref() == Some("on"),
                c.environment,
            )
            .await?;
            html! {
                h1{"Résultat du rattrapage"}
                p{(result.posted)" crédits inscrits · "(result.already_posted)" déjà inscrits · "(result.excluded)" exclus · "(result.failed)" en erreur"}
                @if result.failed>0{
                    p{"Recalculez l’aperçu pour reprendre les lignes restantes. Les crédits déjà inscrits ne seront pas doublés."}
                    @for row in result.failed_rows{
                        p{(row.user_name)" · "(row.month)" · "(row.leave_type_label)" · "
                            @match row.code.as_str(){
                                "accrual_preview_changed" => {"Règles ou compte modifiés."}
                                "forbidden" => {"Droit de gestion retiré."}
                                _ => {"Crédit non confirmé. Recalculez l’aperçu."}
                            }
                        }
                    }
                }
            }
        }
        _ => return Err(invalid("validation", "Action inconnue.")),
    };
    Ok(pages::layout("Rattrapage des acquisitions", html! {a href=(POLICY){"Période et acquisitions"}(body)}, true))
}
fn summary(t: &closeout::CloseYearResult) -> Markup {
    html! {p{(t.accounts)" comptes · "(t.expired)" avec expiration · "(t.carried)" avec report · "(t.debts)" avec dette · "(t.skipped)" ignorés"}}
}
#[derive(Deserialize)]
pub(super) struct ClosingForm {
    action: String,
    year: i32,
    confirmed: Option<String>,
}
pub(super) async fn closing_page(
    a: State<App>,
    u: Extension<Option<User>>,
    axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Result<Response> {
    closing(a, u, None, q.get("annee").and_then(|v| v.parse().ok())).await
}
pub(super) async fn close(a: State<App>, u: Extension<Option<User>>, f: Form<ClosingForm>) -> Result<Response> {
    let year = f.year;
    closing(a, u, Some(f), Some(year)).await
}
async fn closing(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    f: Option<Form<ClosingForm>>,
    selected: Option<i32>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let pool = &app.config.pool;
    let permissions = acl::permissions(&app.config, &u).await?;
    if !permissions.contains("balance.adjust") || !permissions.contains("balance.allocate") {
        return Err(Problem::denied("Accès refusé."));
    }
    let show_run = f.is_none();
    let mut result = html! {};
    if let Some(Form(f)) = f {
        let year = f.year;
        if !(2000..=2100).contains(&year) {
            return Err(invalid("invalid_year", "Année invalide."));
        }
        result = match f.action.as_str() {
            "preview" => {
                let p = closeout::preview_closeout(pool, &u.org, year).await?;
                html! {
                    section{
                        h2{"Aperçu de l’exercice "(year)}
                        (summary(&p.totals))
                        @for r in p.pending_requests{
                            p{a href={"/demandes/"(r.id)}{(r.user_name)" · "(r.leave_type_label)" · "(actions::range(&r.start_date,&r.end_date)?)" · "(pages::status(&r.status))}}
                        }
                        @for r in p.items{
                            article{div{h3{(r.user_name)" · "(r.leave_type_label)}p{"Solde "(r.available)" j · Report "(r.carryover)" j · Expiration "(r.expired)" j · Dette "(r.debt)" j"}}}
                        }
                        h2{"Exécution "(year)}
                        p{"La clôture écrit les expirations, les reports et les découverts au grand livre, verrouille les comptes et notifie les collaborateurs."}
                        form method="post" action=(CLOSE){
                            input type="hidden" name="year" value=(year);
                            label{input type="checkbox" name="confirmed" required;"Je confirme la clôture définitive de cet exercice."}
                            button name="action" value="close"{"Clôturer l’exercice "(year)}
                        }
                    }
                }
            }
            "close" if f.confirmed.as_deref() == Some("on") => {
                let t = closeout::close_year(pool, &u.org, year, &u.id).await?;
                html! {section{h2{"Exercice "(year)" clôturé"}(summary(&t))}}
            }
            _ => return Err(invalid("confirmation_required", "Confirmez la clôture de cet exercice.")),
        };
    }
    let (data, zone): (Value, String) = sqlx::query_as(r#"SELECT settings,timezone FROM "Organization" WHERE id=$1"#)
        .bind(&u.org)
        .fetch_one(pool)
        .await?;
    let today = Utc::now().with_timezone(&zone.parse::<chrono_tz::Tz>().map_err(|_| Problem::internal())?).date_naive();
    let period = Period::parse(&data);
    let current = period.year(today);
    let years = [current, current - 1, current - 2];
    let year = selected.filter(|y| (2000..=2100).contains(y)).unwrap_or(current - 1);
    let (start, end) = period.bounds(year).map_err(|_| Problem::internal())?;
    let history = sqlx::query_as::<_, (i32, String, PgCivil<chrono::NaiveDateTime>)>(
        r#"SELECT year,status::text,"startedAt" FROM "CloseoutRun" WHERE "organizationId"=$1 ORDER BY year DESC"#,
    )
    .bind(&u.org)
    .fetch_all(pool)
    .await?;
    Ok(pages::layout(
        "Clôture annuelle",
        html! {
            (crate::web::pages::back_to_admin())
            h1{"Clôture annuelle des soldes"}
            p{"Expiration des jours non pris et report sur l’année suivante, avec aperçu préalable. Opération idempotente : une année clôturée n’est jamais rejouée."}
            details.other-exercise{
                summary.close-year title="Autre exercice"{"Exercice sélectionné : "(start)" → "(end)". Les comptes utilisent l’année de début."}
                form method="get" action=(CLOSE){
                    label{"Année de début de l’exercice" input type="number" name="annee" min="2000" max="2100" value=(year) required;}
                    button{"Choisir cet exercice"}
                }
            }
            nav.close-years aria-label="Exercice"{@for y in years{
                a href=(format!("{CLOSE}?annee={y}")) aria-current=[(year==y).then_some("page")]{(y)}
            }}
            section.close-action{
                div{h2{(icons::icon("Eye"))"Aperçu "(year)}
                    p{"Simulation à effet nul : ce qui serait expiré, reporté ou porté en découvert, compte par compte."
                        @if year>=current{" Projection : l’année n’est pas terminée."}}}
                form method="post" action=(CLOSE){
                    input type="hidden" name="year" value=(year);
                    button.secondary name="action" value="preview"{(icons::icon("Eye"))"Calculer l’aperçu"}
                }
            }
            @if show_run{
                @let closed=history.iter().any(|(y,state,_)|*y==year&&state=="COMPLETED");
                section.close-action{
                    div{h2{(icons::icon("Archive"))"Exécution "(year)}
                        p{@if closed{"L’année "(year)" est déjà clôturée. Elle ne sera pas rejouée."}
                        @else if year>=current{"L’année "(year)" n’est pas terminée. Sa clôture pourra s’exécuter à partir du "(end.succ_opt().ok_or_else(Problem::internal)?)"."}
                        @else{"Écrit les expirations, les reports et les découverts au grand livre, verrouille les comptes clôturés et notifie les collaborateurs."}}}
                    @if year<current{
                        form method="post" action=(CLOSE){
                            input type="hidden" name="year" value=(year);
                            button name="action" value="preview" disabled[closed]{(icons::icon("CirclePlay"))"Lancer la clôture "(year)}
                        }
                    }
                }
            }
            (result)
            @if !history.is_empty(){
                section{h2{"Historique"}
                    @for (year,status,date) in history{
                        article{b{(year)}(date.0.and_utc().with_timezone(&u.zone).format("%d/%m/%Y à %H h %M").to_string())
                            (match status.as_str(){"COMPLETED"=>"Terminé","PENDING"=>"En cours",_=>"Échec"})}
                    }
                }
            }
        },
        true,
    ))
}

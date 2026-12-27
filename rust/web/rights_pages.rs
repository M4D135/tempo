use super::entitlements::*;
use super::*;
use axum::{Form, extract::Path, response::Redirect};
use chrono::Utc;
use maud::html;
use std::collections::BTreeMap;
type Data = BTreeMap<String, String>;

const SUBJECTS: [(&str, &str); 3] =
    [("sickCarryover", "Report maladie"), ("splitting", "Fractionnement"), ("departureOrder", "Ordre des départs")];
fn bad() -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_input", "Vérifiez les données du dossier.")
}
fn kind(k: &str) -> &'static str {
    if k == "SPLITTING" { "Fractionnement" } else { "Report maladie" }
}
fn status(k: &str) -> &'static str {
    match k {
        "CREDITED" => "Crédité",
        "NO_CREDIT" => "Sans crédit",
        "CANCELLED" => "Annulé",
        _ => "Ouvert",
    }
}
fn name(p: &Person) -> String {
    p.display_name.clone().unwrap_or_else(|| format!("{} {}", p.first_name, p.last_name))
}
fn href(id: &str) -> String {
    format!("/admin/droits/{}", clocking::url_encode(id))
}

pub(super) async fn rules_page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    if !acl::effective(&mut tx, &u).await?.contains("leaverules.manage") {
        return Err(Problem::denied("Accès réservé à la gestion des règles."));
    }
    let rules = json!(organization_leave_rules(&mut tx, &u.org).await?);
    tx.commit().await?;
    Ok(pages::layout(
        "Règles de congés applicables",
        html! {
            a href="/admin"{"Administration"} h1{"Règles de congés applicables"}
            p{"Renseignez le régime retenu pour chaque sujet. Les règles sont enregistrées avec la date et l’auteur de la validation."}
            form method="post"{
                @for (key,label) in SUBJECTS{
                    section{
                        h2{(label)}
                        label{"Régime" select name=(format!("{key}Regime")){
                            @for (code,title) in [("NOT_DEFINED","Non défini"),("LEGAL_DEFAULT","Régime légal"),("AGREEMENT","Accord applicable")]{
                                option value=(code) selected[rules[key]["regime"]==code]{(title)}
                            }
                        }}
                        label{"Référence de l’accord" input name=(format!("{key}Reference")) value=(rules[key]["reference"].as_str().unwrap_or_default());}
                        @if let Some(date)=rules[key]["validatedAt"].as_str(){p.meta{"Dernière validation "(date)}}
                    }
                }
                section{label{"Unité de décompte" select name="dayUnit"{
                    @for (code,title) in [("UNKNOWN","Non précisée"),("OUVRABLES","Jours ouvrables"),("OUVRES","Jours ouvrés")]{
                        option value=(code) selected[rules["dayUnit"]==code]{(title)}
                    }
                }}}
                label{input type="checkbox" name="confirm" required;"Je confirme la modification des règles."}
                button{"Enregistrer les règles"}
            }
        },
        true,
    ))
}
pub(super) async fn rules_save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Data>,
) -> Result<Response> {
    let u = User::require(u)?;
    let mut data = json!({"confirm":f.get("confirm").is_some_and(|s|s=="on"),"dayUnit":f.get("dayUnit")});
    for (key, _) in SUBJECTS {
        data[key] = json!({"regime":f.get(&format!("{key}Regime")),"reference":f.get(&format!("{key}Reference")).map(|s|s.trim()).filter(|s|!s.is_empty())});
    }
    store::serializable(&app.config.pool, &(u, data, Utc::now()), |tx, (u, input, now)| {
        Box::pin(update_leave_rules(tx, u, input, *now))
    })
    .await?;
    Ok(Redirect::to("/admin/regles-conges").into_response())
}

pub(super) async fn cases(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;
    let rows = list_cases(&mut tx, &u).await?;
    let perms = acl::effective(&mut tx, &u).await?;
    let manage = perms.contains("leaveentitlement.manage");
    let mut people = Vec::new();
    let mut types = Vec::new();
    if manage {
        people=sqlx::query_as::<_,(String,String)>(r#"SELECT id,coalesce("displayName",concat_ws(' ',"firstName","lastName")) FROM "User" WHERE "organizationId"=$1 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY 2,id"#).bind(&u.org).fetch_all(&mut *tx).await?;
        types=sqlx::query_as::<_,(String,String)>(r#"SELECT id,label FROM "LeaveType" WHERE "organizationId"=$1 AND active AND "requiresBalance" ORDER BY label,id"#).bind(&u.org).fetch_all(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(pages::layout(
        "Dossiers de droits",
        html! {
            a href="/admin"{"Administration"} h1{"Dossiers de droits"}
            @if perms.contains("leaverules.manage"){a href="/admin/regles-conges"{"Règles de congés applicables"}}
            @if manage{
                section{
                    h2{"Ouvrir un dossier"}
                    p{"L’ouverture ne modifie aucun solde. Une décision distincte est nécessaire pour créditer le compte."}
                    form method="post"{
                        input type="hidden" name="clientRequestId" value=(Uuid::new_v4().to_string());
                        label{"Nature" select name="kind"{option value="SICK_CARRYOVER"{"Report maladie"}option value="SPLITTING"{"Fractionnement"}}}
                        label{"Personne" select name="userId" required{option value=""{"Choisir"}@for (id,title) in people{option value=(id){(title)}}}}
                        label{"Type de congé" select name="leaveTypeId" required{@for (id,title) in types{option value=(id){(title)}}}}
                        label{"Début de l’exercice d’origine" input type="date" name="sourcePeriodStart" required;}
                        label{"Quantité" input type="number" step="0.5" min="0.5" max="366" name="quantity" required;}
                        label{"Justification" textarea name="basis" maxlength="1000" required{}}
                        details{summary{"Dates déclaratives du report maladie"}
                            @for (key,label) in [("returnDate","Retour"),("informationDate","Information"),("deadlineDate","Date limite")]{
                                label{(label)input type="date" name=(key);}
                            }
                        }
                        button{"Ouvrir le dossier"}
                    }
                }
            }
            h2{"Dossiers enregistrés"}
            @if rows.is_empty(){p{"Aucun dossier."}}
            @for row in rows{
                article{
                    a href=(href(&row.id)){(row.person)" · "(kind(&row.kind))}
                    p{(row.leave_type)" · "(row.quantity)" · "(row.source_period_start)" · "(status(&row.status))}
                }
            }
        },
        true,
    ))
}

pub(super) async fn open(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Data>,
) -> Result<Response> {
    let u = User::require(u)?;
    let mut input = json!(f);
    input["quantity"] = json!(f.get("quantity").and_then(|s| s.replace(',', ".").parse::<f64>().ok()).ok_or_else(bad)?);
    let case =
        store::serializable(&app.config.pool, &(u, input), |tx, (u, data)| Box::pin(create_case(tx, u, data))).await?;
    Ok(Redirect::to(&href(&case.id)).into_response())
}

pub(super) async fn case(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;
    let c = get_case(&mut tx, &u, &id).await?;
    let perms = acl::effective(&mut tx, &u).await?;
    let preview = if c.status == "OPEN" && perms.contains("leaveentitlement.decide") && u.id != c.user_id {
        Some(preview_decision(&mut tx, &u, &c, Utc::now()).await?)
    } else {
        None
    };
    tx.commit().await?;
    Ok(pages::layout(
        "Dossier de droits",
        html! {
            a.back href="/admin/droits"{(icons::icon("ArrowLeft"))"Dossiers de droits"}
            h1{(kind(&c.kind))" · "(name(&c.person))}
            section{
                h2{(status(&c.status))}
                p{(c.leave_type.label)" · "(c.quantity)" "(if c.leave_type.unit=="HOURS"{"h"}else{"j"})" · Exercice du "(pages::date_fr(&c.source_period_start))}
                p{"Ouvert par "(name(&c.created_by))" le "(c.created_at.date())}
                p{(c.basis)}
                @for (label,value) in [("Retour",c.return_date.as_ref()),("Information",c.information_date.as_ref()),("Date limite",c.deadline_date.as_ref()),("Exercice crédité",c.credited_period_start.as_ref())]{
                    @if let Some(date)=value{p{(label)" · "(pages::date_fr(date))}}
                }
                @if let Some(person)=&c.decided_by{p{"Décision de "(name(person))}}
                @if let Some(person)=&c.cancelled_by{p{"Annulé par "(name(person))}}
                @if let Some(comment)=c.decision_comment{p{(comment)}}
                @if let Some(carried)=c.rights_already_carried{p{"Droits déjà reportés · "(if carried{"Oui"}else{"Non"})}}
                @if let Some(s)=c.rules_snapshot{
                    details{summary{"Règles lors de la décision"}pre{(serde_json::to_string_pretty(&s).unwrap_or_default())}}
                }
            }
            @if let Some(p)=preview{
                section{
                    h2{"Simulation de crédit"}
                    p{"Exercice du "(pages::date_fr(&p.target_period_start))" au "(pages::date_fr(&p.target_period_end))}
                    p{"Solde disponible "(p.current_available)" · Après crédit "(p.projected_available)}
                    @if p.kind=="SICK_CARRYOVER"{p{"Quantité expirée "(p.expired_on_source)" · Déjà créditée "(p.already_credited_for_source)}}
                    @if let Some(reason)=&p.reason{p.error{(reason)}}
                    form method="post"{
                        input type="hidden" name="expectedVersion" value=(c.version);
                        fieldset{
                            legend{"Décision"}
                            label{input type="radio" name="decision" value="CREDIT" checked[p.reason.is_none()] disabled[p.reason.is_some()] required; "Créditer le compte"}
                            label{input type="radio" name="decision" value="NO_CREDIT" required; "Sans crédit"}
                        }
                        @if p.requires_carry_declaration{
                            fieldset{
                                legend{"Jours déjà reportés par la clôture"}
                                label{input type="radio" name="rightsAlreadyCarried" value="true";"Oui"}
                                label{input type="radio" name="rightsAlreadyCarried" value="false";"Non"}
                                label{input type="radio" name="rightsAlreadyCarried" value="" checked;"Je ne sais pas"}
                                p{"« Je ne sais pas » empêche le crédit."}
                            }
                        }
                        label{"Commentaire (facultatif)" textarea maxlength="1000" name="comment"{}}
                        label{input type="checkbox" name="confirm" required;"Je confirme la décision."}
                        button type="submit"{"Enregistrer la décision"}
                    }
                }
            }@else if c.status=="OPEN"&&u.id==c.user_id{p{"Un autre responsable doit décider de ce dossier."}}
            @if c.status=="OPEN"&&perms.contains("leaveentitlement.manage"){
                form method="post"{
                    input type="hidden" name="expectedVersion" value=(c.version);
                    label{input type="checkbox" name="confirm" required;"Je confirme l’annulation. Un dossier annulé n’est plus modifiable."}
                    button name="decision" value="CANCEL"{"Annuler le dossier"}
                }
            }
        },
        true,
    ))
}

pub(super) async fn decide(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    Form(f): Form<Data>,
) -> Result<Response> {
    let u = User::require(u)?;
    let version = f.get("expectedVersion").and_then(|s| s.parse::<i32>().ok()).filter(|v| *v > 0).ok_or_else(bad)?;
    let confirm = f.get("confirm").is_some_and(|s| s == "on");
    let decision = f.get("decision").ok_or_else(bad)?;
    let carried = match f.get("rightsAlreadyCarried").map(String::as_str) {
        None | Some("") => None,
        Some("true") => Some(true),
        Some("false") => Some(false),
        _ => return Err(bad()),
    };
    let data = json!({"confirm":confirm,"decision":decision,"comment":f.get("comment"),"rightsAlreadyCarried":carried});
    store::serializable(&app.config.pool, &(u, &id, version, data, Utc::now()), |tx, (u, id, version, data, now)| {
        Box::pin(async move {
            if data["decision"] == "CANCEL" {
                if data["confirm"] != true {
                    return Err(Problem::rule(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "confirmation_required",
                        "Confirmez l’annulation du dossier.",
                    ));
                }
                cancel_case(tx, u, id, *version, *now).await
            } else {
                decide_case(tx, u, id, *version, data, *now).await
            }
        })
    })
    .await?;
    Ok(Redirect::to(&href(&id)).into_response())
}

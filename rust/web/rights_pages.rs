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
    let validators = SUBJECTS
        .iter()
        .map(|(key, _)| &rules[key]["validatedById"])
        .chain([&rules["dayUnitValidatedById"]])
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    let names = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,coalesce("displayName",concat_ws(' ',"firstName","lastName"))
        FROM "User" WHERE "organizationId"=$1 AND id=ANY($2)"#,
    )
    .bind(&u.org)
    .bind(&validators)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .collect::<Data>();
    tx.commit().await?;
    const REGIMES: [(&str, &str); 3] = [
        ("NOT_DEFINED", "Non défini"),
        ("LEGAL_DEFAULT", "Dispositions légales supplétives"),
        ("AGREEMENT", "Accord ou convention applicable"),
    ];
    const UNITS: [(&str, &str); 3] =
        [("UNKNOWN", "Non défini"), ("OUVRABLES", "Jours ouvrables"), ("OUVRES", "Jours ouvrés")];
    let choice = |options: [(&str, &'static str); 3], v: &Value| {
        options.into_iter().find(|(code, _)| v == code).map_or("Non défini", |(_, label)| label)
    };
    let validation = |caption: &str, id: &Value, at: &Value| {
        let person = id.as_str().map_or("Non défini", |k| names.get(k).map_or("Personne inconnue", String::as_str));
        let when = at.as_str().map_or_else(
            || "Non défini".to_owned(),
            |v| {
                v.parse::<chrono::DateTime<Utc>>()
                    .map(|dt| pages::instant_fr(dt, u.zone))
                    .unwrap_or_else(|_| "Date illisible".to_owned())
            },
        );
        html! {p{(caption)" : " strong{(person)}}p{"Le : " strong{(when)}}}
    };
    Ok(pages::layout(
        "Règles de congés applicables",
        html! {
            (pages::back_to_admin()) h1{"Règles de congés applicables"}
            p{"Enregistre les choix explicites de l’organisation. Aucun calcul n’est déduit tant qu’un sujet reste non défini."}
            div.info-panel{(icons::icon("Info"))"Tant qu’un sujet est « Non défini », Tempo ne calcule ni ne crédite rien pour ce sujet. Ce réglage ne constitue ni un avis juridique ni une preuve de conformité. Aucune valeur n’est choisie à la place de l’organisation."}
            @for (key,label) in SUBJECTS{
                section.record{
                    h2{(label)}
                    p{"Régime : " strong{(choice(REGIMES,&rules[key]["regime"]))}}
                    @if let Some(reference)=rules[key]["reference"].as_str(){p{"Référence : " strong{(reference)}}}
                    (validation("Validé par",&rules[key]["validatedById"],&rules[key]["validatedAt"]))
                }
            }
            section.record{
                h2{"Unité de décompte"}
                p{"Unité : " strong{(choice(UNITS,&rules["dayUnit"]))}}
                (validation("Validée par",&rules["dayUnitValidatedById"],&rules["dayUnitValidatedAt"]))
            }
            form method="post"{
                h2{"Réglages"}
                @for (key,label) in SUBJECTS{
                    section{
                        h2{(label)}
                        label{"Régime" select name=(format!("{key}Regime")){
                            @for (code,title) in REGIMES{
                                option value=(code) selected[rules[key]["regime"]==code]{(title)}
                            }
                        }}
                        label{"Référence (obligatoire pour un accord)" input name=(format!("{key}Reference")) value=(rules[key]["reference"].as_str().unwrap_or_default());}

                    }
                }
                section{label{"Unité de décompte" select name="dayUnit"{
                    @for (code,title) in UNITS{
                        option value=(code) selected[rules["dayUnit"]==code]{(title)}
                    }
                }}}
                label{input type="checkbox" name="confirm" required;"Je confirme que l’organisation choisit ces réglages. Tant qu’un sujet est non défini, Tempo ne calcule ni ne crédite rien pour ce sujet."}
                button{"Enregistrer"}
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
    let rules = organization_leave_rules(&mut tx, &u.org).await?;
    let sick = case_rules_defined(&rules, crate::rights::Kind::SickCarryover);
    let splitting = case_rules_defined(&rules, crate::rights::Kind::Splitting);
    let manage = (sick || splitting) && perms.contains("leaveentitlement.manage");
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
            (crate::web::pages::back_to_admin()) h1{"Dossiers de droits"}
            p{"Report maladie et fractionnement à décision humaine. Tempo ne calcule aucun droit."}
            @if !sick && !splitting{
                div.rules-notice{
                    (icons::icon("Info"))
                    span{"Aucun sujet n’est défini. "
                        a href="/admin/regles-conges"{"Définissez le report maladie ou le fractionnement dans Règles de congés applicables"}
                        " avant d’ouvrir un dossier."}
                }
            }@else if perms.contains("leaverules.manage"){a href="/admin/regles-conges"{"Règles de congés applicables"}}
            @if manage{
                section{
                    h2{"Ouvrir un dossier"}
                    p{"L’ouverture ne modifie aucun solde. Une décision distincte est nécessaire pour créditer le compte."}
                    form method="post"{
                        input type="hidden" name="clientRequestId" value=(Uuid::new_v4().to_string());
                        label{"Nature" select name="kind"{
                            @if sick{option value="SICK_CARRYOVER"{"Report maladie"}}
                            @if splitting{option value="SPLITTING"{"Fractionnement"}}
                        }}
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
            section.record{
                h2{"Dossiers"}
                @if rows.is_empty(){p{"Aucun dossier de droits n’a encore été enregistré pour cette organisation."}}
                @else if sick || splitting{
                    @for row in rows{
                        article{
                            a href=(href(&row.id)){(row.person)" · "(kind(&row.kind))}
                            p{(row.leave_type)" · "(row.quantity)" · "(row.source_period_start)" · "(status(&row.status))}
                        }
                    }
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
            h1{"Dossier de droits"}
            p{"Tempo ne calcule pas ces droits. La quantité et sa justification relèvent de l’organisation."}
            div.info-panel{(icons::icon("Info"))"Aucune donnée de santé ne doit être saisie. Les dates sont déclaratives et n’entraînent aucune expiration automatique."}
            section.rights-summary{
                h2{"Récapitulatif"}
                p{"Personne : " strong{(name(&c.person))}}
                p{"Type : " strong{(c.leave_type.label)}}
                p{"Nature : " strong{(kind(&c.kind))}}
                p{"Exercice d’origine : " strong{(c.source_period_start.parse().map(super::home::short_date).unwrap_or_else(|_|pages::date_fr(&c.source_period_start)))}}
                p{"Quantité : " strong{(c.quantity)}}
                p{"Statut : " strong{(status(&c.status))}}
                p{"Justification : " strong{(c.basis)}}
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
                section.rights-decision{
                    h2{"Décision"}
                    @if let Some(reason)=&p.reason{div.reset-warning role="alert"{(icons::icon("TriangleAlert"))"Crédit impossible : "(reason)}}
                    @else{
                        p{"Exercice du "(pages::date_fr(&p.target_period_start))" au "(pages::date_fr(&p.target_period_end))}
                        p{"Solde disponible "(p.current_available)" · Après crédit "(p.projected_available)}
                        @if p.kind=="SICK_CARRYOVER"{p{"Quantité expirée "(p.expired_on_source)" · Déjà créditée "(p.already_credited_for_source)}}
                    }
                    form method="post"{
                        input type="hidden" name="expectedVersion" value=(c.version);
                        fieldset{
                            legend{"Décision"}
                            label{input type="radio" name="decision" value="CREDIT" checked required aria-label="Créditer le compte"; "Créditer"}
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
                        label.case-comment{"Commentaire (facultatif)" textarea maxlength="1000" name="comment"{}}
                        label{input type="checkbox" name="confirm" required;"Je confirme la décision."}
                        button type="submit"{"Enregistrer la décision"}
                    }
                }
            }@else if c.status=="OPEN"&&u.id==c.user_id{p{"Un autre responsable doit décider de ce dossier."}}
            @if c.status=="OPEN"&&perms.contains("leaveentitlement.manage"){
                section.rights-decision{
                    h2{"Annulation"}
                    form method="post"{
                        input type="hidden" name="expectedVersion" value=(c.version);
                        label{input type="checkbox" name="confirm" required;"Je confirme l’annulation. Un dossier annulé n’est plus modifiable."}
                        button name="decision" value="CANCEL"{"Annuler le dossier"}
                    }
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

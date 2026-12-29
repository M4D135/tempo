//! Les écrans de type et de politique partagent une écriture atomique.
//! La validité et le taux d'acquisition restent gérés par la période de congés.
use super::{fields::Fields, *};
use crate::family::{FAMILY_LEAVE_CATALOG, FAMILY_LEAVE_VERIFIED_ON};
use axum::{Form, response::Redirect};
use maud::{Markup, html};
use sqlx::PgConnection;
const PATH: &str = "/admin/types";
fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
fn invalid(msg: &'static str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_leave_type", msg)
}
fn decimal(f: &Fields, k: &str) -> Result<Option<f64>> {
    if f.get(k).is_empty() {
        return Ok(None);
    }
    f.get(k)
        .replace(',', ".")
        .parse::<f64>()
        .ok()
        .filter(|n| (0.0..=365.0).contains(n))
        .map(Some)
        .ok_or_else(|| invalid("Indiquez un nombre de jours entre 0 et 365."))
}
async fn catalog(tx: &mut PgConnection, u: &User) -> Result<()> {
    let mut created = 0i32;
    let mut raised = vec![];
    for e in FAMILY_LEAVE_CATALOG {
        let record = sqlx::query_scalar::<_, String>(
            r#"SELECT id FROM "LeaveType" WHERE "organizationId"=$1 AND code=$2 FOR UPDATE"#,
        )
        .bind(&u.org)
        .bind(e.code)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(record) = record {
            let policies=sqlx::query_as::<_,(String,f64)>(r#"SELECT id,"maximumConsecutiveDays"::float8 FROM "LeavePolicy" WHERE "leaveTypeId"=$1 AND active AND "maximumConsecutiveDays"<$2::float8 FOR UPDATE"#)
              .bind(&record).bind(e.max_days as f64).fetch_all(&mut *tx).await?;
            for (policy, from) in policies {
                sqlx::query(r#"UPDATE "LeavePolicy" SET "maximumConsecutiveDays"=$1::float8::numeric WHERE id=$2 AND "leaveTypeId"=$3"#)
                    .bind(e.max_days as f64).bind(policy).bind(&record).execute(&mut *tx).await?;
                raised.push(json!({"code":e.code,"from":from,"to":e.max_days}));
            }
        } else {
            let key = id();
            sqlx::query(r#"INSERT INTO "LeaveType"(id,"organizationId",code,label,description,color,"requiresBalance","countsAsRest","privacyLevel","sortOrder")
              VALUES($1,$2,$3,$4,$5,'#D68A2E',false,false,'MASKED',$6)"#)
              .bind(&key).bind(&u.org).bind(e.code).bind(e.label).bind(e.description).bind(60+created).execute(&mut *tx).await?;
            sqlx::query(r#"INSERT INTO "LeavePolicy"(id,"leaveTypeId",name,"balanceRequired","reserveOnSubmit","maximumConsecutiveDays")
              VALUES($1,$2,$3,false,false,$4::float8::numeric)"#)
              .bind(id()).bind(key).bind(format!("Politique {}",e.label)).bind(e.max_days as f64).execute(&mut *tx).await?;
            created += 1;
        }
    }
    notify::audit(tx,&u.org,Some(&u.id),"family_leave_catalog.load","organization",&u.org,json!({
        "createdCount":created,"skippedCount":FAMILY_LEAVE_CATALOG.len()-created as usize,"raised":raised,"verifiedOn":FAMILY_LEAVE_VERIFIED_ON
    })).await
}
async fn update_policy(tx: &mut PgConnection, key: &str, label: &str, f: &Fields) -> Result<Option<f64>> {
    let existing = sqlx::query_scalar::<_, String>(
        r#"SELECT id FROM "LeavePolicy" WHERE "leaveTypeId"=$1 AND active ORDER BY id DESC LIMIT 1 FOR UPDATE"#,
    )
    .bind(key)
    .fetch_optional(&mut *tx)
    .await?;
    let limit = decimal(f, "carryoverLimit")?;
    if let Some(error) = crate::ledger::carryover_limit_error(limit) {
        return Err(invalid(error));
    }
    let name = format!("Politique {label}");
    let sql = if existing.is_some() {
        r#"UPDATE "LeavePolicy" SET "balanceRequired"=$3,"allowNegative"=$4,"negativeLimit"=$5::float8::numeric,"reserveOnSubmit"=$6,
            "minimumNoticeDays"=$7,"maximumConsecutiveDays"=$8::float8::numeric,"extraApprovalThresholdDays"=$9::float8::numeric,
            "carryoverLimit"=$10::float8::numeric,"requireComment"=false WHERE "leaveTypeId"=$1 AND id=$2"#
    } else {
        r#"INSERT INTO "LeavePolicy"("leaveTypeId",id,"balanceRequired","allowNegative","negativeLimit","reserveOnSubmit","minimumNoticeDays",
            "maximumConsecutiveDays","extraApprovalThresholdDays","carryoverLimit",name)
            VALUES($1,$2,$3,$4,$5::float8::numeric,$6,$7,$8::float8::numeric,$9::float8::numeric,$10::float8::numeric,$11)"#
    };
    let mut q = sqlx::query(sql)
        .bind(key)
        .bind(existing.clone().unwrap_or_else(id))
        .bind(f.enabled("balanceRequired"))
        .bind(f.enabled("allowNegative"))
        .bind(decimal(f, "negativeLimit")?.unwrap_or_default())
        .bind(f.enabled("reserveOnSubmit"))
        .bind(f.number("minimumNoticeDays", 0, 365)?)
        .bind(decimal(f, "maximumConsecutiveDays")?.filter(|d| *d > 0.))
        .bind(decimal(f, "extraApprovalThresholdDays")?.filter(|d| *d > 0.))
        .bind(limit);
    if existing.is_none() {
        q = q.bind(name)
    }
    q.execute(tx).await?;
    Ok(limit)
}
async fn persist(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<()> {
    let p = acl::effective(tx, u).await?;
    if !p.contains("type.manage") || !p.contains("policy.manage") {
        return Err(Problem::denied("La gestion des types et des politiques est requise."));
    }
    if f.get("action") == "family" {
        return catalog(tx, u).await;
    }
    let label = f.text("label", 80, true)?;
    let description = f.text("description", 300, false)?;
    let color = f.get("color");
    let privacy = f.get("privacyLevel");
    let debit = f.enabled("requiresBalance");
    let rest = f.enabled("countsAsRest");
    if color.len() != 7
        || !color.starts_with('#')
        || !color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
        || !matches!(privacy, "PUBLIC" | "MASKED" | "SENSITIVE")
    {
        return Err(invalid("Couleur ou niveau de confidentialité invalide."));
    }
    if rest && privacy != "PUBLIC" {
        return Err(invalid("Seul un type public peut compter comme pause planifiée."));
    }
    let (key, event, data) = match f.get("action") {
        "create" => {
            let code = f.text("code", 12, true)?.to_ascii_uppercase();
            if !code.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')) {
                return Err(invalid("Code invalide."));
            }
            let order = if f.get("sortOrder").is_empty() { 100 } else { f.number("sortOrder", 0, 999)? };
            let key = id();
            sqlx::query(r#"INSERT INTO "LeaveType"(id,"organizationId",code,label,description,color,"privacyLevel","requiresBalance","countsAsRest","sortOrder")
              VALUES($1,$2,$3,$4,nullif($5,''),$6,$7::text::"PrivacyLevel",$8,$9,$10)"#)
              .bind(&key).bind(&u.org).bind(&code).bind(label).bind(description).bind(color).bind(privacy).bind(debit).bind(rest).bind(order).execute(&mut *tx).await?;
            sqlx::query(r#"INSERT INTO "LeavePolicy"(id,"leaveTypeId",name,"balanceRequired") VALUES($1,$2,$3,$4)"#)
                .bind(id())
                .bind(&key)
                .bind(format!("Politique {label}"))
                .bind(debit)
                .execute(&mut *tx)
                .await?;
            (key, "leave_type.create", json!({"code":code,"label":label,"requiresBalance":debit,"countsAsRest":rest}))
        }
        "update" => {
            let key = f.text("id", 191, true)?;
            let n=sqlx::query(r#"UPDATE "LeaveType" SET label=$3,description=nullif($4,''),color=$5,"privacyLevel"=$6::text::"PrivacyLevel",
                "requiresBalance"=$7,"countsAsRest"=$8,active=$9 WHERE id=$1 AND "organizationId"=$2"#)
                .bind(key).bind(&u.org).bind(label).bind(description).bind(color).bind(privacy).bind(debit).bind(rest).bind(f.enabled("active")).execute(&mut *tx).await?.rows_affected();
            if n == 0 {
                return Err(invalid("Type introuvable dans cette organisation."));
            }
            let limit = update_policy(tx, key, label, f).await?;
            (key.to_owned(), "leave_type.update", json!({"label":label,"countsAsRest":rest,"carryoverLimit":limit}))
        }
        _ => return Err(invalid("Action inconnue.")),
    };
    notify::audit(tx, &u.org, Some(&u.id), event, "leave_type", &key, data).await
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, f), |tx, (u, f)| Box::pin(persist(tx, u, f))).await?;
    Ok(Redirect::to(PATH))
}
fn type_option(index: usize, name: &str, title: &str, help: &str, checked: bool) -> Markup {
    let help_id = format!("type-{index}-{name}-help");
    html! {
        label.type-option{
            input type="checkbox" name=(name) checked[checked] aria-label=(title) aria-describedby=(&help_id);
            span{(title) small.type-help id=(&help_id){(help)}}
        }
    }
}

fn form(t: &Value, p: &Value, write: bool, index: usize) -> Markup {
    let code = t["code"].as_str();
    let number = |k: &str| p[k].as_f64().map(|n| n.to_string()).unwrap_or_default();
    // L’éditeur d’origine propose des demi-journées. Conserver les valeurs déjà saisies au centième.
    let step = |k: &str| if p[k].as_f64().is_some_and(|n| (n * 2.).fract() != 0.) { "0.01" } else { "0.5" };
    let carry_help = format!("type-{index}-carryover-help");
    html! {
        form.type-rule method="post" action=(PATH){
            fieldset disabled[!write]{
                @if code.is_some(){
                    input type="hidden" name="id" value=(t["id"].as_str().unwrap_or_default());

                }@else{
                    h3{"Nouveau type d’absence"}
                    label{"Code (unique)" input name="code" maxlength="12" required;}
                    label{"Ordre" input type="number" name="sortOrder" min="0" max="999" value=((index + 1).min(999));}
                }
                label{"Libellé" input name="label" maxlength="80" required value=(t["label"].as_str().unwrap_or_default());}
                @let color=t["color"].as_str().unwrap_or("#5b5bd6");
                label{"Couleur" span.type-color{input name="color" type="color" value=(color);code{(color)}}}
                label{"Description" textarea name="description" maxlength="300"{(t["description"].as_str().unwrap_or_default())}}
                label{"Confidentialité" select name="privacyLevel"{@for (k,label) in [("PUBLIC","Publique — l’équipe voit le type"),("MASKED","Masquée — l’équipe voit « Absent »"),("SENSITIVE","Sensible — masquée + motif réservé à l’administration")]{
                    option value=(k) selected[t["privacyLevel"]==k]{(label)}
                }}}
                @if code.is_some(){
                    label{"Délai de prévenance (jours)" input type="number" name="minimumNoticeDays" min="0" max="365" required value=(p["minimumNoticeDays"].as_i64().unwrap_or_default());}
                    @for (key,title) in [
                        ("maximumConsecutiveDays","Durée maximale consécutive (jours, vide = illimitée)"),
                        ("extraApprovalThresholdDays","Seuil de validation supplémentaire (jours, vide = jamais)")
                    ]{
                        label{(title) input name=(key) type="number" min="0" max="365" step=(step(key)) value=(number(key));}
                    }
                    (type_option(index,"active","Type actif",
                        "Un type inactif n’apparaît plus dans le parcours de pose. L’historique est conservé.",t["active"]==true))
                }
                (type_option(index,"requiresBalance","Suivi de solde",
                    "Cochez cette case pour déduire les jours d’absence du solde, par exemple pour les congés payés ou les RTT.",t["requiresBalance"]==true))
                (type_option(index,"countsAsRest","Compter comme pause planifiée",
                    "Réservé aux repos publics (CP, RTT, récupération), indépendamment du suivi de solde. Ne jamais activer pour maladie, formation ou événement familial.",t["countsAsRest"]==true))
                p.type-help.private-rest{"Un type masqué ou sensible est toujours exclu des repères de pauses."}
                @if code.is_some(){
                    div.type-policy{
                        h3{"Politique"}
                        (type_option(index,"balanceRequired","Solde requis pour soumettre",
                            "Si vous décochez cette case, la demande passe même sans solde suffisant. À utiliser avec prudence.",p["balanceRequired"]!=false))
                        (type_option(index,"reserveOnSubmit","Réserver dès la soumission",
                            "Les jours demandés sont réservés pendant la validation pour éviter de les utiliser deux fois.",p["reserveOnSubmit"]!=false))
                        label{"Plafond de report à la clôture (jours)"
                            input name="carryoverLimit" type="number" min="0" max="365" step="0.5" value=(number("carryoverLimit")) aria-describedby=(&carry_help);
                            small.type-help id=(&carry_help){"Laissez vide pour reporter tout le reliquat. Indiquez 0 pour le faire expirer en fin d’exercice. Le plafond appliqué est celui en vigueur le jour de la clôture."}
                        }
                        (type_option(index,"allowNegative","Autoriser un solde négatif",
                            "Permet l’anticipation dans la limite ci-dessous.",p["allowNegative"]==true))
                        label.negative-limit{"Découvert maximal (jours)"
                            input name="negativeLimit" type="number" min="0" max="365" step=(step("negativeLimit")) value=(p["negativeLimit"].as_f64().unwrap_or_default());
                        }
                    }
                    @if write{button name="action" value="update"{"Enregistrer le type et sa politique"}}
                }@else{
                    div.type-actions{
                        button name="action" value="create"{"Créer le type"}
                        a href=(PATH){"Annuler"}
                    }
                    p.type-help{"La politique par défaut sera créée. Vous pourrez l’affiner ensuite en sélectionnant ce type."}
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
    let p = acl::permissions(&app.config, &u).await?;
    if !p.contains("type.manage") && !p.contains("policy.manage") {
        return Err(Problem::denied("Accès réservé à la gestion des types d’absence."));
    }
    let edit = p.contains("type.manage") && p.contains("policy.manage");
    let rows = sqlx::query_as::<_, (Value, Option<Value>)>(
        r#"SELECT to_jsonb(t),to_jsonb(p) FROM "LeaveType" t LEFT JOIN LATERAL
        (SELECT * FROM "LeavePolicy" WHERE "leaveTypeId"=t.id AND active ORDER BY id DESC LIMIT 1) p ON true
        WHERE t."organizationId"=$1 ORDER BY t."sortOrder",t.label,t.id"#,
    )
    .bind(&u.org)
    .fetch_all(&app.config.pool)
    .await?;
    Ok(pages::layout(
        "Types & politiques",
        html! {
            (crate::web::pages::back_to_admin())h1{"Types d’absence & politiques"}
            p{"Chaque règle est configurable — Tempo applique vos choix, il ne dit pas le droit."}
            div.type-settings{
                div.type-choices{
                    @if edit{
                        div.type-catalog{
                            details{summary title="Catalogue des congés familiaux"{"Le catalogue légal des congés pour événements familiaux (art. L3142-4 : mariage 4 j, naissance 3 j, deuil d’un enfant 12 j…) crée les types absents avec leur durée maximale — sans solde, masqués, sur justification. Rejouable sans doublon."}
                                p{"Référence du "(FAMILY_LEAVE_VERIFIED_ON)". Les types existants sont conservés hors relèvement des plafonds."}
                                ul{@for e in FAMILY_LEAVE_CATALOG{li{(e.code)" · "(e.label)" · "(e.max_days)" j"}}}
                            }
                            details.type-confirm{
                                summary{
                                    span{(icons::icon("BookOpenText"))"Charger le catalogue légal (événements familiaux)"}
                                    span{"Annuler"}
                                }
                                p{"Charger les "(FAMILY_LEAVE_CATALOG.len())" types du catalogue (mariage, naissance, deuil…) ?"}
                                form method="post" action=(PATH){
                                    button.secondary type="submit" name="action" value="family"{"Oui, charger"}
                                }
                            }
                        }
                    }@else{p{"Consultation seule. Modifier les règles exige les droits sur les types et les politiques."}}
                    div.editor-pick.type-list role="group" aria-label="Type d’absence"{
                        @for (i,(t,p)) in rows.iter().enumerate(){
                            label title=[t["code"].as_str()]{
                                input type="radio" name="selected-type" value=[t["id"].as_str()] checked[i==0];
                                @if let Ok(Some(c))=crate::daily::normalize_hex_color(t["color"].as_str()){
                                    svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"{circle cx="5" cy="5" r="5" fill=(c){}}
                                }
                                (t["label"].as_str().unwrap_or_default())@if t["active"]==false{" · inactif"}
                            }
                            section.record{
                                (form(t,p.as_ref().unwrap_or(&Value::Null),edit,i))
                            }
                        }
                        @if edit{
                            label{input type="radio" name="selected-type" value="new" checked[rows.is_empty()];(icons::icon("Plus"))"Nouveau type"}
                            section.record{(form(&Value::Null,&Value::Null,true,rows.len()))}
                        }
                    }
                }
            }
        },
        true,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absence_editor_preserves_read_only_access_and_fractional_limits() {
        let t = json!({"code":"CP","active":true,"requiresBalance":false});
        let p = json!({"negativeLimit":1.25,"maximumConsecutiveDays":2.5,"carryoverLimit":0});
        let html = form(&t, &p, false, 3).into_string();
        assert!(html.contains("<fieldset disabled>"));
        assert!(!html.contains("<button"));
        assert!(html.contains(r#"name="negativeLimit" type="number" min="0" max="365" step="0.01" value="1.25""#));
        assert!(
            html.contains(r#"name="maximumConsecutiveDays" type="number" min="0" max="365" step="0.5" value="2.5""#)
        );
        assert!(html.contains(r#"name="carryoverLimit" type="number" min="0" max="365" step="0.5" value="0""#));
        assert!(html.contains(r#"aria-describedby="type-3-countsAsRest-help""#));
        assert!(html.contains(r#"id="type-3-countsAsRest-help""#));
    }

    #[test]
    fn absence_creation_suggests_next_position_within_bounds() {
        for (len, order) in [(0, 1), (8, 9), (999, 999), (1000, 999)] {
            let html = form(&Value::Null, &Value::Null, true, len).into_string();
            assert!(html.contains(&format!(r#"name="sortOrder" min="0" max="999" value="{order}""#)));
            assert!(!html.contains(r#"name="balanceRequired""#));
        }
    }
}

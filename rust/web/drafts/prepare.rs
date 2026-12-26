//! Aides sans écriture. En soumission directe le brouillon reste accessible même si la validation échoue.
use super::*;
use crate::recording::format_days_fr;
use maud::Markup;

pub(super) fn apply(d: &mut Draft) -> Result<bool> {
    let Some(command) = d.command.as_deref() else { return Ok(false) };
    match command {
        "submit" | "save" => return Ok(false),
        "preview" | "alternatives" | "backups" => (),
        _ if command.starts_with("range:") => {
            let (start, end) = command[6..].split_once(':').ok_or_else(invalid)?;
            d.start_date = date(start)?.to_string();
            d.end_date = date(end)?.to_string();
            d.command = Some("preview".into());
        }
        _ if command.starts_with("person:") => {
            d.backup_user_id = Some(command[7..].to_string());
            d.command = None;
        }
        _ => return Err(invalid()),
    }
    Ok(true)
}

pub(super) async fn send(c: &Config, u: &User, id: &str, version: i32) -> Result<Response> {
    let url = format!("/demandes/{id}");
    match actions::submit(c, u, id, Some(version)).await {
        Ok(_) => Ok(Redirect::to(&url).into_response()),
        Err(e) if e.0.is_client_error() => Ok(pages::layout(
            "Demande enregistrée",
            html! {
                h1{"Demande enregistrée"}
                p.error role="alert"{(e.2)}
                a href=(url){"Revoir la demande"}
            },
            true,
        )),
        Err(e) => Err(e),
    }
}

pub(super) async fn panel(c: &Config, u: &User, d: &Draft, exclude: Option<&str>) -> Result<(bool, Markup)> {
    let assist =
        store::personal_features(&mut *c.pool.acquire().await?, u, false).await?.enabled.get("leave_assistance")
            == Some(&true);
    let Some(kind @ ("alternatives" | "backups" | "preview")) = d.command.as_deref() else {
        return Ok((assist, html! {}));
    };
    match result(c, u, d, exclude, kind).await {
        Ok(panel) => Ok((assist, panel)),
        Err(e) if e.0.is_client_error() => Ok((assist, html! {p.error role="alert"{(e.2)}})),
        Err(e) => Err(e),
    }
}

async fn result(c: &Config, u: &User, d: &Draft, exclude: Option<&str>, kind: &str) -> Result<Markup> {
    let period = d.period()?;
    if kind == "preview" {
        let r = preview::simulate(c, u, d, period, exclude).await?;
        let quantity = |v: &Value| format_days_fr(v.as_f64().unwrap_or_default());
        let balance = &r["balance"];
        return Ok(html! {
            section.simulation aria-label="Simulation de la demande"{
                h2{"Simulation de la demande"}
                p{"Décompte estimé · "(quantity(&r["duration"]["chargedDays"]))}
                @for year in r["perYear"].as_array().into_iter().flatten(){
                    p{"Exercice "(year["year"])" · "(quantity(&year["quantity"]))}
                }
                @if !balance.is_null(){
                    p{"Disponible "(quantity(&balance["available"]))" · Après la demande "(quantity(&balance["projected"]))}
                    @if let Some(message)=balance["message"].as_str(){p.error{(message)}}
                }
                @if let Some(n)=r["coverage"]["worst"]["available"].as_u64(){p{"Effectif minimal disponible · "(n)}}
                @for notice in r["policyNotices"].as_array().into_iter().flatten().filter_map(Value::as_str){p{(notice)}}
                @for alert in r["coverage"]["alerts"].as_array().into_iter().flatten(){p{(alert["message"].as_str().unwrap_or_default())}}
            }
        });
    }
    let input = suggestions::Input { period, leave_type_id: &d.leave_type_id, exclude };
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;
    let panel = if kind == "backups" {
        let b = suggestions::backup_suggestions(&mut tx, u, &input).await?;
        html! {section{
            h2{"Disponibilités de relais"}
            @if !b.can_view{p{"Votre accès au calendrier ne permet pas de vérifier les disponibilités."}}
            @else if b.colleagues.is_empty(){p{"Aucun collègue dans cette équipe pour la période choisie."}}
            @if b.truncated{p{"Seuls les 100 premiers collègues sont affichés."}}
            @for p in b.colleagues{
                article{
                    h3{(p.name)}
                    @if !p.availability_known{p{"Calendrier à configurer"}}
                    @else{
                        p{(p.available)" demi-journées disponibles sur "(p.total)" · "(p.tentative)" incertaines · "(p.unavailable)" indisponibles"}
                        @for conflict in p.conflicts{
                            p{(pages::date_fr(&conflict.date.to_string()))" "(if conflict.half==Part::Morning{"matin"}else{"après-midi"})" · "(if conflict.tentative{"incertain"}else{"indisponible"})}
                        }
                    }
                    button name="command" value=(format!("person:{}",p.id)){"Choisir ce relais"}
                }
            }
        }}
    } else {
        let rows = suggestions::suggest_alternatives(&mut tx, u, &input, chrono::Utc::now()).await?;
        html! {section{
            h2{"Autres dates au même décompte"}
            @if rows.is_empty(){p{"Aucune autre période compatible dans les deux semaines voisines."}}
            @for r in rows{
                article{
                    p{(actions::range(&r.start_date.to_string(),&r.end_date.to_string())?)" · "(format_days_fr(r.charged_days))}
                    @if let Some(n)=r.minimum_available{p{"Effectif minimal disponible · "(n)}}
                    button name="command" value=(format!("range:{}:{}",r.start_date,r.end_date)){"Utiliser ces dates"}
                }
            }
        }}
    };
    tx.commit().await?;
    Ok(panel)
}

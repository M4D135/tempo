use super::*;
use crate::{blocks, duration::Part};
use sqlx::PgConnection;

pub(super) fn balances(items: &[api::Balance]) -> Markup {
    let required = items.iter().filter(|a| a.required).collect::<Vec<_>>();
    let period = required
        .first()
        .filter(|a| required.iter().all(|b| a.period.start == b.period.start && a.period.end == b.period.end));
    let format_date = |s: &str| NaiveDate::parse_from_str(s, "%Y-%m-%d").map(short_date).unwrap_or_default();
    html! {
        a.widget-link href="/mes-conges"{"Voir mes congés"}
        @if let Some(a)=period{
            p.subtitle{"Soldes de l’exercice du "(format_date(&a.period.start))" au "(format_date(&a.period.end))". Montants indicatifs selon les règles paramétrées."}
        }
        div.cards{
        @for a in &required{
            @let s=&a.summary;
            @let total=s.consumed+s.reserved+s.available;
            @let color=a.color.as_deref().unwrap_or("#5457d6");
            article.amount{
                h3{(a.leave_type.label)}
                div{strong{(number(s.available))}" "(if a.leave_type.unit=="DAYS"{"j"}else{"h"})}
                @let short=a.leave_type.code.chars().take(2).collect::<String>();
                span.code aria-hidden="true" data-color=(color) data-code=(&short){
                    svg width="32" height="32" fill=(color){
                        rect width="32" height="32" rx="11" fill-opacity="0.15"{}
                        text x="16" y="16" text-anchor="middle" dominant-baseline="central"{(&short)}
                    }
                }
                dl.balance-breakdown{
                    div{dt{"Réservés "}dd{(number(s.reserved))}}
                    div{dt{"Pris "}dd{(number(s.consumed))}}
                }
                @if total>0.0{
                    @let used=s.consumed.clamp(0.0,total);
                    @let reserved=s.reserved.clamp(0.0,total-used);
                    @let width=format!("{}%",100.0*used/total);
                    svg.balance-bar width="100%" height="6" fill=(color) role="progressbar" aria-label="Pris et réservés" aria-valuenow=(used+reserved) aria-valuemin="0" aria-valuemax=(total){
                        rect width=(&width) height="6"{}
                        rect x=(width) width=(format!("{}%",100.0*reserved/total)) height="6" fill-opacity="0.45"{}
                    }
                }
                @if period.is_none(){small{"Du "(format_date(&a.period.start))" au "(format_date(&a.period.end))}}
            }
        }
        @if required.is_empty(){p{"Aucun solde configuré pour la période en cours."}}
        }
    }
}

fn request_range(start: &str, end: &str) -> String {
    let date = |value: &str| value.parse::<NaiveDate>().map(short_date).unwrap_or_else(|_| date_fr(value));
    if start == end { format!("Le {}", date(start)) } else { format!("Du {} au {}", date(start), date(end)) }
}

pub(super) fn duration_label(quantity: f64, unit: &str) -> String {
    let noun = match (unit, quantity >= 2.0) {
        ("DAYS", false) => "jour",
        ("DAYS", true) => "jours",
        (_, false) => "heure",
        (_, true) => "heures",
    };
    format!("{} {noun}", number(quantity))
}

pub(super) async fn next(tx: &mut PgConnection, u: &User, today: NaiveDate) -> Result<Option<Markup>> {
    let rows = sqlx::query_as::<_, (String, String, String, f64, String, String, Option<String>, Option<String>)>(
        r#"SELECT r.id,r."startDate",r."endDate",r."chargedQuantity"::float8,l.label,l.unit::text,
        r."backupUserId",l.color FROM "LeaveRequest" r JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
        WHERE r."organizationId"=$1 AND r."userId"=$2 AND r.status='APPROVED' AND r."endDate">=$3
        ORDER BY r."startDate",r."endDate",r.id"#,
    )
    .bind(&u.org)
    .bind(&u.id)
    .bind(today.to_string())
    .fetch_all(&mut *tx)
    .await?;
    let Some((id, _, _, _, label, unit, backup, color)) = rows.first() else { return Ok(None) };
    let items = rows
        .iter()
        .map(|(id, start, end, q, ..)| {
            Ok(blocks::Request {
                id: id.clone(),
                start_date: planstore::civil(start)?,
                end_date: planstore::civil(end)?,
                charged_quantity: *q,
                start_part: Part::Full,
                end_part: Part::Full,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let block = blocks::merge(items, 4, |_, _| true).into_iter().next().ok_or_else(Problem::internal)?;
    let relay = if let Some(person) = backup {
        use sqlx::Row;
        let face = sqlx::query(
            r#"SELECT id,coalesce("displayName","firstName") AS name,
            "avatarColor" AS color,CASE WHEN "avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,
            "avatarEmoji" AS value,"avatarZoom","avatarOffsetX","avatarOffsetY"
            FROM "User" WHERE id=$1 AND "organizationId"=$2"#,
        )
        .bind(person)
        .bind(&u.org)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(row) = face {
            Some((profile::menu_portrait(&row)?, row.try_get::<String, _>("name")?))
        } else {
            None
        }
    } else {
        None
    };
    let days = (block.start_date - today).num_days();
    Ok(Some(html! {
        a.widget-link href={"/demandes/"(id)}{"Détail"}
        div.upcoming{
            @let tint = crate::daily::normalize_hex_color(color.as_deref()).ok().flatten();
            span aria-hidden="true" data-color=[tint]{(icon("PartyPopper"))}
            div{
                @if block.start_date==block.end_date{"Le "(short_date(block.start_date))}
                @else{"Du "(short_date(block.start_date))" au "(short_date(block.end_date))}
                p{(label)" · "(duration_label(block.charged_quantity,unit))
                    @if block.request_ids.len()>1{" · "(block.request_ids.len())" demandes regroupées"}
                }
            }
        }
        p{ @match days{0=>"C’est aujourd’hui — profitez-en bien ! 🎉",1=>"C’est demain.",2.. =>{"Dans "(days)" jours."},_=>"En cours"} }
        @if let Some((avatar,name))=relay{p.backup{(avatar)"Relais : "(name)}}
    }))
}

pub(super) async fn actions(
    tx: &mut PgConnection,
    u: &User,
    today: NaiveDate,
    edit: bool,
) -> Result<(Markup, Option<Markup>)> {
    let items=sqlx::query_as::<_,(String,String,String,String,String,i64,i64,f64,String,Option<String>)>(r#"WITH pending AS (
        SELECT r.id,r."startDate",r."endDate",r.status::text,l.label,count(*) OVER() AS total,row_number() OVER(ORDER BY r."startDate",r.id) AS n,
          r."chargedQuantity"::float8,l.unit::text,l.color
        FROM "LeaveRequest" r JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
        WHERE r."organizationId"=$1 AND r."userId"=$2 AND r.status IN ('PENDING','CHANGES_REQUESTED','CANCELLATION_PENDING','SHORTEN_PENDING')
        ) SELECT * FROM pending WHERE n<=5 OR status='CHANGES_REQUESTED' ORDER BY n"#)
        .bind(&u.org).bind(&u.id).fetch_all(&mut *tx).await?;
    let pending=items.first().map(|first|html!{
        a.widget-link href="/mes-conges" aria-label=(format!("Tout voir ({})",first.5)){"Tout voir" @if first.5>5{" ("(first.5)")"}}
        ul.dashboard-requests{
            @for (id,start,end,status,label,_,_,quantity,unit,color) in items.iter().take(5){
                @let tint=color.as_deref().and_then(|c| crate::daily::normalize_hex_color(Some(c)).ok().flatten());
                li{
                    a href={"/demandes/"(id)}{
                        svg width="10" height="10" fill=(tint.as_deref().unwrap_or("#5457d6")) aria-hidden="true"{
                            circle cx="5" cy="5" r="5"{}
                        }
                        div{
                            p{(request_range(start,end))}
                            p{(label)" · "(duration_label(*quantity,unit))}
                        }
                        span data-status=(status){(pages::leave_status(status))}
                    }
                }
            }
        }
    });
    let changes = items.iter().filter(|i| i.3 == "CHANGES_REQUESTED").collect::<Vec<_>>();
    let relays=sqlx::query_as::<_,(String,String,String,String,i64)>(r#"SELECT h.id,h."startDate",h."endDate",coalesce(p."displayName",p."firstName"||' '||p."lastName"),count(*) OVER()
        FROM "LeaveHandover" h JOIN "LeaveRequest" r ON r.id=h."requestId" AND r."organizationId"=$1
        JOIN "User" p ON p.id=r."userId" AND p."organizationId"=$1
        WHERE h."organizationId"=$1 AND h."backupUserId"=$2 AND p.id<>$2 AND h.status='REQUESTED'
        AND r.status IN ('PENDING','APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING') AND h."endDate">=$3
        AND r."backupUserId"=h."backupUserId" AND r."startDate"=h."startDate" AND r."endDate"=h."endDate"
        AND r."startPart"=h."startPart" AND r."endPart"=h."endPart" AND r."handoverNote" IS NOT DISTINCT FROM h."handoverNote"
        ORDER BY h."startDate",h."requestedAt",h.id LIMIT 3"#).bind(&u.org).bind(&u.id).bind(today.to_string()).fetch_all(tx).await?;
    let actions = html! {
        @if !changes.is_empty() || !relays.is_empty(){
            section.home-actions{
                h2{"À traiter"}
                @if !changes.is_empty(){h3{"Modifications demandées ("(changes.len())")"}
                    @for (id,start,end,..) in changes{
                        p{a href={"/demandes/"(id) (if edit{"/modifier"}else{""})}{(if edit{"Corriger"}else{"Consulter"})" la demande du "(date_fr(start))" au "(date_fr(end))}}
                    }
                }
                @if let Some(r)=relays.first(){
                    h3{a href="/relais"{"Relais à confirmer ("(r.4)")"}}
                    @for (id,start,end,name,_) in relays{
                        p{a href={"/relais#"(id)}{(name)" · "(date_fr(&start))" – "(date_fr(&end))}}
                    }
                }
            }
        }
    };
    Ok((actions, pending))
}

#[test]
fn balance_card_preserves_leave_color_and_separates_consumed_and_reserved() {
    let item = api::Balance {
        required: true,
        color: Some("#935abc".into()),
        leave_type: api::Type {
            id: "a".into(), code: "CP".into(), label: "Congés payés".into(), unit: "DAYS".into()
        },
        period: api::Dates { start: "2026-01-01".into(), end: "2026-12-31".into() },
        summary: crate::ledger::Summary { consumed: 3., reserved: 1., available: 6., ..Default::default() },
    };
    let card = balances(&[item]).into_string();
    assert!(card.contains("<dt>Réservés </dt><dd>1</dd>"));
    assert!(card.contains("<dt>Pris </dt><dd>3</dd>"));
    assert!(card.contains(r##"fill="#935abc""##));
    assert!(card.contains(r#"aria-valuenow="4""#) && card.contains(r#"aria-valuemax="10""#));
    assert!(card.contains(r#"x="30%" width="10%""#));
}

#[test]
fn dashboard_formats_single_days_ranges_and_fractional_units() {
    assert_eq!(request_range("2027-01-11", "2027-01-11"), "Le 11 janv. 2027");
    assert_eq!(request_range("2027-01-11", "2027-01-12"), "Du 11 janv. 2027 au 12 janv. 2027");
    assert_eq!(duration_label(0.5, "DAYS"), "0,5 jour");
    assert_eq!(duration_label(1.5, "HOURS"), "1,5 heure");
    assert_eq!(duration_label(2.0, "DAYS"), "2 jours");
}

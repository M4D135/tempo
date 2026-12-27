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
                svg.code width="32" height="32" aria-hidden="true" fill=(color){
                    rect width="32" height="32" rx="11" fill-opacity="0.15"{}
                    text x="16" y="16" text-anchor="middle" dominant-baseline="central"{(a.leave_type.code.chars().take(2).collect::<String>())}
                }
                div{strong{(number(s.available))}" "(if a.leave_type.unit=="DAYS"{"j"}else{"h"})}
                small{"Réservés " b{(number(s.reserved))} "Pris " b{(number(s.consumed))}}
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

pub(super) async fn next(tx: &mut PgConnection, u: &User, today: NaiveDate) -> Result<Option<Markup>> {
    let rows=sqlx::query_as::<_,(String,String,String,f64,String,String,Option<String>)>(r#"SELECT r.id,r."startDate",r."endDate",r."chargedQuantity"::float8,l.label,l.unit::text,
        coalesce(b."displayName",b."firstName") FROM "LeaveRequest" r JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
        LEFT JOIN "User" b ON b.id=r."backupUserId" AND b."organizationId"=$1
        WHERE r."organizationId"=$1 AND r."userId"=$2 AND r.status='APPROVED' AND r."endDate">=$3
        ORDER BY r."startDate",r."endDate",r.id"#).bind(&u.org).bind(&u.id).bind(today.to_string()).fetch_all(tx).await?;
    let Some((id, _, _, _, label, unit, backup)) = rows.first() else { return Ok(None) };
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
    let days = (block.start_date - today).num_days();
    Ok(Some(html! {
        a.widget-link href={"/demandes/"(id)}{"Détail"}
        div.upcoming{
            span{(icon("PartyPopper"))}
            div{"Du "(short_date(block.start_date))" au "(short_date(block.end_date))
                p{(label)" · "(number(block.charged_quantity))(match (unit.as_str(),block.charged_quantity==1.0){
                    ("DAYS",true)=>" jour",("DAYS",false)=>" jours",(_,true)=>" heure",_=>" heures"})
                    @if block.request_ids.len()>1{" · "(block.request_ids.len())" demandes regroupées"}
                }
            }
        }
        p{ @match days{0=>"Aujourd’hui",1=>"Demain",2.. =>{"Dans "(days)" jours."},_=>"En cours"} }
        @if let Some(name)=backup{p.backup{"Relais : "(name)}}
    }))
}

pub(super) async fn actions(
    tx: &mut PgConnection,
    u: &User,
    today: NaiveDate,
    edit: bool,
) -> Result<(Markup, Option<Markup>)> {
    let items=sqlx::query_as::<_,(String,String,String,String,String,i64,i64)>(r#"WITH pending AS (
        SELECT r.id,r."startDate",r."endDate",r.status::text,l.label,count(*) OVER() AS total,row_number() OVER(ORDER BY r."startDate",r.id) AS n
        FROM "LeaveRequest" r JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
        WHERE r."organizationId"=$1 AND r."userId"=$2 AND r.status IN ('PENDING','CHANGES_REQUESTED','CANCELLATION_PENDING','SHORTEN_PENDING')
        ) SELECT * FROM pending WHERE n<=5 OR status='CHANGES_REQUESTED' ORDER BY n"#)
        .bind(&u.org).bind(&u.id).fetch_all(&mut *tx).await?;
    let pending=items.first().map(|first|html!{
        @for (id,start,end,status,label,..) in items.iter().take(5){
            article{div{h3{a href={"/demandes/"(id)}{(label)}}(date_fr(start))" – "(date_fr(end))}b{(pages::status(status))}}
        }
        a.widget-link href="/mes-conges" aria-label=(format!("Tout voir ({})",first.5)){"Tout voir"}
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
    assert!(card.contains(r##"fill="#935abc""##));
    assert!(card.contains(r#"aria-valuenow="4""#) && card.contains(r#"aria-valuemax="10""#));
    assert!(card.contains(r#"x="30%" width="10%""#));
}

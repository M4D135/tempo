//! Les onglets concernent des années civiles. Le solde disponible reste
//! celui de l'exercice de l'organisation, même pour une année historique.
use super::*;
use crate::duration;
use axum::extract::Query;
use chrono::{Datelike, NaiveDate, Utc};
use maud::{Markup, html};
use sqlx::Row;
use std::collections::{BTreeMap, BTreeSet};

#[derive(serde::Deserialize)]
pub(super) struct Filters {
    annee: Option<String>,
    tab: Option<String>,
    filtre: Option<String>,
}
struct Leave {
    id: String,
    label: String,
    color: String,
    status: String,
    period: duration::Period,
    quantity: f64,
}
struct Year {
    selected: i32,
    years: BTreeSet<i32>,
    leaves: Vec<Leave>,
    exports: bool,
    adjust: Option<bool>,
    create: bool,
}
#[derive(serde::Deserialize)]
struct Entry {
    kind: String,
    date: NaiveDate,
    quantity: f64,
}
fn ledger_year(entries: &[Entry], year: i32) -> Option<f64> {
    let consumed = entries.iter().any(|e| e.kind == "CONSUMPTION");
    let mut totals = BTreeMap::new();
    for row in entries {
        if match row.kind.as_str() {
            "CONSUMPTION" | "RESTITUTION" => consumed,
            "RESERVATION" | "RESERVATION_RELEASE" => !consumed,
            _ => false,
        } {
            *totals.entry(row.date.year()).or_insert(0.) -= row.quantity;
        }
    }
    totals.values().any(|q| *q > 0.).then(|| totals.get(&year).copied().unwrap_or_default().max(0.))
}
async fn load(c: &Config, u: &User, today: NaiveDate, query: &Filters) -> Result<Year> {
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let p = acl::effective(&mut tx, u).await?;
    let flags = store::personal_features(&mut tx, u, false).await?.enabled;
    let mut years = BTreeSet::from([today.year()]);
    let ranges=sqlx::query_as::<_,(i32,i32)>(r#"SELECT DISTINCT left("startDate",4)::int,left("endDate",4)::int FROM "LeaveRequest" WHERE "organizationId"=$1 AND "userId"=$2"#)
        .bind(&u.org).bind(&u.id).fetch_all(&mut *tx).await?;
    for (first, last) in ranges {
        years.extend(first..=last);
    }
    let selected =
        query.annee.as_ref().and_then(|s| s.parse::<i32>().ok()).filter(|y| years.contains(y)).unwrap_or(today.year());
    let from = NaiveDate::from_ymd_opt(selected, 1, 1).ok_or_else(Problem::internal)?;
    let to = NaiveDate::from_ymd_opt(selected, 12, 31).ok_or_else(Problem::internal)?;
    let rows=sqlx::query(r#"SELECT r.id,t.label,t.color,r.status::text,r."chargedQuantity"::float8 AS quantity,
       jsonb_build_object('startDate',r."startDate",'endDate',r."endDate",'startPart',r."startPart",'endPart',r."endPart") AS period,
       coalesce((SELECT jsonb_agg(jsonb_build_object('kind',l.type,'date',l."effectiveDate",'quantity',l.quantity))
          FROM "LeaveBalanceTransaction" l JOIN "LeaveBalanceAccount" a ON a.id=l."accountId"
          JOIN "User" owner ON owner.id=a."userId" AND owner."organizationId"=$1
          JOIN "LeaveType" lt ON lt.id=a."leaveTypeId" AND lt."organizationId"=$1
          WHERE l."requestId"=r.id AND l.type IN ('CONSUMPTION','RESTITUTION','RESERVATION','RESERVATION_RELEASE')),'[]'::jsonb) AS ledger
       FROM "LeaveRequest" r JOIN "LeaveType" t ON t.id=r."leaveTypeId" AND t."organizationId"=$1
       WHERE r."organizationId"=$1 AND r."userId"=$2 AND r."startDate"<=$4 AND r."endDate">=$3 ORDER BY r."startDate",r.id"#)
       .bind(&u.org).bind(&u.id).bind(from.to_string()).bind(to.to_string()).fetch_all(&mut *tx).await?;
    let mut leaves = Vec::new();
    let mut rules = None;
    for row in rows {
        let period: duration::Period =
            serde_json::from_value(row.try_get("period")?).map_err(|_| Problem::internal())?;
        let entries: Vec<Entry> = serde_json::from_value(row.try_get("ledger")?).map_err(|_| Problem::internal())?;
        let quantity = if let Some(n) = ledger_year(&entries, selected) {
            n
        } else if period.start_date.year() == period.end_date.year() {
            row.try_get("quantity")?
        } else {
            if rules.is_none() {
                rules = Some((
                    store::schedule(&mut tx, &u.org, &u.id).await?,
                    store::holidays(&mut tx, &u.org, &u.id, from, to, false).await?,
                ));
            }
            let (schedule, holidays) = rules.as_ref().ok_or_else(Problem::internal)?;
            duration::compute(period, schedule, holidays)
                .map_err(|_| Problem::internal())?
                .breakdown
                .iter()
                .filter(|d| d.date.year() == selected)
                .map(|d| d.charged)
                .sum()
        };
        leaves.push(Leave {
            id: row.try_get("id")?,
            label: row.try_get("label")?,
            color: crate::daily::normalize_hex_color(Some(row.try_get("color")?))
                .ok()
                .flatten()
                .unwrap_or_else(|| "#5B5BD6".into()),
            status: row.try_get("status")?,
            period,
            quantity,
        });
    }
    tx.commit().await?;
    Ok(Year {
        selected,
        years,
        leaves,
        exports: flags["exports"],
        adjust: p.contains("balance.adjustment.request.self").then_some(flags["balance_adjustments"]),
        create: p.contains("request.create.self") && flags["leave_requests"],
    })
}
fn gap(end: NaiveDate, start: NaiveDate) -> bool {
    end.iter_days().skip(1).take(7).take_while(|d| *d < start).any(|d| d.weekday().number_from_monday() <= 5)
}
struct Group<'a> {
    first: NaiveDate,
    last: NaiveDate,
    items: Vec<&'a Leave>,
}
fn groups(leaves: Vec<&Leave>, upcoming: bool) -> Vec<Group<'_>> {
    let mut groups = Vec::<Group>::new();
    let mut drafts = Vec::new();
    for leave in leaves {
        let start = leave.period.start_date;
        let end = leave.period.end_date;
        if upcoming && leave.status == "DRAFT" {
            drafts.push(Group { first: start, last: end, items: vec![leave] });
            continue;
        }
        if let Some(last) = groups.last_mut()
            && !gap(last.last, start)
        {
            last.last = last.last.max(end);
            last.items.push(leave);
        } else {
            groups.push(Group { first: start, last: end, items: vec![leave] });
        }
    }
    groups.extend(drafts);
    groups.sort_by_key(|r| r.first);
    if !upcoming {
        groups.reverse()
    }
    groups
}
fn number(q: f64) -> String {
    if q == 0.0 {
        return "0".into();
    }
    q.to_string().replace('.', ",")
}
fn row(item: &Leave, year: i32) -> Markup {
    let p = item.period;
    let crosses_year = p.start_date.year() != p.end_date.year();
    let unit = if crosses_year {
        "j"
    } else if item.quantity > 1.0 {
        "jours"
    } else {
        "jour"
    };
    html! {
        div.period-entry{
            a href={"/demandes/"(item.id)}{
                svg.period-icon width="36" height="36" viewBox="0 0 36 36" color=(item.color) aria-hidden="true"{
                    rect width="36" height="36" rx="11" fill="currentColor" fill-opacity=".15"{}
                    g transform="translate(9 9)"{(icons::icon("PartyPopper"))}
                }
                span{
                    strong{
                        @if p.start_date==p.end_date{"Le "(home::short_date(p.start_date))}
                        @else{"Du "(home::short_date(p.start_date))" au "(home::short_date(p.end_date))}
                    }
                    (item.label)" · "(number(item.quantity))" "(unit) @if crosses_year{" en "(year)}
                }
                span.leave-status data-status=(item.status){(pages::leave_status(&item.status))}
            }
            @if item.status=="DRAFT"{a.resume href={"/demandes/"(item.id)"/modifier"}{"Reprendre"}}
        }
    }
}
fn list(items: Vec<&Leave>, year: i32, upcoming: bool) -> Markup {
    html! {
        @if items.is_empty(){p{(if upcoming{"Aucun congé à venir"}else{"Aucune demande dans l’historique."})}}
        @for g in groups(items,upcoming){
            @if let [single]=g.items.as_slice(){(row(single,year))}
            @else{
                details.periodgroup{
                    summary{(g.first.format("%d/%m/%Y"))" – "(g.last.format("%d/%m/%Y"))" · "(g.items.len())" demandes · "(number(g.items.iter().map(|l|l.quantity).sum()))" j"}
                    @for leave in g.items{(row(leave,year))}
                }
            }
        }
    }
}
fn waiting(s: &str) -> bool {
    matches!(s, "CHANGES_REQUESTED" | "PENDING" | "CANCELLATION_PENDING" | "SHORTEN_PENDING")
}
pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Filters>,
    h: HeaderMap,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let c = &app.config;
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    let (year, accounts, projection) =
        tokio::try_join!(load(c, &u, today, &q), api::account_balances(c, &u), projections::personal(c, &u))?;
    let selected = year.selected;
    let available = |unit: &str| {
        accounts.iter().filter(|a| a.required && a.leave_type.unit == unit).map(|a| a.summary.available).sum::<f64>()
    };
    let hours = available("HOURS");
    let consumed = year.leaves.iter().filter(|r| r.status == "APPROVED").map(|r| r.quantity).sum();
    let pending = year.leaves.iter().filter(|r| waiting(&r.status)).map(|r| r.quantity).sum();
    let (upcoming, history): (Vec<_>, Vec<_>) = year.leaves.iter().partition(|r| {
        r.period.end_date >= today && (waiting(&r.status) || matches!(r.status.as_str(), "APPROVED" | "DRAFT"))
    });
    let pref = calendarpage::pref(&h, "mes-conges:tab");
    let tab =
        q.tab.as_deref().or(q.filtre.as_deref()).filter(|s| matches!(*s, "history" | "upcoming")).or(pref.as_deref());
    let future = match tab {
        Some("history") => false,
        Some("upcoming") => true,
        _ => !upcoming.is_empty(),
    };
    let selected_tab = if future { "upcoming" } else { "history" };
    let mut res = pages::layout(
        "Mes congés",
        html! {
            h1{"Mes congés"}
            p{"Vos absences à venir et votre historique, regroupés par périodes."}
            div.personal-actions{
                @if let Some(active)=year.adjust{a href="/mes-conges/ajustements"{(icons::icon("Scale"))(if active{"Corriger un solde"}else{"Historique des ajustements"})}}
                @if year.create{a href="/poser"{(icons::icon("CalendarPlus"))"Poser un congé"}}
            }
            @if let Some(a)=accounts.first(){
                p.personal-exercise{
                    "Soldes de l’exercice du "(a.period.start.parse().map(home::short_date).unwrap_or_else(|_|pages::date_fr(&a.period.start)))
                    " au "(a.period.end.parse().map(home::short_date).unwrap_or_else(|_|pages::date_fr(&a.period.end)))". Montants indicatifs selon les règles paramétrées."
                }
            }
            @if year.exports{
                details.periodgroup.personal-export{
                    summary{"Exporter mes demandes"}
                    form id="personal-download" action="/api/v1/exports/demandes" method="get" aria-describedby="download-hint"{
                        p{"Téléchargez une copie de vos demandes au format CSV."}
                        div{
                            label{"Début de la période, à partir du" input type="date" id="download-from" name="du";}
                            label{"Jusqu’au" input type="date" id="download-to" name="au" aria-describedby="download-error";}
                        }
                        p id="download-error" role="alert" hidden{}
                        p id="download-status" role="status" hidden{"Préparation du fichier…"}
                        button.secondary type="submit"{(icons::icon("FileDown"))"Exporter mes demandes (.csv)"}
                        p id="download-hint"{"Les demandes couvrant tout ou partie de cette période sont incluses. Sans dates, elles le sont toutes. Au-delà de 10 000 demandes, aucun fichier partiel n’est créé."}
                    }
                }
            }
            div.cards.totals.personal-totals{
                section{small{"Posés en "(selected)}strong{(number(consumed))} " j"}
                section{small{"En pré-validation"}strong{(number(pending))} " j"}
                section{small{"Disponibles"}strong{(number(available("DAYS")))} " j" @if hours!=0.{" · " strong{(number(hours))}" h"}}
            }
            @if let Some((forecast,team_link))=projection{
                section.personal-forecast{
                    (forecast)
                    div{
                        @if year.create{a href="/poser"{"Simuler en préparant une demande"}}
                        (team_link)
                    }
                }
            }
            nav.yearlinks aria-label="Année civile des absences"{
                @for y in year.years.iter().rev(){
                    a aria-current=[(*y==selected).then_some("page")] href={"/mes-conges" @if *y!=today.year(){"?annee="(y)}}{(y)}
                }
            }
            nav.yearlinks.period-tabs aria-label="Période des demandes"{
                @for (active,tab,title,n) in [(future,"upcoming","À venir",upcoming.len()),(!future,"history","Historique",history.len())]{
                    a aria-current=[active.then_some("page")] href={"/mes-conges?annee="(selected)"&tab="(tab)}{
                        (title)@if n>0{span{(n)}}
                    }
                }
            }
            div.period-list aria-label="Mes demandes" role="region"{(list(if future{upcoming}else{history},selected,future))}
            @if !accounts.is_empty(){
                details.periodgroup{
                    summary{"Détail des soldes"}
                    @for a in accounts{
                        article{
                            div{strong{(a.leave_type.label)}
                                p{"Droits "(number(a.summary.entitled))" · Corrections "(number(a.summary.adjusted))" · Réservé "(number(a.summary.reserved))" · Consommé "(number(a.summary.consumed))}
                            }
                            b{(number(a.summary.available))(if a.leave_type.unit=="DAYS"{" j"}else{" h"})}
                        }
                    }
                }
            }@else{p{"Aucun solde pour la période en cours."}}
        },
        true,
    );
    if q.tab.as_deref() == Some(selected_tab) {
        calendarpage::cookie(&mut res, c, "mes-conges:tab", selected_tab)?;
    }
    Ok(res)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn zero_has_no_sign_in_leave_totals() {
        assert_eq!(number(-0.0), "0");
        assert_eq!(number(-0.5), "-0,5");
    }
    #[test]
    fn ledger_precedes_estimate_and_releases_cancel() {
        let amounts =
            |kind: &str, date: &str, q: f64| Entry { kind: kind.into(), date: date.parse().unwrap(), quantity: q };
        let mut entries = vec![amounts("RESERVATION", "2026-12-31", -1.), amounts("RESERVATION", "2027-01-02", -1.5)];
        assert_eq!(ledger_year(&entries, 2027), Some(1.5));
        entries.push(amounts("CONSUMPTION", "2026-12-31", -0.5));
        assert_eq!(ledger_year(&entries, 2027), Some(0.));
        assert_eq!(ledger_year(&entries, 2026), Some(0.5));
        entries.push(amounts("RESTITUTION", "2026-12-31", 0.5));
        assert_eq!(ledger_year(&entries, 2026), None);
    }
    #[test]
    fn only_a_working_day_between_groups_splits() {
        let d = |s: &str| s.parse().unwrap();
        assert!(!gap(d("2026-12-18"), d("2026-12-21")));
        assert!(gap(d("2026-12-18"), d("2026-12-22")));
        assert!(!gap(d("2026-12-18"), d("2026-12-12")));
    }
}

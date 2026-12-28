//! Tableau de bord personnel. L’ordre ne concerne que les cartes facultatives.
use super::icons::icon;
use super::{
    calendarpage::{cookie, pref},
    fields::Fields,
    navigation::HomeAccess,
    pages::date_fr,
    *,
};
use axum::{Form, response::Redirect};
use chrono::{Datelike, NaiveDate, Utc};

pub(super) fn long_date(d: NaiveDate) -> String {
    let names = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
    format!(
        "{} {} {} {}",
        names[d.weekday().num_days_from_monday() as usize],
        d.day(),
        crate::calendar::MONTH_NAMES[d.month0() as usize],
        d.year()
    )
}
pub(super) fn short_date(d: NaiveDate) -> String {
    format!("{} {} {}", d.day(), crate::coverage::MONTHS_FR_SHORT[d.month0() as usize], d.year())
}
use maud::{Markup, html};

mod leaves;
mod operations;
mod rest;

const ORDER: &str = "accueil:ordre";
const HIDDEN: &str = "accueil:masques";
const CARDS: [(&str, &str); 6] = [
    ("soldes", "Mes soldes"),
    ("prochaine-absence", "Prochaine absence"),
    ("demandes", "Demandes en cours"),
    ("mes-pauses", "Mes pauses"),
    ("presence-equipe", "L’équipe aujourd’hui"),
    ("equilibre-equipe", "Équilibre des pauses"),
];

fn number(value: f64) -> String {
    value.to_string().replace('.', ",")
}

pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    if let Err(r) = pages::signed(u) {
        return Ok(r.into_response());
    }
    let mut res = Redirect::to("/accueil#tableau").into_response();
    let mut rows = Vec::new();
    let mut hide = Vec::new();
    match f.get("action") {
        "reset" => (),
        "save" => {
            let visible = f.all("visible");
            for (id, _) in CARDS {
                if f.raw(id).is_none() {
                    continue;
                }
                rows.push((f.number(id, 1, CARDS.len() as i32)?, id));
                if !visible.contains(&id) {
                    hide.push(id)
                }
            }
            rows.sort_by_key(|r| r.0);
        }
        _ => return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "dashboard", "Action inconnue.")),
    }
    cookie(&mut res, &app.config, ORDER, &rows.into_iter().map(|r| r.1).collect::<Vec<_>>().join(","))?;
    cookie(&mut res, &app.config, HIDDEN, &hide.join(","))?;
    Ok(res)
}

fn cards(h: &HeaderMap, contents: [Option<Markup>; CARDS.len()], pilot: bool) -> Markup {
    let order = pref(h, ORDER).unwrap_or_default();
    let hidden = pref(h, HIDDEN).unwrap_or_default();
    let mut cards = CARDS
        .into_iter()
        .zip(contents)
        // La préférence existe aussi quand la carte d’équipe n’a aucune donnée autorisée.
        .filter(|((id, _), content)| content.is_some() || (*id == "equilibre-equipe" && !pilot))
        .map(|((id, label), content)| (id, label, content, hidden.split(',').any(|k| k == id)))
        .collect::<Vec<_>>();
    cards.sort_by_key(|r| order.split(',').position(|k| k == r.0).unwrap_or(usize::MAX));
    html! {
        details.dashboard-editor{
            summary id="tableau"{"Mon tableau de bord" span{(icon("SlidersHorizontal"))" Personnaliser"}}

            form method="post" action="/accueil"{
                p{"Cochez les cartes à afficher et indiquez leur position sur cet appareil."}
                @for (i,(id,label,content,hidden)) in cards.iter().enumerate(){
                    div.menuline{
                        label.inlinecheck{input type="checkbox" name="visible" value=(id) checked[!*hidden];(label) @if content.is_none(){" · Aucune donnée disponible pour ce profil"}}
                        label{"Position " input name=(id) type="number" min="1" max=(cards.len()) value=(i+1) required;}
                    }
                }
                div.calbar{
                    button name="action" value="save"{"Enregistrer"}
                    button.secondary name="action" value="reset" formnovalidate{"Rétablir l’accueil"}
                }
            }
        }
        div.personal-heading{span{"👤 Mon espace perso"}}
        div.homegrid{
            @for (id,label,body,hidden) in cards{
                @if let Some(body)=body.filter(|_|!hidden){section id={"carte-"(id)} aria-label=(label){@if !matches!(id,"mes-pauses"|"presence-equipe"){h2{(label)}}(body)}}
            }
        }
    }
}

pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    h: HeaderMap,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let c = &app.config;
    let (a, pending) =
        navigation::current(|p| (p.home.clone(), p.counters.pending_approvals)).ok_or_else(Problem::internal)?;
    let pilot = pilot::allowed(&a.permissions);
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    let can_create = a.personal["leave_requests"] && a.permissions.contains("request.create.self");
    let (accounts, celebration, daily, (shortcut, clock)) = tokio::try_join!(
        api::account_balances(c, &u),
        ambience::dashboard(c, &u),
        banner::dashboard(c, &u),
        punches::shortcut(c, &u)
    )?;
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let (actions, waiting) =
        leaves::actions(&mut tx, &u, today, can_create && a.permissions.contains("request.edit.self")).await?;
    let next = leaves::next(&mut tx, &u, today).await?;
    let mine = operations::view(&mut tx, &u, &a, clock).await?;
    let (absent, presence) = pilot::today(&mut tx, &u, today, pilot).await?;
    let rest = if a.personal["balance_projection"]
        && ["projection.view.self", "request.view.self", "balance.view.self"].iter().all(|k| a.permissions.contains(k))
    {
        Some(rest::view(&mut tx, &u, today).await?)
    } else {
        None
    };
    tx.commit().await?;
    let show_balance = ["leave_requests", "balance_adjustments", "balance_projection"].iter().any(|k| a.personal[k]);
    let can_adjust = show_balance && a.permissions.contains("balance.adjustment.request.self");
    let can_add = can_create && next.is_some();
    let widgets = cards(
        &h,
        [
            show_balance.then(|| leaves::balances(&accounts)),
            next.or_else(|| {
                a.personal["leave_requests"]
                    .then(|| html! {p{"Aucune absence prévue."} @if can_create{a href="/poser"{"Poser un congé"}}})
            }),
            waiting.or_else(|| {
                a.personal["leave_requests"]
                    .then(|| html! {a.widget-link href="/mes-conges"{"Tout voir"} p.no-requests{(icon("CheckCircle2"))"Aucune demande en attente."}})
            }),
            rest,
            (!pilot && !presence.0.is_empty()).then_some(presence),
            // La permission de projection d’équipe implique déjà le mode pilotage,
            // qui réserve la consultation à la page dédiée.
            None,
        ],
        pilot,
    );
    Ok(pages::layout(
        "Accueil",
        html! {
            div.greeting{
                div{
                    h1{"Bonjour, "(&u.first)" 👋"}
                    div.greeting-date{time datetime=(today.to_string()){(long_date(today))}(celebration)}
                }
                div.quick{
                    a href="/calendrier"{(icon("CalendarDays"))"Calendrier"}
                    @if can_create{a.tempo-primary href="/poser"{"Poser un congé"(icon("ArrowRight"))}}
                    @if let Some(link)=shortcut{a href=(link){"Pointer"}}
                }
            }
            (actions)(mine)(daily)
            @if pilot{
                section{h2{"Pilotage"}div.calbar{
                    a href="/validations"{(pending)" à pré-valider"}
                    @if a.permissions.contains("calendar.view.team")||a.permissions.contains("calendar.view.all"){span{(absent)" absent(s) aujourd’hui"}}
                    a href="/pilotage"{"Ouvrir le pilotage"}
                }}
            }
            (widgets)
            @if can_adjust || can_add{
                nav.calbar aria-label="Raccourcis des congés"{
                    @if can_adjust{a href="/mes-conges/ajustements"{"Corrections de solde"}}
                    @if can_add{a href="/poser"{"Ajouter une absence"}}
                }
            }
        },
        true,
    ))
}

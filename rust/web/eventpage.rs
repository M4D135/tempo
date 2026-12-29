//! Chaque écriture contrôle de nouveau les droits sur l'équipe source et la destination.
use super::{eventstore::*, *};
use axum::{Form, extract::Query, response::Redirect};
use chrono::{NaiveDate, Utc};
use maud::{Markup, html};
use std::collections::{BTreeMap, HashSet};

const CONFIG: &str = "/admin/evenements";
const EVENTS: &str = "/calendrier/evenements";
type Fields = BTreeMap<String, String>;
fn field<'a>(f: &'a Fields, k: &str) -> &'a str {
    f.get(k).map_or("", String::as_str)
}
fn invalid() -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_event_input", "Vérifiez les données de l’événement.")
}
fn payload(f: &Fields) -> Value {
    let mut v = json!(f);
    for key in ["daysBefore", "sortOrder", "recurrenceInterval"] {
        if let Some(n) = f.get(key) {
            v[key] = json!(n.parse::<i64>().ok());
        }
    }
    for key in ["recurrenceUntil", "description", "reminderOptionId"] {
        if field(f, key).trim().is_empty() {
            v[key] = Value::Null;
        }
    }
    v["active"] = json!(field(f, "active") == "on");
    v
}
fn next_sort_order(orders: impl Iterator<Item = i64>) -> i64 {
    orders.fold(0, i64::max).saturating_add(10).min(10_000)
}
fn config_actions(id: &str, order: i64, active: bool) -> Markup {
    html! {
        input type="hidden" name="id" value=(id);
        label{"Ordre" input name="sortOrder" type="number" min="0" max="10000" required value=(order);}
        label{"Disponibilité" span{input type="checkbox" name="active" checked[active];
            span.active-label aria-hidden="true"{(if active{"Actif"}else{"Inactif"})}
        }}
        div.event-buttons{
            button.secondary type="submit" name="action" value="save"{@if id.is_empty(){(icons::icon("Plus"))"Ajouter"}@else{(icons::icon("Save"))"Enregistrer"}}
            @if !id.is_empty(){details{summary{(icons::icon("Trash2"))"Supprimer"}
                button type="submit" name="action" value="delete" formnovalidate{"Confirmer la suppression"}}}
        }
    }
}
fn edit_type(t: &TypeRow) -> Markup {
    html! {form.event-editor method="post"{
        @if t.id.is_empty(){
            div.event-intro{h3{"Nouveau type"}p{"Son libellé, son symbole et sa couleur seront proposés dans le calendrier."}}
        }@else{h3{span aria-hidden="true" data-color=(&t.color){
            @if let Ok(Some(color))=crate::daily::normalize_hex_color(Some(&t.color)){
                svg.badge-tint width="44" height="44" aria-hidden="true"{rect width="44" height="44" rx="11" fill=(color) fill-opacity="0.22"{}}
            }
            span.event-glyph{(&t.emoji)}}div{(&t.label)small{"Ordre "(t.sort_order)}}b.active[t.active]{(if t.active{"Actif"}else{"Inactif"})}}}
        input type="hidden" name="kind" value="type";
        label{"Libellé" input name="label" required maxlength="80" value=(&t.label);}
        label{"Emoji" input required maxlength="16" name="emoji" value=(&t.emoji);}
        label{"Couleur" input required type="color" name="color" value=(&t.color);}
        (config_actions(&t.id,t.sort_order,t.active))
    }}
}
fn edit_reminder(r: &ReminderRow) -> Markup {
    html! {form.event-editor.reminder method="post"{
        @if r.id.is_empty(){
            div.event-intro{h3{"Nouvelle option de rappel"}p{"Le délai est exprimé en jours avant chaque occurrence."}}
        }@else{h3{span{(icons::icon("BellRing"))}div{(&r.label)small{@if r.days_before==0{"Le jour de l’événement"}@else{(r.days_before)" jour"@if r.days_before>1{"s"}" avant"}}}b.active[r.active]{(if r.active{"Actif"}else{"Inactif"})}}}
        input type="hidden" name="kind" value="reminder";
        label{"Jours avant" input required type="number" min="0" max="366" name="daysBefore" value=[(!r.id.is_empty()).then_some(r.days_before)];}
        label{"Libellé" input name="label" required maxlength="80" value=(&r.label);}
        (config_actions(&r.id,r.sort_order,r.active))
    }}
}
fn actions(id: &str) -> Markup {
    html! {
     button type="submit" name="action" value="save"{@if id.is_empty(){"Ajouter"}@else{"Enregistrer"}}
     @if !id.is_empty(){details{summary{"Suppression"}button type="submit" name="action" value="delete" formnovalidate{"Confirmer la suppression"}}}
    }
}
pub(super) async fn config(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    require_active_permission(&mut tx, &u, "calendar.event.config").await?;
    let (types, reminders) = list_team_event_configuration(&mut tx, &u).await?;
    tx.commit().await?;
    let new_type = TypeRow {
        id: String::new(),
        label: String::new(),
        emoji: String::new(),
        color: "#5B5BD6".into(),
        sort_order: next_sort_order(types.iter().map(|t| t.sort_order)),
        active: true,
    };
    let new_reminder = ReminderRow {
        id: String::new(),
        label: String::new(),
        days_before: 0,
        sort_order: next_sort_order(reminders.iter().map(|r| r.sort_order)),
        active: true,
    };
    Ok(pages::layout(
        "Événements du calendrier",
        html! {
        (crate::web::pages::back_to_admin()) h1{"Événements du calendrier"}
        p{"Configurez le catalogue propre à votre organisation. Les formulaires et le calendrier utilisent directement ces valeurs."}
        div.event-config{
            h2{(icons::icon("CalendarCog"))"Types d’événement"}
            p{"Libellés, symboles, couleurs et ordre affichés aux utilisateurs."}
            span{(types.len())" type"@if types.len()>1{"s"}}
            details.event-add{summary{(icons::icon("Plus"))"Ajouter un type"}(edit_type(&new_type))}
            @for t in &types{(edit_type(t))}
        }
        div.event-config{
            h2{(icons::icon("BellRing"))"Options de rappel"}
            p{"Délais proposés lors de la création d’un événement."}
            span{(reminders.len())" rappel"@if reminders.len()>1{"s"}}
            details.event-add{summary{(icons::icon("Plus"))"Ajouter un rappel"}(edit_reminder(&new_reminder))}
            @for r in &reminders{(edit_reminder(r))}
        }
        },
        true,
    ))
}
pub(super) async fn configure(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, f), |tx, (u, f)| {
        Box::pin(async move {
            let id = field(f, "id");
            match (field(f, "kind"), field(f, "action"), id.is_empty()) {
                ("type", "save", true) => {
                    create_team_event_type(tx, u, payload(f)).await?;
                }
                ("type", "save", false) => {
                    update_team_event_type(tx, u, id, payload(f)).await?;
                }
                ("type", "delete", false) => delete_team_event_type(tx, u, id).await?,
                ("reminder", "save", true) => {
                    create_team_event_reminder_option(tx, u, payload(f)).await?;
                }
                ("reminder", "save", false) => {
                    update_team_event_reminder_option(tx, u, id, payload(f)).await?;
                }
                ("reminder", "delete", false) => delete_team_event_reminder_option(tx, u, id).await?,
                _ => return Err(invalid()),
            }
            Ok(())
        })
    })
    .await?;
    Ok(Redirect::to(CONFIG).into_response())
}
struct Options<'a> {
    teams: &'a [(String, String)],
    types: &'a [TypeRow],
    reminders: &'a [ReminderRow],
    start: NaiveDate,
    end: NaiveDate,
    filter: &'a str,
}
fn editor(o: &Options<'_>, e: Option<&EventRow>) -> Markup {
    let id = e.map_or("", |r| r.id.as_str());
    let team = e.map_or(o.filter, |r| &r.team_id);
    html! {
    form method="post" action=(EVENTS){
    input type="hidden" name="id" value=(id);
    input type="hidden" name="from" value=(o.start);
    input type="hidden" name="to" value=(o.end);
    input type="hidden" name="filter" value=(o.filter);
    label{"Équipe" select name="teamId" required{@for (key,name) in o.teams{option value=(key) selected[key==team]{(name)}}}}
    label{"Type" select name="eventTypeId" required{
    @for t in o.types{
    @let selected=e.is_some_and(|r|r.event_type_id==t.id);
    @if t.active||selected{option value=(&t.id) selected[selected] disabled[!t.active]{(&t.emoji)" "(&t.label)@if !t.active{" (inactif)"}}}
    }}}
    label{"Titre" input name="title" maxlength="120" required value=(e.map_or("",|r|r.title.as_str()));}
    label{"Description interne" textarea name="description" maxlength="2000"{(e.and_then(|r|r.description.as_deref()).unwrap_or_default())}}
    @for (label,key,part,day,p) in [("Début","startDate","startPart",e.map_or(o.start,|r|r.start_date),e.map_or("FULL",|r|part_name(r.start_part))),("Fin","endDate","endPart",e.map_or(o.start,|r|r.end_date),e.map_or("FULL",|r|part_name(r.end_part)))]{
    label{(label)input type="date" name=(key) required value=(day);}
    label{(label)" de journée" select name=(part){@for (val,name) in [("FULL","Journée"),("MORNING","Matin"),("AFTERNOON","Après-midi")]{option value=(val) selected[val==p]{(name)}}}}
    }
    label{"Répétition" select name="recurrence"{@for (value,label) in [("NONE","Aucune"),("WEEKLY","Hebdomadaire"),("MONTHLY","Mensuelle"),("YEARLY","Annuelle")]{option value=(value) selected[value==e.map_or("NONE",|r|recurrence_name(r.recurrence))]{(label)}}}}
    label{"Intervalle" input name="recurrenceInterval" type="number" min="1" value=(e.map_or(1,|r|r.recurrence_interval));}
    label{"Répéter jusqu’au" input type="date" name="recurrenceUntil" value=(e.and_then(|r|r.recurrence_until).map(|d|d.to_string()).unwrap_or_default());}
    label{"Rappel" select name="reminderOptionId"{option value=""{"Sans rappel"}
    @for r in o.reminders.iter().filter(|r|r.active){option value=(&r.id) selected[e.is_some_and(|v|v.reminder_option_id.as_ref()==Some(&r.id))]{(&r.label)}}}}
    (actions(id))
    }}
}
fn period(f: &Fields) -> Result<(NaiveDate, NaiveDate)> {
    let today = Utc::now().with_timezone(&chrono_tz::Europe::Paris).date_naive();
    let start = f.get("from").map(|v| v.parse()).transpose().map_err(|_| invalid())?.unwrap_or(today);
    let end = f
        .get("to")
        .map(|v| v.parse())
        .transpose()
        .map_err(|_| invalid())?
        .unwrap_or_else(|| start.checked_add_days(chrono::Days::new(89)).unwrap_or(start));
    if end < start || (end - start).num_days() > 366 {
        return Err(invalid());
    }
    Ok((start, end))
}
pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(f): Query<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    let (start, end) = period(&f)?;
    let filter = field(&f, "filter");
    let mut tx = app.config.pool.begin().await?;
    let (teams, items) = managed(&mut tx, &u, start, end, (!filter.is_empty()).then_some(filter)).await?;
    let (types, reminders) = list_team_event_configuration(&mut tx, &u).await?;
    tx.commit().await?;
    let options = Options { teams: &teams, types: &types, reminders: &reminders, start, end, filter };
    let mut seen = HashSet::new();
    Ok(pages::layout(
        "Gérer les événements",
        html! {
        h1{"Événements d’équipe"}
        form method="get"{
        label{"Du" input type="date" name="from" value=(start);}
        label{"Au" input type="date" name="to" value=(end);}
        label{"Équipe" select name="filter"{option value=""{"Toutes mes équipes"}@for (id,name) in &teams{option value=(id) selected[id==filter]{(name)}}}}
        button{"Afficher"}}
        section{h2{"Nouvel événement"}
        @if teams.is_empty() {p{"Aucune équipe à gérer."}} @else if !types.iter().any(|t|t.active){p{"Demandez à votre administrateur d’activer un type d’événement."}} @else{(editor(&options,None))}}
        section{h2{"Séries et événements de la période"}
        @if items.is_empty(){p{"Aucun événement sur la période."}}
        @for item in &items{
        @let event=&item.event;
        @if seen.insert(&event.id){
        details{summary{(item.occurrence.start_date)" · "(&event.title)" · "(teams.iter().find(|t|t.0==event.team_id).map_or("",|t|&t.1))}
        @if recurrence_name(event.recurrence)!="NONE"{p{"Les modifications et la suppression concernent toute la série."}}
        (editor(&options,Some(event)))}
        }
        }}
        },
        true,
    ))
}
pub(super) async fn change(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    let (start, end) = period(&f)?;
    let filter = clocking::url_encode(field(&f, "filter"));
    store::serializable(&app.config.pool, &(u, f), |tx, (u, f)| {
        Box::pin(async move {
            let id = field(f, "id");
            match (field(f, "action"), id.is_empty()) {
                ("save", true) => {
                    create_team_event(tx, u, payload(f)).await?;
                }
                ("save", false) => {
                    update_team_event(tx, u, id, payload(f)).await?;
                }
                ("delete", false) => delete_team_event(tx, u, id).await?,
                _ => return Err(invalid()),
            }
            Ok(())
        })
    })
    .await?;
    Ok(Redirect::to(&format!("{EVENTS}?from={start}&to={end}&filter={filter}")).into_response())
}

//! Calendrier utilisable avec ou sans le client WebAssembly. La sélection de deux demi-journées ne crée
//! aucun brouillon avant la confirmation du formulaire de congé.
use super::{
    grid::{self, Grid, Marker, Scope, day, invalid},
    *,
};
use crate::{
    agenda::{self, Span},
    calendar::*,
    presence::PresenceHalf as Half,
};
use axum::{
    Form,
    extract::{Query, RawQuery},
    response::Redirect,
};
use chrono::{NaiveDate, Utc};
use maud::{Markup, html};
use std::collections::{BTreeMap, HashSet};
mod views;

type Fields = BTreeMap<String, String>;
pub(super) fn pref(h: &HeaderMap, key: &str) -> Option<String> {
    cookie_value(h, &format!("tempo:pref:{key}"))
}
pub(super) fn cookie_value(h: &HeaderMap, name: &str) -> Option<String> {
    h.get_all(header::COOKIE).iter().filter_map(|s| s.to_str().ok()).flat_map(|s| s.split(';')).find_map(|s| {
        let (k, v) = s.trim().split_once('=')?;
        if k != name || v.len() > 1800 {
            return None;
        }
        percent_encoding::percent_decode_str(v).decode_utf8().ok().map(|s| s.into_owned())
    })
}
pub(super) fn cookie(r: &mut Response, c: &Config, k: &str, v: &str) -> Result<()> {
    let value = format!(
        "tempo:pref:{k}={}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax{}",
        clocking::url_encode(v),
        if c.secure { "; Secure" } else { "" }
    );
    r.headers_mut().append(header::SET_COOKIE, value.parse().map_err(|_| Problem::internal())?);
    Ok(())
}
fn fields(q: Option<String>) -> (Fields, bool) {
    let mut f = Fields::new();
    let mut repeats = HashSet::new();
    for (k, v) in url::form_urlencoded::parse(q.as_deref().unwrap_or_default().as_bytes()) {
        if f.insert(k.to_string(), v.into_owned()).is_some() {
            repeats.insert(k.into_owned());
        }
    }
    for k in &repeats {
        f.remove(k);
    }
    (f, repeats.contains("equipe"))
}
struct View {
    win: CalendarPeriodWindow,
    base: CalendarHrefState,
    nav: CalendarNavigationHrefs,
    today: NaiveDate,
    scope: Scope,
    data: Grid,
    visible: Vec<usize>,
    labels: BTreeMap<NaiveDate, Vec<Marker>>,
    by_member: bool,
    dense: bool,
    create: bool,
    record: bool,
    recordable: HashSet<String>,
}
fn window(
    q: &Fields,
    h: &HeaderMap,
    today: NaiveDate,
    account: Option<String>,
) -> Result<(CalendarChoice, CalendarPeriodWindow)> {
    let choice = resolve_calendar_choice(&ResolveCalendarChoiceInput {
        requested_display: q.get("affichage").cloned(),
        requested_period: q.get("periode").cloned(),
        requested_view: q.get("vue").cloned(),
        account_preference: account,
        saved_preference: pref(h, "cal:vue"),
    });
    let legacy = q
        .get("annee")
        .filter(|_| choice.period == CalendarPeriod::Annee || q.get("vue").is_some_and(|s| s == "annee"))
        .map(|v| format!("{v}-01"));
    let month = q
        .get("mois")
        .filter(|v| is_navigable_calendar_month(Some(v)))
        .cloned()
        .or(legacy.filter(|v| is_navigable_calendar_month(Some(v))))
        .unwrap_or_else(|| today.format("%Y-%m").to_string());
    let win = calendar_period_window(&CalendarPeriodWindowInput {
        period: choice.period,
        month,
        today: today.to_string(),
        requested_day: q.get("jour").cloned(),
        requested_anchor: q.get("ancre").cloned(),
    })
    .map_err(|_| invalid())?;
    Ok((choice, win))
}
pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    instant: Option<Extension<chrono::DateTime<Utc>>>,
    h: HeaderMap,
    RawQuery(q): RawQuery,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let (q, duplicate) = fields(q);
    // Le banc de rendu peut fournir un instant dans les extensions internes de la requête.
    let now = instant.map(|Extension(value)| value).unwrap_or_else(Utc::now);
    let today = now.with_timezone(&u.zone).date_naive();
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").execute(&mut *tx).await?;
    let permissions = acl::effective(&mut tx, &u).await?;
    if !permissions.contains("calendar.view.team") && !permissions.contains("calendar.view.all") {
        return Ok(Redirect::to("/accueil").into_response());
    }
    let (account, team) = sqlx::query_as::<_, (Option<String>, Option<String>)>(
        r#"SELECT "calendarView","calendarTeamId" FROM "User" WHERE id=$1 AND "organizationId"=$2"#,
    )
    .bind(&u.id)
    .bind(&u.org)
    .fetch_one(&mut *tx)
    .await?;
    let (choice, win) = window(&q, &h, today, account)?;
    let w = Span { start: day(&win.start)?, end: day(&win.end)? };
    let saved = if q.contains_key("equipe") { None } else { pref(&h, "cal:equipe") };
    let scope = grid::scope(&mut tx, &u, w, q.get("equipe").cloned(), saved, team.clone()).await?;
    let base = CalendarHrefState {
        month: win.month.clone(),
        anchor: win.anchor_day.clone(),
        day: win.selected_day.clone(),
        team: scope.key(),
        search: q.get("recherche").map(|v| v.chars().take(120).collect::<String>().trim().to_owned()),
        pending_only: q.get("filtre_nv").is_some_and(|s| s == "1"),
        selection: q.get("selection").is_some_and(|s| s == "1") && supports_half_day_selection(&choice),
        choice,
    };
    if scope.selected.invalid_account_preference {
        sqlx::query(r#"UPDATE "User" SET "calendarTeamId"=$3,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND "calendarTeamId"=$4"#)
 .bind(&u.id).bind(&u.org).bind(&scope.selected.team_id).bind(team).execute(&mut *tx).await?;
    }
    if duplicate || scope.selected.rejected_requested_team {
        tx.commit().await?;
        return Ok(Redirect::to(&calendar_href(&base)).into_response());
    }
    let feature = store::personal_features(&mut tx, &u, false).await?;
    let enabled = |k: &str| feature.enabled.get(k) == Some(&true);
    let data =
        grid::load(&mut tx, &u, &scope, w, &permissions, grid::Purpose::Internal { birthdays: enabled("birthdays") })
            .await?;
    let visible = data.filter(base.search.as_deref().unwrap_or_default(), base.pending_only);
    let labels = grid::markers(&mut tx, &u, &scope, w, &data, enabled("school_holidays"), &visible).await?;
    let rights = crate::recording::recording_rights(Some(&permissions.iter().copied().map(str::to_owned).collect()));
    let recordable =
        if rights.can_record && matches!(base.choice.display, CalendarDisplay::Planning | CalendarDisplay::Compact) {
            teamrecord::recordable_people(&mut tx, &u, rights.whole_organization)
                .await?
                .into_iter()
                .map(|(id, _)| id)
                .collect()
        } else {
            HashSet::new()
        };
    let subscription = calendarfeeds::active(&mut tx, &u).await?;
    tx.commit().await?;
    let nav = calendar_navigation_hrefs(&win, &base).map_err(|_| invalid())?;
    let by_member = q.get("mode").cloned().or_else(|| pref(&h, "cal:annee:mode")).as_deref() == Some("membres");
    let dense = q.get("densite").cloned().or_else(|| pref(&h, "cal:annee:densite")).as_deref() == Some("compacte");
    let create = permissions.contains("request.create.self") && enabled("leave_requests");
    let record = rights.can_record;
    let manage =
        permissions.contains("calendar.event.manage.all") || permissions.contains("calendar.event.manage.team");
    let v = View { win, base, nav, scope, data, visible, today, labels, by_member, dense, create, record, recordable };
    let actions = html! {
        @if create||record{
            div.related{
                @if create{a href="/poser"{"Poser un congé"}}
                @if record{a href="/equipe/absences"{"Saisir une absence"}}
            }
        }
        (feed(enabled("calendar_subscriptions"),subscription))
    };
    let body = views::body(&v, &actions)?;
    Ok(pages::layout(
        "Calendrier",
        html! {
        div.cal-heading{
        div.cal-title{h1{"Calendrier"}
            p{"Présences, moments d’équipe, jours fériés et vacances scolaires au même endroit."}}
        div.cal-actions{
            @if manage{
                a.add-event href={"/calendrier/evenements?from="(w.start)"&to="(w.end)}{(icons::icon("CalendarPlus"))span.event-short{"Événement"}span.event-full{"Moment d’équipe"}}
            }
            @if enabled("team_planning"){
                @let end=w.end.min(w.start+chrono::Days::new(61));
                @let team=v.scope.selected.team_id.as_deref().map(|t|format!("&equipe={}",clocking::url_encode(t))).unwrap_or_default();
                a href=(format!("/planning-equipe?debut={}&fin={end}{team}",w.start)){"Horaires & postes"}
            }
            @if enabled("exports"){
                button id="add-calendar" type="button" aria-label="Ajouter à mon calendrier" hidden{(icons::icon("CalendarPlus"))span.event-short{"Ajouter"}span.event-full{"Ajouter à mon calendrier"}}
                a id="download-ics" href="/api/v1/exports/calendrier" download{(icons::icon("CalendarArrowDown")) span.event-short{"Exporter ICS"}span.event-full{"Exporter (ICS)"}}
                (export_form(&v))
            }
            button.secondary id="print-page" type="button" aria-label="Imprimer ou exporter en PDF" hidden{(icons::icon("Printer")) span{"Imprimer"}}
        }
        }
        p id="share-result" role="status"{}
        (controls(&v))
        div id="calendrier-surface"{(body)}
        @if v.base.choice.display!=CalendarDisplay::Liste{(actions)}
        },
        true,
    ))
}
fn feed(enabled: bool, subscription: Option<Value>) -> Markup {
    html! {
        @if enabled||subscription.is_some(){
        section id="agenda-externe"{h2{"Agenda externe"}
        p{"Les agendas externes reçoivent les absences approuvées et les titres des événements autorisés. Les descriptions et les anniversaires restent internes."}
        form method="post" action="/calendrier/abonnement"{
        @if let Some(s)=subscription{p{"Abonnement créé le "(s["createdAt"].as_str().unwrap_or_default())}
        button name="action" value="stop"{"Révoquer le lien"}
        @if enabled{details{summary{"Remplacer le lien"}p{"Les agendas utilisant le lien actuel devront être reconfigurés."}button name="action" value="issue"{"Confirmer le remplacement"}}}
        }@else{button name="action" value="issue"{"Créer un lien privé"}}
        }}
        }
    }
}

fn team_input(scope: &Scope) -> Markup {
    let key = scope.key();
    html! {
    label.team-picker{span{(icons::icon("UsersRound"))"Équipe"} select name="equipe" aria-label="Équipe" disabled[scope.teams.is_empty()&&!scope.global()]{
    @if scope.access==CalendarPageAccess::All{option value="toutes" selected[scope.global()]{"Toutes"}}
    @if scope.access==CalendarPageAccess::Team&&scope.teams.len()>=2{option value=(CALENDAR_MY_TEAMS) selected[scope.selected.my_teams]{"Mes équipes"}}
    @if scope.teams.is_empty()&&!scope.global(){option{"Moi uniquement"}}
    @for team in &scope.teams{option value=(&team.id) selected[key.as_ref()==Some(&team.id)]{(&team.name)}}
    }}
    }
}
fn view_inputs(c: &CalendarChoice) -> Markup {
    html! {
    label.period-picker{(icons::icon("CalendarRange"))span{"Période"} select name="periode" aria-label="Période"{@for p in [CalendarPeriod::Semaine,CalendarPeriod::Mois,CalendarPeriod::Trimestre,CalendarPeriod::Semestre,CalendarPeriod::Annee]{
    option value=(period_to_str(p)) selected[p==c.period]{(period_option_label(p))}
    }}}
    label.display-picker{(icons::icon("LayoutGrid"))span{"Affichage"} select name="affichage" aria-label="Affichage"{@for d in [CalendarDisplay::Planning,CalendarDisplay::Compact,CalendarDisplay::Calendrier,CalendarDisplay::Liste,CalendarDisplay::Chaleur]{
    option value=(display_to_str(d)) selected[d==c.display]{(calendar_display_label(d))}
    }}}
    }
}

pub(super) async fn preferences(
    tx: &mut sqlx::PgConnection,
    u: &User,
    h: &HeaderMap,
    account: Option<String>,
    team: Option<String>,
) -> Result<Markup> {
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    let (choice, win) = window(&Fields::new(), h, today, account)?;
    let w = Span { start: day(&win.start)?, end: day(&win.end)? };
    let scope = match grid::scope(tx, u, w, None, pref(h, "cal:equipe"), team).await {
        Ok(scope) => scope,
        Err(Problem(StatusCode::FORBIDDEN, ..)) => return Ok(html! {}),
        Err(e) => return Err(e),
    };
    let feature = store::personal_features(tx, u, false).await?;
    let subscription = calendarfeeds::active(tx, u).await?;
    Ok(html! {
        section id="profil-calendrier"{
            h2{"Calendrier"}
            form method="post" action="/calendrier"{
                input type="hidden" name="retour" value="profil";
                div.calfilters{(team_input(&scope))(view_inputs(&choice))}
                button{"Enregistrer la vue par défaut"}
            }
        }
        (feed(feature.enabled.get("calendar_subscriptions")==Some(&true),subscription))
    })
}

fn controls(v: &View) -> Markup {
    let b = &v.base;
    let c = &b.choice;
    let labels = calendar_period_nav_labels(c.period);
    html! {
    form id="cal-options" method="get" action="/calendrier"{
    section.calendar-controls.quick{
    div.period-nav{
        div.period-range{
        a href=(&v.nav.previous) title=(labels.previous) aria-label=(labels.previous){(icons::icon("ChevronLeft"))}
        details.month-picker{
            @let period=calendar_period_label(&v.win);
            summary title="Aller à un mois ou mémoriser la vue" aria-label={(&period)" · Aller à un mois ou mémoriser la vue"}{
                h2 aria-label="Période affichée"{
                    @if v.win.period==CalendarPeriod::Semaine && let Some((start,end))=period.split_once(" – "){
                        span{(start)" –"}" "span{(end)}
                    }@else{(period)}
                }
            }
            div.month-controls{
            label{"Mois" input name="mois" type="month" value=(&b.month) min=(CALENDAR_MONTH_BOUNDS_MIN) max=(CALENDAR_MONTH_BOUNDS_MAX);}
            button{"Afficher"}
            button.secondary formaction="/calendrier" formmethod="post"{"Mémoriser cette vue"}
            }
        }
        a href=(&v.nav.next) title=(labels.next) aria-label=(labels.next){(icons::icon("ChevronRight"))}
        }
        a href=(&v.nav.today) aria-label="Aujourd’hui"{span{"Aujourd’hui"}abbr{"Auj."}}
    }
    div.calfilters{
    (view_inputs(c))
    @if v.create&&supports_half_day_selection(c){label.select-dates{input type="checkbox" name="selection" value="1" checked[b.selection];(icons::icon("CheckSquare"))"Sélectionner"}}
    (team_input(&v.scope))
    @if !v.scope.teams.is_empty() {
        div.team-choices role="group" aria-label="Choisir une équipe" hidden{
            @for t in &v.scope.teams{
                button type="button" data-team=(&t.id) aria-pressed=(v.scope.selected.team_id.as_ref()==Some(&t.id)){
                    svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true"{
                        circle cx="4" cy="4" r="4" fill=(v.scope.team_colors.get(&t.id).map_or("currentColor",String::as_str)){}
                    }
                    (&t.name)
                }
            }
            @if v.scope.access==CalendarPageAccess::All{button type="button" data-team="toutes" aria-pressed=(v.scope.global()){"Toutes"}}
            @else if v.scope.access==CalendarPageAccess::Team && v.scope.teams.len()>=2{
                button type="button" data-team=(CALENDAR_MY_TEAMS) aria-pressed=(v.scope.selected.my_teams){"Mes équipes"}
            }
        }
    }
    @if let Some(anchor)=&b.anchor {input type="hidden" name="ancre" value=(anchor);}
    }
    }
    div.calbar{
        label{span{"Rechercher un collaborateur"} input name="recherche" type="search" maxlength="120" value=(b.search.as_deref().unwrap_or_default());}
        label title="Afficher uniquement les personnes ayant une demande en attente"{input type="checkbox" name="filtre_nv" value="1" checked[b.pending_only];" Demandes en attente"}
        button{"Filtrer"}
        span.meta title="Les effectifs restent ceux du périmètre complet."
            aria-label=(format!("{} personne(s) affichée(s) sur {}",v.visible.len(),v.data.members.len())){
            (v.visible.len())" personne"@if v.visible.len()>1{"s"}" sur "(v.data.members.len())}
    }
    @if c.display==CalendarDisplay::Chaleur{
        input type="hidden" name="mode" value=(if v.by_member{"membres"}else{"equipe"});
        input type="hidden" name="densite" value=(if v.dense{"compacte"}else{"confort"});
    }
    }

    }
}

pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    h: HeaderMap,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    let (choice, win) = window(&f, &h, Utc::now().with_timezone(&u.zone).date_naive(), None)?;
    let w = Span { start: day(&win.start)?, end: day(&win.end)? };
    let code = encode_calendar_choice(&choice);
    let team=store::serializable(&app.config.pool,&(u,w,&code,f.get("equipe").cloned()),|tx,(u,w,code,requested)|Box::pin(async move{
 let scope=grid::scope(tx,u,*w,requested.clone(),None,None).await?;
 if scope.selected.rejected_requested_team{return Err(Problem::denied("Cette équipe n’est plus disponible."))}
 sqlx::query(r#"UPDATE "User" SET "calendarView"=$3,"calendarTeamId"=$4,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2"#).bind(&u.id).bind(&u.org).bind(code).bind(scope.selected.team_id.as_ref()).execute(tx).await?;
 Ok(scope.key())
 })).await?;
    let path = calendar_href(&CalendarHrefState {
        month: win.month,
        anchor: win.anchor_day,
        team: team.clone(),
        choice,
        day: None,
        search: f.get("recherche").cloned(),
        pending_only: f.contains_key("filtre_nv"),
        selection: f.contains_key("selection"),
    });
    let mut r =
        Redirect::to(if f.get("retour").is_some_and(|s| s == "profil") { "/profil#profil-calendrier" } else { &path })
            .into_response();
    cookie(&mut r, &app.config, "cal:vue", &code)?;
    cookie(&mut r, &app.config, "cal:equipe", team.as_deref().unwrap_or(""))?;
    for (name, k, allowed) in
        [("mode", "cal:annee:mode", ["membres", "equipe"]), ("densite", "cal:annee:densite", ["compacte", "confort"])]
    {
        if let Some(value) = f.get(name)
            && allowed.contains(&value.as_str())
        {
            cookie(&mut r, &app.config, k, value)?;
        }
    }
    Ok(r)
}

pub(super) async fn selection(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(f): Query<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    if !drafts::can_create(&app.config, &u).await? {
        return Err(Problem::denied("Vous ne pouvez pas créer de demande."));
    }
    let point = |key: &str| -> Result<(NaiveDate, Half)> {
        let (d, half) = f.get(key).and_then(|v| v.split_once('/')).ok_or_else(invalid)?;
        Ok((
            day(d)?,
            match half {
                "M" => Half::Morning,
                "A" => Half::Afternoon,
                _ => return Err(invalid()),
            },
        ))
    };
    let p = agenda::selection(point("debut")?, point("fin")?);
    Ok(Redirect::to(&format!(
        "/poser?start={}&end={}&startPart={}&endPart={}",
        p.start_date,
        p.end_date,
        p.start_part.as_str(),
        p.end_part.as_str()
    ))
    .into_response())
}
pub(super) async fn subscription(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    match f.get("action").map(String::as_str) {
        Some("stop") => {
            store::serializable(&app.config.pool, &u, |tx, u| Box::pin(calendarfeeds::stop(tx, u))).await?;
            Ok(Redirect::to("/calendrier").into_response())
        }
        Some("issue") => {
            let value =
                store::serializable(&app.config.pool, &u, |tx, u| Box::pin(calendarfeeds::issue(tx, u))).await?;
            let path = format!(
                "/api/v1/calendrier/abonnement/feed/{}",
                value["token"].as_str().ok_or_else(Problem::internal)?
            );
            let url = app.config.base.join(&path).map_err(|_| Problem::internal())?;
            let mut r = pages::layout(
                "Lien privé",
                html! {
                h1{"Lien privé du calendrier"}
                p{"Copiez ce lien dans votre agenda maintenant. Il ne sera plus affiché. Toute personne disposant du lien peut consulter le flux."}
                label{"Adresse d’abonnement" textarea readonly rows="4"{(url.as_str())}}
                a href="/calendrier"{"Retour au calendrier"}
                },
                true,
            );
            r.headers_mut().insert("x-robots-tag", "noindex, nofollow".parse().unwrap());
            Ok(r)
        }
        _ => Err(invalid()),
    }
}

fn export_form(v: &View) -> Markup {
    html! {details.visual-export{
    summary aria-label="Exporter PDF / PNG"{(icons::icon("FileDown"))span.event-short{"PDF / PNG"}span.event-full{"Exporter PDF / PNG"}}
    div.export-options{
    @if let Ok(year)=v.win.month[..4].parse::<i32>()&&(2000..=2100).contains(&year){a href={"/api/v1/exports/calendrier-sauge?annee="(year)} download{"Classeur SAUGE "(year)}}
    form method="get" action="/calendrier/export"{
    div.calfilters{
    label{"Du" input type="date" name="debut" required value=(&v.win.start);}
    label{"Au" input type="date" name="fin" required value=(&v.win.end);}
    label.team-picker{span{(icons::icon("Users"))"Équipe"} select name="equipe" aria-label="Équipe"{
    @if v.scope.access==CalendarPageAccess::All{option value="toutes" selected[v.scope.global()]{"Toutes les équipes"}}
    @if v.scope.teams.is_empty()&&v.scope.access==CalendarPageAccess::Team{option value=""{"Mon calendrier"}}
    @for team in &v.scope.teams{option value=(&team.id) selected[v.scope.selected.team_id.as_ref()==Some(&team.id)]{(&team.name)}}
    }}
    label{"Format" select name="format"{option value="pdf"{"PDF"}option value="png"{"PNG"}}}
    label{"Mise en page du PDF" select name="layout"{option value="detailed"{"14 jours par page"}option value="month"{"Un mois par page"}option value="period"{"Une seule page A3"}}}
    label{"Absences" select name="includePending"{option value="1"{"Inclure les demandes en attente"}option value="0"{"Congés approuvés uniquement"}}}
    label{"Personne" input name="recherche" value=(v.base.search.as_deref().unwrap_or_default());}
    }
    div.calbar{label{input type="checkbox" name="filtre_nv" value="1" checked[v.base.pending_only];" Personnes avec une demande en attente uniquement"}button{"Voir l’aperçu"}}
    }
    }
    }}
}

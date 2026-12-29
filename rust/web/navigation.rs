//! Navigation de la requête HTML courante. Une préférence ne confère
//! aucun droit. Les pages et écritures contrôlent toujours leurs propres ACL.
use super::icons::icon;
use super::{
    calendarpage::{cookie, pref},
    fields::Fields,
    *,
};
use crate::features::Flags;
use axum::{Form, response::Redirect};
use maud::{Markup, html};
use std::collections::{BTreeMap, HashSet};

const ITEMS: [(&str, &str, &str); 15] = [
    ("accueil", "/accueil", "Accueil"),
    ("mes-conges", "/mes-conges", "Mes congés"),
    ("relais", "/relais", "Mes relais"),
    ("calendrier", "/calendrier", "Calendrier"),
    ("planning-equipe", "/planning-equipe", "Planning d’équipe"),
    ("releve", "/releve", "Cahier de relève"),
    ("pointage", "/pointage", "Badgeuse"),
    ("messagerie", "/messagerie", "Messagerie"),
    ("pilotage", "/pilotage", "Pilotage"),
    ("equipe-maintenant", "/equipe-maintenant", "Suivi d’équipe"),
    ("validations", "/validations", "Pré-validations"),
    ("mes-equipes", "/mes-equipes", "Mes équipes"),
    ("absence-equipe", "/equipe/absences", "Absence d’équipe"),
    ("admin", "/admin", "Administration"),
    ("audit", "/admin/audit", "Audit"),
];
fn group(id: &str) -> (&'static str, &'static str) {
    match id {
        "accueil" => ("Perso", "House"),
        "mes-conges" => ("Perso", "CalendarRange"),
        "relais" => ("Perso", "Handshake"),
        "messagerie" => ("Perso", "Mail"),
        "pointage" => ("Perso", "Clock3"),
        "calendrier" => ("Équipe", "CalendarDays"),
        "planning-equipe" => ("Équipe", "CalendarClock"),
        "releve" => ("Équipe", "Handshake"),
        "pilotage" => ("Management", "LayoutDashboard"),
        "validations" => ("Management", "CheckSquare"),
        "mes-equipes" => ("Management", "UsersRound"),
        "equipe-maintenant" => ("Management", "UsersRound"),
        "absence-equipe" => ("Management", "ClipboardPlus"),
        "admin" => ("Admin", "Settings"),
        "audit" => ("Admin", "ScrollText"),
        _ => ("", "UserCircle"),
    }
}
fn selected(path: &str, url: &str) -> bool {
    let url = url.split_once('?').map_or(url, |(path, _)| path);
    let in_section = |prefix: &str| path == prefix || path.strip_prefix(prefix).is_some_and(|s| s.starts_with('/'));
    match url {
        "/admin" => in_section(url) && !in_section("/admin/audit"),
        "/mes-conges" => in_section(url) || path.starts_with("/demandes/"),
        _ => in_section(url),
    }
}
fn feature(path: &str) -> Option<&'static str> {
    let path = path.split(['?', '#']).next()?.trim_end_matches('/');
    [
        ("/planning-equipe/echanges", "shift_swaps"),
        ("/planning-equipe/equite", "shift_equity"),
        ("/planning-equipe", "team_planning"),
        ("/equipe-maintenant", "attendance"),
        ("/pointage", "attendance"),
        ("/projection-equipe", "balance_projection"),
        ("/projection", "balance_projection"),
        ("/relais", "handovers"),
        ("/releve", "shift_handovers"),
        ("/poser", "leave_requests"),
        ("/equipe/absences", "leave_requests"),
        ("/mes-conges", "leave_requests"),
        ("/messagerie", "messaging"),
    ]
    .into_iter()
    .find(|(prefix, _)| path == *prefix || path.strip_prefix(prefix).is_some_and(|s| s.starts_with('/')))
    .map(|p| p.1)
}
fn ids(raw: &str) -> Vec<&'static str> {
    let mut out = vec![];
    for token in raw.split(',').map(str::trim) {
        if let Some((id, ..)) = ITEMS.iter().find(|p| p.0 == token)
            && !out.contains(id)
        {
            out.push(*id)
        }
    }
    out
}
fn order(raw: &str) -> Vec<&'static str> {
    let mut out = ids(raw);
    for (id, ..) in ITEMS {
        if !out.contains(&id) {
            out.push(id)
        }
    }
    out
}
fn valid(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains([':', '\\'])
        && !path.chars().any(char::is_control)
        && path.encode_utf16().count() <= 120
}
fn shortcuts(raw: &str) -> Vec<(String, String)> {
    raw.split(";;")
        .filter_map(|s| {
            let (label, url) = s.split_once('|')?;
            let label = label.trim().replace([';', '|'], " ").chars().take(30).collect::<String>();
            let url = url.trim();
            (!label.is_empty() && valid(url)).then(|| (label, url.to_owned()))
        })
        .take(3)
        .collect()
}
#[derive(Clone)]
pub(super) struct HomeAccess {
    pub permissions: HashSet<&'static str>,
    pub personal: Flags,
    pub planning: bool,
    pub attendance: bool,
}
struct Access {
    mobile_clock: Option<String>,
    personal: Flags,
    planning: bool,
    attendance: bool,
    permissions: HashSet<&'static str>,
    flags: Flags,
    manager: bool,
    record: bool,
    slug: String,
}
impl Access {
    fn enabled(&self, k: &str) -> bool {
        self.flags.get(k) == Some(&true)
    }
    fn visible(&self, path: &str) -> bool {
        feature(path).is_none_or(|k| self.enabled(k))
    }
    fn allowed(&self, id: &str, pending: i64) -> bool {
        let p = &self.permissions;
        match id {
            "pilotage" => pilot::allowed(p),
            "equipe-maintenant" => self.manager,
            "validations" => {
                pending > 0
                    || p.contains("request.approve.team")
                    || p.contains("request.approve.any")
                    || p.contains("balance.adjustment.approve.team")
            }
            "mes-equipes" => p.contains("team.assign.self"),
            "absence-equipe" => self.record,
            "admin" => admin::allowed(p),
            "audit" => p.contains("audit.view"),
            _ => true,
        }
    }
}
async fn load(c: &Config, u: &User) -> Result<Access> {
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let p = acl::effective(&mut tx, u).await?;
    let org = store::organization_features(&mut tx, &u.org).await?;
    let personal = store::personal_features(&mut tx, u, false).await?;
    let all = p.contains("calendar.view.all") || pilot::GLOBAL.iter().any(|k| p.contains(k));
    let read = all || p.contains("calendar.view.team") || pilot::allowed(&p);
    let today = chrono::Utc::now().with_timezone(&u.zone).date_naive();
    let (slug, direct) = sqlx::query_as::<_, (String, bool)>(
        r#"SELECT o.slug,EXISTS(SELECT FROM "User" r WHERE r."organizationId"=o.id AND r.id<>$2
        AND r."managerId"=$2 AND r.status='ACTIVE' AND r."deletedAt" IS NULL) FROM "Organization" o WHERE o.id=$1"#,
    )
    .bind(&u.org)
    .bind(&u.id)
    .fetch_one(&mut *tx)
    .await?;
    let teams=sqlx::query_as::<_,(String,bool,bool)>(r#"SELECT id,responsible,personal FROM (
          SELECT t.id,coalesce(t."managerId"=u.id,false) OR EXISTS(SELECT FROM "TeamRuleEditor" e WHERE e."teamId"=t.id AND e."userId"=u.id) AS responsible,
          coalesce(t.id=u."primaryTeamId",false) OR EXISTS(SELECT FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=u.id
          AND (m."startDate" IS NULL OR m."startDate"::date<=$4) AND (m."endDate" IS NULL OR m."endDate"::date>=$4)) AS personal
          FROM "Team" t JOIN "User" u ON u."organizationId"=t."organizationId" AND u.id=$2
          WHERE t."organizationId"=$1 AND t.active) scope WHERE $3 OR personal OR responsible"#)
        .bind(&u.org).bind(&u.id).bind(all||p.contains("team.manage")).bind(PgCivil(today)).fetch_all(&mut *tx).await?;
    let managed = teams
        .iter()
        .filter(|(_, responsible, _)| {
            p.contains("team.manage") || *responsible && p.contains("coverage.rule.manage.assigned")
        })
        .map(|(id, ..)| id)
        .collect::<HashSet<_>>();
    let available = teams
        .iter()
        .filter(|(id, _, personal)| read || managed.contains(id) || *personal)
        .map(|(id, ..)| id.clone())
        .collect::<Vec<_>>();
    let states = store::features_by_team(&mut tx, &u.org, &available).await?;
    let mobile_clock = if teams.iter().any(|(id, _, mine)| {
        *mine
            && states.get(id).is_some_and(|s| {
                s.enabled.get("attendance_web") == Some(&true) && s.enabled.get("attendance") == Some(&true)
            })
    }) {
        clocking::personal_web_clock_team(&mut tx, u, None).await?.and_then(|v| {
            let id = v["teamId"].as_str()?;
            Some(if v["primary"] == true {
                "/pointage".to_owned()
            } else {
                format!("/pointage?teamId={}", clocking::url_encode(id))
            })
        })
    } else {
        None
    };
    tx.commit().await?;
    let mut flags = org.enabled.clone();
    if !states.is_empty() {
        for (k, v) in &mut flags {
            *v = states.values().any(|s| s.enabled.get(k) == Some(&true));
        }
    }
    for k in ["handovers", "leave_requests"] {
        flags.insert(k, personal.enabled.get(k) == Some(&true));
    }
    flags.insert("messaging", u.messaging);
    let record = p.contains("request.record.team")
        && (direct || teams.iter().any(|(_, b, _)| *b))
        && if managed.is_empty() {
            org.enabled.get("leave_requests") == Some(&true)
        } else {
            managed.iter().any(|id| states.get(*id).is_some_and(|s| s.enabled.get("leave_requests") == Some(&true)))
        };
    let mine = |key: &str| {
        let mut member = teams.iter().filter(|(_, _, mine)| *mine).filter_map(|(id, ..)| states.get(id)).peekable();
        if member.peek().is_none() { org.enabled[key] } else { member.any(|s| s.enabled[key]) }
    };
    Ok(Access {
        mobile_clock,
        planning: mine("team_planning"),
        attendance: mine("attendance"),
        personal: personal.enabled,
        permissions: p,
        flags,
        manager: !managed.is_empty(),
        record,
        slug,
    })
}
tokio::task_local! {pub(super) static PANEL:Panel;}
pub(super) struct Panel {
    pub collapsed: bool,
    pub sidebar: Markup,
    pub mobile: Markup,
    pub top: Markup,
    pub footer: Markup,
    pub privacy: Markup,
    pub counters: api::Counters,
    pub home: HomeAccess,
}
pub(super) fn current<T>(render: impl FnOnce(&Panel) -> T) -> Option<T> {
    PANEL.try_with(render).ok()
}

#[path = "../counter_labels.rs"]
mod counter_labels;
use counter_labels::{compact_count, notification_label};

fn notification_link(unread: i64) -> Markup {
    let label = notification_label(unread);
    html! {
        a.bell href="/notifications" aria-label=(label) title="Notifications"{
            (icon("Bell"))
            @if unread>0{span.count{(compact_count(unread))}}
        }
    }
}

pub(super) async fn panel(c: &Config, u: &User, h: &HeaderMap, path: &str) -> Result<Panel> {
    let a = load(c, u).await?;
    let counters = api::shell_counts(c, u, &a.permissions).await?;
    let custom_order = pref(h, "nav:ordre").unwrap_or_default();
    let ranks = order(&custom_order);
    let hidden = ids(&pref(h, "nav:masques").unwrap_or_default());
    let shortcuts = shortcuts(&pref(h, "nav:liens").unwrap_or_default());
    let collapsed = pref(h, "sidebar").as_deref() == Some("collapsed");
    let mut rows = ITEMS;
    rows.sort_by_key(|r| ranks.iter().position(|k| *k == r.0));
    let history = [
        ("/mes-conges", "Congés et soldes enregistrés", "CalendarRange"),
        ("/relais", "Relais enregistrés", "Handshake"),
        ("/releve", "Relèves enregistrées", "BookOpen"),
        ("/planning-equipe", "Horaires enregistrés", "CalendarClock"),
        ("/planning-equipe/echanges", "Échanges enregistrés", "ArrowLeftRight"),
        ("/pointage", "Mes pointages enregistrés", "Clock3"),
        ("/messagerie", "Conversations enregistrées", "Mail"),
        ("/equipe-maintenant", "Suivi d’équipe enregistré", "UsersRound"),
    ]
    .into_iter()
    .filter(|(p, ..)| !a.visible(p) && (*p != "/equipe-maintenant" || a.manager))
    .collect::<Vec<_>>();
    let can_create = a.enabled("leave_requests") && a.permissions.contains("request.create.self");
    let actions = html! {
        @if a.record&&a.enabled("leave_requests"){a href="/equipe/absences"{"Enregistrer une absence pour l’équipe"}}
        @if a.enabled("balance_projection")&&a.permissions.contains("projection.view.team"){a href="/projection-equipe"{"Projections de congés"}}
        a href="/agences"{"Sites et agences"}
    };
    let face=sqlx::query(r#"SELECT id, COALESCE("displayName","firstName"||' '||"lastName") AS name, "avatarColor" as color,CASE WHEN "avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,"avatarEmoji" AS value,
        "avatarZoom","avatarOffsetX","avatarOffsetY" FROM "User" WHERE id=$1 AND "organizationId"=$2"#).bind(&u.id).bind(&u.org).fetch_one(&c.pool).await?;
    let portrait = profile::menu_portrait(&face)?;
    let env = html! { @if c.environment!="prod"{span.environment{(c.environment)}} };
    let mut visible = rows
        .into_iter()
        .filter(|(id, url, _)| a.allowed(id, counters.pending_approvals) && a.visible(url) && !hidden.contains(id))
        .collect::<Vec<_>>();
    if custom_order.is_empty() {
        visible.sort_by_key(|r| ["Perso", "Équipe", "Management", "Admin"].iter().position(|k| *k == group(r.0).0));
    }
    let sidebar = html! {
        div.sidebrand{a.brand href="/accueil" aria-label="Accueil"{(pages::logo("tempo-sidebar",40))span{"Tempo" small{"Congés · Présences"}}}(&env)}
        @if can_create {a.newleave href="/poser" title="Poser un congé"{(icon("Plus"))span{"Poser un congé"}}}
        nav.navitems aria-label="Rubriques"{
        @for (i,&(id,url,label)) in visible.iter().enumerate(){
            @let (section,glyph)=group(id);
            @if i==0 || group(visible[i-1].0).0!=section{div.navgroup{(section)}}
            @let count=match id{"messagerie"=>counters.unread_messages,"validations"=>counters.pending_approvals,_=>0};
            a href=(url) title=(label) aria-current=[selected(path,url).then_some("page")]{(icon(glyph))span{(label)} @if count>0{span.count{(count)}}}
        }
        @if !history.is_empty(){
            details{
              summary title="Historiques conservés" aria-label="Historiques conservés"{
                (icon("ScrollText"))span{"Historiques conservés"}
              }
              @for (url,label,mark) in &history{
                a href=(url) title=(label) aria-label=(label){(icon(mark))span{(label)}}
              }
            }
        }
        @for (label,url) in &shortcuts{@if a.visible(url){a.shortcut href=(url) title=(label){(icon("ExternalLink"))span{(label)}}}}
        }
        div.navtools{
          a href="/profil" title="Profil" aria-current=[selected(path,"/profil").then_some("page")]{(icon("UserCircle"))span{"Profil"}}
          a href="/profil/navigation" title="Réorganiser le menu"{(icon("ArrowDown"))span{"Modifier"}}
          button.secondary id="fold-nav" type="button" aria-controls="sidebar" aria-expanded=((!collapsed).to_string()) title=(if collapsed{"Déployer le menu"}else{"Replier le menu"}) hidden{(icon("PanelLeft"))span{(if collapsed{"Déployer"}else{"Replier"})}}
        }
    };
    let top = html! {
        (env)
        button.find type="button" aria-label="Rechercher" aria-haspopup="dialog" aria-controls="palette" hidden{(icon("Search"))span{"Rechercher…"} kbd{"⌘K"}}
        dialog id="palette" aria-label="Palette de commandes"{
            input id="query" type="search" maxlength="80" autocomplete="off" autofocus role="combobox" aria-expanded="true" aria-controls="results" aria-autocomplete="list" aria-label="Rechercher une action ou un collaborateur" placeholder="Rechercher une action ou un collaborateur";
            div id="results" role="listbox" aria-label="Résultats"{
                @if can_create{a tabindex="-1" role="option" href="/poser"{"Poser un congé"}}
                @for (id,url,label) in ITEMS {
                    @if a.allowed(id,counters.pending_approvals)&&a.visible(url){
                        a tabindex="-1" role="option" href=(url){(label)}
                    }
                }
                @for (url,label) in [("/planning-equipe/echanges","Échanges et remplacements"),("/profil","Profil et préférences"),("/notifications","Notifications")]{
                    @if a.visible(url){a tabindex="-1" role="option" href=(url){(label)}}
                }
                @for (url,label,_) in &history {a tabindex="-1" role="option" href=(url){(label)}}
                button tabindex="-1" role="option" type="button" id="switch-theme"{"Basculer le mode sombre"}
                div id="people" role="group" aria-label="Collaborateurs"{}
            }
            p role="status" id="matches"{}
            form method="dialog"{button type="submit"{"Fermer"}}
        }
        div.topactions{
          @if admin::allowed(&a.permissions){a.phoneonly href="/admin" aria-label="Administration" title="Administration"{(icon("Settings"))}}
          @else if a.permissions.contains("audit.view"){a.phoneonly href="/admin/audit" aria-label="Journal d’audit" title="Journal d’audit"{(icon("ScrollText"))}}
          (notification_link(counters.unread_notifications))
          button.scheme type="button" aria-label="Passer en mode clair" hidden{(icon("Sun"))(icon("Moon"))}
          button.secondary id="fullscreen" aria-pressed="false" type="button" title="Plein écran" aria-label="Plein écran" hidden{(icon("Expand"))(icon("Shrink"))}
          button.secondary id="account-menu" type="button" popovertarget="account-panel" aria-label="Menu utilisateur"{(portrait)span{(u.display.as_ref().unwrap_or(&u.first))}(icon("ChevronDown"))}
          div id="account-panel" popover{
            a.profilelink href="/profil"{(icon("UserCircle"))"Profil et préférences"}
            (actions)
            form action="/logout" method="post"{button.secondary type="submit"{(icon("LogOut"))"Se déconnecter"}}
          }
        }
    };
    let fourth = if a.mobile_clock.is_some() && !hidden.contains(&"pointage") && a.visible("/pointage") {
        "pointage"
    } else {
        "calendrier"
    };
    let more_count = counters.pending_approvals + counters.unread_messages;
    let more_active = ["/messagerie", "/validations", "/equipe/absences", "/profil", "/pilotage", "/mes-equipes"]
        .iter()
        .any(|url| selected(path, url))
        || (fourth == "pointage" && selected(path, "/calendrier"));
    let mobile = html! {
        nav.mobilebar aria-label="Navigation mobile"{
          @for (id,url,label,mark) in [
            ("accueil","/accueil","Accueil","House"),
            ("mes-conges","/mes-conges",if a.visible("/mes-conges"){"Congés"}else{"Historique"} , "CalendarRange"),
            if can_create{("poser","/poser","Poser un congé","Plus")}else{("profil","/profil","Ouvrir le profil","UserCircle")},
            if fourth=="pointage"{("pointage",a.mobile_clock.as_deref().unwrap_or("/pointage"),"Badgeuse","Clock3")}else{("calendrier","/calendrier","Calendrier","CalendarDays")}
          ]{
            @let current=selected(path,url).then_some("page");
            @if matches!(id,"poser"|"profil"){
              div.mobile-primary{
                a href=(url) aria-label=(label) aria-current=[current]{(icon(mark))}
              }
            }@else{
              a href=(url) aria-current=[current]{span aria-hidden="true"{(icon(mark))}(label)}
            }
          }
          button.secondary.active[more_active] type="button" aria-controls="more-nav" aria-haspopup="dialog" aria-expanded="false"{
              span aria-hidden="true"{(icon("Menu"))}"Plus"
              @if more_count>0{b.count{(compact_count(more_count))}}
          }
        }
        dialog id="more-nav" aria-label="Navigation complémentaire"{
          form method="dialog"{button{"Fermer"}}
          h2{"Menu"}
          @for (id,url,label) in rows{
            @if id!=fourth&&!matches!(id,"accueil"|"mes-conges")&&a.allowed(id,counters.pending_approvals)&&a.visible(url)&&!hidden.contains(&id){
               @let count=match id{"messagerie"=>counters.unread_messages,"validations"=>counters.pending_approvals,_=>0};
               a href=(url) aria-current=[(url==path).then_some("page")]{(label) @if count>0{span.count{(count)}}}
            }
          }
          @for (label,url) in &shortcuts{@if a.visible(url){a href=(url){(label)}}}
          @for (url,label,_) in &history {a href=(url){(label)}}
          a href="/profil/navigation"{"Personnaliser le menu"}
        }
    };
    let footer = legal::footer(&a.slug, &u.settings["legalTexts"]);
    let home =
        HomeAccess { permissions: a.permissions, personal: a.personal, planning: a.planning, attendance: a.attendance };
    let privacy = if path == "/pointage" {
        legal::hint(&a.slug, &u.settings["legalTexts"], h)
    } else {
        html! {}
    };
    Ok(Panel { privacy, collapsed, sidebar, mobile, top, footer, counters, home })
}
const EDIT: &str = "/profil/navigation";
pub(super) async fn editor(Extension(u): Extension<Option<User>>, h: HeaderMap) -> Result<Response> {
    if let Err(r) = pages::signed(u) {
        return Ok(r.into_response());
    }
    let ranks = order(&pref(&h, "nav:ordre").unwrap_or_default());
    let hidden = ids(&pref(&h, "nav:masques").unwrap_or_default());
    let links = shortcuts(&pref(&h, "nav:liens").unwrap_or_default());
    let collapsed = pref(&h, "sidebar").as_deref() == Some("collapsed");
    let mut rows = ITEMS;
    rows.sort_by_key(|r| ranks.iter().position(|k| *k == r.0));
    Ok(pages::layout(
        "Personnaliser le menu",
        html! {
            a href="/profil"{"Mon profil"}
            h1{"Personnaliser le menu"}
            p{"Seules les rubriques auxquelles vous avez accès apparaissent dans le menu. Vous pouvez les ordonner ou les masquer sur cet appareil."}
            form method="post" action=(EDIT){
                section{
                    label.inlinecheck{input type="checkbox" name="collapsed" checked[collapsed];" Replier la barre latérale"}
                    @for (i,(id,_,label)) in rows.into_iter().enumerate(){
                        div.menuline{
                            label.inlinecheck{input type="checkbox" name="visible" value=(id) checked[!hidden.contains(&id)];(label)}
                            label{"Position" input name=(id) type="number" min="1" max=(ITEMS.len()) value=(i+1) required;}
                        }
                    }
                }
                h2{"Mes raccourcis"}
                p{"Ajoutez jusqu’à trois liens internes à Tempo. Effacez les deux champs pour retirer un raccourci."}
                section{
                    @for i in 0..3{
                        div.cards{
                            label{"Libellé "(i+1) input name={"label"(i)} value=(links.get(i).map_or("",|r|r.0.as_str())) maxlength="30";}
                            label{"Chemin" input name={"url"(i)} value=(links.get(i).map_or("",|r|r.1.as_str())) maxlength="120" placeholder="/calendrier" list="navpaths";}
                        }
                    }
                    datalist id="navpaths"{@for (_,url,label) in ITEMS{option value=(url){(label)}}}
                }
                p.calbar{button name="action" value="save"{"Enregistrer"}button.secondary name="action" value="reset" formnovalidate{"Rétablir les réglages par défaut"}}
            }
        },
        true,
    ))
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    if let Err(r) = pages::signed(u) {
        return Ok(r.into_response());
    }
    if f.get("action") == "fold" {
        let value = match f.get("sidebar") {
            "expanded" => "expanded",
            "collapsed" => "collapsed",
            _ => {
                return Err(Problem::rule(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "invalid_sidebar",
                    "Position du menu invalide.",
                ));
            }
        };
        let mut response = Json(json!({"sidebar":value})).into_response();
        cookie(&mut response, &app.config, "sidebar", value)?;
        return Ok(response);
    }
    let mut response = Redirect::to(EDIT).into_response();
    let mut values = BTreeMap::from([
        ("nav:ordre", String::new()),
        ("nav:masques", String::new()),
        ("nav:liens", String::new()),
        ("sidebar", "expanded".to_owned()),
    ]);
    match f.get("action") {
        "reset" => (),
        "save" => {
            let visible = f.all("visible");
            let mut rows = vec![];
            let mut hide = vec![];
            for (id, ..) in ITEMS {
                rows.push((f.number(id, 1, ITEMS.len() as i32)?, id));
                if !visible.contains(&id) {
                    hide.push(id);
                }
            }
            rows.sort_by_key(|p| p.0);
            let mut links = vec![];
            for i in 0..3 {
                let label = f.text(&format!("label{i}"), 30, false)?.replace(['|', ';'], " ");
                let url = f.text(&format!("url{i}"), 120, false)?;
                if label.trim().is_empty() && url.is_empty() {
                    continue;
                }
                if label.trim().is_empty() || !valid(url) || url.contains(";;") {
                    return Err(Problem::rule(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "invalid_shortcut",
                        "Indiquez un libellé et un chemin interne à Tempo.",
                    ));
                }
                links.push(format!("{label}|{url}"));
            }
            values.insert("nav:ordre", rows.into_iter().map(|(_, id)| id).collect::<Vec<_>>().join(","));
            values.insert("nav:masques", hide.join(","));
            values.insert("nav:liens", links.join(";;"));
            if f.enabled("collapsed") {
                values.insert("sidebar", "collapsed".into());
            }
        }
        _ => return Err(Problem::denied("Action inconnue.")),
    }
    for (key, value) in values {
        cookie(&mut response, &app.config, key, &value)?;
    }
    Ok(response)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bell_limits_only_the_visible_counter() {
        let empty = notification_link(0).into_string();
        assert!(empty.contains(r#"aria-label="Notifications""#));
        assert!(!empty.contains(r#"class="count""#));
        for (total, badge) in [(1, "1"), (9, "9"), (10, "9+"), (100, "9+")] {
            let link = notification_link(total).into_string();
            assert!(link.contains(&format!(r#"aria-label="Notifications — {total} non lues""#)));
            assert!(link.contains(&format!(r#"<span class="count">{badge}</span>"#)));
        }
    }

    #[test]
    fn current_section_follows_audit_and_leave_details() {
        assert!(selected("/pointage", "/pointage?equipe=1"));
        assert!(selected("/admin/audit", "/admin/audit"));
        assert!(!selected("/admin/audit", "/admin"));
        assert!(selected("/admin/equipes", "/admin"));
        assert!(selected("/demandes/one", "/mes-conges"));
        assert!(!selected("/demandes", "/mes-conges"));
        assert!(!selected("/admin-extra", "/admin"));
    }

    #[test]
    fn internal_only() {
        for value in ["//example.org", "https://example.org", "/a\\b", "/a\nb", "/a:b"] {
            assert!(!valid(value));
        }
        assert_eq!(shortcuts("Test|/admin;;A|//example.org;;B|/b;;C|/c;;D|/d").len(), 3);
        assert_eq!(ids("invalid, calendrier, calendrier,accueil"), ["calendrier", "accueil"]);
        assert_eq!(feature("/planning-equipe/equite?test=1"), Some("shift_equity"));
        assert_eq!(feature("/planning-equipe/echanges/"), Some("shift_swaps"));
        assert_eq!(feature("/planning-equipe-extra"), None);
    }
}
#[derive(serde::Deserialize)]
pub(super) struct Search {
    q: String,
}
/// L'autocomplétion ne doit pas servir d'annuaire hors du périmètre du calendrier.
pub(super) async fn search(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(params): Form<Search>,
) -> Result<Json<Value>> {
    let u = User::require(u)?;
    let q = params.q.trim();
    if !(2..=80).contains(&q.encode_utf16().count()) {
        return Ok(Json(json!([])));
    }
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let permissions = acl::effective(&mut tx, &u).await?;
    let today = chrono::Utc::now().with_timezone(&u.zone).date_naive();
    let rows = sqlx::query_as::<
        _,
        (String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, f64, i32, i32),
    >(
        r#"
       SELECT coalesce(nullif(p."displayName",''),p."firstName"||' '||p."lastName"), t.id,t.name,
          p."avatarEmoji", CASE WHEN p."avatarImage" IS NOT NULL THEN p.id END,
          p."avatarColor", p."avatarZoom", p."avatarOffsetX", p."avatarOffsetY"
       FROM "User" p
       JOIN "User" me ON me."organizationId"=p."organizationId" AND me.id=$2
       LEFT JOIN "Team" t ON t.id=p."primaryTeamId" AND t."organizationId"=p."organizationId"
       WHERE p."organizationId"=$1 AND p.status='ACTIVE' AND p."deletedAt" IS NULL
       AND (CASE WHEN $3 THEN (t.active OR EXISTS(
           SELECT FROM "TeamMembership" m JOIN "Team" mt ON mt.id=m."teamId"
           WHERE m."userId"=p.id AND mt."organizationId"=$1 AND mt.active
            AND (m."startDate" IS NULL OR m."startDate"::date<=$5)
            AND (m."endDate" IS NULL OR m."endDate"::date>=$5)))
         WHEN $4 THEN p."managerId"=$2 OR t."managerId"=$2 OR t.id=me."primaryTeamId"
         ELSE p.id=$2 END)
       AND (strpos(lower(p."firstName"),lower($6))>0 OR strpos(lower(p."lastName"),lower($6))>0
         OR strpos(lower(p."displayName"),lower($6))>0)
       ORDER BY p."firstName",p."lastName",p.id LIMIT 6"#,
    )
    .bind(&u.org)
    .bind(&u.id)
    .bind(permissions.contains("calendar.view.all"))
    .bind(permissions.contains("calendar.view.team"))
    .bind(PgCivil(today))
    .bind(q)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(Value::Array(
        rows.into_iter()
            .map(|(name, team, label, emoji, img, color, zoom, x, y)| {
                let team = team.as_deref().map(clocking::url_encode).unwrap_or_else(|| "toutes".into());
                json!({"name":name,"team":label,"url":format!("/calendrier?equipe={team}"),"emoji":emoji,
          "color":color,"zoom":zoom,"offsetX":x,"offsetY":y,
          "image":img.map(|v|format!("/avatars/{}",clocking::url_encode(&v)))})
            })
            .collect(),
    )))
}

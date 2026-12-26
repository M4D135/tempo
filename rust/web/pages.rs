use super::*;
use axum::response::{Html, Redirect};
use maud::{DOCTYPE, Markup, html};
pub(super) async fn style() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], include_str!("tempo.css"))
}

pub(super) fn layout(title: &str, content: Markup, signed_in: bool) -> Response {
    Html(html!{
        (DOCTYPE)
        html lang="fr"{
            head{
                meta charset="utf-8";
                meta name="viewport" content="width=device-width, initial-scale=1";
                title{(title)" · Tempo"}
                link rel="stylesheet" href="/tempo.css";
            }
            body{
                header{nav aria-label="Navigation principale"{
                    a.brand href="/" {
                        svg width="42" height="42" viewBox="0 0 48 48" fill="none" aria-hidden="true" {
                            defs {linearGradient id="tempo-bg" x1="0" y1="0" x2="48" y2="48" gradientUnits="userSpaceOnUse"{stop stop-color="#5457D6" {} stop offset="1" stop-color="#7A5CE0" {}}}
                            rect x="2" y="2" width="44" height="44" rx="13" fill="url(#tempo-bg)"{}
                            rect x="12" y="13" width="20" height="22" rx="5" fill="#ffffff" opacity="0.35"{}
                            rect x="16" y="16" width="20" height="22" rx="5" fill="#ffffff"{}
                            path d="M22.3 14.8v3.4m7.4-3.4v3.4M21.5 28.5l3.2 3.2 6-6.4" stroke="#5457D6" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"{}
                            circle cx="36" cy="12" r="5" fill="#F5A623"{}
                        }
                        span{"Tempo" small{"Congés · Présences"}}
                    }
                    @if signed_in {
                        a href="/accueil" {"Accueil"}
                        a href="/mes-conges" {"Mes congés"}
                        a href="/calendrier" {"Calendrier"}
                        a href="/validations" {"Pré-validations"}
                        a href="/relais"{"Mes relais"}
                        a href="/messagerie" {"Messagerie"}
                        a href="/notifications" {"Notifications"}
                        a href="/profil" {"Mon profil"}
                        form action="/logout" method="post"{button.secondary type="submit"{"Déconnexion"}}
                    }
                }}
                main{(content)}
            }
        }
    }.into_string()).into_response()
}
pub(super) async fn root(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Redirect {
    if onboarding::pending(&app.config).await {
        return Redirect::to("/premiere-installation");
    }
    Redirect::to(if u.is_some() { "/accueil" } else { "/login" })
}
pub(super) fn local_path(s: &str) -> Option<&str> {
    if s.len() > 2048
        || !s.is_ascii()
        || !s.starts_with('/')
        || s.starts_with("//")
        || s.contains('\\')
        || s.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return None;
    }
    let path = s.split(['?', '#']).next()?;
    if path.split('/').any(|p| matches!(p, "." | "..")) || path.contains('%') {
        return None;
    }
    Some(s)
}
#[derive(serde::Deserialize)]
pub(super) struct LoginQuery {
    espace: Option<String>,
    sso: Option<String>,
    next: Option<String>,
}
pub(super) async fn login(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    axum::extract::Query(query): axum::extract::Query<LoginQuery>,
) -> Response {
    let next = query.next.as_deref().and_then(local_path);
    if let Some(u) = u {
        return Redirect::to(if u.must_change {
            "/mot-de-passe-provisoire"
        } else {
            next.filter(|p| p.split('?').next() != Some("/login")).unwrap_or("/accueil")
        })
        .into_response();
    }
    if onboarding::pending(&app.config).await {
        return Redirect::to("/premiere-installation").into_response();
    }
    let message = match query.sso.as_deref() {
        None => "",
        Some("inactive") => "La connexion SSO est désactivée.",
        Some("rate_limited") => "Trop de tentatives de connexion. Réessayez dans une minute.",
        Some("state") => "La demande de connexion a expiré ou a changé. Recommencez.",
        Some("email_unverified") => "Le fournisseur n’a pas confirmé votre adresse e-mail.",
        Some("unknown_account") => "Aucun compte actif ne correspond à cette adresse.",
        Some("shared_authority") => "Utilisez la connexion de votre autorité partagée.",
        Some(_) => "Connexion SSO impossible. Vous pouvez utiliser votre mot de passe.",
    };
    let workspace = query.espace.as_deref().unwrap_or_default();
    let org = match app.config.pool.acquire().await {
        Ok(mut conn) => legal::organization(&mut conn, workspace).await.ok().flatten(),
        Err(_) => None,
    };
    login_form(message, next, oidc::active(&app.config).await, org.as_ref())
}
pub(super) fn login_error(error: &str, next: Option<&str>) -> Response {
    login_form(error, next, false, None)
}
fn login_form(error: &str, next: Option<&str>, sso: bool, org: Option<&legal::Organization>) -> Response {
    layout(
        "Connexion",
        html! {
            section.form{
                h1{"Se connecter"}
                @if !error.is_empty(){p.error role="alert"{(error)}}
                form method="post" action="/login"{
                    @if let Some(path)=next {input type="hidden" name="next" value=(path);}
                    label{"Adresse e-mail ou identifiant" input type="text" name="email" autocomplete="username" autocapitalize="none" maxlength="320" required;}
                    label{"Mot de passe" input type="password" name="password" autocomplete="current-password" maxlength="200" required;}
                    button type="submit"{"Se connecter"}
                }
                p{a href=(org.map_or_else(||"/demande-compte".to_owned(),legal::Organization::request_link)){"Demander un compte"}}
                @if let Some(o)=org{ (legal::links(o)) }
                @if sso {p{a href="/api/auth/oidc/start"{"Connexion avec le compte de l’entreprise (SSO)"}}}
            }
        },
        false,
    )
}
pub(super) fn password_form(error: &str) -> Response {
    layout(
        "Changer mon mot de passe",
        html! {
            section.form{
                h1{"Changer mon mot de passe"}
                @if !error.is_empty(){p.error role="alert"{(error)}}
                form method="post" action="/mot-de-passe-provisoire"{
                    label{"Mot de passe actuel" input type="password" name="current" autocomplete="current-password" required;}
                    label{"Nouveau mot de passe" input type="password" name="next" autocomplete="new-password" minlength="10" maxlength="200" required;}
                    p{"Au moins 10 caractères."}
                    label{"Confirmation" input type="password" name="confirm" autocomplete="new-password" required;}
                    button type="submit"{"Enregistrer"}
                }
                form method="post" action="/logout" {button.secondary type="submit"{"Déconnexion"}}
            }
        },
        false,
    )
}
pub(super) async fn password(Extension(u): Extension<Option<User>>) -> Response {
    if u.is_none() {
        return Redirect::to("/login").into_response();
    }
    password_form("")
}
pub(super) fn signed(u: Option<User>) -> std::result::Result<User, Redirect> {
    match u {
        None => Err(Redirect::to("/login")),
        Some(u) if u.must_change => Err(Redirect::to("/mot-de-passe-provisoire")),
        Some(u) => Ok(u),
    }
}
pub(super) fn date_fr(s: &str) -> String {
    chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").map(|d| d.format("%d/%m/%Y").to_string()).unwrap_or_default()
}
pub(super) fn status(s: &str) -> &str {
    match s {
        "DRAFT" => "Brouillon",
        "CHANGES_REQUESTED" => "Modifications demandées",
        "PENDING" => "En attente",
        "APPROVED" => "Approuvée",
        "REJECTED" => "Refusée",
        "CANCELLED" => "Annulée",
        "CANCELLATION_PENDING" => "Annulation demandée",
        "SHORTEN_PENDING" => "Réduction demandée",
        _ => s,
    }
}
pub(super) async fn home(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    path: MatchedPath,
    axum::extract::Query(q): axum::extract::Query<api::Filters>,
) -> Result<Response> {
    let u = match signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let dashboard = path.as_str() == "/accueil";
    let c = &app.config;
    let (accounts, list, counters, can_create, permissions) = tokio::try_join!(
        api::account_balances(c, &u),
        api::own_requests(
            c,
            &u,
            api::Filters { page: q.page, page_size: Some(if dashboard { "5" } else { "25" }.into()), status: None }
        ),
        api::shell(c, &u),
        drafts::can_create(c, &u),
        acl::permissions(c, &u)
    )?;
    let celebration = if dashboard { Some(ambience::dashboard(c, &u).await?) } else { None };
    let daily = if dashboard { Some(banner::dashboard(c, &u).await?) } else { None };
    let shortcut = if dashboard { punches::shortcut(c, &u).await? } else { None };
    let forecast = if dashboard { None } else { projections::personal(c, &u).await? };
    let title = if dashboard { "Accueil" } else { "Mes congés" };
    Ok(layout(
        title,
        html! {
            @if dashboard{
                h1{"Bonjour "(u.display.as_ref().unwrap_or(&u.first))}
                @if let Some(markup)=celebration{(markup)}
                @if let Some(markup)=daily{(markup)}
                p.meta{a href="/validations"{(counters.pending_approvals)" à valider"}" · "(counters.unread_notifications)" notifications non lues · "(counters.unread_messages)" messages non lus"}
            }@else{h1{(title)}}
            @if dashboard{
                @if permissions.contains("request.record.team"){p{a href="/equipe/absences"{"Enregistrer une absence pour l’équipe"}}}
                @if let Some(link)=shortcut{p{a href=(link){"Pointer"}}}
                @if permissions.contains("team.assign.self"){p{a href="/mes-equipes"{"Mes équipes"}}}
                @if pilot::allowed(&permissions){p{a href="/pilotage"{"Pilotage"}}}
                @if permissions.contains("projection.view.team"){p{a href="/projection-equipe"{"Projections de congés"}}}
                p{a href="/planning-equipe"{"Planning d’équipe"}}
                p{a href="/agences"{"Sites et agences"}}
                p{a href="/pointage"{"Historique des pointages"}}
                @if admin::allowed(&permissions){p{a href="/admin"{"Administration"}}}
            }
            h2{"Mes soldes"}
            div.cards{
                @for a in &accounts{
                    section{
                        h3{(a.leave_type.label)}
                        strong{(a.summary.available.to_string().replace('.',","))" "(if a.leave_type.unit=="DAYS"{"j"}else{"h"})}
                        p{"Du "(date_fr(&a.period.start))" au "(date_fr(&a.period.end))}
                    }
                }@if accounts.is_empty(){p{"Aucun solde pour la période en cours."}}
            }
            @if permissions.contains("balance.adjustment.request.self"){a href="/mes-conges/ajustements"{"Corrections de solde"}}
            @if let Some(view)=forecast{(view)}
            h2{"Mes demandes"}
            @if can_create {a href="/poser"{"Poser un congé"}}
            section{
                @for item in &list.items{
                    article{div{h3{a href={"/demandes/"(item.id)}{(item.leave_type.label)}}span{(date_fr(&item.start_date))" – "(date_fr(&item.end_date))}} b{(status(&item.status))}}
                }@if list.items.is_empty(){p{"Aucune demande à afficher."}}
                @if dashboard {a href="/mes-conges"{"Toutes mes demandes"}}
                @else {
                    @if list.page>1 {a href={"/mes-conges?page="(list.page-1)} {"Page précédente"}}
                    @if list.page.saturating_mul(list.page_size)<list.total {a href={"/mes-conges?page="(list.page+1)} {"Page suivante"}}
                }
            }
        },
        true,
    ))
}

#[derive(serde::Deserialize)]
pub(super) struct Legacy {
    filtre: Option<String>,
    annee: Option<String>,
    result: Option<String>,
    request: Option<String>,
}
pub(super) async fn request_list(axum::extract::Query(q): axum::extract::Query<Legacy>) -> Redirect {
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in [("filtre", q.filtre), ("annee", q.annee)] {
        if let Some(s) = value.filter(|s| !s.is_empty()) {
            params.append_pair(key, &s);
        }
    }
    let qs = params.finish();
    if qs.is_empty() { Redirect::temporary("/mes-conges") } else { Redirect::temporary(&format!("/mes-conges?{qs}")) }
}

pub(super) async fn one_click(
    Extension(u): Extension<Option<User>>,
    axum::extract::Query(q): axum::extract::Query<Legacy>,
) -> Response {
    if let Err(r) = signed(u) {
        return r.into_response();
    }
    let (title, body) = match q.result.as_deref() {
        None | Some("") => return Redirect::temporary("/accueil").into_response(),
        Some("approuvee") => {
            ("Demande pré-validée", "La demande a été pré-validée. Le demandeur est prévenu et le planning est à jour.")
        }
        Some("lien-expire") => (
            "Ce lien a fait son temps",
            "La demande a changé depuis l’envoi de l’email ou a déjà été décidée. Ouvrez-la pour voir son état actuel.",
        ),
        _ => ("Lien invalide", "Ce lien de décision n’est pas ou plus valide. Ouvrez vos pré-validations pour agir."),
    };
    layout(
        "Décision en un clic",
        html! {
            a href="/accueil"{"Accueil"} h1{"Décision en un clic"}
            section{h2{(title)}p{(body)}
                @if let Some(id)=q.request.filter(|s|!s.is_empty()&&s.len()<=128&&s.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'))){
                    a href=(format!("/demandes/{id}")){"Voir la demande"}
                }
            }
        },
        true,
    )
}

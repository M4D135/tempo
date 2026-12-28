use super::*;
use axum::response::{Html, Redirect};
use maud::{DOCTYPE, Markup, html};
pub(super) async fn style() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
        concat!(
            include_str!("tempo.css"),
            "\n",
            include_str!("appearance.css"),
            "\n",
            include_str!("shell.css"),
            "\n",
            include_str!("home.css")
        ),
    )
}

pub(super) fn assets() -> Markup {
    html! {
        link rel="manifest" href="/manifest.webmanifest";
        link rel="apple-touch-icon" sizes="180x180" href="/apple-icon";
        link rel="icon" href="/icon.svg" type="image/svg+xml";
        link rel="preload" href={"/fonts/"(appearance::current().font_file())".woff2"} as="font" type="font/woff2" crossorigin="anonymous";
        link rel="stylesheet" href="/tempo.css";
        script type="module" src="/tempo_ui.js"{}
    }
}
pub(super) fn logo(gradient: &str, size: u8) -> Markup {
    html! {
        svg width=(size) height=(size) viewBox="0 0 48 48" fill="none" aria-hidden="true" {
            defs {linearGradient id=(gradient) x1="0" y1="0" x2="48" y2="48" gradientUnits="userSpaceOnUse"{stop stop-color="#5457D6" {} stop offset="1" stop-color="#7A5CE0" {}}}
            rect x="2" y="2" width="44" height="44" rx="13" fill={"url(#"(gradient)")"}{}
            rect x="12" y="13" width="20" height="22" rx="5" fill="#ffffff" opacity="0.35"{}
            rect x="16" y="16" width="20" height="22" rx="5" fill="#ffffff"{}
            rect x="21" y="13.5" width="2.6" height="6" rx="1.3" fill="#5457D6"{}
            rect x="28.4" y="13.5" width="2.6" height="6" rx="1.3" fill="#5457D6"{}
            path d="M21.5 28.5l3.2 3.2 6-6.4" stroke="#5457D6" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"{}
            circle cx="37" cy="11" r="6" fill="#F5A623" stroke="#fff" stroke-width="2"{}
        }
    }
}
pub(super) fn toggle() -> Markup {
    html! {button.scheme type="button" aria-label="Passer en mode clair" hidden{(icons::icon("Sun"))(icons::icon("Moon"))}}
}
pub(super) fn layout(title: &str, content: Markup, signed_in: bool) -> Response {
    let panel = if signed_in {
        navigation::current(|p| (p.sidebar.clone(), p.top.clone(), p.footer.clone(), p.collapsed, p.mobile.clone()))
    } else {
        None
    };
    Html(
        html! {
            (DOCTYPE)
            html lang="fr" data-theme=(appearance::current().color) data-font=(appearance::current().font){
                head{
                    meta charset="utf-8";
                    meta name="viewport" content="width=device-width, initial-scale=1";
                    title{(title)" · Tempo"}
                    (assets())
                    @if panel.is_some(){link rel="stylesheet" href="/ambiances.css";}
                }
                body class=[panel.is_some().then_some("connected")]{
                    a.skip href="#contenu"{"Aller au contenu"}
                    header{nav aria-label="Navigation principale"{
                        a.brand href="/" {
                            (logo("tempo-bg",42))
                            span{"Tempo" small{"Congés · Présences"}}
                        }
                        @if panel.is_none(){(toggle())}
                        @if let Some((_,top,_,_,_))=&panel{(top)}
                        @else if signed_in{a href="/accueil"{"Accueil"}}
                    }}
                    @if let Some((sidebar,_,footer,collapsed,mobile))=panel{
                        (mobile)
                        div.shell data-collapsed=[collapsed.then_some("true")]{
                            aside.sidemenu id="sidebar"{
                                (sidebar)
                            }
                            div.workspace{main id="contenu"{(content)} footer.legal{(footer)}}
                        }
                    }@else{main id="contenu"{(content)}}
                }
            }
        }
        .into_string(),
    )
    .into_response()
}
pub(super) async fn root(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Response {
    if onboarding::pending(&app.config).await {
        return Redirect::to("/premiere-installation").into_response();
    }
    if app.config.public_landing {
        let org = match app.config.pool.acquire().await {
            Ok(mut conn) => legal::organization(&mut conn, "").await.ok().flatten(),
            Err(_) => None,
        };
        return landing::page(org.as_ref());
    }
    Redirect::to(if u.is_some() { "/accueil" } else { "/login" }).into_response()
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
    login_form(app.config.environment, message, next, oidc::active(&app.config).await, org.as_ref(), "")
}
pub(super) fn login_error(env: &str, error: &str, next: Option<&str>, email: &str) -> Response {
    login_form(env, error, next, false, None, email)
}
fn login_form(
    env: &str,
    error: &str,
    next: Option<&str>,
    sso: bool,
    org: Option<&legal::Organization>,
    email: &str,
) -> Response {
    let allow_handle = env == "dev";
    let login_label = if allow_handle { "Adresse email ou identifiant" } else { "Adresse email" };
    layout(
        "Connexion",
        html! {
            section.form.auth{
                form.envpicker method="post" action=(format!("/__tempo/environment/{env}")){
                    label hidden id="environment-control"{
                        (icons::icon("Database")) "Base"
                        select aria-label="Environnement Tempo" id="environment"{
                            @for (id,title) in [("prod","Production"),("dev","Développement"),("staging","Préproduction")] {
                                option value=(id) selected[id==env]{(title)}
                            }
                        }
                    }
                    details id="environment-fallback"{
                        summary{"Base · "(match env{"prod"=>"Production","staging"=>"Préproduction",_=>"Développement"})}
                        @for (id,title) in [("prod","Production"),("dev","Développement"),("staging","Préproduction")] {
                            button.secondary type="submit" disabled[id==env] formaction=(format!("/__tempo/environment/{id}")){(title)}
                        }
                    }
                }
                h1{"Bon retour parmi nous"}
                p{"Connectez-vous pour gérer vos congés."}
                @if env=="dev" {p.notice{"Environnement DEV isolé — les changements n’affectent pas la production."}}
                @if env=="staging" {p.notice{"Environnement STAGING réservé aux validations sur des données de test."}}
                @if !error.is_empty(){p.error role="alert"{(error)}}
                form method="post" action="/login"{
                    @if let Some(path)=next {input type="hidden" name="next" value=(path);}
                    label{(login_label) input type="text" inputmode=(if allow_handle{"text"}else{"email"}) spellcheck="false" placeholder="prenom.nom@entreprise.fr" name="email" value=(email) aria-label=(login_label) autocomplete="username" autocapitalize="none" maxlength="320" required;}
                    label{"Mot de passe" input type="password" name="password" autocomplete="current-password" maxlength="200" required;}
                    button type="submit"{"Se connecter " (icons::icon("ArrowRight"))}
                }
                @if sso {p{a href="/api/auth/oidc/start"{"Connexion avec le compte de l’entreprise (SSO)"}}}
            }
            p{"Pas encore de compte ? " a href=(org.map_or_else(||"/demande-compte".to_owned(),legal::Organization::request_link)){"Demander un accès"}}
            p.hint{"Mot de passe oublié ? Contactez votre administrateur — il peut vous générer un mot de passe provisoire en quelques secondes."}
            @if let Some(o)=org{ (legal::links(o)) }
        },
        false,
    )
}
pub(super) fn back_to_admin() -> Markup {
    html! {a.back href="/admin"{(icons::icon("ArrowLeft"))"Administration"}}
}
pub(super) fn document_response(route: &str, response: Response) -> Response {
    let mut response =
        if route == "/admin/modules" && response.status() == StatusCode::TEMPORARY_REDIRECT && !can_open_admin() {
            Redirect::temporary("/accueil").into_response()
        } else {
            document_error(route, response)
        };
    // Le rendu historique de ces pages a déjà envoyé les en-têtes au
    // moment de la redirection. Seules les navigations HTML authentifiées
    // de cet espace utilisent un document de transition.
    if response.status() == StatusCode::TEMPORARY_REDIRECT
        && let Some(path) = response.headers().get(header::LOCATION).and_then(|v| v.to_str().ok()).and_then(local_path)
        && matches!(
            path.split('?').next(),
            Some(
                "/accueil"
                    | "/admin"
                    | "/admin/ambiances"
                    | "/mes-conges"
                    | "/calendrier"
                    | "/admin/rapprochement-excel"
            )
        )
    {
        let page = html! {
            (DOCTYPE)
            html lang="fr" {
                head {
                    meta charset="utf-8";
                    meta http-equiv="refresh" content=(format!("0;url={path}"));
                    title {"Redirection · TEMPO"}
                }
                body {a href=(path) {"Continuer"}}
            }
        };
        *response.status_mut() = StatusCode::OK;
        let headers = response.headers_mut();
        headers.remove(header::LOCATION);
        headers.remove(header::CONTENT_LENGTH);
        headers.insert(header::CONTENT_TYPE, "text/html; charset=utf-8".parse().unwrap());
        headers.insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
        *response.body_mut() = axum::body::Body::from(page.into_string());
    }
    response
}

fn can_open_admin() -> bool {
    navigation::current(|p| admin::allowed(&p.home.permissions)).unwrap_or(false)
}

fn document_error(route: &str, response: Response) -> Response {
    use StatusCode as S;
    if !matches!(response.status(), S::FORBIDDEN | S::NOT_FOUND) {
        return response;
    }

    let redirect = |path| Redirect::temporary(path).into_response();
    if (route == "/admin" || route.starts_with("/admin/")) && !can_open_admin() {
        return redirect("/accueil");
    }
    // Ces vues historiques envoient le document avant de résoudre le droit
    // d’accès. Conserver leur page de repli, sans rendre les données protégées.
    // Les appels API et les mutations ne passent jamais par ce traitement.
    if matches!(route, "/mes-conges/ajustements" | "/validations/ajustements/{id}")
        || (route == "/admin/equipes/{teamId}/avatar" && response.status() == S::NOT_FOUND)
    {
        return missing_document("Page introuvable");
    }
    if response.status() == S::NOT_FOUND {
        return not_found();
    }
    match route {
        "/admin/fonctionnalites" | "/admin/rapprochement-excel" => redirect("/admin"),
        "/admin/equipes/{teamId}/configuration"
        | "/admin/equipes/{teamId}/organisation"
        | "/admin/equipes/{teamId}/rotations" => layout(
            "Accès refusé",
            html! {
                h1{"Cette page n’a pas pu s’afficher"}
                p{"Seul un responsable autorisé de cette équipe peut modifier son planning."}
                a href="/admin"{"Retour à l’administration"}
            },
            true,
        ),
        "/equipe-maintenant" => layout(
            "Suivi d’équipe",
            html! {
                h1{"Suivi d’équipe"} p{"Situation constatée et planning de l’équipe."}
                section{p role="alert"{"Cette vue est réservée aux responsables habilités d’une équipe."}
                    a href="/pointage"{"Ouvrir le suivi par journée"}}
            },
            true,
        ),
        "/pointage/bilan" => layout(
            "Bilan du pointage",
            html! {
                h1{"Bilan du pointage"}p{"Aucune équipe de pointage disponible."}
            },
            true,
        ),
        "/admin/badgeuses" => layout(
            "Paramètres de la badgeuse",
            html! {
                (crate::web::pages::back_to_admin())h1{"Paramètres de la badgeuse"}
                p{"Une règle par équipe, des changements datés et un historique conservé."}
                div.calbar{a href="/pointage"{"Ma badgeuse"} a href="/equipe-maintenant"{"Suivi d’équipe"}}
                section{"Vous ne gérez aucune équipe pour le pointage."}
            },
            true,
        ),
        "/poser" | "/pilotage" | "/projection-equipe" | "/equipe/absences" => redirect("/accueil"),
        p if p.starts_with("/admin/") => redirect("/accueil"),
        _ => response,
    }
}
pub(super) fn not_found() -> Response {
    not_found_with_title("Page introuvable")
}
pub(super) fn not_found_with_title(title: &str) -> Response {
    let mut page = missing_document(title);
    *page.status_mut() = StatusCode::NOT_FOUND;
    page
}
fn missing_document(title: &str) -> Response {
    layout(
        title,
        html! {
            div.missing{
                h1{"Page introuvable"}
                p{"Cette page n’existe pas ou ne vous est pas accessible. Si vous avez suivi un lien interne, il est peut-être périmé."}
                a href="/accueil"{(icons::icon("House"))"Retour à l’accueil"}
            }
        },
        false,
    )
}
pub(super) fn password_fields() -> Markup {
    html! {
                form method="post" action="/mot-de-passe-provisoire"{
                    label{"Mot de passe actuel" input type="password" name="current" autocomplete="current-password" required;}
                    label{"Nouveau mot de passe" input type="password" name="next" autocomplete="new-password" minlength="10" maxlength="200" required;}
                    p{"Au moins 10 caractères."}
                    label{"Confirmation" input type="password" name="confirm" autocomplete="new-password" required;}
                    button type="submit"{"Enregistrer"}
                }
    }
}
pub(super) fn password_form(error: &str) -> Response {
    layout(
        "Changer mon mot de passe",
        html! {
            section.form{
                h1{"Changer mon mot de passe"}
                @if !error.is_empty(){p.error role="alert"{(error)}}
                (password_fields())
                form method="post" action="/logout" {button.secondary type="submit"{"Déconnexion"}}
            }
        },
        false,
    )
}
pub(super) async fn password(Extension(u): Extension<Option<User>>) -> Response {
    match u {
        None => Redirect::temporary("/login").into_response(),
        Some(user) if !user.must_change => Redirect::temporary("/accueil").into_response(),
        Some(_) => password_form(""),
    }
}
pub(super) fn signed(u: Option<User>) -> std::result::Result<User, Redirect> {
    match u {
        None => Err(Redirect::to("/login")),
        Some(u) if u.must_change => Err(Redirect::to("/mot-de-passe-provisoire")),
        Some(u) => Ok(u),
    }
}
pub(super) fn instant_fr(at: chrono::DateTime<chrono::Utc>, zone: chrono_tz::Tz) -> String {
    use chrono::Datelike;
    let d = at.with_timezone(&zone);
    format!("{} {} {} à {}", d.day(), crate::calendar::MONTH_NAMES[d.month0() as usize], d.year(), d.format("%H:%M"))
}
pub(super) fn date_fr(s: &str) -> String {
    chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").map(|d| d.format("%d/%m/%Y").to_string()).unwrap_or_default()
}
pub(super) fn leave_status(s: &str) -> &str {
    match s {
        "PENDING" => "En pré-validation",
        "APPROVED" => "Pré-validée",
        "REJECTED" => "Non pré-validée",
        _ => status(s),
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_internal_page_transitions_become_documents() {
        for target in [
            "/login",
            "/api/ready",
            "https://example.invalid/",
            "//example.invalid/",
            "/../admin",
            "/%2fexample.invalid",
        ] {
            let response = document_response("/equipe", Redirect::temporary(target).into_response());
            assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
            assert_eq!(response.headers()[header::LOCATION], target);
        }
        let post = document_response("/equipe", Redirect::to("/accueil").into_response());
        assert_eq!(post.status(), StatusCode::SEE_OTHER);
        assert_eq!(post.headers()[header::LOCATION], "/accueil");
        let permanent = document_response("/equipe", Redirect::permanent("/admin").into_response());
        assert_eq!(permanent.status(), StatusCode::PERMANENT_REDIRECT);
        assert_eq!(permanent.headers()[header::LOCATION], "/admin");
    }

    #[tokio::test]
    async fn transition_escapes_query_and_keeps_response_headers() {
        let mut response = Redirect::temporary("/mes-conges?annee=2026&filtre=%22test%22").into_response();
        response.headers_mut().insert(header::SET_COOKIE, "theme=clair".parse().unwrap());
        response.headers_mut().insert(header::CONTENT_LENGTH, "0".parse().unwrap());
        let response = document_response("/demandes", response);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::SET_COOKIE], "theme=clair");
        assert!(!response.headers().contains_key(header::LOCATION));
        assert!(!response.headers().contains_key(header::CONTENT_LENGTH));
        let body = axum::body::to_bytes(response.into_body(), 1024).await.unwrap();
        let html = std::str::from_utf8(&body).unwrap();
        assert_eq!(html.matches("/mes-conges?annee=2026&amp;filtre=%22test%22").count(), 2);
        assert!(!html.contains("<script"));
    }
}

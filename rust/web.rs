//! Serveur HTTP natif. Le routeur est également utilisable sans écoute réseau.
use axum::{
    Extension, Json, Router,
    extract::{MatchedPath, Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{sync::Arc, time::Instant};
use url::Url;
use uuid::Uuid;
mod civil;
use civil::{CivilRow, PgCivil};
mod accounts;
mod commands;
mod icons;
mod navigation;
mod personal;
pub use commands::{check_school, command, project_database, standalone};
mod accrual;
mod admin;
mod allocation;
mod ambience;
mod banner;
mod featureadmin;
mod jobalerts;
mod leave_types;
mod pilot;
mod planload;
mod projections;
mod recharges;
mod reconcile;
mod reports;
mod reset;
pub use reset::reset_environment;
mod teamadmin;
mod userload;
mod users;
mod workbooks;
pub use jobalerts::{JobFailureAlertResult, failure_job};
mod financial;
mod reminders;
mod retention;
mod tasks;
mod timereminder;
pub use tasks::{
    attendance_reminders_job, email_job, monthly_job, offboarding_job, projection_job, recharge_job, reminders_job,
    retention_job, swap_expiry_job,
};
mod acl;
mod actions;
mod adjudicate;
mod adjustments;
mod api;
mod appearance;
mod approval;
mod auth;
mod books;
mod calculation;
mod calendarfeeds;
mod calendarpage;
mod capacity;
mod catalog;
mod clock_batch;
mod clock_period;
mod clock_review;
mod clock_tag;
mod clocking;
mod closeout;
mod config;
mod current_team;
mod departure;
mod detail;
mod download;
mod drafts;
mod entitlements;
mod eventpage;
mod eventstore;
mod expected;
mod fields;
mod grid;
mod handovers;
mod help;
mod holidayadmin;
mod home;
mod landing;
mod legal;
mod manifest;
mod mydata;
mod oidc;
mod periodadmin;
mod planstore;
mod print;
mod provision;
mod qualifications;
mod requests;
mod responsibility;
mod rights_pages;
mod roster;
mod schedule;
mod sites;
mod visualdata;
pub use holidayadmin::sync_school_catalogs;
mod identity;
pub use identity::migrate::{HostReport, migrate_identity_host};
mod impact;
mod inbox;
mod limit;
mod mail_decision;
mod outbox;
mod remote;
mod timestatement;
pub use outbox::{Mail, deliver_for};
mod notify;
mod onboarding;
mod punches;
pub use onboarding::{ArmOutcome, arm_installation};
mod delegations;
mod image_store;
mod pages;
mod pictures;
mod prefs;
mod preview;
mod profile;
mod revoke;
mod shorten;
mod store;
mod submission;
mod suggestions;
mod teamrecord;
mod validations;
use auth::User;
pub use commands::check_target;
pub use config::{Authority, Config, check_database};

struct Server {
    config: Config,
    start: Instant,
    limits: limit::Limits,
}
type App = Arc<Server>;
type Result<T> = std::result::Result<T, Problem>;
struct Problem(StatusCode, &'static str, String, Option<&'static str>);
impl Problem {
    fn rule(status: StatusCode, code: &'static str, detail: impl Into<String>) -> Self {
        Self(status, "Règle métier", detail.into(), Some(code))
    }
    fn internal() -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, "Erreur interne", "Une erreur inattendue est survenue.".into(), None)
    }
    fn denied(detail: &'static str) -> Self {
        Self(StatusCode::FORBIDDEN, "Accès refusé", detail.into(), None)
    }
    fn unavailable() -> Self {
        Self(
            StatusCode::SERVICE_UNAVAILABLE,
            "Connexion indisponible",
            "Service de connexion indisponible. Réessayez dans un instant ou contactez votre administrateur.".into(),
            None,
        )
    }
}
impl From<sqlx::Error> for Problem {
    fn from(error: sqlx::Error) -> Self {
        if error.as_database_error().is_some_and(|db| db.is_unique_violation()) {
            return Self::rule(StatusCode::CONFLICT, "unique_conflict", "Cette opération existe déjà.");
        }
        if let Some(db) = error.as_database_error()
            && matches!(db.code().as_deref(), Some("40001" | "40P01"))
        {
            return Self::rule(
                StatusCode::CONFLICT,
                "concurrent_update",
                "Trop d’opérations simultanées sur ces données. Réessayez dans un instant.",
            );
        }
        Self::internal()
    }
}
impl IntoResponse for Problem {
    fn into_response(self) -> Response {
        let Self(status, title, detail, code) = self;
        let mut payload = json!({"type":"about:blank","status":status.as_u16(),"title":title,"detail":detail});
        if let Some(code) = code {
            payload["code"] = json!(code)
        }
        (status, [(header::CONTENT_TYPE, "application/problem+json; charset=utf-8")], Json(payload)).into_response()
    }
}

fn origin_ok(h: &HeaderMap, base: &Url) -> bool {
    let Some(origin) = h.get(header::ORIGIN).or_else(|| h.get(header::REFERER)) else { return true };
    let Some(url) = origin.to_str().ok().and_then(|v| Url::parse(v).ok()) else { return false };
    if !matches!(url.scheme(), "http" | "https") || !url.has_host() {
        return false;
    }
    let host = &url[url::Position::BeforeHost..url::Position::AfterPort];
    host == &base[url::Position::BeforeHost..url::Position::AfterPort]
        || h.get(header::HOST).and_then(|v| v.to_str().ok()) == Some(host)
}

fn limited(seconds: u64) -> Response {
    let mut res = Problem(
        StatusCode::TOO_MANY_REQUESTS,
        "Trop de requêtes",
        "Trop de requêtes en peu de temps. Réessayez dans un instant.".into(),
        Some("rate_limited"),
    )
    .into_response();
    res.headers_mut().insert(header::RETRY_AFTER, seconds.into());
    res
}

fn accepts_html(headers: &HeaderMap) -> bool {
    headers.get(header::ACCEPT).and_then(|v| v.to_str().ok()).is_some_and(|v| {
        v.split(',').any(|t| t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("text/html"))
    })
}

async fn inspect(app: &App, mut req: Request, next: Next) -> Result<Response> {
    if !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS)
        && !origin_ok(req.headers(), &app.config.base)
    {
        return Err(Problem(
            StatusCode::FORBIDDEN,
            "Origine refusée",
            "Cette requête provient d’un autre site.".into(),
            None,
        ));
    }
    let route = req.extensions().get::<MatchedPath>().map(|p| p.as_str()).unwrap_or("");
    if route.starts_with("/api/internal/identity/") {
        return Ok(next.run(req).await);
    }
    if matches!(
        route,
        "/api/health"
            | "/api/ready"
            | "/icon.svg"
            | "/favicon.ico"
            | "/robots.txt"
            | "/fonts/{file}"
            | "/icon/{id}"
            | "/apple-icon"
            | "/manifest.webmanifest"
            | "/tempo_ui.js"
            | "/tempo_ui_bg.wasm"
            | "/emoji.tsv"
            | "/tempo.css"
    ) {
        return Ok(next.run(req).await);
    }
    if route.starts_with("/api/auth/oidc/") {
        let key = limit::key("public", &limit::ip(req.headers()), route);
        let mut res = if app.limits.take(key, 30, std::time::Duration::from_secs(60)).is_err() {
            axum::response::Redirect::temporary("/login?sso=rate_limited").into_response()
        } else {
            next.run(req).await
        };
        res.headers_mut().insert("x-robots-tag", "noindex, nofollow".parse().unwrap());
        return Ok(res);
    }
    if route == "/api/v1/calendrier/abonnement/feed/{token}" {
        let key = limit::key("public", &limit::ip(req.headers()), route);
        if app.limits.take(key, 120, std::time::Duration::from_secs(60)).is_err() {
            return Ok((StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "60")]).into_response());
        }
        let mut res = next.run(req).await;
        res.headers_mut().insert("x-robots-tag", "noindex, nofollow".parse().unwrap());
        return Ok(res);
    }
    if matches!(route, "/api/v1/decisions/one-click" | "/decision-email") {
        let key = limit::key("public", &limit::ip(req.headers()), route);
        let budget = if route == "/decision-email" { 90 } else { 30 };
        if let Err(seconds) = app.limits.take(key, budget, std::time::Duration::from_secs(60)) {
            return Ok(if route == "/decision-email" {
                limited(seconds)
            } else {
                axum::response::Redirect::to("/decision-email?result=trop-de-tentatives").into_response()
            });
        }
        let mut res = next.run(req).await;
        res.headers_mut().insert("x-robots-tag", "noindex, nofollow".parse().unwrap());
        return Ok(res);
    }
    // Une navigation HTML conserve les destinations des pages historiques.
    // Les appels de données et les écritures gardent les erreurs du domaine.
    let avatar = matches!(route, "/avatars/{id}" | "/team-avatars/{id}");
    let document = req.method() == Method::GET && !avatar && !route.starts_with("/api/") && accepts_html(req.headers());
    let ip_key = limit::key("api-ip", &limit::ip(req.headers()), route);
    let account = if app.limits.count(ip_key) >= app.config.limit {
        None
    } else {
        auth::resolve(&app.config, req.headers()).await?
    };
    let scope = account.as_ref().map_or(ip_key, |u| limit::key("api-user", &u.id, route));
    if let Err(seconds) = app.limits.take(scope, app.config.limit, app.config.window) {
        return Ok(limited(seconds));
    }
    // Les anciens favoris héritent de la garde de leur espace avant de
    // résoudre leur alias. Un visiteur anonyme va directement à la connexion.
    if document && matches!(route, "/admin/modules" | "/demandes" | "/equipe" | "/rapprochement-excel") {
        let target = match account.as_ref() {
            None => Some("/login"),
            Some(u) if u.must_change => Some("/mot-de-passe-provisoire"),
            _ => None,
        };
        if let Some(target) = target {
            return Ok(axum::response::Redirect::temporary(target).into_response());
        }
    }
    if let Some(u) = account.as_ref()
        && !u.must_change
        && !route.starts_with("/api/")
        && !avatar
        && !route.starts_with("/screenshots/")
        && !route.ends_with(".css")
        && !matches!(
            route,
            "/" | "/login"
                | "/logout"
                | "/mot-de-passe-provisoire"
                | "/premiere-installation"
                | "/premiere-installation/verifier"
                | "/demande-compte"
                | "/confidentialite"
                | "/accessibilite"
        )
    {
        let panel = navigation::panel(&app.config, u, req.headers(), req.uri().path()).await?;
        let route = document.then(|| route.to_owned());
        req.extensions_mut().insert(account);
        return Ok(navigation::PANEL
            .scope(panel, async move {
                let response = next.run(req).await;
                if let Some(route) = route { pages::document_response(&route, response) } else { response }
            })
            .await);
    }
    req.extensions_mut().insert(account);
    let mut response = next.run(req).await;
    if document {
        match response.status() {
            StatusCode::UNAUTHORIZED => return Ok(axum::response::Redirect::temporary("/login").into_response()),
            // En navigation GET, reproduire la redirection temporaire de connexion.
            // Le retour après un envoi de formulaire reste en 303.
            StatusCode::SEE_OTHER => *response.status_mut() = StatusCode::TEMPORARY_REDIRECT,
            _ => (),
        }
    }
    Ok(response)
}
async fn guard(State(app): State<App>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let preview = req.method() == Method::GET
        && (path == "/profil" || path.starts_with("/admin/equipes/") && path.ends_with("/avatar"));
    let style = appearance::Style::from(req.headers());
    let mut res =
        appearance::STYLE.scope(style, inspect(&app, req, next)).await.unwrap_or_else(IntoResponse::into_response);
    let preview = preview && res.status().is_success();
    let h = res.headers_mut();
    h.insert("x-request-id", format!("{:024x}", rand::random::<u128>() >> 32).parse().expect("hex ASCII"));
    h.entry(header::CACHE_CONTROL).or_insert("no-store".parse().unwrap());
    h.insert("x-content-type-options", "nosniff".parse().unwrap());
    h.insert("x-frame-options", "DENY".parse().unwrap());
    h.insert(
        "referrer-policy",
        if h.contains_key("x-robots-tag") { "no-referrer" } else { "same-origin" }.parse().unwrap(),
    );
    const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
    let policy = if preview {
        format!("{CSP}; img-src 'self' blob:").parse().unwrap()
    } else {
        axum::http::HeaderValue::from_static(CSP)
    };
    h.insert("content-security-policy", policy);
    res
}

async fn probe(State(app): State<App>, route: MatchedPath) -> Response {
    let env = app.config.environment;
    let (status, payload) = if route.as_str() == "/api/ready" {
        (StatusCode::OK, json!({"environment":env,"status":"ready","uptime":app.start.elapsed().as_secs_f64()}))
    } else if matches!(
        // Acquisition comprise, répondre avant le délai de cinq secondes des sondes Compose et Kubernetes.
        tokio::time::timeout(std::time::Duration::from_secs(2), sqlx::query("SELECT 1").execute(&app.config.pool))
            .await,
        Ok(Ok(_))
    ) {
        (StatusCode::OK, json!({"environment":env,"status":"ok"}))
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, json!({"environment":env,"status":"unavailable"}))
    };
    (status, [("x-tempo-environment", env)], Json(payload)).into_response()
}
pub fn router(config: Config) -> Router {
    router_started_at(config, Instant::now())
}

/// L’état de préparation inclut le temps de démarrage avant la création du routeur.
pub fn router_started_at(config: Config, start: Instant) -> Router {
    let app = Arc::new(Server { config, start, limits: Default::default() });
    Router::new()
        .merge(identity::routes())
        .route("/fonts/{file}", get(appearance::font))
        .route("/apple-icon", get(manifest::apple))
        .route("/icon/{id}", get(manifest::icon))
        .route("/manifest.webmanifest", get(manifest::manifest))
        .route("/profil/apparence", post(appearance::save))
        .route(
            "/icon.svg",
            get(async || ([(header::CONTENT_TYPE, "image/svg+xml")], include_str!("../public/icon.svg"))),
        )
        .route(
            "/favicon.ico",
            get(async || ([(header::CONTENT_TYPE, "image/x-icon")], &include_bytes!("../public/favicon.ico")[..])),
        )
        .route("/robots.txt", get(async || include_str!("../public/robots.txt")))
        .route(
            "/tempo_ui.js",
            get(async || {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    include_str!(concat!(env!("OUT_DIR"), "/tempo_ui.js")),
                )
            }),
        )
        .route(
            "/tempo_ui_bg.wasm",
            get(async || {
                (
                    [(header::CONTENT_TYPE, "application/wasm")],
                    &include_bytes!(concat!(env!("OUT_DIR"), "/tempo_ui_bg.wasm"))[..],
                )
            }),
        )
        .route("/api/v1/me/search", axum::routing::post(navigation::search))
        .route("/api/ready", get(probe))
        .route("/api/health", get(probe))
        .route("/api/v1/exports/pointage", get(download::download))
        .route("/api/v1/me/attendance-statement", get(download::download))
        .route("/api/v1/exports/audit", get(download::download))
        .route("/api/v1/exports/demandes", get(download::download))
        .route("/api/v1/exports/provision", get(download::download))
        .route("/api/v1/exports/soldes", get(download::download))
        .route("/api/v1/decisions/one-click", get(mail_decision::visit).post(mail_decision::decide))
        .route("/decision-email", get(mail_decision::page))
        .route("/api/v1/approvals", get(validations::api))
        .route("/api/v1/coverage/simulation", get(preview::api))
        .route("/api/docs", get(help::index))
        .route("/api/docs/{slug}", get(help::api))
        .route("/screenshots/{file}", get(help::screenshot))
        .route("/admin/notifications", get(outbox::page))
        .route("/admin/documentation", get(help::page))
        .route(
            "/api/v1/calendrier/abonnement",
            get(calendarfeeds::status).post(calendarfeeds::create).delete(calendarfeeds::revoke),
        )
        .route("/api/v1/calendrier/abonnement/feed/{token}", get(calendarfeeds::feed))
        .route("/api/v1/exports/calendrier-visuel", get(visualdata::snapshot).post(visualdata::trace))
        .route(
            "/admin/import-utilisateurs",
            get(userload::page).post(userload::submit).layer(axum::extract::DefaultBodyLimit::max(userload::LIMIT)),
        )
        .route(
            "/admin/import-planning",
            get(planload::page).post(planload::submit).layer(axum::extract::DefaultBodyLimit::max(planload::LIMIT)),
        )
        .route("/admin/import-utilisateurs/modele", get(books::template))
        .route("/api/v1/exports/calendrier-sauge", get(books::sauge))
        .route("/api/v1/exports/calendrier", get(calendarfeeds::export))
        .route("/api/v1/prefs", post(prefs::save))
        .route("/api/v1/me", get(api::me))
        .route("/api/v1/me/export", get(mydata::download))
        .route("/api/v1/me/balances", get(api::balances))
        .route("/api/v1/me/counters", get(api::counters))
        .route("/api/v1/leave-requests", get(api::requests).post(drafts::create_json))
        .route("/api/v1/leave-requests/{id}", get(detail::api))
        .route("/api/v1/leave-requests/{id}/actions", post(actions::api))
        .route("/demandes/{id}/soumettre", post(actions::submit_form))
        .route("/mes-conges/ajustements", get(adjustments::mine).post(adjustments::submit))
        .route("/validations/ajustements/{id}", get(adjustments::review).post(adjustments::decision))
        .route("/validations", get(validations::list))
        .route("/validations/{id}", get(detail::page))
        .route("/demandes/{id}/action", post(actions::form))
        .route("/demandes/{id}/relais", post(handovers::save))
        .route("/relais", get(handovers::inbox))
        .route("/relais/{id}", post(handovers::save))
        .route("/demandes/{id}/raccourcir", post(shorten::form))
        .route("/demandes/{id}/annuler", post(actions::cancel_form))
        .route("/demandes", get(pages::request_list))
        .route("/demandes/one-click", get(pages::one_click))
        .route("/demandes/{id}", get(detail::page))
        .route("/demandes/{id}/modifier", get(drafts::changes::edit).post(drafts::changes::update))
        .route("/demandes/{id}/rouvrir", post(drafts::changes::reopen))
        .route("/api/v1/leave-assistance", post(drafts::help))
        .route("/poser", get(drafts::form).post(drafts::create_form))
        .route("/premiere-installation", get(onboarding::page).post(onboarding::complete))
        .route("/premiere-installation/verifier", post(onboarding::verify))
        .route("/admin/periode-conges", get(financial::page).post(financial::save_period))
        .route("/admin/periode-conges/taux", post(financial::save_rate))
        .route("/admin/periode-conges/rattrapage", post(financial::catchup))
        .route("/admin/cloture", get(financial::closing_page).post(financial::close))
        .route("/equipe/absences", get(teamrecord::page).post(teamrecord::submit))
        .route("/equipe/absences/{id}/annuler", post(teamrecord::revoke))
        .route("/admin", get(admin::page))
        .route("/admin/evenements", get(eventpage::config).post(eventpage::configure))
        .route("/calendrier/export", get(visualdata::preview).post(visualdata::download))
        .route("/calendrier/apercu", get(visualdata::image))
        .route("/calendrier", get(calendarpage::page).post(calendarpage::save))
        .route("/calendrier/selection", get(calendarpage::selection))
        .route("/calendrier/abonnement", post(calendarpage::subscription))
        .route("/calendrier/evenements", get(eventpage::page).post(eventpage::change))
        .route("/admin/ordre-departs", get(departure::list).post(departure::open))
        .route("/admin/ordre-departs/{id}", get(departure::detail).post(departure::edit))
        .route("/admin/droits", get(rights_pages::cases).post(rights_pages::open))
        .route("/admin/droits/{id}", get(rights_pages::case).post(rights_pages::decide))
        .route("/admin/regles-conges", get(rights_pages::rules_page).post(rights_pages::rules_save))
        .route("/admin/feries", get(holidayadmin::page).post(holidayadmin::save))
        .route("/admin/fonctionnalites", get(featureadmin::page).post(featureadmin::update))
        .route("/admin/taches", get(jobalerts::page).post(jobalerts::save))
        .route("/admin/retention", get(retention::page).post(retention::save))
        .route("/admin/retention/purger", post(retention::remove))
        .route("/admin/sso", get(oidc::settings::page).post(oidc::settings::save))
        .route("/api/auth/oidc/start", get(oidc::start))
        .route("/api/auth/oidc/callback", get(oidc::callback))
        .route("/admin/textes-publics", get(legal::page).post(legal::save))
        .route("/accessibilite", get(legal::public))
        .route("/confidentialite", get(legal::public))
        .route("/demande-compte", get(requests::page).post(requests::submit))
        .route("/admin/comptes", get(requests::queue))
        .route("/admin/comptes/{id}", post(requests::decide))
        .route("/agences", get(sites::page))
        .route("/admin/sites", get(sites::page).post(sites::save))
        .route("/admin/periodes", get(periodadmin::page).post(periodadmin::save))
        .route("/admin/competences", get(qualifications::page).post(qualifications::save))
        .route("/mes-equipes", get(responsibility::page).post(responsibility::save))
        .route("/admin/equipes/{teamId}/rotations", get(roster::groups::page).post(roster::groups::save))
        .route("/rapprochement-excel", get(reconcile::legacy))
        .route(
            "/admin/rapprochement-excel",
            get(reconcile::page).post(reconcile::compare).layer(axum::extract::DefaultBodyLimit::max(reconcile::LIMIT)),
        )
        .route("/admin/audit", get(reports::audit))
        .route("/admin/exports", get(reports::exports))
        .route("/admin/continuite", get(teamadmin::continuity::page).post(teamadmin::continuity::save))
        .route("/admin/equipes", get(teamadmin::index).post(teamadmin::save))
        .route("/admin/equipes/{teamId}", get(teamadmin::members).post(teamadmin::membership))
        .route("/admin/equipes/{teamId}/avatar", get(teamadmin::avatar))
        .route("/admin/equipes/{teamId}/configuration", get(roster::setup::page))
        .route("/admin/equipes/{teamId}/organisation", get(roster::page).post(roster::save))
        .route("/planning-equipe/echanges", get(schedule::exchange::page).post(schedule::exchange::save))
        .route("/releve", get(schedule::logbook::page).post(schedule::logbook::save))
        .route("/planning-equipe/equite", get(schedule::equitypage::page))
        .route("/planning-equipe", get(schedule::page).post(schedule::save))
        .route("/login", get(pages::login).post(auth::login))
        .route("/logout", post(auth::logout))
        .route("/", get(pages::root))
        .route("/equipe-maintenant", get(current_team::page))
        .route("/pointage/bilan", get(clock_period::page))
        .route("/pointage", get(punches::page).post(punches::save))
        .route("/admin/badgeuses", get(punches::settings).post(punches::save))
        .route("/accueil", get(home::page).post(home::save))
        .route(
            "/equipe",
            get(|| async { axum::response::Redirect::temporary("/calendrier?affichage=compact&periode=semaine") }),
        )
        .route("/pilotage", get(pilot::page))
        .route("/projection-equipe", get(projections::team))
        .route("/mes-conges", get(personal::page))
        .route("/notifications", get(inbox::notifications).post(inbox::read_notification))
        .route("/messagerie", get(inbox::conversations).post(inbox::manage))
        .route("/messagerie/envoyer", get(inbox::compose).post(inbox::send))
        .route("/messagerie/{id}", get(inbox::conversation))
        .route("/profil/identite", post(remote::attach))
        .route("/profil/delegations", post(delegations::save))
        .route("/profil/navigation", get(navigation::editor).post(navigation::save))
        .route("/profil", get(profile::page).post(profile::save))
        .route("/avatars/{id}", get(pictures::image))
        .route("/team-avatars/{id}", get(pictures::image))
        .route(
            "/profil/avatar",
            post(pictures::personal).layer(axum::extract::DefaultBodyLimit::max(pictures::BODY_LIMIT)),
        )
        .route(
            "/profil/equipes/{id}/avatar",
            post(pictures::team).layer(axum::extract::DefaultBodyLimit::max(pictures::BODY_LIMIT)),
        )
        .route("/mot-de-passe-provisoire", get(pages::password).post(auth::change))
        .route("/emoji.tsv", get(profile::catalog))
        .route("/tempo.css", get(pages::style))
        .route("/bandeaux.css", get(banner::style))
        .route("/ambiances.css", get(ambience::style))
        .route("/admin/modules", get(ambience::legacy))
        .route("/admin/types", get(leave_types::page).post(leave_types::save))
        .route("/admin/utilisateurs", get(users::page).post(users::save))
        .route("/admin/identite", get(identity::admin::page).post(identity::admin::save))
        .route("/admin/systeme", get(reset::page).post(reset::save))
        .route("/admin/roles", get(acl::manage::page).post(acl::manage::save))
        .route("/admin/utilisateurs/{userId}/permissions", get(acl::manage::overrides).post(acl::manage::override_key))
        .route("/admin/soldes", get(allocation::page).post(allocation::save))
        .route("/admin/recharges", get(recharges::page).post(recharges::save))
        .route("/admin/ambiances", get(ambience::page).post(ambience::save))
        .route("/admin/messages-du-jour", get(banner::page).post(banner::edit))
        .layer(middleware::from_fn_with_state(app.clone(), guard))
        .with_state(app)
}

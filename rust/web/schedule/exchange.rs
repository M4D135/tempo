//! Les écrans ne font que lire. Une décision ou la tâche d'expiration prend
//! les verrous de l'équipe avant de contrôler à nouveau les deux services.
use super::*;
use crate::{
    planning::belongs_to_planning_team,
    planning_settings::{PlanningSeverity, parse_planned_breaks},
    swaps::*,
    working_time::{Level, working_time_context_days},
};
use chrono::Days;
use maud::{Markup, html};
use notify::{Notice, audit, notify};
use sqlx::PgPool;
mod data;
mod decisions;
mod replace;
mod views;
use data::*;
pub(in crate::web) use decisions::expire;
pub(in crate::web) use views::page;

const PATH: &str = "/planning-equipe/echanges";
fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "not_found", "Échange ou créneau introuvable.")
}
fn shifted() -> Problem {
    conflict("shift_changed", "Le planning a changé depuis la proposition. Actualisez le planning.")
}
fn outdated() -> Problem {
    conflict("swap_changed", "Cet échange a déjà changé. Actualisez la page.")
}
fn version(f: &Fields, key: &str) -> Result<i32> {
    f.number(key, 1, i32::MAX - 1)
}
fn route_for(team: &str) -> String {
    let q = url::form_urlencoded::Serializer::new(String::new()).append_pair("equipe", team).finish();
    format!("{PATH}?{q}")
}
fn back(team: &str) -> Response {
    Redirect::to(&route_for(team)).into_response()
}
fn covers(m: &Member, s: &Shift) -> bool {
    belongs_to_planning_team(m, &s.team_id, s.date)
        && (s.end_day_offset == 0
            || s.end_minute == 0
            || s.date.succ_opt().is_some_and(|d| belongs_to_planning_team(m, &s.team_id, d)))
}
async fn feature(tx: &mut PgConnection, org: &str, team: &str) -> Result<()> {
    if store::team_features(tx, org, team).await?.enabled.get("shift_swaps") != Some(&true) {
        return Err(Problem::denied("Les échanges et les remplacements sont désactivés pour cette équipe."));
    }
    Ok(())
}
async fn inform(
    tx: &mut PgConnection,
    org: &str,
    users: &[&str],
    (id, v): (&str, i32),
    kind: &str,
    title: &str,
    team: &str,
) -> Result<()> {
    let url = route_for(team);
    for user in users.iter().copied().collect::<BTreeSet<_>>() {
        let key = format!("{kind}:{id}:{v}:{user}");
        notify(
            tx,
            org,
            Notice { user_id: user, kind, title, url: Some(&url), key: Some(&key), body: None, email_request_id: None },
        )
        .await?;
    }
    Ok(())
}
fn eligible(valid: bool, issues: &[ExchangeIssue]) -> Result<()> {
    if valid {
        return Ok(());
    }
    Err(Problem::rule(
        StatusCode::UNPROCESSABLE_ENTITY,
        "unavailable_replacement",
        issues
            .iter()
            .find(|i| i.level != Some(Level::Warn))
            .map_or("Cette modification est impossible.", |i| &i.message),
    ))
}
fn exception(data: &mut Value, issues: &[ExchangeIssue], f: &Fields) -> Result<()> {
    let warnings = issues.iter().filter(|i| i.level == Some(Level::Warn)).collect::<Vec<_>>();
    if !warnings.is_empty() {
        let reason = f.get("exceptionReason");
        if !(10..=1000).contains(&reason.encode_utf16().count()) {
            return Err(invalid(
                "exception_reason_required",
                "Expliquez en 10 à 1 000 caractères pourquoi ces avertissements peuvent être acceptés.",
            ));
        }
        data["acceptedWarnings"] = json!(warnings);
        data["exceptionReason"] = json!(reason);
    }
    Ok(())
}
pub(in crate::web) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    let pool = &app.config.pool;
    if matches!(f.get("action"), "preview" | "suggest") {
        return replace::preview(pool, &u, &f).await;
    }
    store::serializable(pool, &(u, f), |tx, (u, f)| {
        Box::pin(async move {
            match f.get("action") {
                "propose" => decisions::propose(tx, u, f).await,
                "replace" => replace::apply(tx, u, f).await,
                _ => decisions::respond(tx, u, f).await,
            }
        })
    })
    .await
}

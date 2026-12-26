//! Aperçu du calendrier et trace du téléchargement. L’export exclut les
//! types privés, y compris pour le titulaire et pour les administrateurs.
use super::*;
use crate::{
    agenda::{Cell, Member, Span},
    calendar::{self, PeriodBounds},
    presence::CalendarPresenceState as Presence,
    rules,
    visual::*,
};
use axum::{body::Bytes, extract::RawQuery};
use chrono::{SecondsFormat, Utc};
use sqlx::PgConnection;
use std::collections::{BTreeMap, HashMap, HashSet};

fn invalid_team() -> Problem {
    Problem::rule(StatusCode::FORBIDDEN, "invalid_team", "Équipe invalide ou hors périmètre.")
}
async fn access(
    tx: &mut PgConnection,
    u: &User,
    p: &VisualExportParams,
) -> Result<(grid::Scope, Span, HashSet<&'static str>)> {
    if !valid_visual_export_period(&p.start, &p.end) {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "invalid_period",
            "Choisissez des dates valides, dans l’ordre, sur une période de 366 jours maximum.",
        ));
    }
    store::require_personal(tx, u, "exports").await?;
    let permissions = acl::effective(tx, u).await?;
    let all = permissions.contains("calendar.view.all");
    if !all && !permissions.contains("calendar.view.team") {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "access_denied", "Accès au calendrier refusé."));
    }
    let window = Span { start: grid::day(&p.start)?, end: grid::day(&p.end)? };
    let team = p.team_id.clone().or_else(|| all.then(|| "toutes".to_string()));
    if team.as_deref() == Some(calendar::CALENDAR_MY_TEAMS) {
        return Err(invalid_team());
    }
    let account = sqlx::query_scalar(r#"SELECT "calendarTeamId" FROM "User" WHERE id=$1 AND "organizationId"=$2"#)
        .bind(&u.id)
        .bind(&u.org)
        .fetch_one(&mut *tx)
        .await?;
    let scope = grid::scope(tx, u, window, team, None, account).await?;
    if scope.selected.rejected_requested_team {
        return Err(invalid_team());
    }
    Ok((scope, window, permissions))
}
fn title(scope: &grid::Scope) -> (&str, VisualExportScopeKind) {
    if let Some(t) = scope.teams.iter().find(|t| Some(&t.id) == scope.selected.team_id.as_ref()) {
        (&t.name, VisualExportScopeKind::Team)
    } else if scope.global() {
        ("Toutes les équipes", VisualExportScopeKind::All)
    } else {
        ("Mon calendrier", VisualExportScopeKind::Self_)
    }
}
fn token(m: &Member, c: Cell, date: &str, types: &mut BTreeMap<String, VisualExportLeaveType>) -> String {
    match c.state {
        Presence::OutsideMembership => "hors_equipe".into(),
        Presence::Present => "present".into(),
        Presence::NotScheduled => {
            m.holidays.get(date).map_or_else(|| "non_travaille".into(), |label| format!("ferie:{label}"))
        }
        Presence::Away | Presence::Tentative => {
            let prefix = if c.state == Presence::Tentative { "pending:" } else { "" };
            if let Some(i) = c.absence
                && let Some(code) = &m.absences[i].code
            {
                let a = &m.absences[i];
                types.entry(code.clone()).or_insert_with(|| VisualExportLeaveType {
                    code: code.clone(),
                    label: a.label.clone(),
                    color: a.color.clone().filter(|v| {
                        v.len() == 7 && v.starts_with('#') && v[1..].bytes().all(|b| b.is_ascii_hexdigit())
                    }),
                });
                format!("{prefix}type:{code}")
            } else {
                format!("{prefix}absent")
            }
        }
    }
}
async fn generate(tx: &mut PgConnection, u: &User, p: &VisualExportParams) -> Result<VisualExportSnapshot> {
    let (scope, w, perms) = access(tx, u, p).await?;
    let search = normalize_visual_export_search(p.search.as_deref());
    let pending_only = p.pending_only.unwrap_or(false);
    let show_temporary = rules::can_see_temporary_contract(Some(&perms.iter().map(|s| s.to_string()).collect()));
    let data = grid::load(
        tx,
        u,
        &scope,
        w,
        &perms,
        grid::Purpose::Visual { pending_only, include_pending: p.include_pending },
    )
    .await?;
    let people = data.filter(&search, false).into_iter().map(|i| data.members[i].person.clone()).collect::<Vec<_>>();
    let teams = scope.teams.iter().filter(|t| scope.ids.contains(&t.id)).cloned().collect::<Vec<_>>();
    let grouped =
        calendar::group_calendar_members(&people, &teams, &PeriodBounds { start: p.start.clone(), end: p.end.clone() });
    let index = data.members.iter().enumerate().map(|(i, m)| (&m.person.id, i)).collect::<HashMap<_, _>>();
    let mut types = BTreeMap::new();
    let mut groups = Vec::new();
    for g in grouped {
        let mut members = Vec::new();
        for member in g.members {
            let i = index[&member.id];
            let m = &data.members[i];
            let days = data
                .days
                .iter()
                .zip(&data.cells[i])
                .map(|(d, c)| {
                    let date = d.to_string();
                    VisualExportDay {
                        morning: token(m, c[0], &date, &mut types),
                        afternoon: token(m, c[1], &date, &mut types),
                        date,
                    }
                })
                .collect();
            members.push(VisualExportMember {
                id: member.id,
                name: member.name,
                group_id: g.id.clone(),
                group_name: g.name.clone(),
                temporary_contract: show_temporary.then_some(m.temporary),
                days,
            });
        }
        groups.push(VisualExportGroup { id: g.id, name: g.name, members });
    }
    let now = Utc::now();
    let time_zone = u.zone.name().to_owned();
    let (name, kind) = title(&scope);
    Ok(VisualExportSnapshot {
        meta: VisualExportMeta {
            scope_label: name.to_string(),
            scope_kind: kind,
            date_range: VisualExportDateRange { start: p.start.clone(), end: p.end.clone() },
            generated_at: now.to_rfc3339_opts(SecondsFormat::Millis, true),
            state_label: format_visual_export_state(now.timestamp_millis(), &time_zone),
            time_zone,
            format: p.format,
            include_pending: p.include_pending,
            provisional: p.include_pending && snapshot_has_pending(&groups),
            filters: VisualExportFilters { search, pending_only },
            member_count: people.len(),
        },
        leave_types: types.into_values().collect(),
        groups,
    })
}
async fn record(tx: &mut PgConnection, u: &User, input: &VisualExportDownload) -> Result<()> {
    let p = &input.params;
    let (scope, _, _) = access(tx, u, p).await?;
    let (label, kind) = title(&scope);
    notify::audit(tx,&u.org,Some(&u.id),"export.calendar_visual","export",scope.selected.team_id.as_deref().unwrap_or_default(),json!({
 "scope":label,"scopeKind":kind,"start":p.start,"end":p.end,"format":p.format,"layout":input.layout,"pageCount":input.page_count,"memberCount":input.member_count,"includePending":p.include_pending,
 "filters":{"search":!normalize_visual_export_search(p.search.as_deref()).is_empty(),"pendingOnly":p.pending_only.unwrap_or(false)}
 })).await
}
fn rate(app: &App, u: &User, download: bool) -> Option<Response> {
    let (key, n, message) = if download {
        ("calendar-visual-download", 20, "Patientez un instant avant un nouveau téléchargement.")
    } else {
        ("calendar-visual", 10, "Patientez un instant avant un nouvel export.")
    };
    let delay = app.limits.take(limit::key(key, &u.id, ""), n, std::time::Duration::from_secs(60)).err()?;
    let mut r = Problem::rule(StatusCode::TOO_MANY_REQUESTS, "rate_limited", message).into_response();
    r.headers_mut().insert(header::RETRY_AFTER, delay.into());
    Some(r)
}
fn parse(q: &str) -> Result<VisualExportParams> {
    let pairs = url::form_urlencoded::parse(q.as_bytes()).into_owned().collect::<Vec<_>>();
    match parse_visual_export_query(&pairs) {
        VisualExportQueryResult::Err { code, message } => Err(Problem::rule(StatusCode::BAD_REQUEST, code, message)),
        VisualExportQueryResult::Ok { params } => Ok(params),
    }
}
pub(super) async fn snapshot(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    RawQuery(q): RawQuery,
) -> Result<Response> {
    let u = User::require(u)?;
    if let Some(r) = rate(&app, &u, false) {
        return Ok(r);
    }
    let p = parse(q.as_deref().unwrap_or_default())?;
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").execute(&mut *tx).await?;
    let snapshot = generate(&mut tx, &u, &p).await?;
    tx.commit().await?;
    Ok(Json(snapshot).into_response())
}
pub(super) async fn trace(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    body: Bytes,
) -> Result<Response> {
    let u = User::require(u)?;
    if let Some(r) = rate(&app, &u, true) {
        return Ok(r);
    }
    let value = match parse_visual_export_download(&serde_json::from_slice(&body).unwrap_or_default()) {
        VisualExportDownloadResult::Err { message } => {
            return Err(Problem::rule(StatusCode::BAD_REQUEST, "invalid_download", message));
        }
        VisualExportDownloadResult::Ok { value } => value,
    };
    store::serializable(&app.config.pool, &(u, value), |tx, (u, input)| Box::pin(record(tx, u, input))).await?;
    Ok(Json(json!({"ok":true})).into_response())
}

use maud::html;
type Fields = BTreeMap<String, String>;
fn layout(input: &Fields) -> Result<VisualExportLayout> {
    match input.get("layout").map(String::as_str).unwrap_or("detailed") {
        "detailed" => Ok(VisualExportLayout::Detailed),
        "period" => Ok(VisualExportLayout::Period),
        "month" => Ok(VisualExportLayout::Month),
        _ => Err(Problem::rule(StatusCode::BAD_REQUEST, "invalid_layout", "Mise en page inconnue.")),
    }
}
fn query(input: &Fields) -> String {
    url::form_urlencoded::Serializer::new(String::new()).extend_pairs(input).finish()
}
fn version(s: &VisualExportSnapshot) -> Result<String> {
    use sha2::{Digest, Sha256};
    let bytes = serde_json::to_vec(&(
        &s.groups,
        &s.leave_types,
        &s.meta.date_range,
        &s.meta.scope_label,
        s.meta.scope_kind,
        &s.meta.filters,
        s.meta.include_pending,
        s.meta.format,
    ))
    .map_err(|_| Problem::internal())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
fn changed() -> Problem {
    Problem::rule(
        StatusCode::CONFLICT,
        "stale_calendar",
        "Le calendrier ou vos droits ont changé. Actualisez l’aperçu.",
    )
}
async fn prepare(app: &App, u: &User, f: &Fields) -> Result<(VisualExportSnapshot, ExportPlan, VisualExportParams)> {
    let p = parse(&query(f))?;
    let layout = layout(f)?;
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").execute(&mut *tx).await?;
    let s = generate(&mut tx, u, &p).await?;
    tx.commit().await?;
    let plan =
        plan_visual_export(&s, &PlanOptions { format: p.format, layout: Some(layout) }).map_err(|_| grid::invalid())?;
    if let Some(issue) = &plan.issue {
        return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_layout", &issue.message));
    }
    Ok((s, plan, p))
}
pub(super) async fn preview(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    axum::extract::Query(mut f): axum::extract::Query<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    if let Some(r) = rate(&app, &u, false) {
        return Ok(r);
    }
    let (s, plan, p) = prepare(&app, &u, &f).await?;
    let page = f.remove("page").and_then(|n| n.parse::<usize>().ok()).unwrap_or(1).clamp(1, plan.page_count);
    f.remove("version");
    let q = query(&f);
    let v = version(&s)?;
    Ok(pages::layout(
        "Aperçu de l’export",
        html! {
        a href="/calendrier"{"Calendrier"} h1{"Aperçu · "(&s.meta.scope_label)}
        p{(pages::date_fr(&p.start))" – "(pages::date_fr(&p.end))" · "(s.meta.member_count)" personne(s)"}
        @if s.meta.provisional{p{"Ce document inclut les demandes en attente."}}
        section{
        div.calbar{
        @if page>1{a href={"/calendrier/export?"(q)"&page="(page-1)}{"← Page précédente"}}
        strong{"Page "(page)" sur "(plan.page_count)}
        @if page<plan.page_count{a href={"/calendrier/export?"(q)"&page="(page+1)}{"Page suivante →"}}
        }
        img.preview src={"/calendrier/apercu?"(q)"&page="(page)"&version="(v)} alt={"Aperçu de la page "(page)};
        form method="post" action="/calendrier/export"{
        @for (key,value) in &f{input type="hidden" name=(key) value=(value);}
        input type="hidden" name="version" value=(v);
        button{(if p.format==VisualExportFormat::Pdf{"Télécharger le PDF"}else{"Télécharger le PNG"})}
        }
        }
        },
        true,
    ))
}
pub(super) async fn image(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    axum::extract::Query(f): axum::extract::Query<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    if let Some(r) = rate(&app, &u, false) {
        return Ok(r);
    }
    let (s, plan, _) = prepare(&app, &u, &f).await?;
    if f.get("version") != Some(&version(&s)?) {
        return Err(changed());
    }
    let page = f
        .get("page")
        .and_then(|n| n.parse::<usize>().ok())
        .filter(|&n| n > 0 && n <= plan.page_count)
        .ok_or_else(grid::invalid)?;
    let bytes = tokio::task::spawn_blocking(move || print::png(&s, &plan, page - 1))
        .await
        .map_err(|_| Problem::internal())??;
    Ok(([(header::CONTENT_TYPE, "image/png")], bytes).into_response())
}
pub(super) async fn download(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    axum::Form(f): axum::Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    if let Some(r) = rate(&app, &u, true) {
        return Ok(r);
    }
    let (s, plan, p) = prepare(&app, &u, &f).await?;
    let v = version(&s)?;
    if f.get("version") != Some(&v) {
        return Err(changed());
    }
    let filename = visual_export_filename(&FilenameInput {
        scope_kind: s.meta.scope_kind,
        scope_label: s.meta.scope_label.clone(),
        start: p.start.clone(),
        end: p.end.clone(),
        format: p.format,
        filtered: !s.meta.filters.search.is_empty() || s.meta.filters.pending_only,
    });
    let pdf = p.format == VisualExportFormat::Pdf;
    let input = VisualExportDownload {
        page_count: plan.page_count,
        member_count: s.meta.member_count,
        layout: plan.layout,
        params: p,
    };
    let bytes = tokio::task::spawn_blocking(move || if pdf { print::pdf(&s, &plan) } else { print::png(&s, &plan, 0) })
        .await
        .map_err(|_| Problem::internal())??;
    // Aucun verrou de base pendant la rasterisation. Relire le périmètre avant remise.
    store::serializable(&app.config.pool, &(u, input, v), |tx, (u, input, v)| {
        Box::pin(async move {
            let current = generate(tx, u, &input.params).await?;
            if version(&current)? != *v {
                return Err(changed());
            }
            record(tx, u, input).await
        })
    })
    .await?;
    let content = if pdf { "application/pdf" } else { "image/png" };
    Ok((
        [
            (header::CONTENT_TYPE, content.to_string()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{filename}\"")),
        ],
        bytes,
    )
        .into_response())
}

//! Les périmètres de lecture des bandeaux et de gestion du catalogue
//! diffèrent pour les responsables et les suppléants.
mod views;
mod write;
use super::{fields::Fields, *};
use crate::daily::*;
use axum::{Form, response::Redirect};
use chrono::Utc;
use maud::{Markup, html};
use sqlx::PgConnection;
use std::collections::BTreeMap;

const PATH: &str = "/admin/messages-du-jour";
type Panel = DailyMessageNormalizedConfig;
type Entry = DailyMessageCandidate;
fn forbidden() -> Problem {
    Problem::denied("Vous ne pouvez pas gérer ces messages du jour.")
}
fn bad() -> Problem {
    Problem::rule(
        StatusCode::UNPROCESSABLE_ENTITY,
        "invalid_manual_message",
        "Vérifiez le message et les réglages du bandeau.",
    )
}
struct Team {
    id: String,
    name: String,
    enabled: bool,
    color: String,
}
struct Library {
    all: bool,
    version: i32,
    enabled: bool,
    teams: Vec<Team>,
    messages: Vec<Entry>,
    panels: BTreeMap<String, Panel>,
    shared: Option<Panel>,
}
fn panel(v: &Value, team: &str) -> Result<Panel> {
    let mut raw = v.clone();
    raw["teamId"] = json!(team);
    raw["appearance"] = json!({"bgColor":v["appearanceBgColor"],"textColor":v["appearanceTextColor"],"fontFamily":v["appearanceFontFamily"],"fontScale":v["appearanceFontScale"],"height":v["appearanceHeight"]});
    let raw: DailyMessageConfigInput = serde_json::from_value(raw).map_err(|_| bad())?;
    normalize_daily_message_config_input(&raw).map_err(planstore::domain)
}
impl Library {
    fn team(&self, id: &str) -> Result<&Team> {
        self.teams.iter().find(|t| t.id == id).ok_or_else(forbidden)
    }
    fn manage(&self, id: Option<&str>) -> Result<()> {
        match id {
            Some(id) => self.team(id).map(|_| ()),
            None if self.all => Ok(()),
            _ => Err(forbidden()),
        }
    }
    async fn read(tx: &mut PgConnection, u: &User, manage: bool) -> Result<Self> {
        let p = acl::effective(tx, u).await?;
        let all = p.contains("daily-message.manage.all");
        if manage && !all && !p.contains("daily-message.manage.team") {
            return Err(forbidden());
        }
        let state = store::organization_features(tx, &u.org).await?;
        let mut result = Self {
            all,
            version: state.version,
            enabled: state.enabled["daily_messages"],
            teams: vec![],
            messages: vec![],
            panels: BTreeMap::new(),
            shared: None,
        };
        if !manage && !result.enabled {
            return Ok(result);
        }
        let today = Utc::now().with_timezone(&u.zone).date_naive();
        let rows=sqlx::query_as::<_,(String,String,String,Option<Value>)>(r#"SELECT t.id,t.name,coalesce(t.color,'#5457d6'),to_jsonb(c) FROM "Team" t
          JOIN "User" u ON u."organizationId"=$1 AND u.id=$2 AND u.status='ACTIVE' AND u."deletedAt" IS NULL
          LEFT JOIN "DailyMessageConfig" c ON c."teamId"=t.id AND c."organizationId"=t."organizationId"
          WHERE t."organizationId"=$1 AND t.active AND ($3 OR t.id=u."primaryTeamId"
            OR EXISTS(SELECT FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=$2 AND (m."startDate" IS NULL OR m."startDate"::date<=$4) AND (m."endDate" IS NULL OR m."endDate"::date>=$4))
            OR ($5 AND (t."managerId"=$2 OR EXISTS(SELECT FROM "TeamRuleEditor" e WHERE e."teamId"=t.id AND e."userId"=$2 AND e.role IN ('OWNER','DEPUTY')))))
          ORDER BY t.name,t.id"#)
          .bind(&u.org).bind(&u.id).bind(all).bind(PgCivil(today)).bind(manage).fetch_all(&mut *tx).await?;
        let ids = rows.iter().map(|r| r.0.clone()).collect::<Vec<_>>();
        let states = store::features_by_team(tx, &u.org, &ids).await?;
        for (id, name, color, config) in rows {
            let enabled = states.get(&id).is_some_and(|s| s.enabled["daily_messages"]);
            if !manage && !enabled {
                continue;
            }
            if let Some(raw) = config {
                let p = panel(&raw, &id)?;
                if !manage && !p.enabled {
                    continue;
                }
                result.panels.insert(id.clone(), p);
            } else if !manage {
                continue;
            }
            result.teams.push(Team { id, name, enabled, color });
        }
        if manage && all {
            let raw: Option<Value> =
                sqlx::query_scalar(r#"SELECT settings->'dailyMessageShared' FROM "Organization" WHERE id=$1"#)
                    .bind(&u.org)
                    .fetch_one(&mut *tx)
                    .await?;
            result.shared = raw.filter(Value::is_object).and_then(|v| panel(&v, "__shared__").ok());
        }
        if manage || !result.teams.is_empty() {
            let ids = result.teams.iter().map(|t| &t.id).collect::<Vec<_>>();
            // Le catalogue suit l'ordre éditorial. Le tirage du tableau de bord reste indépendant.
            let order =
                if manage { r#"active DESC,theme,tone,"createdAt" DESC"# } else { "active DESC,theme,tone,text,id" };
            let query = format!(
                r#"SELECT to_jsonb(d) FROM "DailyMessage" d WHERE "organizationId"=$1
              AND ($2 OR active) AND ("teamId" IS NULL OR "teamId"=ANY($3)) ORDER BY {order}"#
            );
            let messages =
                sqlx::query_scalar::<_, Value>(&query).bind(&u.org).bind(manage).bind(ids).fetch_all(tx).await?;
            result.messages = messages
                .into_iter()
                .map(|v| serde_json::from_value(v).map_err(|_| Problem::internal()))
                .collect::<Result<_>>()?;
        }
        Ok(result)
    }
}
async fn load(c: &Config, u: &User, admin: bool) -> Result<Library> {
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let d = Library::read(&mut tx, u, admin).await?;
    tx.commit().await?;
    Ok(d)
}
pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let d = load(&app.config, &u, true).await?;
    Ok(pages::layout("Messages du jour", views::management(&d), true))
}
pub(super) async fn edit(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, f), |tx, (u, f)| Box::pin(write::save(tx, u, f))).await?;
    Ok(Redirect::to(PATH))
}
pub(super) async fn dashboard(c: &Config, u: &User) -> Result<Markup> {
    scoped(c, u, None).await
}
pub(super) async fn scoped(c: &Config, u: &User, scope: Option<&[String]>) -> Result<Markup> {
    let d = load(c, u, false).await?;
    let date = Utc::now().with_timezone(&u.zone).date_naive().to_string();
    let mut items = vec![];
    for t in &d.teams {
        if scope.is_some_and(|ids| !ids.contains(&t.id)) {
            continue;
        }
        let Some(p) = d.panels.get(&t.id) else { continue };
        let cfg: DailyMessageSelectionConfig = serde_json::from_value(json!(p)).map_err(|_| Problem::internal())?;
        if let Some(m) = select_daily_message(&d.messages, &cfg, &date).map_err(planstore::domain)? {
            items.push((t, p, m))
        }
    }
    Ok(html! {@if !items.is_empty(){link rel="stylesheet" href="/bandeaux.css";} @for (t,p,m) in items{
        section.daily.(views::class(t,&p.appearance)) aria-label="Message du jour"{
            strong{(&t.name) @if let Some(label)=&p.label{" · "(label)}}
            p{(m.text)}
            @if let Some(a)=m.author{small{(a)}}
            @if let Some(s)=m.source{small{" · "(s)}}
        }
    }})
}
pub(super) async fn style(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    let d = load(&app.config, &u, false).await?;
    let mut css = String::new();
    for t in &d.teams {
        if let Some(p) = d.panels.get(&t.id) {
            css.push_str(&views::style(t, &p.appearance));
        }
    }
    Ok(([(header::CONTENT_TYPE, "text/css; charset=utf-8")], css).into_response())
}

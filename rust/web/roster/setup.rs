use super::*;
use crate::rotation::{
    FeatureFlags, SetupAssignment, SetupMember, SetupPolicy, SetupStatus, TeamSetupInput, TeamSetupResult,
    TeamSetupStep as Step, assess_team_setup, team_setup_steps,
};
use axum::extract::Query;
use maud::html;
#[derive(serde::Deserialize)]
pub(in crate::web) struct Options {
    step: Option<String>,
    groupe: Option<String>,
    date: Option<String>,
}
fn code(step: Step) -> &'static str {
    match step {
        Step::Tools => "tools",
        Step::Schedule => "schedule",
        Step::Rotations => "rotations",
        Step::Attendance => "attendance",
        Step::Review => "review",
    }
}
fn state(status: SetupStatus) -> &'static str {
    match status {
        SetupStatus::Ready => "Prêt",
        SetupStatus::Attention => "À vérifier",
        SetupStatus::Off => "Désactivé",
    }
}
async fn load(
    tx: &mut PgConnection,
    u: &User,
    team: &str,
    date: NaiveDate,
    features: FeatureFlags,
) -> Result<TeamSetupResult> {
    let members=sqlx::query_as::<_,(String,bool)>(r#"SELECT p.id,w.id IS NOT NULL FROM "User" p LEFT JOIN "WorkSchedule" w ON w.id=p."workScheduleId" AND w."organizationId"=p."organizationId"
        WHERE p."organizationId"=$1 AND p.status='ACTIVE' AND p."deletedAt" IS NULL AND (p."primaryTeamId"=$2 OR EXISTS(SELECT FROM "TeamMembership" m
        WHERE m."userId"=p.id AND m."teamId"=$2 AND (m."startDate" IS NULL OR m."startDate"::date<=$3) AND (m."endDate" IS NULL OR m."endDate"::date>=$3)))"#)
        .bind(&u.org).bind(team).bind(PgCivil(date)).fetch_all(&mut *tx).await?.into_iter().map(|(id,has_work_schedule)|SetupMember{id,has_work_schedule}).collect();
    let revisions = db::revisions(tx, &u.org, team).await?;
    let assignments = db::assignments(tx, &u.org, team, Some(date), Some(date))
        .await?
        .into_iter()
        .map(|row| {
            let a = row.data;
            SetupAssignment {
                user_id: a.user_id,
                start_date: a.start_date,
                end_date: a.end_date,
                position_code: a.position_code,
                cycle_code: a.cycle_code,
            }
        })
        .collect();
    let policies = sqlx::query_scalar::<_, Value>(
        r#"SELECT to_jsonb(p) FROM "TeamAttendancePolicy" p WHERE "organizationId"=$1 AND "teamId"=$2"#,
    )
    .bind(&u.org)
    .bind(team)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .map(|v| serde_json::from_value::<SetupPolicy>(v).map_err(|_| Problem::internal()))
    .collect::<Result<Vec<_>>>()?;
    let has_published_window=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "TeamPlanningDraft" WHERE "organizationId"=$1 AND "teamId"=$2 AND status='PUBLISHED' AND "startDate"<=$3 AND "endDate">=$3)"#)
       .bind(&u.org).bind(team).bind(date.to_string()).fetch_one(tx).await?;
    assess_team_setup(TeamSetupInput {
        date,
        features,
        members,
        revisions,
        assignments,
        policies,
        has_published_window,
    })
    .map_err(domain)
}
pub(in crate::web) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(team): Path<String>,
    Query(q): Query<Options>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let tomorrow = Utc::now().with_timezone(&u.zone).date_naive().succ_opt().ok_or_else(Problem::internal)?;
    let supplied = q.date.as_deref().filter(|d| !d.is_empty());
    let parsed = supplied.and_then(|d| civil(d).ok());
    let date = parsed.unwrap_or(tomorrow);
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let t = db::require(&mut tx, &u, &team, true).await?;
    let mut flags = store::team_features(&mut tx, &u.org, &team).await?.enabled;
    let planning = flags.remove("team_planning").unwrap_or(false);
    let attendance = flags.remove("attendance").unwrap_or(false);
    let features = FeatureFlags {
        team_planning: planning,
        attendance,
        attendance_web: flags.remove("attendance_web").unwrap_or(false),
        other: flags.into_iter().map(|(k, v)| (k.to_owned(), v)).collect(),
    };
    let data = load(&mut tx, &u, &team, date, features).await?;
    tx.commit().await?;
    let steps = team_setup_steps();
    let pos = steps.iter().position(|(s, _)| q.step.as_deref() == Some(code(*s))).unwrap_or_default();
    let (step, label) = steps[pos];
    let path = format!("/admin/equipes/{team}/configuration");
    let href = |s: Step| format!("{path}?step={}&date={date}", code(s));
    let body = match step {
        Step::Tools => {
            featureadmin::content(&app, u, Some(team.clone()), false, q.groupe.as_deref(), Some(date)).await?
        }
        Step::Schedule => views::content(&app, u, team.clone(), Some(date.to_string()), false).await?,
        Step::Rotations if data.settings.as_ref().is_some_and(|s| s.mode == PlanningMode::Office) => {
            html! {p{"Les horaires de bureau suivent la semaine de chaque collaborateur."}a href=(href(Step::Schedule)){"Voir les horaires"}}
        }
        Step::Rotations => groups::content(&app, u, team.clone(), false).await?,
        Step::Attendance => match punches::content(&app, u, Some(team.clone()), None, false).await {
            Ok(m) => m,
            Err(Problem(StatusCode::FORBIDDEN, _, detail, _)) => html! {p{(detail)}},
            Err(e) => return Err(e),
        },
        Step::Review => html! {
            section{h2{"Vérification du "(pages::date_fr(&date.to_string()))}a href=(href(Step::Review)){"Actualiser la vérification"}
                @if data.missing.is_empty(){p{"Toutes les vérifications sont satisfaites."}}
                @else{p{(data.missing.len())" points à vérifier."}}
                @for c in &data.checks{
                    h3{(state(c.status))" · "(&c.label)}p{(&c.detail)}
                    @if c.step!=Step::Review{a href=(href(c.step)){"Ouvrir cette étape"}}
                }
                @let id=clocking::url_encode(&team);
                @if planning{p{a href=(format!("/planning-equipe?equipe={id}&debut={date}")){"Ouvrir le planning"}}}
                @if attendance{p{a href=(format!("/equipe-maintenant?teamId={id}")){"Ouvrir le suivi d’équipe"}}}
            }
        },
    };
    Ok(pages::layout(
        "Configurer une équipe",
        html! {
            a.back href={"/admin/fonctionnalites?teamId="(team)}{(icons::icon("ArrowLeft"))"Fonctionnalités de l’équipe"}
            h1{"Configurer · "(&t.name)}
            p{"Un parcours unique pour les outils, les horaires, les affectations et la badgeuse. Chaque étape enregistre ses propres réglages."}
            section.record.setup-card{
                div.setup-heading{div{h2{(icons::icon("Settings2"))"Configuration de l’équipe"}
                p{"Les vérifications suivent la date choisie et les règles réellement enregistrées."}}
                span.setup-status.ready[data.missing.is_empty()] role="status"{
                    @if data.missing.is_empty(){"Toutes les vérifications sont satisfaites."}
                    @else{(data.missing.len())" point(s) à examiner"}
                }}
                form action=(&path) method="get"{
                    input type="hidden" name="step" value=(code(step));
                    label{"Vérifier pour le" input name="date" type="date" value=(date) required;}
                    button.secondary{"Actualiser la vérification"}
                }
                nav id="setup-steps" aria-label="Étapes de configuration"{@for (i,(s,title)) in steps.iter().enumerate(){
                    a href=(href(*s)) aria-current=[(i==pos).then_some("step")]{
                        span.step-number{(i+1)"."}span{(title)}
                        @if let Some(c)=data.checks.iter().find(|c|c.step==*s){
                            span.step-status role="img" aria-label=(state(c.status)) title=(state(c.status)){
                                @match c.status{SetupStatus::Ready=>{(icons::icon("Check"))}SetupStatus::Attention=>{(icons::icon("Circle"))}SetupStatus::Off=>{}}
                            }
                        }
                    }
                }}
            }
            @if supplied.is_some() && parsed.is_none(){
                p role="alert"{"La date fournie est invalide. La vérification porte sur demain."}
            }
            @if step!=Step::Tools {
                h2{(label)}
                @if step!=Step::Review && let Some(c)=data.checks.iter().find(|c|c.step==step){p{(&c.detail)}}
            }
            div id="setup-panel" role="region" aria-label=(label){(body)}
            nav aria-label="Étape suivante"{
                @if pos>0{a href=(href(steps[pos-1].0)){"Étape précédente"}}
                @if let Some((s,label))=steps.get(pos+1){a href=(href(*s)){"Continuer vers "(label)}}
            }
        },
        true,
    ))
}

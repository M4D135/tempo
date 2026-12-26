use super::*;
use crate::{attendance, attendance_review, attendance_time};
use chrono::{NaiveDate, Utc};
use sqlx::Row;
use std::collections::{HashMap, HashSet};

pub(super) const STATEMENT_DAY_HEADERS: [&str; 8] = [
    "Date",
    "Minutes pointées",
    "Minutes de pause",
    "Minutes prévues",
    "État de la journée",
    "Correction appliquée",
    "Validation",
    "Repères",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum StatementState {
    Complete,
    Open,
    Incoherent,
    NoPunch,
    CorrectedEmpty,
    SourceError,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum StatementValidation {
    Approved,
    PendingCorrection,
    NotApproved,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct StatementRow {
    pub(super) user_id: String,
    pub(super) email: String,
    pub(super) name: String,
    pub(super) work_date: NaiveDate,
    pub(super) worked_milliseconds: Option<i64>,
    pub(super) break_milliseconds: Option<i64>,
    pub(super) expected_minutes: Option<f64>,
    pub(super) state: StatementState,
    pub(super) corrected: bool,
    pub(super) validation: StatementValidation,
    pub(super) markers: Vec<crate::attendance_time::AttendanceMarker>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct OwnStatementRow {
    pub(super) row: StatementRow,
    pub(super) team: String,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct TeamStatement {
    pub(super) team_id: String,
    pub(super) from: NaiveDate,
    pub(super) to: NaiveDate,
    pub(super) rows: Vec<StatementRow>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct OwnStatement {
    pub(super) from: NaiveDate,
    pub(super) to: NaiveDate,
    pub(super) team_ids: Vec<String>,
    pub(super) rows: Vec<OwnStatementRow>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct ReviewQueueResult {
    pub(super) team_id: String,
    pub(super) team_name: String,
    pub(super) time_zone: String,
    pub(super) today: NaiveDate,
    pub(super) as_of: chrono::DateTime<Utc>,
    pub(super) filters: attendance_review::AttendanceReviewFilters,
    pub(super) checked_days: usize,
    pub(super) exports_enabled: bool,
    pub(super) paginated: attendance_review::PaginatedAttendanceReview,
}

fn iso(date: NaiveDate) -> String {
    date.format("%Y-%m-%d").to_string()
}

fn today_in(zone: &chrono_tz::Tz, now: chrono::DateTime<Utc>) -> NaiveDate {
    now.with_timezone(zone).date_naive()
}

fn filters_from(from: &Value, to: &Value, today: NaiveDate) -> Result<attendance_review::AttendanceReviewFilters> {
    crate::attendance_review::validate_attendance_review_filters(
        &attendance_review::ReviewFiltersInput {
            from: from.clone(),
            to: to.clone(),
            review_type: None,
            query: None,
            page: None,
        },
        today,
    )
    .map_err(|e| Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message))
}

fn bounded(n: usize, max: usize, label: &'static str) -> Result<()> {
    if n <= max {
        Ok(())
    } else {
        Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "attendance_statement_limit",
            format!("Plus de {max} {label}. Réduisez la période : aucun fichier partiel n’est produit."),
        ))
    }
}

async fn policies(tx: &mut sqlx::PgConnection, org: &str, team_id: &str) -> Result<Vec<clocking::PolicyRow>> {
    let rows = sqlx::query(
        r#"SELECT * FROM "TeamAttendancePolicy" WHERE "organizationId"=$1 AND "teamId"=$2 ORDER BY "effectiveFrom" DESC, version DESC LIMIT 1001"#,
    )
    .bind(org)
    .bind(team_id)
    .fetch_all(&mut *tx)
    .await?;
    bounded(rows.len(), 1000, "révisions de pointage")?;
    rows.iter().map(clocking::row_policy).collect()
}

fn policy_time_zone(policies: &[clocking::PolicyRow], now: chrono::DateTime<Utc>) -> Option<chrono_tz::Tz> {
    policies
        .iter()
        .find(|p| {
            crate::attendance::attendance_work_date(now.timestamp_millis(), &p.time_zone, p.work_day_start_minutes)
                .is_ok_and(|d| d.to_string() >= p.effective_from)
        })
        .and_then(|p| p.time_zone.parse().ok())
}

async fn team_features_enabled(tx: &mut sqlx::PgConnection, org: &str, team_id: &str) -> Result<(bool, bool, bool)> {
    let features = store::team_features(tx, org, team_id).await?;
    Ok((
        features.enabled.get("exports").copied().unwrap_or(false),
        features.enabled.get("attendance_review").copied().unwrap_or(false),
        features.enabled.get("attendance_web").copied().unwrap_or(false),
    ))
}

async fn people_for(
    tx: &mut sqlx::PgConnection,
    org: &str,
    ids: &HashSet<String>,
) -> Result<Vec<(String, String, String)>> {
    let mut people: Vec<String> = ids.iter().cloned().collect();
    people.sort();
    Ok(sqlx::query_as(
        r#"SELECT id,email,COALESCE("displayName",concat_ws(' ',"firstName","lastName")) FROM "User"
        WHERE "organizationId"=$1 AND id=ANY($2) ORDER BY "lastName","firstName",id"#,
    )
    .bind(org)
    .bind(&people)
    .fetch_all(tx)
    .await?)
}

async fn statement_rows(
    tx: &mut sqlx::PgConnection,
    org: &str,
    team_id: &str,
    from: NaiveDate,
    to: NaiveDate,
    only: Option<&str>,
    now: i64,
) -> Result<Vec<StatementRow>> {
    let context = attendance_time::attendance_guide_context(from, to);
    let mut batch = clock_batch::Batch::load(tx, org, team_id, context.from, context.to, only, &[]).await?;
    let ids = batch.keys_in(from, to).map(|key| key.0.clone()).collect::<HashSet<_>>();
    bounded(ids.len(), 500, "personnes")?;
    batch.requests(tx, from, to, &ids.iter().cloned().collect::<Vec<_>>()).await?;
    let markers = clock_batch::markers(&batch)?;
    let people = people_for(tx, org, &ids).await?;
    let mut rows = Vec::new();
    for (user_id, email, name) in people {
        for date in from.iter_days().take_while(|d| *d <= to) {
            let key = (user_id.clone(), iso(date));
            if batch.has_data(&user_id, date) {
                let day = match batch.checked_day(&user_id, date, now) {
                    Ok(day) => day,
                    Err(_) => {
                        rows.push(StatementRow {
                            user_id: user_id.clone(),
                            email: email.clone(),
                            name: name.clone(),
                            work_date: date,
                            worked_milliseconds: None,
                            break_milliseconds: None,
                            expected_minutes: None,
                            state: StatementState::SourceError,
                            corrected: false,
                            validation: StatementValidation::NotApproved,
                            markers: Vec::new(),
                        });

                        continue;
                    }
                };
                let approved =
                    day.corrections.iter().find(|c| c.get("status").and_then(Value::as_str) == Some("APPROVED"));
                let analysis = &day.analysis;
                let state = if day.points.is_empty() {
                    if approved.is_some() { StatementState::CorrectedEmpty } else { StatementState::NoPunch }
                } else if analysis
                    .anomalies
                    .iter()
                    .any(|a| a.code == attendance::AttendanceAnomalyCode::UnexpectedEvent)
                {
                    StatementState::Incoherent
                } else if analysis.state != attendance::AttendanceState::Outside {
                    StatementState::Open
                } else {
                    StatementState::Complete
                };
                let pending =
                    day.corrections.iter().any(|c| c.get("status").and_then(Value::as_str) == Some("PENDING"));
                let current =
                    day.approval.as_ref().and_then(|a| a.get("current").and_then(Value::as_bool)).unwrap_or(false);
                rows.push(StatementRow {
                    user_id: user_id.clone(),
                    email: email.clone(),
                    name: name.clone(),
                    work_date: date,
                    worked_milliseconds: Some(analysis.worked_milliseconds),
                    break_milliseconds: Some(analysis.break_milliseconds),
                    expected_minutes: day.expected.expected_minutes,
                    state,
                    corrected: approved.is_some(),
                    validation: if pending {
                        StatementValidation::PendingCorrection
                    } else if current {
                        StatementValidation::Approved
                    } else {
                        StatementValidation::NotApproved
                    },
                    markers: markers.get(&key).cloned().unwrap_or_default(),
                });
            }
        }
    }
    Ok(rows)
}

pub(super) async fn get_team_statement(
    tx: &mut sqlx::PgConnection,
    u: &User,
    team_id: &str,
    from: &Value,
    to: &Value,
    now: chrono::DateTime<Utc>,
) -> Result<TeamStatement> {
    if team_id.is_empty() || team_id.len() > 64 {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "statement_team",
            "Choisissez une équipe dont vous examinez les pointages.",
        ));
    }
    let teams = clocking::list_attendance_managed_teams(tx, u).await?;
    let Some(team) = teams.into_iter().find(|t| t.id == team_id) else {
        return Err(Problem::denied("Ce décompte est réservé aux responsables habilités de l’équipe."));
    };
    let (exports, review, _web) = team_features_enabled(tx, &u.org, &team.id).await?;
    if !exports {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "Les exports sont désactivés pour votre organisation. Un administrateur peut les réactiver dans la configuration des fonctionnalités.",
        ));
    }
    if !review {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "La vérification des journées est désactivée pour cette équipe : son décompte ne peut pas être exporté.",
        ));
    }
    let policies = policies(tx, &u.org, &team.id).await?;
    let zone = policy_time_zone(&policies, now).unwrap_or(u.zone);
    let today = today_in(&zone, now);
    let filters = filters_from(from, to, today)?;
    let rows = statement_rows(tx, &u.org, &team.id, filters.from, filters.to, None, now.timestamp_millis()).await?;
    Ok(TeamStatement { team_id: team.id.clone(), from: filters.from, to: filters.to, rows })
}

pub(super) async fn get_own_statement(
    tx: &mut sqlx::PgConnection,
    u: &User,
    from: &Value,
    to: &Value,
) -> Result<OwnStatement> {
    let now = Utc::now();
    let today = today_in(&u.zone, now);
    let filters = filters_from(from, to, today)?;
    let exists =
        sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT 1 FROM "User" WHERE id=$1 AND "organizationId"=$2)"#)
            .bind(&u.id)
            .bind(&u.org)
            .fetch_one(&mut *tx)
            .await?;
    if !exists {
        return Err(Problem::denied("Votre compte ne permet pas cet export."));
    }
    let features = store::personal_features(tx, u, false).await?;
    if !features.enabled.get("exports").copied().unwrap_or(false) {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "Les exports sont désactivés pour votre organisation. Un administrateur peut les réactiver dans la configuration des fonctionnalités.",
        ));
    }
    let from_s = iso(filters.from);
    let to_s = iso(filters.to);
    let teams:Vec<(String,String)>=sqlx::query_as(r#"WITH ids AS (
      SELECT "teamId" FROM "AttendancePunch" WHERE "organizationId"=$1 AND "userId"=$2 AND "workDate" BETWEEN $3 AND $4
      UNION SELECT "teamId" FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "userId"=$2 AND "workDate" BETWEEN $3 AND $4
      UNION SELECT s."teamId" FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=$1 AND d."teamId"=s."teamId" AND d.status='PUBLISHED'
        WHERE s."organizationId"=$1 AND s."userId"=$2 AND s.date BETWEEN $3 AND $4 AND s.active)
      SELECT t.id,t.name FROM "Team" t JOIN ids ON t.id=ids."teamId" WHERE t."organizationId"=$1 ORDER BY t.name,t.id LIMIT 51"#)
        .bind(&u.org).bind(&u.id).bind(&from_s).bind(&to_s).fetch_all(&mut *tx).await?;
    bounded(teams.len(), 50, "équipes")?;
    let mut rows = Vec::new();
    for (team_id, team_name) in &teams {
        for row in
            statement_rows(tx, &u.org, team_id, filters.from, filters.to, Some(&u.id), now.timestamp_millis()).await?
        {
            rows.push(OwnStatementRow { row, team: team_name.clone() });
        }
    }
    rows.sort_by_key(|r| r.row.work_date);
    Ok(OwnStatement {
        from: filters.from,
        to: filters.to,
        team_ids: teams.iter().map(|(id, _)| id.clone()).collect(),
        rows,
    })
}

fn format_minutes(value: Option<f64>) -> String {
    let Some(v) = value else { return String::new() };
    let v = (v * 100.).round() / 100.;
    let mut s = format!("{v:.2}");
    while s.ends_with('0') {
        s.pop();
    }
    if s.ends_with('.') {
        s.pop();
    }
    s.replace('.', ",")
}

fn state_fr(state: &StatementState) -> &'static str {
    match state {
        StatementState::Complete => "Complète",
        StatementState::Open => "Sortie manquante",
        StatementState::Incoherent => "Incohérente",
        StatementState::NoPunch => "Sans pointage",
        StatementState::CorrectedEmpty => "Aucun travail après correction",
        StatementState::SourceError => "Sources à vérifier",
    }
}

fn validation_fr(validation: &StatementValidation) -> &'static str {
    match validation {
        StatementValidation::Approved => "Validée",
        StatementValidation::PendingCorrection => "Correction en attente",
        StatementValidation::NotApproved => "Non validée",
    }
}

pub(super) fn statement_day_cells(row: &StatementRow) -> Vec<String> {
    vec![
        iso(row.work_date),
        row.worked_milliseconds.map(|v| format_minutes(Some(v as f64 / 60_000.0))).unwrap_or_default(),
        row.break_milliseconds.map(|v| format_minutes(Some(v as f64 / 60_000.0))).unwrap_or_default(),
        format_minutes(row.expected_minutes),
        state_fr(&row.state).to_string(),
        if row.corrected { "Oui".into() } else { "Non".into() },
        validation_fr(&row.validation).to_string(),
        row.markers
            .iter()
            .map(|m| attendance_time::attendance_marker_label(m.code).to_string())
            .collect::<Vec<_>>()
            .join(" | "),
    ]
}

pub(super) async fn get_review_queue(
    tx: &mut sqlx::PgConnection,
    u: &User,
    team: &clocking::TeamRef,
    params: &current_team::Filters,
    now: chrono::DateTime<Utc>,
) -> Result<ReviewQueueResult> {
    let (_exports, review, web) = team_features_enabled(tx, &u.org, &team.id).await?;
    if !review {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "La vérification des journées est désactivée pour cette équipe. Les corrections déjà demandées restent accessibles dans le suivi par journée.",
        ));
    }
    let policies = policies(tx, &u.org, &team.id).await?;
    let zone = policy_time_zone(&policies, now).unwrap_or(u.zone);
    let today = today_in(&zone, now);
    let from_v = json!(params.review_from.clone().unwrap_or_else(|| iso(today - chrono::Days::new(29))));
    let to_v = json!(params.review_to.clone().unwrap_or_else(|| iso(today)));
    let filters = attendance_review::validate_attendance_review_filters(
        &attendance_review::ReviewFiltersInput {
            from: from_v,
            to: to_v,
            review_type: params.review_type.as_ref().map(|s| json!(s)),
            query: params.review_query.as_ref().map(|s| json!(s)),
            page: params.review_page.as_ref().map(|s| json!(s)),
        },
        today,
    )
    .map_err(|e| Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message))?;
    let context = attendance_time::attendance_guide_context(filters.from, filters.to);
    let mut batch = clock_batch::Batch::load(tx, &u.org, &team.id, context.from, context.to, None, &[]).await?;
    let mut candidates = batch
        .keys_in(filters.from, filters.to)
        .filter(|k| k.0 != u.id)
        .cloned()
        .collect::<std::collections::BTreeSet<_>>();
    candidates.extend(batch.stale_open(tx, &u.id, filters.from).await?);
    let ids = candidates.iter().map(|k| k.0.clone()).collect::<HashSet<_>>().into_iter().collect::<Vec<_>>();
    bounded(ids.len(), 500, "personnes")?;
    let records = sqlx::query(
        r#"SELECT u.id,COALESCE(u."displayName",concat_ws(' ',u."firstName",u."lastName")) AS name,
        u.status='ACTIVE' AND u."deletedAt" IS NULL AS active,coalesce(u."primaryTeamId"=$2,false) AS main,
        m.id IS NOT NULL AS secondary,m."startDate"::date AS since,m."endDate"::date AS until
        FROM "User" u LEFT JOIN "TeamMembership" m ON m."teamId"=$2 AND m."userId"=u.id
        WHERE u."organizationId"=$1 AND u.id=ANY($3)"#,
    )
    .bind(&u.org)
    .bind(&team.id)
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await?;
    let mut people = HashMap::new();
    for row in records {
        people.insert(row.try_get::<String, _>("id")?, row);
    }
    batch.requests(tx, filters.from, filters.to, &ids).await?;
    let markers = clock_batch::markers(&batch)?;
    let mut rows = Vec::new();
    let mut checked = 0;
    for key in candidates {
        let Some(p) = people.get(&key.0) else { continue };
        let date = clocking::parse_iso_date(&key.1)?;
        if !batch.history(&key) {
            let member = p.try_get::<bool, _>("main")?
                || p.try_get::<bool, _>("secondary")?
                    && p.try_get::<Option<NaiveDate>, _>("since")?.is_none_or(|d| d <= date)
                    && p.try_get::<Option<NaiveDate>, _>("until")?.is_none_or(|d| d >= date);
            if !web || !member || !p.try_get::<bool, _>("active")? {
                continue;
            }
        }
        checked += 1;
        let input = batch.review(
            &key,
            date,
            p.try_get("name")?,
            now.timestamp_millis(),
            markers.get(&key).cloned().unwrap_or_default(),
        );
        if let Some(row) = clocking::map_domain(attendance_review::review_attendance_day(&input))? {
            rows.push(row)
        }
    }
    let paginated = attendance_review::paginate_attendance_review(&rows, &filters);
    Ok(ReviewQueueResult {
        team_id: team.id.clone(),
        team_name: team.name.clone(),
        time_zone: zone.to_string(),
        today,
        as_of: now,
        filters,
        checked_days: checked,
        exports_enabled: _exports,
        paginated,
    })
}

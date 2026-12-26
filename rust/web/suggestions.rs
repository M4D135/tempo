use super::*;
use crate::{
    DomainError,
    assistance::{self, Member},
    duration::{Part, Period},
};
use chrono::NaiveDate;
use sqlx::{PgConnection, Row};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug)]
pub(super) struct Input<'a> {
    pub(super) period: Period,
    pub(super) leave_type_id: &'a str,
    pub(super) exclude: Option<&'a str>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BackupSuggestion {
    pub id: String,
    pub name: String,
    pub availability_known: bool,
    pub total: usize,
    pub available: usize,
    pub tentative: usize,
    pub unavailable: usize,
    pub conflicts: Vec<assistance::Conflict>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BackupResult {
    pub can_view: bool,
    pub colleagues: Vec<BackupSuggestion>,
    pub truncated: bool,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Alternative {
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub start_part: Part,
    pub end_part: Part,
    pub charged_days: f64,
    pub minimum_available: Option<usize>,
}

fn domain(e: DomainError) -> Problem {
    Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message)
}

fn parse_part(s: &str) -> Result<Part> {
    serde_json::from_value::<Part>(Value::String(s.to_owned())).map_err(|_| Problem::internal())
}

async fn access(tx: &mut PgConnection, u: &User, input: &Input<'_>) -> Result<(bool, bool)> {
    let perms = acl::effective(&mut *tx, u).await?;
    if !perms.contains("request.create.self") {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", "Vous ne pouvez pas créer de demande."));
    }
    if store::personal_features(tx, u, false).await?.enabled.get("leave_assistance") != Some(&true) {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "L’aide à la préparation des congés est désactivée pour votre périmètre.",
        ));
    }
    assistance::validate(input.period).map_err(domain)?;
    let requires_balance: Option<bool> = sqlx::query_scalar(
        r#"SELECT "requiresBalance" FROM "LeaveType" WHERE id=$1 AND "organizationId"=$2 AND active"#,
    )
    .bind(input.leave_type_id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(requires_balance) = requires_balance else {
        return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Type d’absence introuvable."));
    };
    if let Some(ex) = input.exclude
        && !sqlx::query_scalar::<_, bool>(
            r#"SELECT EXISTS(SELECT FROM "LeaveRequest" WHERE id=$1 AND "userId"=$2 AND "organizationId"=$3 AND status::text IN ('DRAFT','CHANGES_REQUESTED'))"#,
        )
        .bind(ex)
        .bind(&u.id)
        .bind(&u.org)
        .fetch_one(&mut *tx)
        .await?

    {
        return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Demande introuvable."));
    }
    Ok((requires_balance, perms.contains("calendar.view.all") || perms.contains("calendar.view.team")))
}

// Deux lectures groupées. L'identité et le calendrier de la personne connectée
// déterminent les équipes autorisées avant la recherche de collègues.
async fn members(
    tx: &mut PgConnection,
    u: &User,
    period: Period,
    teams: Option<&[String]>,
) -> Result<Vec<(String, String, bool, Member)>> {
    let rows=sqlx::query_as::<_,(String,String,bool,Value)>(r#"WITH single_calendar AS (
       SELECT min(id) AS id FROM "HolidayCalendar" WHERE "organizationId"=$1 HAVING count(*)=1
    )
    SELECT u.id,coalesce(u."displayName",u."firstName"||' '||u."lastName"),c.id IS NOT NULL,
     jsonb_build_object('primaryTeamId',p.id,
       'memberships',COALESCE((SELECT jsonb_agg(jsonb_build_object('teamId',t.id,'startDate',m."startDate"::date,
       'endDate',m."endDate"::date)) FROM "TeamMembership" m JOIN "Team" t ON m."teamId"=t.id AND t."organizationId"=$1 AND t.active
       WHERE m."userId"=u.id AND (m."startDate" IS NULL OR m."startDate"::date<=$4::text::date)
       AND (m."endDate" IS NULL OR m."endDate"::date>=$3::text::date)),'[]'),
       'schedule',(SELECT jsonb_agg(to_jsonb(d) ORDER BY d.weekday) FROM "WorkSchedule" w
       JOIN "WorkScheduleDay" d ON d."workScheduleId"=w.id WHERE w.id=u."workScheduleId" AND w."organizationId"=$1),
       'holidays',ARRAY(SELECT h.date FROM "Holiday" h WHERE h."holidayCalendarId"=c.id AND h.date BETWEEN $3 AND $4),
       'requests',COALESCE((SELECT jsonb_agg(jsonb_build_object('startDate',r."startDate",'endDate',r."endDate",
       'startPart',r."startPart",'endPart',r."endPart",'status',r.status)) FROM "LeaveRequest" r
       JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1 WHERE r."organizationId"=$1 AND r."userId"=u.id
       AND r."startDate"<=$4 AND r."endDate">=$3
       AND r.status IN ('APPROVED','PENDING','CANCELLATION_PENDING','SHORTEN_PENDING')),'[]'))
       FROM "User" u LEFT JOIN "Team" p ON p.id=u."primaryTeamId" AND p."organizationId"=$1 AND p.active
       LEFT JOIN "Site" s ON s.id=u."siteId" AND s."organizationId"=$1
       LEFT JOIN "HolidayCalendar" c ON c."organizationId"=$1 AND c.id=CASE WHEN u."siteId" IS NULL
          THEN (SELECT id FROM single_calendar) ELSE s."holidayCalendarId" END
       WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND
       CASE WHEN $5::text[] IS NULL THEN u.id=$2 ELSE u.id<>$2 AND (p.id=ANY($5) OR EXISTS(
       SELECT FROM "TeamMembership" m WHERE m."userId"=u.id AND m."teamId"=ANY($5)
       AND (m."startDate" IS NULL OR m."startDate"::date<=$4::text::date) AND (m."endDate" IS NULL OR m."endDate"::date>=$3::text::date))) END
       ORDER BY u."firstName",u."lastName",u.id LIMIT 101"#)
       .bind(&u.org).bind(&u.id).bind(period.start_date.to_string()).bind(period.end_date.to_string()).bind(teams).fetch_all(tx).await?;
    rows.into_iter()
        .map(|(id, name, known, m)| Ok((id, name, known, serde_json::from_value(m).map_err(|_| Problem::internal())?)))
        .collect()
}

pub(super) async fn backup_suggestions(tx: &mut PgConnection, u: &User, input: &Input<'_>) -> Result<BackupResult> {
    let (_, team) = access(&mut *tx, u, input).await?;
    if !team {
        return Ok(BackupResult { can_view: false, colleagues: Vec::new(), truncated: false });
    }
    let start = input.period.start_date;
    let end = input.period.end_date;
    let (_, _, known, requester) =
        members(tx, u, input.period, None).await?.pop().ok_or_else(|| Problem::denied("Compte inactif."))?;
    if !known {
        store::calendar(tx, &u.org, &u.id).await?;
    }
    let mut team_ids: Vec<String> = Vec::new();
    if let Some(id) = &requester.primary_team_id {
        team_ids.push(id.clone());
    }
    for m in &requester.memberships {
        if m.start_date.is_none_or(|d| d <= end)
            && m.end_date.is_none_or(|d| d >= start)
            && !team_ids.contains(&m.team_id)
        {
            team_ids.push(m.team_id.clone());
        }
    }
    if team_ids.is_empty() {
        return Ok(BackupResult { can_view: true, colleagues: Vec::new(), truncated: false });
    }
    let members = members(tx, u, input.period, Some(&team_ids)).await?;
    let truncated = members.len() > 100;
    let mut out = Vec::new();
    for (id, name, availability_known, member) in members.into_iter().take(100) {
        let availability = if availability_known {
            assistance::availability(input.period, &requester, &member).map_err(domain)?
        } else {
            Default::default()
        };
        out.push(BackupSuggestion {
            id,
            name,
            availability_known,
            total: availability.total,
            available: availability.available,
            tentative: availability.tentative,
            unavailable: availability.unavailable,
            conflicts: availability.conflicts,
        });
    }
    out.sort_by(|a, b| {
        b.availability_known
            .cmp(&a.availability_known)
            .then(b.available.cmp(&a.available))
            .then(a.unavailable.cmp(&b.unavailable))
            .then(
                crate::attendance_review::normalize_review_name(&a.name)
                    .cmp(&crate::attendance_review::normalize_review_name(&b.name)),
            )
    });
    Ok(BackupResult { can_view: true, colleagues: out, truncated })
}

pub(super) async fn suggest_alternatives(
    tx: &mut PgConnection,
    u: &User,
    input: &Input<'_>,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Vec<Alternative>> {
    let (requires_balance, _) = access(&mut *tx, u, input).await?;
    let today = now.with_timezone(&u.zone).date_naive();
    let candidates = assistance::nearby(input.period, today).map_err(domain)?;
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let wide_start = input.period.start_date.checked_sub_days(chrono::Days::new(14)).ok_or_else(Problem::internal)?;
    let wide_end = input.period.end_date.checked_add_days(chrono::Days::new(14)).ok_or_else(Problem::internal)?;
    let schedule = store::schedule(&mut *tx, &u.org, &u.id).await?;
    let holidays = store::holidays(&mut *tx, &u.org, &u.id, wide_start, wide_end, false).await?;
    let base = crate::duration::compute(input.period, &schedule, &holidays).map_err(domain)?;
    if base.charged_days <= 0.0 {
        return Ok(Vec::new());
    }
    let mut existing = Vec::new();
    for r in sqlx::query(r#"SELECT "startDate","endDate","startPart"::text,"endPart"::text FROM "LeaveRequest" WHERE "organizationId"=$1 AND "userId"=$2 AND status::text IN ('APPROVED','PENDING','CANCELLATION_PENDING','SHORTEN_PENDING') AND "startDate"<=$3 AND "endDate">=$4 AND ($5::text IS NULL OR id<>$5)"#)
        .bind(&u.org).bind(&u.id).bind(wide_end.to_string()).bind(wide_start.to_string()).bind(input.exclude).fetch_all(&mut *tx).await?
    {
        existing.push(Period {
            start_date: r.try_get::<String, _>("startDate")?.parse().map_err(|_| Problem::internal())?,
            end_date: r.try_get::<String, _>("endDate")?.parse().map_err(|_| Problem::internal())?,
            start_part: parse_part(&r.try_get::<String, _>("startPart")?)?,
            end_part: parse_part(&r.try_get::<String, _>("endPart")?)?,
        });
    }
    let (cfg, _) = calculation::org_period(tx, &u.org).await?;
    let mut annual = BTreeMap::new();
    let mut results = Vec::new();
    for range in candidates {
        if existing.iter().any(|e| assistance::overlap(range, *e)) {
            continue;
        }
        let duration = crate::duration::compute(range, &schedule, &holidays).map_err(domain)?;
        if duration.charged_days != base.charged_days {
            continue;
        }
        let policy = calculation::policy(&mut *tx, &u.org, input.leave_type_id, range.start_date).await?;
        if let Some(p) = &policy {
            if (range.start_date - today).num_days() < i64::from(p.minimum_notice_days) {
                continue;
            }
            if let Some(limit) = p.maximum_consecutive_days
                && base.charged_days > limit
            {
                continue;
            }
        }
        let calc_input = calculation::Input {
            org: &u.org,
            user_id: &u.id,
            leave_type_id: input.leave_type_id,
            period: range,
            exclude: input.exclude,
        };
        let duration = calculation::compute(&mut *tx, &calc_input).await?;
        if duration.charged_days != base.charged_days {
            continue;
        }
        let coverage = capacity::simulate(&mut *tx, &u.org, &u.id, range, input.exclude).await?;
        if coverage.blocked || coverage.alerts.iter().any(|a| !matches!(a.level, crate::coverage::AlertLevel::Info)) {
            continue;
        }

        if requires_balance {
            let years = calculation::split_by_year(&duration, cfg);
            let projection = preview::Projection {
                cfg,
                today,
                policy: policy.as_ref(),
                years: &years,
                charged: duration.charged_days,
            };
            let value = projection.balance(tx, &calc_input, &mut Vec::new(), None).await?;
            if value["sufficient"] != true {
                continue;
            }
            // Les demandes non réservées restent invisibles dans le grand livre.
            if let Some(p) = policy.as_ref().filter(|p| !p.reserve_on_submit) {
                let mut ok = true;
                for (&year, &(qty, _)) in &years {
                    let (available, pending) = match annual.entry(year) {
                        std::collections::btree_map::Entry::Occupied(e) => *e.get(),
                        std::collections::btree_map::Entry::Vacant(e) => {
                            let start = cfg.bounds(year).map_err(domain)?.0;
                            let id = sqlx::query_scalar::<_, String>(
                                r#"SELECT a.id FROM "LeaveBalanceAccount" a
                               JOIN "User" m ON m.id=a."userId" AND m."organizationId"=$1
                               JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$1
                               WHERE m.id=$2 AND l.id=$3 AND a."periodStart"=$4"#,
                            )
                            .bind(&u.org)
                            .bind(&u.id)
                            .bind(input.leave_type_id)
                            .bind(start.to_string())
                            .fetch_optional(&mut *tx)
                            .await?;
                            let available = if let Some(id) = id {
                                accounts::read_summary(tx, &u.org, &id).await?.available
                            } else {
                                0.
                            };
                            let pending = calculation::pending_amount(tx, &calc_input, cfg, year).await?;
                            *e.insert((available, pending))
                        }
                    };
                    if !crate::ledger::check(
                        available,
                        qty + pending,
                        crate::ledger::Policy {
                            balance_required: p.balance_required,
                            allow_negative: p.allow_negative,
                            negative_limit: p.negative_limit,
                        },
                    )
                    .ok
                    {
                        ok = false;
                        break;
                    }
                }
                if !ok {
                    continue;
                }
            }
        }
        results.push(Alternative {
            start_date: range.start_date,
            end_date: range.end_date,
            start_part: range.start_part,
            end_part: range.end_part,
            charged_days: base.charged_days,
            minimum_available: coverage.worst.as_ref().map(|d| d.available),
        });
        if results.len() == 3 {
            break;
        }
    }
    Ok(results)
}

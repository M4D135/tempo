use super::*;
use crate::DomainError;
use crate::{blocks, duration, ledger, period};
use chrono::{NaiveDate, Utc};
use indexmap::IndexMap;
use sqlx::{PgConnection, Row};
use std::collections::{BTreeMap, BTreeSet, HashMap};

#[derive(Clone, Debug)]
pub(super) struct Input<'a> {
    pub org: &'a str,
    pub user_id: &'a str,
    pub leave_type_id: &'a str,
    pub period: duration::Period,
    pub exclude: Option<&'a str>,
}
#[derive(Clone, Debug)]
pub(super) struct Policy {
    pub id: String,
    pub balance_required: bool,
    pub allow_negative: bool,
    pub negative_limit: f64,
    pub reserve_on_submit: bool,
    pub minimum_notice_days: i32,
    pub maximum_consecutive_days: Option<f64>,
    pub extra_approval_threshold_days: Option<f64>,
}

#[derive(Clone, Debug)]
pub(super) struct DebitPart {
    pub account_id: String,
    pub period_start: String,
    pub frozen: bool,
    pub quantity: f64,
    pub effective_date: String,
    pub closed: bool,
}

fn domain(e: DomainError) -> Problem {
    Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message)
}

fn parse_date(s: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| Problem::internal())
}

fn occupied_part(
    start: NaiveDate,
    end: NaiveDate,
    start_part: duration::Part,
    end_part: duration::Part,
    date: NaiveDate,
) -> &'static str {
    if start == end {
        if start_part == duration::Part::Morning {
            return "AM";
        }
        if start_part == duration::Part::Afternoon {
            return "PM";
        }
        return "FULL";
    }
    if date == start && start_part == duration::Part::Afternoon {
        return "PM";
    }
    if date == end && end_part == duration::Part::Morning {
        return "AM";
    }
    "FULL"
}

use crate::recording::of_person;
pub(super) fn debit_problem_message(kind: &str, year: i32, subject: Option<&str>) -> String {
    match subject {
        None => match kind {
            "frozen" => format!("Votre compte de solde {year} est gelé : aucun nouveau débit n’est possible."),
            "unfunded" => format!(
                "Les droits {year} de ce type ne sont pas encore attribués : la demande sera possible une fois ces droits crédités. Adressez-vous à l’administration des congés."
            ),
            "negative_limit" => format!("Au-delà du découvert autorisé sur {year}."),
            _ => format!("Solde insuffisant sur {year}."),
        },
        Some(name) => {
            let of = of_person(name);
            match kind {
                "frozen" => format!(
                    "Le compte de solde {year} {of} est gelé : aucun nouveau débit n’est possible, ce congé ne peut pas être enregistré."
                ),
                "unfunded" => format!(
                    "Les droits {year} {of} pour ce type ne sont pas encore attribués : l’enregistrement sera possible une fois ces droits crédités par l’administration des congés."
                ),
                "negative_limit" => format!("Ce congé dépasserait le découvert autorisé sur le solde {year} {of}."),
                _ => format!("Le solde {year} {of} ne couvre pas ce congé."),
            }
        }
    }
}

pub(super) async fn policy(
    tx: &mut PgConnection,
    org: &str,
    leave_type: &str,
    date: NaiveDate,
) -> Result<Option<Policy>> {
    let date_s = date.to_string();
    let row = sqlx::query(
        r#"SELECT p.id,p."balanceRequired",p."allowNegative",p."negativeLimit"::float8,p."reserveOnSubmit",p."minimumNoticeDays",p."maximumConsecutiveDays"::float8,p."extraApprovalThresholdDays"::float8
        FROM "LeavePolicy" p JOIN "LeaveType" l ON l.id=p."leaveTypeId" AND l."organizationId"=$1
        WHERE p."leaveTypeId"=$2 AND p.active AND (p."validFrom" IS NULL OR p."validFrom"<=$3) AND (p."validTo" IS NULL OR p."validTo">=$3)
        ORDER BY p."validFrom" DESC NULLS LAST, p.id DESC LIMIT 1"#,
    )
    .bind(org)
    .bind(leave_type)
    .bind(&date_s)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(r) = row {
        return Ok(Some(Policy {
            id: r.try_get("id")?,
            balance_required: r.try_get("balanceRequired")?,
            allow_negative: r.try_get("allowNegative")?,
            negative_limit: r.try_get("negativeLimit")?,
            reserve_on_submit: r.try_get("reserveOnSubmit")?,
            minimum_notice_days: r.try_get("minimumNoticeDays")?,
            maximum_consecutive_days: r.try_get("maximumConsecutiveDays")?,
            extra_approval_threshold_days: r.try_get("extraApprovalThresholdDays")?,
        }));
    }
    let count: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "LeavePolicy" p JOIN "LeaveType" l ON l.id=p."leaveTypeId" AND l."organizationId"=$1 WHERE p."leaveTypeId"=$2 AND p.active"#,
    )
    .bind(org)
    .bind(leave_type)
    .fetch_one(&mut *tx)
    .await?;
    if count > 0 {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "policy_out_of_validity",
            format!(
                "Aucune règle de ce type d’absence n’est valable au {date_s}. L’administration doit étendre la période de validité de sa politique (Administration → Période CP)."
            ),
        ));
    }
    Ok(None)
}

pub(super) async fn compute(tx: &mut PgConnection, input: &Input<'_>) -> Result<duration::Duration> {
    input.period.validate().map_err(domain)?;
    let schedule = super::store::schedule(&mut *tx, input.org, input.user_id).await?;
    let holidays = super::store::holidays(
        &mut *tx,
        input.org,
        input.user_id,
        input.period.start_date,
        input.period.end_date,
        true,
    )
    .await?;
    duration::compute(input.period, &schedule, &holidays).map_err(domain)
}

pub(super) async fn assert_no_overlap(tx: &mut PgConnection, input: &Input<'_>) -> Result<()> {
    let rows = sqlx::query(
        r#"SELECT id,"startDate","endDate","startPart"::text,"endPart"::text FROM "LeaveRequest"
        WHERE "organizationId"=$1 AND "userId"=$2 AND status::text IN ('PENDING','APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING')
        AND "startDate"<=$3 AND "endDate">=$4 AND ($5::text IS NULL OR id<>$5) ORDER BY "startDate","id""#,
    )
    .bind(input.org)
    .bind(input.user_id)
    .bind(input.period.end_date.to_string())
    .bind(input.period.start_date.to_string())
    .bind(input.exclude)
    .fetch_all(&mut *tx)
    .await?;
    for r in rows {
        let other_start = parse_date(&r.try_get::<String, _>("startDate")?)?;
        let other_end = parse_date(&r.try_get::<String, _>("endDate")?)?;
        let os = input.period.start_date.max(other_start);
        let oe = input.period.end_date.min(other_end);
        if os == oe {
            let mine = occupied_part(
                input.period.start_date,
                input.period.end_date,
                input.period.start_part,
                input.period.end_part,
                os,
            );
            let theirs = occupied_part(
                other_start,
                other_end,
                serde_json::from_value::<duration::Part>(Value::String(r.try_get::<String, _>("startPart")?))
                    .map_err(|_| Problem::internal())?,
                serde_json::from_value::<duration::Part>(Value::String(r.try_get::<String, _>("endPart")?))
                    .map_err(|_| Problem::internal())?,
                os,
            );
            if (mine == "AM" && theirs == "PM") || (mine == "PM" && theirs == "AM") {
                continue;
            }
        }
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "overlap",
            format!(
                "Vous avez déjà une absence {} sur cette période.",
                actions::range(&other_start.to_string(), &other_end.to_string())?
            ),
        ));
    }
    Ok(())
}

pub(super) async fn contiguous_charged_days(
    tx: &mut PgConnection,
    input: &Input<'_>,
    duration: &duration::Duration,
) -> Result<f64> {
    let cur_start = input.period.start_date.checked_sub_days(chrono::Days::new(366)).ok_or_else(Problem::internal)?;
    let cur_end = input.period.end_date.checked_add_days(chrono::Days::new(366)).ok_or_else(Problem::internal)?;
    let rows = sqlx::query(
        r#"SELECT id,"startDate","endDate","startPart"::text,"endPart"::text,"chargedQuantity"::float8 FROM "LeaveRequest"
        WHERE "organizationId"=$1 AND "userId"=$2 AND "leaveTypeId"=$3 AND ($4::text IS NULL OR id<>$4)
        AND status::text IN ('PENDING','APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING')
        AND "startDate"<=$5 AND "endDate">=$6 ORDER BY "startDate","id""#,
    )
    .bind(input.org)
    .bind(input.user_id)
    .bind(input.leave_type_id)
    .bind(input.exclude)
    .bind(cur_end.to_string())
    .bind(cur_start.to_string())
    .fetch_all(&mut *tx)
    .await?;
    if rows.is_empty() {
        return Ok(duration.charged_days);
    }
    let mut others = Vec::new();
    let mut start = input.period.start_date;
    let mut end = input.period.end_date;
    for r in rows {
        let s = parse_date(&r.try_get::<String, _>("startDate")?)?;
        let e = parse_date(&r.try_get::<String, _>("endDate")?)?;
        start = start.min(s);
        end = end.max(e);
        others.push(blocks::Request {
            id: r.try_get("id")?,
            start_date: s,
            end_date: e,
            charged_quantity: r.try_get("chargedQuantity")?,
            start_part: serde_json::from_value::<duration::Part>(Value::String(r.try_get::<String, _>("startPart")?))
                .map_err(|_| Problem::internal())?,
            end_part: serde_json::from_value::<duration::Part>(Value::String(r.try_get::<String, _>("endPart")?))
                .map_err(|_| Problem::internal())?,
        });
    }
    let schedule = super::store::schedule(&mut *tx, input.org, input.user_id).await?;
    let holidays = super::store::holidays(&mut *tx, input.org, input.user_id, start, end, false).await?;
    let span = duration::compute(
        duration::Period {
            start_date: start,
            end_date: end,
            start_part: duration::Part::Full,
            end_part: duration::Part::Full,
        },
        &schedule,
        &holidays,
    )
    .map_err(domain)?;
    let worked: BTreeSet<NaiveDate> = span.breakdown.into_iter().filter(|d| d.charged > 0.0).map(|d| d.date).collect();
    let current = blocks::Request {
        id: input.exclude.unwrap_or("").to_string(),
        start_date: input.period.start_date,
        end_date: input.period.end_date,
        charged_quantity: duration.charged_days,
        start_part: input.period.start_part,
        end_part: input.period.end_part,
    };
    Ok(blocks::contiguous(current, others, &worked).charged_quantity)
}

pub(super) async fn org_period(tx: &mut PgConnection, org: &str) -> Result<(period::Period, String)> {
    let (settings, tz): (Value, String) =
        sqlx::query_as(r#"SELECT settings,timezone FROM "Organization" WHERE id=$1"#).bind(org).fetch_one(tx).await?;
    Ok((period::Period::parse(&settings), tz))
}
pub(super) fn split_by_year(duration: &duration::Duration, cfg: period::Period) -> BTreeMap<i32, (f64, NaiveDate)> {
    let mut map: BTreeMap<i32, (f64, NaiveDate)> = BTreeMap::new();
    for day in &duration.breakdown {
        if day.charged > 0.0 {
            let y = cfg.year(day.date);
            let e = map.entry(y).or_insert((0.0, day.date));
            e.0 += day.charged;
        }
    }
    map
}

pub(super) async fn plan_submission_debits(
    tx: &mut PgConnection,
    ledger: &mut super::accounts::Ledger,
    input: &Input<'_>,
    duration: &duration::Duration,
    policy: Option<&Policy>,
    subject_name: Option<&str>,
) -> Result<Vec<DebitPart>> {
    let (cfg, timezone) = org_period(&mut *tx, input.org).await?;
    let reserve_on_submit = policy.is_none_or(|p| p.reserve_on_submit);
    let parts = debit_parts(tx, ledger, input, duration, cfg).await?;
    let mut by_account: IndexMap<String, (DebitPart, f64)> = IndexMap::new();
    for part in &parts {
        let e = by_account.entry(part.account_id.clone()).or_insert_with(|| (part.clone(), 0.0));
        e.1 += part.quantity;
    }
    let mut pending_by_account: HashMap<String, f64> = HashMap::new();
    if !reserve_on_submit {
        for (account_id, (part, _)) in &by_account {
            let account_year: i32 =
                part.period_start.get(0..4).and_then(|s| s.parse().ok()).ok_or_else(Problem::internal)?;
            let (bounds_start, bounds_end) = cfg.bounds(account_year).map_err(domain)?;
            let rows = sqlx::query(
                r#"SELECT "startDate","endDate","startPart"::text,"endPart"::text FROM "LeaveRequest"
                WHERE "organizationId"=$1 AND "userId"=$2 AND "leaveTypeId"=$3 AND status::text='PENDING'
                AND ($4::text IS NULL OR id<>$4) AND "startDate"<=$5 AND "endDate">=$6"#,
            )
            .bind(input.org)
            .bind(input.user_id)
            .bind(input.leave_type_id)
            .bind(input.exclude)
            .bind(bounds_end.to_string())
            .bind(bounds_start.to_string())
            .fetch_all(&mut *tx)
            .await?;
            let mut pending = 0.0;
            for r in rows {
                let p = duration::Period {
                    start_date: parse_date(&r.try_get::<String, _>("startDate")?)?,
                    end_date: parse_date(&r.try_get::<String, _>("endDate")?)?,
                    start_part: serde_json::from_value::<duration::Part>(Value::String(
                        r.try_get::<String, _>("startPart")?,
                    ))
                    .map_err(|_| Problem::internal())?,
                    end_part: serde_json::from_value::<duration::Part>(Value::String(
                        r.try_get::<String, _>("endPart")?,
                    ))
                    .map_err(|_| Problem::internal())?,
                };
                let d = compute(
                    &mut *tx,
                    &Input {
                        org: input.org,
                        user_id: input.user_id,
                        leave_type_id: input.leave_type_id,
                        period: p,
                        exclude: input.exclude,
                    },
                )
                .await?;
                pending += split_by_year(&d, cfg).get(&account_year).map_or(0.0, |(q, _)| *q);
            }
            pending_by_account.insert(account_id.clone(), pending);
        }
    }
    for (account_id, (part, qty)) in &by_account {
        if part.frozen {
            let account_year: i32 =
                part.period_start.get(0..4).and_then(|s| s.parse().ok()).ok_or_else(Problem::internal)?;
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "balance_frozen",
                debit_problem_message("frozen", account_year, subject_name),
            ));
        }
        let summary = ledger.summarize_account(&mut *tx, account_id).await?;
        let account_year: i32 =
            part.period_start.get(0..4).and_then(|s| s.parse().ok()).ok_or_else(Problem::internal)?;
        let check = ledger::check(
            summary.available,
            qty + pending_by_account.get(account_id).copied().unwrap_or(0.0),
            ledger::Policy {
                balance_required: policy.is_none_or(|p| p.balance_required),
                allow_negative: policy.is_some_and(|p| p.allow_negative),
                negative_limit: policy.map_or(0.0, |p| p.negative_limit),
            },
        );
        if !check.ok {
            let tz: chrono_tz::Tz = timezone.parse().map_err(|_| Problem::internal())?;
            let today = Utc::now().with_timezone(&tz).date_naive();
            let unfunded = summary.entitled == 0.0 && account_year > cfg.year(today);
            if let Some(name) = subject_name {
                let kind = if unfunded {
                    "unfunded"
                } else if check.code == Some("negative_limit") {
                    "negative_limit"
                } else {
                    "insufficient"
                };
                return Err(Problem::rule(
                    if unfunded { StatusCode::CONFLICT } else { StatusCode::UNPROCESSABLE_ENTITY },
                    if unfunded {
                        "exercise_not_funded"
                    } else if kind == "negative_limit" {
                        "negative_limit"
                    } else {
                        "insufficient_balance"
                    },
                    debit_problem_message(kind, account_year, Some(name)),
                ));
            }
            if unfunded {
                return Err(Problem::rule(
                    StatusCode::CONFLICT,
                    "exercise_not_funded",
                    debit_problem_message("unfunded", account_year, None),
                ));
            }
            return Err(Problem::rule(
                StatusCode::UNPROCESSABLE_ENTITY,
                if check.code == Some("negative_limit") { "negative_limit" } else { "insufficient_balance" },
                if check.code == Some("negative_limit") {
                    format!(
                        "Le découvert autorisé serait dépassé sur {account_year} (solde projeté : {}).",
                        check.projected.to_string().replace('.', ",")
                    )
                } else {
                    format!(
                        "Solde insuffisant sur {account_year} : il resterait {} jour(s).",
                        check.projected.to_string().replace('.', ",")
                    )
                },
            ));
        }
    }
    Ok(parts)
}

pub(super) async fn debit_parts(
    tx: &mut PgConnection,
    ledger: &mut accounts::Ledger,
    input: &Input<'_>,
    duration: &duration::Duration,
    cfg: period::Period,
) -> Result<Vec<DebitPart>> {
    let per_year = split_by_year(duration, cfg);
    let mut parts: Vec<DebitPart> = Vec::new();
    for (year, (quantity, first_date)) in &per_year {
        for (account_id, q, closed) in
            ledger.route_debit(&mut *tx, input.user_id, input.leave_type_id, *year, *quantity).await?
        {
            let state = ledger.load_account_state(tx, &account_id).await?;
            let period_start = cfg.bounds(state.year).map_err(domain)?.0.to_string();
            let frozen = state.frozen;
            parts.push(DebitPart {
                account_id,
                period_start,
                frozen,
                quantity: q,
                effective_date: first_date.to_string(),
                closed,
            });
        }
    }
    Ok(parts)
}

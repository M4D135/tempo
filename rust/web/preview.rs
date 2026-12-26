//! Aperçu en lecture seule. La simulation ne crée ni compte ni réservation.
use super::*;
use crate::{ledger, period, recording::format_days_fr};
use axum::extract::Query;
use chrono::{NaiveDate, Utc};
use indexmap::IndexMap;
use sqlx::PgConnection;
use std::collections::BTreeMap;

struct Target {
    account: Option<String>,
    frozen: bool,
    quantity: f64,
}

async fn target(
    tx: &mut PgConnection,
    input: &calculation::Input<'_>,
    year: i32,
    cfg: period::Period,
) -> Result<(i32, Target)> {
    for candidate in year..=year + 5 {
        let start = cfg.bounds(candidate).map_err(|e| Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message))?.0;
        let (account,frozen,closed)=sqlx::query_as::<_,(Option<String>,bool,bool)>(r#"SELECT a.id,coalesce(a.frozen,false),
            coalesce(a.locked,false) OR EXISTS(SELECT FROM "CloseoutRun" WHERE "organizationId"=$1 AND year=$5 AND status='COMPLETED')
            FROM "User" u JOIN "LeaveType" l ON l.id=$3 AND l."organizationId"=$1
            LEFT JOIN "LeaveBalanceAccount" a ON a."userId"=u.id AND a."leaveTypeId"=l.id AND a."periodStart"=$4
            WHERE u.id=$2 AND u."organizationId"=$1"#)
            .bind(input.org).bind(input.user_id).bind(input.leave_type_id).bind(start.to_string()).bind(candidate).fetch_one(&mut *tx).await?;
        if !closed {
            return Ok((candidate, Target { account, frozen, quantity: 0. }));
        }
    }
    Ok((year, Target { account: None, frozen: false, quantity: 0. }))
}

pub(super) struct Projection<'a> {
    pub(super) cfg: period::Period,
    pub(super) today: NaiveDate,
    pub(super) policy: Option<&'a calculation::Policy>,
    pub(super) years: &'a BTreeMap<i32, (f64, NaiveDate)>,
    pub(super) charged: f64,
}
impl Projection<'_> {
    pub(super) async fn balance(
        &self,
        tx: &mut PgConnection,
        input: &calculation::Input<'_>,
        notices: &mut Vec<String>,
        subject: Option<&str>,
    ) -> Result<Value> {
        let mut targets = IndexMap::new();
        if self.years.is_empty() {
            let (year, t) = target(tx, input, self.cfg.year(input.period.start_date), self.cfg).await?;
            targets.insert(year, t);
            let from = self.cfg.year(input.period.start_date);
            if from != year {
                notices.push(format!("L’exercice {from} est clos : ce congé sera décompté sur l’exercice {year}."));
            }
        }
        for (&year, &(quantity, _)) in self.years {
            let (to, t) = target(tx, input, year, self.cfg).await?;
            if to != year {
                notices.push(format!("L’exercice {year} est clos : ce congé sera décompté sur l’exercice {to}."));
            }
            targets.entry(to).or_insert(t).quantity += quantity;
        }
        let mut available = 0.;
        let mut reserved = 0.;
        let mut message = None;
        for (year, t) in targets {
            let summary = if let Some(id) = t.account {
                accounts::read_summary(tx, input.org, &id).await?
            } else {
                ledger::Summary::default()
            };
            available += summary.available;
            reserved += summary.reserved;
            let check = ledger::check(
                summary.available,
                t.quantity,
                ledger::Policy {
                    balance_required: self.policy.is_none_or(|p| p.balance_required),
                    allow_negative: self.policy.is_some_and(|p| p.allow_negative),
                    negative_limit: self.policy.map_or(0., |p| p.negative_limit),
                },
            );
            let kind = if t.frozen && t.quantity > 0. {
                Some("frozen")
            } else if !check.ok && summary.entitled == 0. && year > self.cfg.year(self.today) {
                Some("unfunded")
            } else {
                check.code
            };
            if let Some(kind) = kind {
                message.get_or_insert_with(|| calculation::debit_problem_message(kind, year, subject));
            }
        }
        Ok(
            json!({"available":available,"reserved":reserved,"projected":available-self.charged,"sufficient":message.is_none(),"message":message}),
        )
    }
}

pub(super) async fn api(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    q: std::result::Result<Query<drafts::Draft>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>> {
    let u = User::require(u)?;
    let invalid = || {
        Problem(
            StatusCode::BAD_REQUEST,
            "Requête invalide",
            "Paramètres attendus : leaveTypeId, startDate, endDate.".into(),
            Some("validation"),
        )
    };
    let Query(d) = q.map_err(|_| invalid())?;
    let period = d.period().map_err(|_| invalid())?;
    simulate(&app.config, &u, &d, period, None).await.map(Json)
}

pub(super) async fn simulate(
    config: &Config,
    u: &User,
    d: &drafts::Draft,
    period: crate::duration::Period,
    exclude: Option<&str>,
) -> Result<Value> {
    let mut tx = config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;
    let perms = acl::effective(&mut tx, u).await?;
    if !perms.contains("request.create.self") {
        return Err(Problem::rule(StatusCode::FORBIDDEN, "forbidden", "Vous ne pouvez pas créer de demande."));
    }
    if store::personal_features(&mut tx, u, false).await?.enabled.get("leave_requests") != Some(&true) {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "La préparation de nouvelles demandes est désactivée pour votre périmètre.",
        ));
    }
    let input = calculation::Input { org: &u.org, user_id: &u.id, leave_type_id: &d.leave_type_id, period, exclude };
    let needs = sqlx::query_scalar::<_, bool>(
        r#"SELECT "requiresBalance" FROM "LeaveType" WHERE "organizationId"=$1 AND id=$2 AND active"#,
    )
    .bind(&u.org)
    .bind(&d.leave_type_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| Problem::rule(StatusCode::NOT_FOUND, "not_found", "Type d’absence introuvable."))?;
    let policy = calculation::policy(&mut tx, &u.org, &d.leave_type_id, period.start_date).await?;
    let duration = calculation::compute(&mut tx, &input).await?;
    let coverage = capacity::simulate(&mut tx, &u.org, &u.id, period, exclude).await?;
    let (cfg, _) = calculation::org_period(&mut tx, &u.org).await?;
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    let years = calculation::split_by_year(&duration, cfg);
    let per_year =
        years.iter().map(|(year, (quantity, _))| json!({"year":year,"quantity":quantity})).collect::<Vec<_>>();
    let mut notices = Vec::new();
    let balance = if needs {
        Projection { cfg, today, policy: policy.as_ref(), years: &years, charged: duration.charged_days }
            .balance(&mut tx, &input, &mut notices, None)
            .await?
    } else {
        Value::Null
    };
    if let Some(p) = policy {
        if p.minimum_notice_days > 0 && (period.start_date - today).num_days() < i64::from(p.minimum_notice_days) {
            notices.push(format!(
                "Ce type demande {} jours de prévenance — cette demande est tardive.",
                p.minimum_notice_days
            ));
        }
        if p.maximum_consecutive_days.is_some() || p.extra_approval_threshold_days.is_some() {
            let block = calculation::contiguous_charged_days(&mut tx, &input, &duration).await?;
            if let Some(limit) = p.maximum_consecutive_days.filter(|&n| n > 0. && block > n) {
                let max = format_days_fr(limit);
                notices.push(if block > duration.charged_days {
                    format!(
                        "Avec les absences accolées, le bloc atteint {} : au-delà du maximum de {max} consécutifs.",
                        format_days_fr(block)
                    )
                } else {
                    format!("Durée au-delà du maximum de {max} consécutifs.")
                });
            }
            if let Some(threshold) = p.extra_approval_threshold_days.filter(|&n| n > 0. && block > n) {
                let prefix = format!(
                    "Au-delà de {} consécutifs, cette politique prévoit une pré-validation supplémentaire",
                    format_days_fr(threshold)
                );
                notices.push(match approval::direct_reason(&mut tx, &u.org, &u.id).await? {
                    Some("trust") => format!(
                        "{prefix} : votre compte bénéficie du mode confiance, votre congé reste enregistré directement."
                    ),
                    Some("responsibility") if perms.contains("request.approve.any") => {
                        format!("{prefix} : en tant que responsable, votre congé reste enregistré directement.")
                    }
                    Some(_) => format!(
                        "{prefix} : votre congé ne sera pas enregistré directement, il suivra le circuit de validation."
                    ),
                    None => "Une pré-validation supplémentaire sera nécessaire au-delà de ce seuil.".into(),
                });
            }
        }
    }
    tx.commit().await?;
    Ok(
        json!({"duration":{"calendarDays":duration.calendar_days,"chargedDays":duration.charged_days,"holidaysSkipped":duration.holidays_skipped},
       "perYear":per_year,"balance":balance,"coverage":{"blocked":coverage.blocked,"alerts":coverage.alerts,"worst":coverage.worst},"policyNotices":notices}),
    )
}

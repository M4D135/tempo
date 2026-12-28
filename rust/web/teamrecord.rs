use super::*;
use crate::coverage::AlertLevel;
use crate::duration::{self, Part};
use crate::recording;
use crate::state::{Action, Status};
use chrono::{NaiveDate, Utc};
use sqlx::{PgConnection, Row};
use std::collections::HashSet;

use axum::{Form, extract::Path, response::Redirect};
use maud::{Markup, html};
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Input {
    target_user_id: String,
    leave_type_id: String,
    start_date: String,
    end_date: String,
    #[serde(default)]
    day_part: Part,
    #[serde(default)]
    start_boundary: Part,
    #[serde(default)]
    end_boundary: Part,
    intent: String,
    preview_key: Option<String>,
}
impl Input {
    fn period(&self) -> Result<duration::Period> {
        let start_date = parse_date(&self.start_date)?;
        let end_date = parse_date(&self.end_date)?;
        let (start_part, end_part) = if start_date == end_date {
            (self.day_part, self.day_part)
        } else {
            (self.start_boundary, self.end_boundary)
        };
        let p = duration::Period { start_date, end_date, start_part, end_part };
        p.validate().map_err(|e| Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, e.code, e.message))?;
        Ok(p)
    }
    fn key(&self, p: duration::Period) -> String {
        recording::recording_input_key(&recording::RecordingInput {
            target_user_id: self.target_user_id.clone(),
            leave_type_id: self.leave_type_id.clone(),
            start_date: self.start_date.clone(),
            end_date: self.end_date.clone(),
            start_part: p.start_part.as_str().into(),
            end_part: p.end_part.as_str().into(),
        })
    }
}
struct Subject {
    target_id: String,
    target_name: String,
    timezone: chrono_tz::Tz,
    rights: recording::RecordingRights,
    permissions: HashSet<String>,
}

struct LeaveTypeInfo {
    id: String,
    code: String,
    label: String,
    requires_balance: bool,
}

fn person_name(first: &str, last: &str, display: Option<&str>) -> String {
    display.map(str::to_owned).filter(|s| !s.trim().is_empty()).unwrap_or_else(|| format!("{first} {last}"))
}

fn parse_date(s: &str) -> Result<NaiveDate> {
    if s.len() != 10 {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_date",
            "Vérifiez les dates de l’absence.",
        ));
    }
    NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| {
        Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_date", "Vérifiez les dates de l’absence.")
    })
}

async fn permissions(tx: &mut PgConnection, u: &User) -> Result<HashSet<String>> {
    acl::active_permissions(tx, &u.org, &u.id, true)
        .await?
        .ok_or_else(|| Problem::denied("Votre compte ne permet plus cette action."))
        .map(|set| set.into_iter().map(str::to_owned).collect())
}

fn can_read_others_balance(permissions: &HashSet<String>) -> bool {
    ["balance.view.team", "balance.adjust", "balance.allocate"].iter().any(|p| permissions.contains(*p))
}

async fn in_recording_scope(
    tx: &mut PgConnection,
    org: &str,
    actor_id: &str,
    target_id: &str,
    start: &str,
    end: &str,
) -> Result<bool> {
    let exists: bool = sqlx::query_scalar(
        r#"SELECT EXISTS(
            SELECT 1 FROM "User" t
            WHERE t.id=$1 AND t."organizationId"=$2 AND t.status='ACTIVE' AND t."deletedAt" IS NULL
            AND (
                t."managerId"=$3
                OR EXISTS (SELECT 1 FROM "Team" tm WHERE tm.id=t."primaryTeamId" AND tm."organizationId"=$2 AND tm.active AND tm."managerId"=$3)
                OR EXISTS (SELECT 1 FROM "TeamMembership" m JOIN "Team" tm ON tm.id=m."teamId" AND tm."organizationId"=$2 AND tm.active AND tm."managerId"=$3
                           WHERE m."userId"=t.id AND (m."startDate" IS NULL OR m."startDate"::date <= $4::text::date) AND (m."endDate" IS NULL OR m."endDate"::date >= $5::text::date))
            )
        )"#,
    )
    .bind(target_id)
    .bind(org)
    .bind(actor_id)
    .bind(start)
    .bind(end)
    .fetch_one(&mut *tx)
    .await?;
    Ok(exists)
}

async fn recording_subject(tx: &mut PgConnection, u: &User, input: &Input) -> Result<Subject> {
    let period = input.period()?;
    let permissions = permissions(tx, u).await?;
    let rights = recording::recording_rights(Some(&permissions));
    if !rights.can_record {
        return Err(Problem::denied("Vous ne pouvez pas enregistrer une absence pour un collègue."));
    }
    if input.target_user_id == u.id {
        return Err(Problem::denied("Utilisez votre propre parcours pour enregistrer votre absence."));
    }
    let row = sqlx::query(
        r#"SELECT "firstName","lastName","displayName",timezone FROM "User"
           WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL"#,
    )
    .bind(&input.target_user_id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        return Err(Problem::denied("Cette personne ne fait pas partie de votre périmètre sur la période choisie."));
    };
    if !rights.whole_organization
        && !in_recording_scope(
            tx,
            &u.org,
            &u.id,
            &input.target_user_id,
            &period.start_date.to_string(),
            &period.end_date.to_string(),
        )
        .await?
    {
        return Err(Problem::denied("Cette personne ne fait pas partie de votre périmètre sur la période choisie."));
    }
    let timezone: chrono_tz::Tz = row.try_get::<String, _>("timezone")?.parse().map_err(|_| Problem::internal())?;
    let target_name = person_name(
        row.try_get("firstName")?,
        row.try_get("lastName")?,
        row.try_get::<Option<String>, _>("displayName")?.as_deref(),
    );
    let features = store::user_features(tx, &u.org, &input.target_user_id, true, false).await?;
    if features.enabled.get("leave_requests") != Some(&true) {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "Les demandes de congés sont désactivées pour cette personne.",
        ));
    }
    Ok(Subject { target_id: input.target_user_id.clone(), target_name, timezone, rights, permissions })
}

async fn recordable_leave_type(
    tx: &mut PgConnection,
    u: &User,
    leave_type_id: &str,
    rights: &recording::RecordingRights,
) -> Result<LeaveTypeInfo> {
    let row = sqlx::query(
        r#"SELECT id,code,label,"requiresBalance" FROM "LeaveType" WHERE id=$1 AND "organizationId"=$2 AND active"#,
    )
    .bind(leave_type_id)
    .bind(&u.org)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_recorded_leave_type",
            "Choisissez un type d’absence actif de votre organisation.",
        ));
    };
    let info = LeaveTypeInfo {
        id: row.try_get("id")?,
        code: row.try_get("code")?,
        label: row.try_get("label")?,
        requires_balance: row.try_get("requiresBalance")?,
    };
    if !recording::can_record_leave_type(
        rights,
        &recording::LeaveTypeBalance { requires_balance: info.requires_balance },
    ) {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "approval_right_required",
            recording::APPROVAL_RIGHT_REQUIRED_MESSAGE,
        ));
    }
    Ok(info)
}

fn observed(lt: &LeaveTypeInfo) -> bool {
    recording::is_observed_leave_type(&recording::RecordableLeaveType {
        code: lt.code.clone(),
        requires_balance: lt.requires_balance,
    })
}

enum Ret {
    Preview(Markup),
    Recorded(actions::Outcome),
}
async fn process(tx: &mut PgConnection, u: &User, input: &Input) -> Result<Ret> {
    let subject = recording_subject(tx, u, input).await?;
    let lt = recordable_leave_type(tx, u, &input.leave_type_id, &subject.rights).await?;
    let period = input.period()?;
    let key = input.key(period);
    let save = match input.intent.as_str() {
        "preview" => false,
        "record" if input.preview_key.as_ref() == Some(&key) => true,
        _ => {
            return Err(Problem::rule(StatusCode::CONFLICT, "stale_preview", "Vérifiez la saisie avant de confirmer."));
        }
    };
    let params =
        calculation::Input { org: &u.org, user_id: &subject.target_id, leave_type_id: &lt.id, period, exclude: None };
    calculation::assert_no_overlap(tx, &params).await?;
    let duration = calculation::compute(tx, &params).await?;
    let coverage = capacity::simulate(tx, &u.org, &subject.target_id, period, None).await?;
    let observed = observed(&lt);
    let policy = match calculation::policy(tx, &u.org, &lt.id, period.start_date).await {
        Err(Problem(_, _, _, Some("policy_out_of_validity"))) if observed => None,
        other => other?,
    };
    let policy_ref = policy.as_ref();
    let block_days = if !observed
        && policy_ref.is_some_and(|p| p.maximum_consecutive_days.is_some() || p.extra_approval_threshold_days.is_some())
    {
        calculation::contiguous_charged_days(tx, &params, &duration).await?
    } else {
        duration.charged_days
    };
    let today = Utc::now().with_timezone(&subject.timezone).date_naive();
    let mut assessment = recording::assess_recording_policy(&recording::RecordingPolicyFacts {
        observed,
        today,
        start_date: period.start_date,
        charged_days: duration.charged_days,
        block_days,
        minimum_notice_days: policy_ref.map(|p| i64::from(p.minimum_notice_days)),
        maximum_consecutive_days: policy_ref.and_then(|p| p.maximum_consecutive_days),
        extra_approval_threshold_days: policy_ref.and_then(|p| p.extra_approval_threshold_days),
        coverage_block_messages: coverage
            .alerts
            .iter()
            .filter(|a| coverage.blocked && a.level == AlertLevel::Block)
            .map(|a| a.message.clone())
            .collect(),
        can_approve_any: subject.permissions.contains("request.approve.any"),
        subject_name: subject.target_name.clone(),
    });
    let empty = "Cette période ne contient aucune demi-journée travaillée à enregistrer.";
    if !save {
        let mut blockers = assessment.blockers.into_iter().map(|item| item.message).collect::<Vec<_>>();
        if duration.charged_days <= 0. {
            blockers.insert(0, empty.to_owned());
        }
        let mut balance = None;
        if lt.requires_balance {
            let (cfg, _) = calculation::org_period(tx, &u.org).await?;
            let years = calculation::split_by_year(&duration, cfg);
            let projected =
                preview::Projection { cfg, today, policy: policy_ref, years: &years, charged: duration.charged_days }
                    .balance(tx, &params, &mut assessment.warnings, Some(&subject.target_name))
                    .await?;
            if let Some(msg) = projected["message"].as_str() {
                blockers.push(msg.to_owned());
            }
            if can_read_others_balance(&subject.permissions) {
                balance = Some(projected);
            }
        }
        let range = actions::range(&input.start_date, &input.end_date)?;
        return Ok(Ret::Preview(html! {
            section{
                h2{"Vérification de la saisie"}
                p{(subject.target_name)" · "(lt.label)" · "(range)}
                p{(recording::format_days_fr(duration.charged_days))(if lt.requires_balance{" à décompter"}else{" sans incidence sur le solde"})}
                @if let Some(v)=balance{p{"Solde disponible "(v["available"].to_string())" j · Après saisie "(v["projected"].to_string())" j"}}
                @for w in assessment.warnings{p{(w)}}
                @for a in coverage.alerts{@if observed||a.level!=AlertLevel::Block{p{(a.message)}}}
                @for b in &blockers{p role="alert"{(b)}}
                @if blockers.is_empty(){
                    form method="post" action="/equipe/absences"{
                        input type="hidden" name="targetUserId" value=(subject.target_id);
                        input type="hidden" name="leaveTypeId" value=(lt.id);
                        input type="hidden" name="startDate" value=(input.start_date);
                        input type="hidden" name="endDate" value=(input.end_date);
                        input type="hidden" name="dayPart" value=(input.day_part.as_str());
                        input type="hidden" name="startBoundary" value=(input.start_boundary.as_str());
                        input type="hidden" name="endBoundary" value=(input.end_boundary.as_str());
                        input type="hidden" name="previewKey" value=(key);
                        button name="intent" value="record"{"Enregistrer sans pré-validation"}
                    }
                }
            }
        }));
    }
    if duration.charged_days <= 0. {
        return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "empty_duration", empty));
    }
    if let Some(b) = assessment.blockers.first() {
        use recording::RecordingBlockerCode::*;
        let (status, code) = match b.code {
            CoverageBlocked => (StatusCode::CONFLICT, "coverage_blocked"),
            ExtraApprovalRequired => (StatusCode::FORBIDDEN, "extra_approval_required"),
            TooLong => (StatusCode::UNPROCESSABLE_ENTITY, "too_long"),
        };
        return Err(Problem::rule(status, code, b.message.clone()));
    }
    let mut ledger = accounts::Ledger::new(u.org.clone());
    let parts = if lt.requires_balance {
        calculation::plan_submission_debits(tx, &mut ledger, &params, &duration, policy_ref, Some(&subject.target_name))
            .await?
    } else {
        vec![]
    };
    let id = Uuid::new_v4().simple().to_string();
    let status = actions::transition(Status::Draft, Action::Submit)?;
    let status = actions::transition(status, Action::Approve)?;
    let now = Utc::now().naive_utc();
    sqlx::query(
        r#"INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","policyId","startDate","endDate","startPart","endPart","chargedQuantity",status,"submittedAt","decidedAt",version,"createdAt","updatedAt")
           SELECT $1,$2,$3,$4,$5,$6,$7,$8::text::"DayPart",$9::text::"DayPart",$10::float8::numeric,$11::text::"LeaveRequestStatus",$12,$12,1,$12,$12
           FROM "User" t JOIN "LeaveType" l ON l.id=$4 AND l."organizationId"=$2 WHERE t.id=$3 AND t."organizationId"=$2"#,
    )
    .bind(&id).bind(&u.org).bind(&subject.target_id).bind(&lt.id).bind(policy.as_ref().map(|p| p.id.as_str())).bind(&input.start_date).bind(&input.end_date)
    .bind(period.start_part.as_str()).bind(period.end_part.as_str()).bind(duration.charged_days).bind("APPROVED").bind(PgCivil(now))
    .execute(&mut *tx).await?;
    for part in &parts {
        ledger
            .post_transaction(
                tx,
                accounts::Post {
                    account_id: &part.account_id,
                    request_id: Some(&id),
                    adjustment_request_id: None,
                    source_key: None,
                    kind: crate::ledger::Kind::Consumption,
                    quantity: -part.quantity,
                    effective_date: &part.effective_date,
                    reason: None,
                    created_by_id: Some(&u.id),
                },
                accounts::PostOptions::default(),
            )
            .await?;
    }
    let mut trace = json!({"leaveTypeCode":lt.code,"chargedDays":duration.charged_days,
        "coverageAlerts":coverage.alerts.iter().map(|a|json!({"level":a.level,"code":a.code})).collect::<Vec<_>>(),
        "noticeWaived":assessment.notice_waived,"extraApprovalBypassed":assessment.extra_approval==recording::ExtraApprovalOutcome::Bypassed,"debitsBalance":lt.requires_balance});
    drafts::event(tx, u, &id, "recorded_by_manager", &trace).await?;
    let range = actions::range(&input.start_date, &input.end_date)?;
    let body = if lt.requires_balance {
        format!(
            "{} a enregistré pour vous {} {} : {} décompté{} de votre solde, sans pré-validation. Votre solde est à jour dans « Mes congés ».",
            person_name(&u.first, &u.last, u.display.as_deref()),
            lt.label,
            range,
            recording::format_days_fr(duration.charged_days),
            if duration.charged_days >= 2.0 { "s" } else { "" }
        )
    } else {
        format!(
            "{} a enregistré pour vous {} {} ({}), sans incidence sur vos soldes. La décision définitive et les justificatifs restent gérés dans l’outil officiel RH.",
            person_name(&u.first, &u.last, u.display.as_deref()),
            lt.label,
            range,
            recording::format_days_fr(duration.charged_days)
        )
    };
    notify::notify(
        tx,
        &u.org,
        notify::Notice {
            user_id: &subject.target_id,
            kind: "team_absence_recorded",
            title: &format!("Absence enregistrée : {}", lt.label),
            body: Some(&body),
            url: Some(&format!("/demandes/{id}")),
            key: Some(&format!("team-absence-recorded:{id}")),
            ..Default::default()
        },
    )
    .await?;
    trace["targetUserId"] = json!(subject.target_id);
    trace["startDate"] = json!(period.start_date);
    trace["endDate"] = json!(period.end_date);
    trace["startPart"] = json!(period.start_part);
    trace["endPart"] = json!(period.end_part);
    notify::audit(tx, &u.org, Some(&u.id), "leave_request.record_team", "leave_request", &id, trace).await?;
    ledger.settle_closed_accounts(tx).await?;
    Ok(Ret::Recorded(actions::Outcome { id, status, version: 1 }))
}

async fn assert_can_cancel(
    tx: &mut PgConnection,
    u: &User,
    target_id: &str,
    start: &str,
    end: &str,
    requires_balance: bool,
) -> Result<()> {
    if target_id == u.id {
        return Err(Problem::denied("Pour votre propre congé, utilisez « Demander l’annulation » depuis sa fiche."));
    }
    let permissions = permissions(tx, u).await?;
    let rights = recording::recording_rights(Some(&permissions));
    if !rights.can_record {
        return Err(Problem::denied("Vous ne pouvez pas annuler l’absence d’un collègue."));
    }
    if !recording::can_record_leave_type(&rights, &recording::LeaveTypeBalance { requires_balance }) {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "approval_right_required",
            "Annuler un congé qui débite un solde exige le droit de pré-valider les demandes de cette personne. Adressez-vous à son responsable ou à l’administration.",
        ));
    }
    if !sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL)"#).bind(target_id).bind(&u.org).fetch_one(&mut *tx).await?
      || !rights.whole_organization && !in_recording_scope(tx, &u.org, &u.id, target_id, start, end).await? {
        return Err(Problem::denied("Cette personne ne fait pas partie de votre périmètre sur la période de cette absence."));
    }
    Ok(())
}

pub(super) async fn cancel(
    tx: &mut PgConnection,
    u: &User,
    id: &str,
    reason: Option<&str>,
    version: i32,
) -> Result<actions::Outcome> {
    let normalized = recording::normalize_cancellation_reason(reason);
    let reason = match normalized {
        recording::CancellationReasonResult::Ok { reason } => reason,
        recording::CancellationReasonResult::Err { message } => {
            return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "comment_required", message));
        }
    };
    let row = sqlx::query(
        r#"SELECT r.id,r."userId",r."startDate",r."endDate",r.status::text,r.version,r."chargedQuantity"::float8,r."leaveTypeId",l.code,l.label,l."requiresBalance"
           FROM "LeaveRequest" r JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$2 WHERE r.id=$1 AND r."organizationId"=$2 FOR UPDATE OF r"#,
    )
    .bind(id).bind(&u.org).fetch_optional(&mut *tx).await?;
    let Some(row) = row else {
        return Err(Problem::rule(StatusCode::NOT_FOUND, "not_found", "Demande introuvable."));
    };
    let target_id: String = row.try_get("userId")?;
    let requires_balance: bool = row.try_get("requiresBalance")?;
    assert_can_cancel(
        tx,
        u,
        &target_id,
        &row.try_get::<String, _>("startDate")?,
        &row.try_get::<String, _>("endDate")?,
        requires_balance,
    )
    .await?;
    let status_text: String = row.try_get("status")?;
    let current: Status = serde_json::from_value(Value::String(status_text)).map_err(|_| Problem::internal())?;
    if current != Status::Approved {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "not_cancellable",
            if current == Status::Cancelled {
                "Cette absence est déjà annulée."
            } else {
                "Seule une absence pré-validée peut être annulée ici. Une demande en cours se traite depuis les pré-validations."
            },
        ));
    }
    let current_version: i32 = row.try_get("version")?;
    if current_version != version {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "stale_version",
            "La demande a changé depuis votre lecture — rechargez la page avant d’annuler.",
        ));
    }
    let next = actions::transition(current, Action::RequestCancellation)?;
    let next = actions::transition(next, Action::ApproveCancellation)?;
    sqlx::query(r#"UPDATE "ApprovalStep" SET status='OBSOLETE'::text::"ApprovalStepStatus" WHERE "leaveRequestId"=$1 AND status='PENDING'::text::"ApprovalStepStatus""#).bind(id).execute(&mut *tx).await?;
    let updated = sqlx::query(r#"UPDATE "LeaveRequest" SET status=$3::text::"LeaveRequestStatus",version=version+1,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND version=$4 RETURNING version"#)
        .bind(id).bind(&u.org).bind("CANCELLED").bind(current_version).fetch_one(&mut *tx).await?;
    let new_version: i32 = updated.try_get("version")?;
    let mut ledger = accounts::Ledger::new(u.org.clone());
    ledger
        .reverse_outstanding(
            tx,
            id,
            "CONSUMPTION",
            "RESTITUTION",
            Some(&u.id),
            Some("Absence annulée par un responsable"),
        )
        .await?;
    ledger.reverse_outstanding(tx, id, "RESERVATION", "RESERVATION_RELEASE", Some(&u.id), None).await?;
    drafts::changes::invalidate(tx, u, id).await?;
    drafts::event(tx, u, id, "cancelled", &json!({ "byManager": true, "comment": reason })).await?;
    let range = actions::range(&row.try_get::<String, _>("startDate")?, &row.try_get::<String, _>("endDate")?)?;
    let label: String = row.try_get("label")?;
    let body = format!(
        "{} a annulé votre absence {}.{} Motif : {reason}",
        person_name(&u.first, &u.last, u.display.as_deref()),
        range,
        if requires_balance { " Les jours décomptés sont recrédités sur votre solde." } else { "" }
    );
    notify::notify(
        tx,
        &u.org,
        notify::Notice {
            user_id: &target_id,
            kind: "team_absence_cancelled",
            title: &format!("Absence annulée : {label}"),
            body: Some(&body),
            url: Some(&format!("/demandes/{id}")),
            key: Some(&format!("team-absence-cancelled:{id}:v{current_version}")),
            ..Default::default()
        },
    )
    .await?;
    notify::audit(tx, &u.org, Some(&u.id), "leave_request.cancel_by_manager", "leave_request", id, json!({ "targetUserId": target_id, "leaveTypeCode": row.try_get::<String,_>("code")?, "startDate": row.try_get::<String,_>("startDate")?, "endDate": row.try_get::<String,_>("endDate")?, "chargedDays": row.try_get::<f64,_>("chargedQuantity")?, "comment": reason })).await?;
    ledger.settle_closed_accounts(tx).await?;
    Ok(actions::Outcome { id: id.to_string(), status: next, version: new_version })
}

pub(super) async fn recordable_people(
    conn: &mut PgConnection,
    u: &User,
    whole_organization: bool,
) -> Result<Vec<(String, String)>> {
    let rows = sqlx::query_as::<_, (String, String, Option<String>, Vec<String>)>(
        r#"
        WITH managed AS (
            SELECT id FROM "Team" WHERE "organizationId"=$1 AND active AND "managerId"=$2
        )
        SELECT p.id, coalesce(p."displayName",p."firstName"||' '||p."lastName"), p."primaryTeamId",
            ARRAY(SELECT t.name FROM "Team" t
                  WHERE t."organizationId"=$1 AND (t.id=p."primaryTeamId" OR t.id IN (
                      SELECT m."teamId" FROM "TeamMembership" m JOIN managed a ON a.id=m."teamId"
                      WHERE m."userId"=p.id))
                  ORDER BY (t.id=p."primaryTeamId") DESC NULLS LAST,t.name,t.id)
        FROM "User" p WHERE p."organizationId"=$1 AND p.id<>$2 AND p.status='ACTIVE' AND p."deletedAt" IS NULL AND (
           $3 OR p."managerId"=$2 OR p."primaryTeamId" IN (SELECT id FROM managed)
           OR EXISTS(SELECT FROM "TeamMembership" m JOIN managed a ON a.id=m."teamId" WHERE m."userId"=p.id))
        ORDER BY p."firstName",p."lastName",p.id"#,
    )
    .bind(&u.org)
    .bind(&u.id)
    .bind(whole_organization)
    .fetch_all(&mut *conn)
    .await?;
    let ids = rows.iter().filter_map(|row| row.2.clone()).collect::<HashSet<_>>();
    let by_team = store::features_by_team(conn, &u.org, &ids.into_iter().collect::<Vec<_>>()).await?;
    let org = store::organization_features(conn, &u.org).await?;
    let mut people = Vec::new();
    for (id, mut name, primary, teams) in rows {
        let state = match primary {
            Some(team) => by_team.get(&team),
            None => Some(&org),
        };
        if state.and_then(|s| s.enabled.get("leave_requests")) != Some(&true) {
            continue;
        }
        if !teams.is_empty() {
            name.push_str(" — ");
            name.push_str(&teams.join(", "));
        }
        people.push((id, name));
    }
    Ok(people)
}

pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    axum::extract::Query(q): axum::extract::Query<std::collections::BTreeMap<String, String>>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let today = chrono::Utc::now().with_timezone(&u.zone).date_naive().to_string();
    let date =
        q.get("debut").or_else(|| q.get("date")).filter(|d| crate::people::is_valid_iso_date(d)).unwrap_or(&today);
    let end = q.get("fin").filter(|d| crate::people::is_valid_iso_date(d) && *d >= date).unwrap_or(date);
    let mut conn = app.config.pool.acquire().await?;
    let perms = permissions(&mut conn, &u).await?;
    let rights = recording::recording_rights(Some(&perms));
    if !rights.can_record {
        return Err(Problem::denied("Vous ne pouvez pas enregistrer les absences de l’équipe."));
    }
    let people = recordable_people(&mut conn, &u, rights.whole_organization).await?;
    let mut types = sqlx::query_as::<_, (String, String, bool)>(
        r#"SELECT id,label,"requiresBalance" FROM "LeaveType" WHERE "organizationId"=$1
        AND active ORDER BY "sortOrder",label,id"#,
    )
    .bind(&u.org)
    .fetch_all(&mut *conn)
    .await?;
    let selected = q.get("personne").filter(|id| people.iter().any(|(person, _)| person == *id));
    let total_types = types.len();
    types.retain(|(_, _, debit)| {
        recording::can_record_leave_type(&rights, &recording::LeaveTypeBalance { requires_balance: *debit })
    });
    let hidden_debit = types.len() < total_types;
    let recent=sqlx::query(r#"SELECT r.id,coalesce(p."displayName",p."firstName"||' '||p."lastName") AS name,l.label,
         r.status::text,r."startDate",r."endDate",r."chargedQuantity"::float8
         FROM "LeaveRequestEvent" e JOIN "LeaveRequest" r ON r.id=e."requestId" AND r."organizationId"=$1
         JOIN "User" p ON p.id=r."userId" AND p."organizationId"=$1 JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
         WHERE e.type='recorded_by_manager' AND e."actorId"=$2 AND e."createdAt">=now() AT TIME ZONE 'UTC' - interval '90 days'
         ORDER BY e."createdAt" DESC,e.id DESC LIMIT 8"#).bind(&u.org).bind(&u.id).fetch_all(&mut *conn).await?;
    Ok(pages::layout(
        "Poser un congé pour un collaborateur",
        html! {
            a.back href="/calendrier"{(icons::icon("ArrowLeft"))"Calendrier"}
            h1{"Poser un congé ou une absence pour un collaborateur"}
            p{"Enregistrez directement, sans pré-validation, un congé ou une absence pour un membre de votre périmètre. Vérifiez la saisie, puis confirmez."}
            section.team-record{
                @if people.is_empty(){p{"Aucune personne dans votre périmètre."}}
                @else if types.is_empty(){p{"Aucun type d’absence disponible."}}
                @else{
                    form id="record-absence" method="post" action="/equipe/absences"{
                        label{"Personne" select name="targetUserId" required{
                            option value="" disabled selected[selected.is_none()]{"Choisir un membre"}
                            @for (id,name) in people{option value=(id) selected[selected==Some(&id)]{(name)}}
                        }}
                        label{"Type de congé ou d’absence" select name="leaveTypeId" required aria-describedby=[hidden_debit.then_some("record-type-hint")]{
                            option value="" disabled selected{"Choisir le type"}
                            @for (id,label,debit) in types{option value=(id){(label)@if debit{" — décompté du solde"}}}
                        }
                        @if hidden_debit{
                            small id="record-type-hint"{"Les congés qui débitent un solde (congés payés, RTT…) demandent le droit de pré-valider : ils ne vous sont pas proposés."}
                        }}
                        label{"Du" input type="date" name="startDate" required value=(date);}
                        label{"Au" input type="date" name="endDate" required value=(end);}
                        label.single-day{"Créneau" select name="dayPart"{
                            option value="FULL"{"Journée entière"} option value="MORNING"{"Matin"} option value="AFTERNOON"{"Après-midi"}
                        }}
                        div.multi-day{
                            label{"Premier jour" select name="startBoundary"{option value="FULL"{"Journée entière"}option value="AFTERNOON"{"Après-midi"}}}
                            label{"Dernier jour" select name="endBoundary"{option value="FULL"{"Journée entière"}option value="MORNING"{"Matin"}}}
                        }
                        div.info-panel{
                            (icons::icon("Info"))
                            div{strong{"Avant de vérifier"}
                            p{"Un congé qui débite un solde (congés payés, RTT…) est décompté directement, sans pré-validation ; une absence sans solde (maladie, formation…) met seulement le planning à jour."}}
                        }
                        button name="intent" value="preview"{"Vérifier avant d’enregistrer"}
                    }
                }
            }
            section.recent-records aria-labelledby="recent-recordings"{
                h2 id="recent-recordings"{"Vos dernières saisies"}
                @if recent.is_empty(){
                    p{"Aucune saisie ces 90 derniers jours. Les absences que vous enregistrez apparaîtront ici pour les retrouver ou les annuler."}
                }
                @for r in recent{
                    article id=(r.try_get::<&str,_>("id")?){
                        div{
                            a href={"/demandes/"(r.try_get::<&str,_>("id")?)}{(r.try_get::<&str,_>("name")?)" · "(r.try_get::<&str,_>("label")?)}
                            p{(actions::range(r.try_get("startDate")?,r.try_get("endDate")?)?)" · "(recording::format_days_fr(r.try_get("chargedQuantity")?))}
                        }
                        b{(pages::status(r.try_get("status")?))}
                    }
                }
                p.meta{"Ouvrez une saisie pour voir sa chronologie ou l’annuler en indiquant un motif."}
            }
        },
        true,
    ))
}

pub(super) async fn submit(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Input>,
) -> Result<Response> {
    let u = User::require(u)?;
    let result =
        store::serializable(&app.config.pool, &(u, f), |tx, (u, input)| Box::pin(process(tx, u, input))).await?;
    Ok(match result {
        Ret::Preview(content) => pages::layout(
            "Vérifier l’absence",
            html! {
                a href="/equipe/absences"{"Revenir à la saisie"}
                (content)
            },
            true,
        ),
        Ret::Recorded(out) => Redirect::to(&format!("/equipe/absences#{}", out.id)).into_response(),
    })
}

pub(super) async fn cancel_panel(c: &Config, u: &User, id: &str, version: i32) -> Result<Markup> {
    let mut conn = c.pool.acquire().await?;
    let Some((owner, start, end, debit)) = sqlx::query_as::<_, (String, String, String, bool)>(
        r#"SELECT r."userId",r."startDate",r."endDate",l."requiresBalance" FROM "LeaveRequest" r
        JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
        WHERE r."organizationId"=$1 AND r.id=$2 AND r.status='APPROVED' AND r.version=$3"#,
    )
    .bind(&u.org)
    .bind(id)
    .bind(version)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(html! {});
    };
    match assert_can_cancel(&mut conn, u, &owner, &start, &end, debit).await {
        Err(e) if e.0 == StatusCode::FORBIDDEN => return Ok(html! {}),
        other => other?,
    }
    Ok(html! {
        section{
            details{summary{"Annuler cette absence pour la personne"}
                form method="post" action={"/equipe/absences/"(id)"/annuler"}{
                    p{"Ce motif sera communiqué à la personne."}
                    input type="hidden" name="version" value=(version);
                    label{"Motif" textarea name="reason" maxlength="2000" rows="3" required{}}
                    button{"Confirmer l’annulation"}
                }
            }
        }
    })
}
#[derive(Deserialize)]
pub(super) struct Cancellation {
    reason: String,
    version: i32,
}

pub(super) async fn revoke(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    Form(f): Form<Cancellation>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, &id, f), |tx, (u, id, f)| {
        Box::pin(cancel(tx, u, id, Some(&f.reason), f.version))
    })
    .await?;
    Ok(Redirect::to(&format!("/demandes/{id}")))
}

use super::clocking::{self, lock_feature_configuration, lock_team_operations, url_encode};
use super::*;
use crate::attendance_review::*;
use chrono::Utc;
use sqlx::{PgConnection, Row};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(super) struct ResultCounts {
    pub sent: usize,
    pub skipped: usize,
    pub errors: usize,
}

fn bounded<T>(values: &[T], max: usize) -> Result<()> {
    if values.len() > max {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "attendance_reminder_limit",
            "Le périmètre de rappels dépasse la limite de traitement.",
        ));
    }
    Ok(())
}

async fn team_reminder_candidates(
    tx: &mut PgConnection,
    org: &str,
    team_id: &str,
    limit: i64,
) -> Result<Vec<(String, String)>> {
    let rows = sqlx::query(r#"SELECT person.id AS "userId", latest."workDate" FROM "User" AS person CROSS JOIN LATERAL (SELECT "teamId", "workDate" FROM "AttendancePunch" WHERE "organizationId"=$1 AND "userId"=person.id ORDER BY "occurredAt" DESC, id DESC LIMIT 1) AS latest WHERE person."organizationId"=$1 AND person.status='ACTIVE' AND person."deletedAt" IS NULL AND latest."teamId"=$2 AND EXISTS (SELECT 1 FROM "AttendancePunch" AS seen WHERE seen."organizationId"=$1 AND seen."teamId"=$2 AND seen."userId"=person.id) ORDER BY person.id LIMIT $3"#)
        .bind(org).bind(team_id).bind(limit).fetch_all(&mut *tx).await?;
    rows.into_iter().map(|r| Ok((r.try_get("userId")?, r.try_get("workDate")?))).collect()
}

async fn run_team(tx: &mut PgConnection, org: &str, team_id: &str, now: chrono::DateTime<Utc>) -> Result<ResultCounts> {
    lock_feature_configuration(&mut *tx, org).await?;
    let features = super::store::team_features(&mut *tx, org, team_id).await?;
    if features.enabled.get("attendance") != Some(&true) || features.enabled.get("attendance_web") != Some(&true) {
        return Ok(ResultCounts { sent: 0, skipped: 1, errors: 0 });
    }
    let candidates = team_reminder_candidates(&mut *tx, org, team_id, 501).await?;
    bounded(&candidates, 500)?;
    if candidates.is_empty() {
        return Ok(ResultCounts { sent: 0, skipped: 1, errors: 0 });
    }
    let ids: Vec<&str> = candidates.iter().map(|(id, _)| id.as_str()).collect();
    lock_team_operations(&mut *tx, org, team_id, &ids).await?;
    let Some(definition) =
        sqlx::query(r#"SELECT id,name,"managerId" FROM "Team" WHERE id=$1 AND "organizationId"=$2 AND active"#)
            .bind(team_id)
            .bind(org)
            .fetch_optional(&mut *tx)
            .await?
    else {
        return Ok(ResultCounts { skipped: 1, ..Default::default() });
    };
    let team_name: String = definition.try_get("name")?;
    let manager_id: Option<String> = definition.try_get("managerId")?;
    let editor_ids: Vec<String> = sqlx::query_scalar(
        r#"SELECT "userId" FROM "TeamRuleEditor" WHERE "teamId"=$1 AND role IN ('OWNER','DEPUTY') ORDER BY "userId""#,
    )
    .bind(team_id)
    .fetch_all(&mut *tx)
    .await?;
    let Some((rule, _)) = clocking::policy_for_instant(tx, org, team_id, now.timestamp_millis()).await? else {
        return Ok(ResultCounts { skipped: 1, ..Default::default() });
    };
    if !rule.reminder_enabled || !rule.attendance_enabled || !rule.web_clock_enabled {
        return Ok(ResultCounts { sent: 0, skipped: 1, errors: 0 });
    }
    let dates = candidates.iter().map(|(_, date)| date.as_str()).collect::<Vec<_>>();
    macro_rules! read {
        ($q:literal) => {{
            let rows = sqlx::query($q).bind(org).bind(team_id).bind(&ids).bind(&dates).fetch_all(&mut *tx).await?;
            bounded(&rows, 50_000)?;
            rows
        }};
    }
    let mut raw_map = HashMap::<_, Vec<_>>::new();
    for row in read!(
        r#"SELECT *,kind::text AS kind,source::text AS source FROM "AttendancePunch"
        WHERE "organizationId"=$1 AND "teamId"=$2 AND ("userId","workDate") IN (SELECT * FROM unnest($3::text[],$4::text[]))
        ORDER BY "occurredAt",id LIMIT 50001"#
    ) {
        let p = clocking::row_punch(&row)?;
        raw_map.entry((p.user_id.clone(), p.work_date.clone())).or_default().push(p);
    }
    let mut corrections_map = HashMap::<_, Vec<_>>::new();
    for row in read!(
        r#"SELECT *,status::text AS status FROM "AttendanceCorrection" WHERE "organizationId"=$1 AND "teamId"=$2
        AND ("userId","workDate") IN (SELECT * FROM unnest($3::text[],$4::text[])) AND status IN ('APPROVED','PENDING')
        ORDER BY "reviewedAt" DESC NULLS LAST,"createdAt" DESC,id DESC LIMIT 50001"#
    ) {
        let p = clocking::row_correction(&row)?;
        corrections_map.entry((p.user_id.clone(), p.work_date.clone())).or_default().push(p);
    }
    let mut ends = HashMap::<(String, String), i64>::new();
    for row in read!(
        r#"SELECT s."userId",s.date,s."endsAt" FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId"
        AND d."organizationId"=$1 AND d."teamId"=$2 AND d.status='PUBLISHED' WHERE s."organizationId"=$1 AND s."teamId"=$2
        AND s.active AND (s."userId",s.date) IN (SELECT * FROM unnest($3::text[],$4::text[])) LIMIT 50001"#
    ) {
        let end = row.try_get::<chrono::NaiveDateTime, _>("endsAt")?.and_utc().timestamp_millis();
        ends.entry((row.try_get("userId")?, row.try_get("date")?)).and_modify(|v| *v = (*v).max(end)).or_insert(end);
    }
    let mut manager_candidates: Vec<String> = Vec::new();
    if let Some(m) = &manager_id {
        manager_candidates.push(m.clone());
    }
    for e in &editor_ids {
        if !manager_candidates.contains(e) {
            manager_candidates.push(e.clone());
        }
    }
    let mut recipient_ids: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
    for m in &manager_candidates {
        if !recipient_ids.contains(m) {
            recipient_ids.push(m.clone());
        }
    }
    let recipient_rows = sqlx::query_scalar::<_, String>(r#"SELECT id FROM "User" WHERE "organizationId"=$1 AND id=ANY($2) AND status='ACTIVE' AND "deletedAt" IS NULL AND "notifyReminders" ORDER BY id"#)
        .bind(org).bind(&recipient_ids).fetch_all(&mut *tx).await?;
    let allowed: HashSet<String> = recipient_rows.into_iter().collect();
    let mut manager_ids: Vec<String> = Vec::new();
    for id in &manager_candidates {
        if !allowed.contains(id) {
            continue;
        }
        let perms = acl::active_permissions(&mut *tx, org, id, false).await?.unwrap_or_default();
        if perms.contains("team.manage") || perms.contains("coverage.rule.manage.assigned") {
            manager_ids.push(id.clone());
        }
    }
    let mut outcome = ResultCounts::default();
    for key in &candidates {
        let (user_id, work_date) = key;
        let raw = raw_map.remove(key).unwrap_or_default();
        let day_corrections = corrections_map.remove(key).unwrap_or_default();
        bounded(&raw, 512)?;
        bounded(&day_corrections, 100)?;
        let approved = day_corrections.iter().find(|c| c.status == "APPROVED");
        let points = match clocking::resolved_points(&raw, approved) {
            Ok(p) => p,
            Err(_) => {
                outcome.errors += 1;
                continue;
            }
        };
        let planned_end_at = ends.get(key).copied();
        let eligibility = crate::attendance_review::attendance_reminder_eligibility(&ReminderEligibilityInput {
            points,
            rule: AttendanceReminderRule {
                effective_from: clocking::parse_iso_date(&rule.effective_from).map_err(|_| Problem::internal())?,
                created_at: rule.created_at.and_utc().timestamp_millis(),
                work_day_start_minutes: Some(rule.work_day_start_minutes),
                time_zone: rule.time_zone.clone(),
                reminder_enabled: rule.reminder_enabled,
                reminder_delay_minutes: rule.reminder_delay_minutes,
                reminder_quiet_start_minutes: rule.reminder_quiet_start_minutes,
                reminder_quiet_end_minutes: rule.reminder_quiet_end_minutes,
                reminder_manager_escalation_minutes: rule.reminder_manager_escalation_minutes,
            },
            now: now.timestamp_millis(),
            planned_end_at,
            pending_correction: day_corrections.iter().any(|c| c.status == "PENDING"),
        })
        .map_err(|e| Problem::rule(StatusCode::BAD_REQUEST, e.code, e.message))?;
        let Some(eligible) = eligibility else {
            outcome.skipped += 1;
            continue;
        };
        let mut target_ids: Vec<String> = Vec::new();
        if allowed.contains(user_id) {
            target_ids.push(user_id.clone());
        }
        if eligible.manager {
            for id in &manager_ids {
                if id != user_id && !target_ids.contains(id) {
                    target_ids.push(id.clone());
                }
            }
        }
        for target in target_ids {
            let own = target == *user_id;
            let body = if eligible.fallback {
                format!(
                    "{team_name} · journée du {work_date}. La session est ouverte depuis plus de 10 heures et aucun service n’est publié. Vérifiez la chronologie avant de la corriger."
                )
            } else {
                format!(
                    "{team_name} · service du {work_date}. Le service prévu est terminé ; la session reste ouverte dans Tempo. Vérifiez la chronologie avant de la corriger."
                )
            };
            let url = if own {
                format!("/pointage?teamId={}&date={}", url_encode(team_id), work_date)
            } else {
                format!("/pointage?teamId={}&date={}&userId={}", url_encode(team_id), work_date, url_encode(user_id))
            };
            let res = notify::notify(
                &mut *tx,
                org,
                notify::Notice {
                    user_id: &target,
                    kind: if own { "attendance_open_reminder" } else { "attendance_open_escalation" },
                    title: if own {
                        "Une sortie reste à vérifier"
                    } else {
                        "Une session de l’équipe reste à vérifier"
                    },
                    body: Some(&body),
                    url: Some(&url),
                    key: Some(&format!("attendance:open:{team_id}:{user_id}:{}:{target}", eligible.session_start)),
                    email_request_id: None,
                },
            )
            .await?;
            match res {
                notify::NotifyResult::Created => outcome.sent += 1,
                _ => outcome.skipped += 1,
            }
        }
    }
    if outcome.sent > 0 {
        notify::audit(&mut *tx, org, None, "attendance.reminder.sent", "Team", team_id, json!({"sent": outcome.sent}))
            .await?;
    }
    Ok(outcome)
}

pub(super) async fn run(pool: &sqlx::PgPool, now: chrono::DateTime<Utc>) -> Result<ResultCounts> {
    let orgs = sqlx::query_scalar::<_, String>(
        r#"SELECT DISTINCT "organizationId" FROM "TeamAttendancePolicy" WHERE "reminderEnabled" ORDER BY 1"#,
    )
    .fetch_all(pool)
    .await?;
    let mut result = ResultCounts::default();
    for org in orgs {
        let teams=sqlx::query_scalar::<_,String>(r#"SELECT id FROM "Team" WHERE "organizationId"=$1 AND active AND EXISTS (SELECT 1 FROM "TeamAttendancePolicy" WHERE "organizationId"=$1 AND "teamId"="Team".id AND "reminderEnabled") ORDER BY id LIMIT 1001"#)
            .bind(&org).fetch_all(pool).await?;
        bounded(&teams, 1000)?;
        for team in teams {
            match store::serializable(pool, &(&org, &team, now), |tx, (org, team, now)| {
                Box::pin(run_team(tx, org, team, *now))
            })
            .await
            {
                Ok(r) => {
                    result.sent += r.sent;
                    result.skipped += r.skipped;
                    result.errors += r.errors;
                }
                Err(e) => {
                    eprintln!(
                        "Échec de rappel de pointage pour l’équipe {team} de {org} ({})",
                        e.3.unwrap_or("interne")
                    );
                    result.errors += 1;
                }
            }
        }
    }
    Ok(result)
}

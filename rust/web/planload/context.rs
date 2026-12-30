use super::*;
use crate::duration::{self, Period, ScheduleDay};
use chrono::Datelike;
use sqlx::Row;
use std::collections::{BTreeSet, HashMap, HashSet};

struct Work {
    days: Vec<ScheduleDay>,
    holidays: BTreeSet<NaiveDate>,
}
impl Work {
    fn worked(&self, date: &str, half: Half) -> bool {
        let Ok(d) = date.parse::<NaiveDate>() else { return false };
        !self.holidays.contains(&d)
            && self.days.iter().rev().find(|s| s.weekday == d.weekday().number_from_monday()).is_some_and(|s| {
                s.working
                    && match half {
                        Half::Morning => s.morning_working,
                        Half::Afternoon => s.afternoon_working,
                    }
            })
    }
}
async fn load(
    tx: &mut PgConnection,
    org: &str,
    m: &PlanningMapping,
    profiles: &mut HashMap<String, (Option<String>, bool)>,
) -> Result<(Vec<PlanningUser>, Vec<PlanningLeave>)> {
    let rows=sqlx::query(r#"SELECT id,email,"firstName","lastName","displayName","avatarColor","isSuperAdmin" FROM "User" WHERE "organizationId"=$1 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY id LIMIT 5001"#)
        .bind(org).fetch_all(&mut *tx).await?;
    if rows.len() > 5000 {
        return Err(invalid("L’organisation compte plus de 5 000 comptes actifs."));
    }
    let mut users = Vec::new();
    for row in rows {
        profiles.insert(row.try_get(0)?, (row.try_get(5)?, row.try_get(6)?));
        users.push(PlanningUser {
            id: row.try_get(0)?,
            email: row.try_get(1)?,
            first_name: row.try_get(2)?,
            last_name: row.try_get(3)?,
            display_name: row.try_get(4)?,
        });
    }
    let rows = sqlx::query(
        r#"SELECT l."userId",l."startDate",l."endDate",l."startPart"::text,l."endPart"::text
      FROM "LeaveRequest" l JOIN "User" u ON u.id=l."userId" AND u."organizationId"=$1
      WHERE l."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL
      AND l.status IN ('PENDING','APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING')
      AND l."endDate">=$2 AND l."startDate"<=$3 LIMIT 50001"#,
    )
    .bind(org)
    .bind(&m.from)
    .bind(&m.to)
    .fetch_all(&mut *tx)
    .await?;
    if rows.len() > 50000 {
        return Err(invalid("Plus de 50 000 absences sur la période. Réduisez-la avant d’importer."));
    }
    let mut leaves = Vec::new();
    for r in rows {
        let part = |s: &str| serde_json::from_value::<DayPart>(json!(s)).map_err(|_| Problem::internal());
        leaves.push(PlanningLeave {
            user_id: r.try_get(0)?,
            start_date: r.try_get(1)?,
            end_date: r.try_get(2)?,
            start_part: part(r.try_get(3)?)?,
            end_part: part(r.try_get(4)?)?,
        });
    }
    Ok((users, leaves))
}
pub(super) async fn build(tx: &mut PgConnection, u: &User, b: &Batch) -> Result<Built> {
    require(tx, u).await?;
    let choices = Choices::load(tx, &u.org).await?;
    let m = &b.mapping;
    let valid = |id: &String| choices.types.iter().any(|t| t.0 == *id);
    if !valid(&m.default_leave_type_id) || !m.code_types.values().flatten().all(valid) {
        return Err(invalid("Un code vise un type d’absence inactif ou inconnu."));
    }
    if b.team.as_ref().is_some_and(|id| !choices.teams.iter().any(|t| t.0 == *id)) {
        return Err(invalid("L’équipe sélectionnée est introuvable."));
    }
    let from = date(&m.from)?;
    let to = date(&m.to)?;
    let mut profiles = HashMap::new();
    let (users, leaves) = load(tx, &u.org, m, &mut profiles).await?;
    let mut taken = users.iter().map(|u| u.email.to_lowercase()).collect::<HashSet<_>>();
    let standard = Work { days: duration::default_schedule(), holidays: BTreeSet::new() };
    let first = plan_planning_import(&b.grid, m, &users, &leaves, &taken, &|_, _, d, h| standard.worked(d, h))
        .map_err(planstore::domain)?;
    let mut contexts = HashMap::<String, Work>::new();
    let mut variants = HashSet::new();
    let mut newcomers = None;
    for person in first.people {
        match person.decision {
            PersonDecision::Existing { user_id } if !contexts.contains_key(&user_id) => {
                let days = store::schedule(tx, &u.org, &user_id).await?;
                let holidays = store::holidays(tx, &u.org, &user_id, from, to, true).await?;
                contexts.insert(user_id, Work { days, holidays });
            }
            PersonDecision::New { .. } => {
                let base = local_login_for(&person.name, &HashSet::new());
                let prefix = base.strip_suffix("@tempo.local").ok_or_else(Problem::internal)?;
                for n in 2..=30 {
                    variants.insert(format!("{prefix}.{n}@tempo.local"));
                }
                variants.insert(base);
                if newcomers.is_none() {
                    let id = store::organization_calendar(tx, &u.org).await?;
                    let holidays = store::calendar_holidays(tx, &u.org, &id, from, to, true).await?;
                    newcomers = Some(Work { days: duration::default_schedule(), holidays });
                }
            }
            _ => {}
        }
    }
    if !variants.is_empty() {
        let existing = sqlx::query_scalar::<_, String>(r#"SELECT email FROM "User" WHERE email=ANY($1)"#)
            .bind(variants.iter().collect::<Vec<_>>())
            .fetch_all(&mut *tx)
            .await?;
        taken.extend(existing);
    }
    let plan = plan_planning_import(&b.grid, m, &users, &leaves, &taken, &|_, uid, d, h| {
        let ctx = match uid {
            Some(id) => contexts.get(id),
            None => newcomers.as_ref(),
        };
        ctx.unwrap_or(&standard).worked(d, h)
    })
    .map_err(planstore::domain)?;
    let mut colors = BTreeMap::new();
    let mut days = vec![];
    for person in &plan.people {
        let ctx = match &person.decision {
            PersonDecision::Existing { user_id } => contexts.get(user_id),
            PersonDecision::New { email } if !variants.contains(email) => {
                return Err(Problem::rule(
                    StatusCode::CONFLICT,
                    "planning_login_exhausted",
                    "Identifiant indisponible. Créez le compte avant l’import.",
                ));
            }
            PersonDecision::New { .. } => newcomers.as_ref(),
            _ => continue,
        }
        .ok_or_else(Problem::internal)?;
        if let Some(rgb) = &person.avatar_color {
            let previous = match &person.decision {
                PersonDecision::Existing { user_id } => {
                    let (old, founder) = profiles.get(user_id).ok_or_else(changed)?;
                    (!b.preserve_colors
                        && (!founder || user_id == &u.id)
                        && !old.as_ref().is_some_and(|s| s.eq_ignore_ascii_case(rgb)))
                    .then(|| old.clone())
                }
                PersonDecision::New { .. } => Some(None),
                _ => None,
            };
            if let Some(old) = previous {
                colors.insert(person.key.clone(), (old, rgb.clone()));
            }
        }
        for req in &person.requests {
            let period = Period {
                start_date: date(&req.start_date)?,
                end_date: date(&req.end_date)?,
                start_part: req.start_part,
                end_part: req.end_part,
            };
            let charged = duration::compute(period, &ctx.days, &ctx.holidays).map_err(planstore::domain)?.charged_days;
            if charged * 2.0 != req.halves as f64 {
                return Err(Problem::internal());
            }
            days.push(if req.halves.is_multiple_of(2) { json!(req.halves / 2) } else { json!(charged) });
        }
    }
    if days.len() != plan.requests.len() {
        return Err(Problem::internal());
    }
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Snapshot<'a> {
        plan: String,
        preserve_colors: bool,
        colors: &'a BTreeMap<String, (Option<String>, String)>,
        team_id: &'a Option<String>,
        days: Vec<Value>,
    }
    let snapshot = Snapshot {
        preserve_colors: b.preserve_colors,
        colors: &colors,
        plan: plan_fingerprint_input(&plan),
        team_id: &b.team,
        days,
    };
    let fingerprint = format!("{:x}", Sha256::digest(serde_json::to_vec(&snapshot).map_err(|_| Problem::internal())?));
    Ok(Built { colors, choices, plan, fingerprint })
}

use super::*;
use crate::planning::{GeneratePlanningInput, generate_team_planning};

struct Scenario {
    team: String,
    start: NaiveDate,
    end: NaiveDate,
    version: i32,
    name: String,
    snapshot: Snapshot,
    shifts: Vec<Shift>,
}
impl Scenario {
    async fn persist(&self, tx: &mut PgConnection, u: &User) -> Result<Response> {
        let id = Uuid::new_v4().simple().to_string();
        sqlx::query(r#"INSERT INTO "TeamPlanningDraft"(id,"organizationId","teamId","startDate","endDate","configVersion",name,"settingsSnapshot","createdById","updatedAt")
              VALUES($1,$2,$3,$4,$5,$6,NULLIF($7,''),$8,$9,now())"#)
            .bind(&id).bind(&u.org).bind(&self.team).bind(self.start.to_string()).bind(self.end.to_string()).bind(self.version)
            .bind(&self.name).bind(json!(self.snapshot)).bind(&u.id).execute(&mut *tx).await?;
        insert_shifts(tx, &u.org, &id, &self.shifts).await?;
        let (action, data) = if let Some(a) = &self.snapshot.today_adjustment {
            (
                "planning_today_prepared",
                json!({"teamId":self.team,"date":self.start,"timeZone":a.time_zone,"editableShifts":self.shifts.len(),"protectedShiftIds":a.protected_shift_ids}),
            )
        } else {
            (
                if self.snapshot.source.is_some() { "planning_draft_copied" } else { "planning_draft_generated" },
                json!({"teamId":self.team,"shiftCount":self.shifts.len(),"startDate":self.start,"endDate":self.end}),
            )
        };
        notify::audit(tx, &u.org, Some(&u.id), action, "TeamPlanningDraft", &id, data).await?;
        Ok(Redirect::to(&route(&self.team, self.start, self.end, &id)).into_response())
    }
}
fn identify(mut shifts: Vec<Shift>) -> Result<Vec<Shift>> {
    if shifts.len() > 12000 {
        return Err(large());
    }
    for s in &mut shifts {
        s.id = Uuid::new_v4().to_string()
    }
    Ok(shifts)
}
async fn generate(pool: &sqlx::PgPool, u: &User, f: &Fields) -> Result<Response> {
    let team = f.text("teamId", 128, true)?;
    let name = f.text("name", 100, false)?;
    let version = f.number("configVersion", 0, i32::MAX)?;
    let start = civil(f.get("startDate"))?;
    let end = civil(f.get("endDate"))?;
    validate_planning_range(start, end, Some(Utc::now().with_timezone(&u.zone).date_naive())).map_err(domain)?;
    let mut tx = readonly(pool).await?;
    db::require(&mut tx, u, team, true).await?;
    enabled(&mut tx, &u.org, team).await?;
    let revs = db::revisions(&mut tx, &u.org, team).await?;
    if db::head(&revs) != version {
        return Err(config_changed());
    }
    let settings = settings_at(&revs, start).map_err(domain)?.clone();
    let data = team_data(&mut tx, &u.org, team, start, end, &revs).await?;
    tx.commit().await?;
    let hash = digest(&(&revs, &data))?;
    let input = GeneratePlanningInput {
        team_id: team.to_owned(),
        start,
        end,
        settings,
        revisions: Some(revs.clone()),
        members: data.members,
        assignments: data.assignments.into_iter().map(|r| r.data).collect(),
    };
    let generated = tokio::task::spawn_blocking(move || generate_team_planning(&input))
        .await
        .map_err(|_| Problem::internal())?
        .map_err(domain)?;
    let scenario = Scenario {
        team: team.to_owned(),
        start,
        end,
        version,
        name: name.to_owned(),
        snapshot: Snapshot { revisions: revs, source: None, today_adjustment: None },
        shifts: identify(generated)?,
    };
    store::serializable(pool, &(u, scenario, hash), |tx, (u, s, hash)| {
        Box::pin(async move {
            db::lock(tx, u, &s.team, &[], Some("team_planning")).await?;
            validate_planning_range(s.start, s.end, Some(Utc::now().with_timezone(&u.zone).date_naive()))
                .map_err(domain)?;
            let revs = db::revisions(tx, &u.org, &s.team).await?;
            if db::head(&revs) != s.version {
                return Err(config_changed());
            }
            let current = team_data(tx, &u.org, &s.team, s.start, s.end, &revs).await?;
            if digest(&(&revs, current))? != *hash {
                return Err(changed());
            }
            s.persist(tx, u).await
        })
    })
    .await
}
async fn copy(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<Response> {
    let team = f.text("teamId", 128, true)?;
    let version = f.number("configVersion", 0, i32::MAX)?;
    db::lock(tx, u, team, &[], Some("team_planning")).await?;
    let mut revisions = db::revisions(tx, &u.org, team).await?;
    if db::head(&revisions) != version {
        return Err(config_changed());
    }
    let now = Utc::now();
    let (start, end, name, mut today_adjustment) = if f.get("action") == "today" {
        revisions.retain(|r| {
            r.settings
                .timezone
                .parse::<chrono_tz::Tz>()
                .is_ok_and(|tz| r.effective_from <= now.with_timezone(&tz).date_naive())
        });
        let settings = settings_at(&revisions, NaiveDate::MAX).map_err(domain)?;
        let day = db::today(&settings.timezone)?;
        let adjustment =
            Adjustment { protected_shift_ids: BTreeSet::new(), time_zone: Some(settings.timezone.clone()) };
        (day, day, format!("Ajustement du {day}"), Some(adjustment))
    } else {
        let (a, b) = (civil(f.get("startDate"))?, civil(f.get("endDate"))?);
        validate_planning_range(a, b, Some(now.with_timezone(&u.zone).date_naive())).map_err(domain)?;
        settings_at(&revisions, a).map_err(domain)?;
        let published = published_dates(tx, &u.org, team, a, b).await?;
        if published.len() != (b - a).num_days() as usize + 1 {
            return Err(invalid("unpublished_period", "Choisissez une période entièrement publiée."));
        }
        (a, b, f.text("name", 100, false)?.to_owned(), None)
    };
    let rows = shifts(tx, &u.org, team, start, end, None).await?;
    let source = Some(Source { kind: "published".into(), fingerprint: published_fingerprint(&rows)? });
    let mut editable = Vec::new();
    for row in rows {
        if row.shift.starts_at <= now.timestamp_millis() {
            let Some(a) = today_adjustment.as_mut() else { return Err(started()) };
            a.protected_shift_ids.insert(row.shift.id);
        } else {
            editable.push(row.shift)
        }
    }
    let scenario = Scenario {
        team: team.into(),
        start,
        end,
        version,
        name,
        snapshot: Snapshot { revisions, source, today_adjustment },
        shifts: identify(editable)?,
    };
    scenario.persist(tx, u).await
}
pub(super) async fn run(pool: &sqlx::PgPool, u: &User, f: &Fields) -> Result<Response> {
    if f.get("action") == "generate" {
        generate(pool, u, f).await
    } else {
        store::serializable(pool, &(u, f), |tx, (u, f)| Box::pin(copy(tx, u, f))).await
    }
}

//! Démonstration isolée des rotations, du planning publié et d'un service en cours.
use super::*;
use crate::{
    attendance::AttendanceKind,
    planning::{GeneratePlanningInput, PlanningCycleAssignment, PlanningMember, generate_team_planning},
    planning_settings::{
        PlanningMode, PlanningSeverity, TeamPlanningSettings, default_team_planning_settings,
        parse_team_planning_settings,
    },
    shift_time::civil_time_to_instant,
};
use chrono::{NaiveDate, Timelike};
pub(super) const EMAIL: &str = "camille@horizon.example.test";
const TZ: &str = "Europe/Paris";

fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
fn settings(start: NaiveDate) -> Result<TeamPlanningSettings> {
    let slots = [
        ("M", "Matin", 360, 840, 600, 15),
        ("A", "Après-midi", 840, 1320, 1080, 15),
        ("N", "Nuit", 1320, 360, 120, 15),
        ("J", "Journée", 540, 1020, 720, 60),
    ]
    .map(|(code, label, a, b, p, len)| {
        json!({"code":code,"label":label,"startMinute":a,"endMinute":b,
            "endDayOffset":i32::from(a>b),"breakMinutes":len,"plannedBreaks":[{"startMinute":p,
            "dayOffset":i32::from(p<a),"durationMinutes":len}]})
    });
    let positions = [("PRODUCTION", "Production"), ("COORDINATION", "Coordination")].map(|(code, label)| {
        json!({
            "code":code,"label":label,"skillIds":[],"minimumBySlot":{"M":0,"A":0,"N":0,"J":0}
        })
    });
    parse_team_planning_settings(TeamPlanningSettings{
        mode:PlanningMode::Cycle,respect_holidays:false,min_rest_minutes:660,max_week_minutes:3600,
        rest_severity:Some(PlanningSeverity::Warn),weekly_hours_severity:Some(PlanningSeverity::Warn),
        coverage_weekdays:(1..=7).collect(),
        slots:serde_json::from_value(json!(slots)).map_err(|_|invalid())?,
        positions:serde_json::from_value(json!(positions)).map_err(|_|invalid())?,
        cycle:serde_json::from_value(json!({"anchorDate":start,"days":["M","M","A","A","N","N",null,null,null,null]})).map_err(|_|invalid())?,
        named_cycles:serde_json::from_value(json!([{"code":"BUREAU","label":"Bureau · semaine classique","anchorDate":start,"days":["J","J","J","J","J",null,null]}])).map_err(|_|invalid())?,
        coverage_overrides:serde_json::from_value(json!([{"id":"pointe-lundi","startDate":start,"endDate":start,"slotCode":"M",
            "positionCode":"PRODUCTION","required":1,"startMinute":540,"endMinute":600,"endDayOffset":0}])).map_err(|_|invalid())?,
        ..default_team_planning_settings(start,Some(TZ))
    }).map_err(planstore::domain)
}

pub(super) async fn prepare(tx: &mut PgConnection, proof: &str, start: NaiveDate) -> Result<String> {
    checks::empty(tx).await?;
    let org = id();
    let team = id();
    let end = start + Days::new(13);
    sqlx::query(r#"INSERT INTO "Organization"(id,slug,name,locale,timezone,"dailyMessagesEnabled",settings,"updatedAt")
              VALUES($1,'horizon-capture-fictive','Horizon · démonstration fictive','fr-FR',$2,false,'{"captureOnly":true,"legalTexts":{"privacy":{"body":"Démonstration fictive","updatedAt":"2026-03-16T10:00:00.000Z"}}}',now())"#)
        .bind(&org).bind(TZ).execute(&mut *tx).await?;
    onboarding::initialize_roles(tx, &org, None).await?;
    sqlx::query(r##"INSERT INTO "Team"(id,"organizationId",name,color) VALUES($1,$2,'Atelier Horizon · équipe fictive','#6D6AE4')"##)
        .bind(&team).bind(&org).execute(&mut *tx).await?;
    let credential = provision::Credential { temporary: String::new(), proof: proof.into() };
    let mut members = vec![];
    let mut assignments = vec![];
    let mut ids = Vec::<String>::new();
    for (first, last, offset) in [
        ("Camille", "Leroux", 0),
        ("Emma", "Roux", 0),
        ("Noah", "Petit", 0),
        ("Inès", "Laurent", 2),
        ("Sami", "Moreau", 4),
        ("Jules", "Perrin", 6),
    ] {
        let manager = ids.is_empty();
        let email = if manager { EMAIL.to_owned() } else { format!("membre{}@horizon.example.test", ids.len()) };
        let person = provision::NewAccount {
            email: &email,
            first,
            last,
            roles: vec![if manager { "MANAGER" } else { "EMPLOYEE" }.to_owned()],
            team: Some(&team),
            manager: ids.first().map(String::as_str),
            ..Default::default()
        }
        .create(tx, &org, Authority::Local, &credential)
        .await?;
        members.push(PlanningMember {
            id: person.clone(),
            primary_team_id: Some(team.clone()),
            memberships: vec![],
            schedule: None,
            holidays: Default::default(),
            requests: vec![],
            skill_ids: vec![],
            skill_validity: None,
        });
        let assignment = PlanningCycleAssignment {
            user_id: person.clone(),
            start_date: start,
            end_date: Some(end),
            offset,
            position_code: if manager { "COORDINATION" } else { "PRODUCTION" }.into(),
            cycle_code: manager.then(|| "BUREAU".into()),
        };
        ids.push(person);
        assignments.push(assignment);
    }
    sqlx::query(r#"UPDATE "Team" SET "managerId"=$3 WHERE "organizationId"=$1 AND id=$2"#)
        .bind(&org)
        .bind(&team)
        .bind(&ids[0])
        .execute(&mut *tx)
        .await?;
    sqlx::query(r#"UPDATE "User" SET "mustChangePassword"=false WHERE "organizationId"=$1"#)
        .bind(&org)
        .execute(&mut *tx)
        .await?;
    let u = actor(tx, &org, &ids[0]).await?;
    let cfg = settings(start)?;
    sqlx::query(r#"INSERT INTO "TeamPlanningConfig"(id,"organizationId","teamId",version,"effectiveFrom",mode,"timeZone",settings,"createdById","updatedAt")
        VALUES($1,$2,$3,1,$4,'CYCLE',$5,$6,$7,now())"#)
        .bind(id()).bind(&org).bind(&team).bind(start.to_string()).bind(TZ).bind(json!(cfg)).bind(&u.id).execute(&mut *tx).await?;
    for a in &assignments {
        sqlx::query(r#"INSERT INTO "TeamCycleAssignment"(id,"organizationId","teamId","userId","startDate","endDate","offset","positionCode","cycleCode",version,"updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,1,now())"#)
            .bind(id()).bind(&org).bind(&team).bind(&a.user_id).bind(start.to_string()).bind(end.to_string()).bind(a.offset).bind(&a.position_code).bind(&a.cycle_code).execute(&mut *tx).await?;
    }
    for (name, i, j) in [("Équipe A · matin", 1, 2), ("Équipe B · rotation", 3, 4), ("Appui · journée", 0, 5)] {
        let group = id();
        sqlx::query(r#"INSERT INTO "TeamRotationGroup"(id,"organizationId","teamId",name,"normalizedName",active,"updatedAt") VALUES($1,$2,$3,$4,$5,true,now())"#)
          .bind(&group).bind(&org).bind(&team).bind(name).bind(name.to_lowercase()).execute(&mut *tx).await?;
        sqlx::query(r#"INSERT INTO "TeamRotationGroupMember"("groupId","userId") VALUES ($1,$2),($1,$3)"#)
            .bind(&group)
            .bind(&ids[i])
            .bind(&ids[j])
            .execute(&mut *tx)
            .await?;
    }
    let mut input = GeneratePlanningInput {
        team_id: team.clone(),
        start,
        end,
        settings: cfg,
        revisions: None,
        members,
        assignments,
    };
    publish(tx, &u, &input).await?;
    on_duty(tx, &u, &mut input).await?;
    Ok(team)
}

async fn publish(tx: &mut PgConnection, u: &User, input: &GeneratePlanningInput) -> Result<()> {
    let rows = generate_team_planning(input).map_err(planstore::domain)?;
    if rows.is_empty() {
        return Err(invalid());
    }
    let draft = id();
    let snapshot = json!({"revisions":[{"version":1,"effectiveFrom":input.start,"settings":input.settings}]});
    sqlx::query(r#"INSERT INTO "TeamPlanningDraft"(id,"organizationId","teamId","startDate","endDate","configVersion","settingsSnapshot","createdById","updatedAt",name)
        VALUES($1,$2,$3,$4,$5,1,$6,$7,now(),'Services de démonstration')"#)
        .bind(&draft).bind(&u.org).bind(&input.team_id).bind(input.start.to_string()).bind(input.end.to_string()).bind(snapshot).bind(&u.id).execute(&mut *tx).await?;
    schedule::insert_shifts(tx, &u.org, &draft, &rows).await?;
    sqlx::query(r#"UPDATE "TeamPlanningDraft" SET status='PUBLISHED',"publishedAt"=now(),"publishedById"=$3 WHERE "organizationId"=$1 AND id=$2"#)
        .bind(&u.org).bind(&draft).bind(&u.id).execute(&mut *tx).await?;
    sqlx::query(r#"UPDATE "TeamShift" SET active=true WHERE "organizationId"=$1 AND "draftId"=$2"#)
        .bind(&u.org)
        .bind(&draft)
        .execute(tx)
        .await?;
    Ok(())
}

async fn on_duty(tx: &mut PgConnection, u: &User, input: &mut GeneratePlanningInput) -> Result<()> {
    let now = Utc::now().with_timezone(&chrono_tz::Europe::Paris);
    let today = now.date_naive();
    let date = if now.hour() < 6 { today - Days::new(1) } else { today };
    let (slot, minute) = match now.hour() {
        6..14 => ("M", 360),
        14..22 => ("A", 840),
        _ => ("N", 1320),
    };
    let config = clocking::SavePolicyInput {
        effective_from: (today - Days::new(14)).to_string(),
        time_zone: TZ.into(),
        attendance_enabled: true,
        web_clock_enabled: true,
        work_day_start_minutes: 0,
        attendance_tolerance_minutes: 10,
        reminder_enabled: Some(false),
        reminder_delay_minutes: None,
        reminder_quiet_start_minutes: None,
        reminder_quiet_end_minutes: None,
        reminder_manager_escalation_minutes: None,
    };
    clocking::save_attendance_policy(tx, u, &input.team_id, 0, &config, None).await?;
    input.settings.coverage_overrides = None;
    input.settings.cycle.anchor_date = date;
    input.settings.cycle.days = vec![Some(slot.to_owned())];
    input.start = date;
    input.end = date;
    input.members.truncate(1);
    input.assignments.truncate(1);
    let a = &mut input.assignments[0];
    a.start_date = date;
    a.end_date = Some(date);
    a.cycle_code = None;
    publish(tx, u, input).await?;
    let instant = |m| civil_time_to_instant(date, minute + m, TZ).map_err(planstore::domain);
    for (kind, m) in [(AttendanceKind::In, 0), (AttendanceKind::BreakStart, 60), (AttendanceKind::BreakEnd, 75)] {
        if m != 0 && instant(75)? > now.timestamp_millis() {
            continue;
        }
        let at = instant(m)?;
        if at > now.timestamp_millis() {
            return Err(invalid());
        }
        clocking::record_attendance_punch(
            tx,
            &u.org,
            &input.team_id,
            &u.id,
            kind,
            at,
            &id(),
            &clocking::hash_value(&(kind, at)),
            Some(&u.id),
        )
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn horizon_revisions_contain_day_night_office_and_peak() {
        let d = chrono::NaiveDate::from_ymd_opt(2027, 3, 22).unwrap();
        let cfg = super::settings(d).ok().unwrap();
        assert_eq!(cfg.slots.len(), 4);
        assert_eq!(cfg.slots[2].end_day_offset, 1);
        assert_eq!(cfg.cycle.days.len(), 10);
        assert_eq!(cfg.coverage_overrides.unwrap()[0].start_date, d);
    }
}

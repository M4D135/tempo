//! Durée attendue et empreinte des sources d'une journée, pour le détail comme pour les bilans.
use super::{
    clocking::{ExpectedResult, hash_value, map_domain, parse_iso_date},
    *,
};
use crate::{
    planning::{ShiftBreakTiming, team_shift_minutes, team_shift_working_intervals},
    planning_settings::parse_planned_breaks,
    presence::{PresenceHalf, PresenceRequest, request_covers_half_str},
    shift_time::civil_time_to_instant,
};
use chrono::{NaiveDate, NaiveDateTime, SecondsFormat};
use sqlx::{PgConnection, Row, postgres::PgRow};

pub(super) fn iso(t: NaiveDateTime) -> String {
    t.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(super) fn window(row: &PgRow) -> Result<Value> {
    Ok(json!({
        "id":row.try_get::<String,_>("id")?, "version":row.try_get::<i32,_>("version")?,
        "startDate":row.try_get::<String,_>("startDate")?, "endDate":row.try_get::<String,_>("endDate")?,
        "configVersion":row.try_get::<i32,_>("configVersion")?, "settingsSnapshot":row.try_get::<Value,_>("settingsSnapshot")?,
        "publishedAt":row.try_get::<Option<NaiveDateTime>,_>("publishedAt")?.map(iso)
    }))
}

pub(super) struct Shift {
    pub(super) timing: ShiftBreakTiming,
    source: Value,
}
pub(super) fn shift(row: &PgRow) -> Result<Shift> {
    let starts: NaiveDateTime = row.try_get("startsAt")?;
    let ends: NaiveDateTime = row.try_get("endsAt")?;
    let pauses = map_domain(parse_planned_breaks(&row.try_get("plannedBreaks")?))?;
    let timing = ShiftBreakTiming {
        starts_at: starts.and_utc().timestamp_millis(),
        ends_at: ends.and_utc().timestamp_millis(),
        break_minutes: row.try_get("breakMinutes")?,
        date: Some(parse_iso_date(row.try_get("date")?)?),
        start_minute: Some(row.try_get("startMinute")?),
        end_minute: Some(row.try_get("endMinute")?),
        end_day_offset: Some(row.try_get("endDayOffset")?),
        time_zone: Some(row.try_get("timeZone")?),
        planned_breaks: (!pauses.is_empty()).then_some(pauses),
    };
    let mut source = json!({
        "id":row.try_get::<String,_>("shiftId")?, "version":row.try_get::<i32,_>("shiftVersion")?,
        "draft":window(row)?, "date":timing.date, "slotCode":row.try_get::<String,_>("slotCode")?,
        "positionCode":row.try_get::<String,_>("positionCode")?, "startMinute":timing.start_minute,
        "endMinute":timing.end_minute,"endDayOffset":timing.end_day_offset,"breakMinutes":timing.break_minutes,
        "timeZone":timing.time_zone,"startsAt":iso(starts),"endsAt":iso(ends),
        "requiredSkillIds":row.try_get::<Value,_>("requiredSkillIds")?
    });
    if let Some(ref breaks) = timing.planned_breaks {
        source["plannedBreaks"] = json!(breaks);
    }
    Ok(Shift { timing, source })
}

fn next(date: NaiveDate) -> Result<NaiveDate> {
    date.succ_opt().ok_or_else(Problem::internal)
}

fn net_minutes(s: &ShiftBreakTiming, requests: &[PresenceRequest], used: &mut [bool]) -> Result<f64> {
    let net = f64::from(map_domain(team_shift_minutes(s))?);
    let Some(offset @ (0 | 1)) = s.end_day_offset else { return Err(Problem::internal()) };
    let date = s.date.ok_or_else(Problem::internal)?;
    let zone = s.time_zone.as_deref().ok_or_else(Problem::internal)?;
    let working = if s.planned_breaks.is_some() { Some(map_domain(team_shift_working_intervals(s))?) } else { None };
    let gross = (s.ends_at - s.starts_at) as f64 / 60000.;
    let mut absent = 0.;
    for i in 0..=offset {
        let d = if i == 0 { date } else { next(date)? };
        for half in [PresenceHalf::Morning, PresenceHalf::Afternoon] {
            let mut matching =
                requests.iter().enumerate().filter(|(_, r)| request_covers_half_str(r, d, half)).peekable();
            if matching.peek().is_none() {
                continue;
            }
            let (a, b) = match half {
                PresenceHalf::Morning => ((d, 0), (d, 720)),
                PresenceHalf::Afternoon => ((d, 720), (next(d)?, 0)),
            };
            let from = map_domain(civil_time_to_instant(a.0, a.1, zone))?;
            let to = map_domain(civil_time_to_instant(b.0, b.1, zone))?;
            let overlap = |start: i64, end: i64| (to.min(end) - from.max(start)).max(0) as f64 / 60000.;
            let minutes = match &working {
                None => overlap(s.starts_at, s.ends_at),
                Some(w) => w.iter().map(|interval| overlap(interval.start * 60000, interval.end * 60000)).sum::<f64>(),
            };
            absent += minutes;
            if minutes > 0. {
                for (idx, _) in matching {
                    used[idx] = true;
                }
            }
        }
    }
    Ok(if working.is_some() { (net - absent).max(0.) } else { net * (gross - absent).max(0.) / gross })
}

pub(super) fn calculate(
    org: &str,
    team: &str,
    user: &str,
    date: &str,
    window: Option<Value>,
    shifts: &[Shift],
    requests: &[Value],
) -> Result<ExpectedResult> {
    let mut src = json!({"version":1,"organizationId":org,"teamId":team,"userId":user,"workDate":date,"window":window});
    if window.is_none() {
        return Ok(ExpectedResult {
            expected_minutes: None,
            source: "none".into(),
            planned_start_at: None,
            planned_end_at: None,
            source_fingerprint: hash_value(&src),
        });
    }
    let absences = requests
        .iter()
        .map(|r| serde_json::from_value::<PresenceRequest>(r.clone()))
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|_| Problem::internal())?;
    let mut used = vec![false; absences.len()];
    let mut minutes = 0.;
    for shift in shifts {
        minutes += net_minutes(&shift.timing, &absences, &mut used)?;
    }
    src["shifts"] = Value::Array(shifts.iter().map(|s| s.source.clone()).collect());
    src["requests"] = Value::Array(
        requests.iter().zip(used).filter(|&(_r, include)| include).map(|(r, _include)| r.clone()).collect(),
    );
    Ok(ExpectedResult {
        expected_minutes: Some(minutes),
        source: "published_planning".into(),
        planned_start_at: shifts.first().map(|s| s.timing.starts_at),
        planned_end_at: shifts.last().map(|s| s.timing.ends_at),
        source_fingerprint: hash_value(&src),
    })
}

pub(super) async fn expected_attendance_for_day(
    tx: &mut PgConnection,
    org: &str,
    team: &str,
    user: &str,
    date: &str,
) -> Result<ExpectedResult> {
    let work = parse_iso_date(date)?;
    let w=sqlx::query(r#"SELECT id,version,"startDate","endDate","configVersion","settingsSnapshot","publishedAt"
        FROM "TeamPlanningDraft" WHERE "organizationId"=$1 AND "teamId"=$2 AND status='PUBLISHED' AND "startDate"<=$3 AND "endDate">=$3
        ORDER BY "publishedAt" DESC,id DESC LIMIT 1"#).bind(org).bind(team).bind(date).fetch_optional(&mut *tx).await?;
    let Some(w) = w else { return calculate(org, team, user, date, None, &[], &[]) };
    let rows=sqlx::query(r#"SELECT d.id,d.version,d."startDate",d."endDate",d."configVersion",d."settingsSnapshot",d."publishedAt",
        s.id AS "shiftId",s.version AS "shiftVersion",s.date,s."slotCode",s."positionCode",s."startMinute",s."endMinute",
        s."endDayOffset",s."breakMinutes",s."plannedBreaks",s."timeZone",s."startsAt",s."endsAt",s."requiredSkillIds"
        FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=$1 AND d."teamId"=$2 AND d.status='PUBLISHED'
        WHERE s."organizationId"=$1 AND s."teamId"=$2 AND s."userId"=$3 AND s.date=$4 AND s.active ORDER BY s."startsAt",s.id"#)
        .bind(org).bind(team).bind(user).bind(date).fetch_all(&mut *tx).await?;
    let shifts = rows.iter().map(shift).collect::<Result<Vec<_>>>()?;
    let requests=sqlx::query_scalar::<_,Value>(r#"SELECT jsonb_build_object('id',id,'version',version,'status',status,'startDate',"startDate",
        'endDate',"endDate",'startPart',"startPart",'endPart',"endPart") FROM "LeaveRequest" WHERE "organizationId"=$1
        AND "userId"=$2 AND "startDate"<=$3 AND "endDate">=$4 AND status IN ('APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING') ORDER BY id"#)
        .bind(org).bind(user).bind(next(work)?.to_string()).bind(date).fetch_all(tx).await?;
    calculate(org, team, user, date, Some(window(&w)?), &shifts, &requests)
}

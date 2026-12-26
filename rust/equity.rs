use crate::DomainError;
use crate::planning::{
    MinuteInterval, PlanningCycleAssignment, PlanningMember, PlanningShift, ShiftBreakTiming, generate_team_planning,
    team_shift_interval, team_shift_minutes, team_shift_working_intervals,
};
use crate::planning_settings::{TeamPlanningRevision, planning_settings_at};
use crate::presence::{PresenceHalf, request_covers_half_str};
use crate::shift_time::civil_time_to_instant;
use chrono::{Duration, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningCapacityInput {
    pub team_id: String,
    pub start: NaiveDate,
    pub end: NaiveDate,
    pub member: PlanningMember,
    pub assignments: Vec<PlanningCycleAssignment>,
    pub revisions: Vec<TeamPlanningRevision>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EquityWindowInput {
    pub start: NaiveDate,
    pub end: NaiveDate,
    pub member: EquityWindowMember,
    pub assignments: Vec<PlanningCycleAssignment>,
    pub revisions: Vec<TeamPlanningRevision>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EquityWindowMember {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShiftBurdenRow {
    pub minutes: f64,
    pub nights: i64,
    pub weekends: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedShiftBurden {
    pub capacity_minutes: Option<f64>,
    pub load_ratio: Option<f64>,
    pub nights_per_100_hours: Option<f64>,
    pub weekends_per_100_hours: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoverPeriod {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_date: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShiftHandoverContent {
    pub title: String,
    pub instructions: String,
    pub incidents: String,
    pub follow_up: String,
}

fn invalid_equity_range() -> DomainError {
    DomainError::new("invalid_equity_range", "Choisissez une période d’équité de 1 à 366 jours.")
}

fn invalid_handover() -> DomainError {
    DomainError::new("invalid_handover", "Le contenu de la relève est invalide.")
}

fn add_days(date: NaiveDate, days: i32) -> Option<NaiveDate> {
    date.checked_add_signed(Duration::days(days as i64))
}

fn is_confirmed(status: &str) -> bool {
    matches!(status, "APPROVED" | "CANCELLATION_PENDING" | "SHORTEN_PENDING")
}

fn civil_date(s: &str) -> Option<NaiveDate> {
    s.parse::<NaiveDate>().ok().filter(|d| s.len() == 10 && d.to_string() == s)
}

fn overlap(a_start: i64, a_end: i64, b: &MinuteInterval) -> i64 {
    (a_end.min(b.end) - a_start.max(b.start)).max(0)
}

pub fn validate_equity_range(start: NaiveDate, end: NaiveDate) -> Result<(), DomainError> {
    if end < start || (end - start).num_days() > 365 {
        return Err(invalid_equity_range());
    }
    Ok(())
}

pub fn available_planning_capacity_minutes(
    shift: &PlanningShift,
    requests: &[crate::presence::PresenceRequest],
) -> Result<f64, DomainError> {
    let timing = ShiftBreakTiming::from_shift(shift);
    let net = team_shift_minutes(&timing)? as f64;
    let full = team_shift_interval(&timing)?;
    let has_planned_breaks = shift.planned_breaks.as_ref().is_some_and(|breaks| !breaks.is_empty());
    let working: Vec<MinuteInterval> =
        if has_planned_breaks { team_shift_working_intervals(&timing)? } else { vec![full] };
    let mut absent: i64 = 0;
    if !(0..=1).contains(&shift.end_day_offset) {
        return Err(invalid_equity_range());
    }
    for day in 0..=shift.end_day_offset {
        let date = add_days(shift.date, day).ok_or_else(invalid_equity_range)?;
        for (half, start_minute, end_minute) in [(PresenceHalf::Morning, 0, 720), (PresenceHalf::Afternoon, 720, 0)] {
            if !requests
                .iter()
                .any(|request| is_confirmed(&request.status) && request_covers_half_str(request, date, half))
            {
                continue;
            }
            let start = civil_time_to_instant(date, start_minute, &shift.time_zone)?.div_euclid(60_000);
            let end_date = if half == PresenceHalf::Morning {
                date
            } else {
                add_days(date, 1).ok_or_else(invalid_equity_range)?
            };
            let end = civil_time_to_instant(end_date, end_minute, &shift.time_zone)?.div_euclid(60_000);
            absent += working.iter().map(|interval| overlap(start, end, interval)).sum::<i64>();
        }
    }
    if has_planned_breaks {
        Ok((net - absent as f64).max(0.0))
    } else {
        Ok(net * ((full.end - full.start - absent).max(0) as f64) / (full.end - full.start) as f64)
    }
}

pub fn planning_capacity_minutes(input: &PlanningCapacityInput) -> Result<Option<f64>, DomainError> {
    validate_equity_range(input.start, input.end)?;
    let mut total = 0.0_f64;
    let mut start = input.start;
    while start <= input.end {
        let end = add_days(start, 61).filter(|date| *date < input.end).unwrap_or(input.end);
        let settings = match planning_settings_at(&input.revisions, start) {
            Ok(settings) => settings.clone(),
            Err(_) => return Ok(None),
        };
        let shifts = match generate_team_planning(&crate::planning::GeneratePlanningInput {
            team_id: input.team_id.clone(),
            start,
            end,
            settings,
            revisions: Some(input.revisions.clone()),
            members: vec![input.member.clone()],
            assignments: input
                .assignments
                .iter()
                .filter(|assignment| assignment.user_id == input.member.id)
                .cloned()
                .collect(),
        }) {
            Ok(shifts) => shifts,
            Err(_) => return Ok(None),
        };
        for shift in &shifts {
            match available_planning_capacity_minutes(shift, &input.member.requests) {
                Ok(minutes) => total += minutes,
                Err(_) => return Ok(None),
            }
        }
        match add_days(start, 62) {
            Some(next) if next <= input.end => start = next,
            _ => break,
        }
    }
    Ok(Some(total))
}

pub fn equity_window_start(input: &EquityWindowInput) -> Result<Option<NaiveDate>, DomainError> {
    let Some(configured) = input.revisions.iter().map(|revision| revision.effective_from).min() else {
        return Ok(None);
    };
    let mut start = input.start.max(configured);
    if start > input.end {
        return Ok(None);
    }
    if planning_settings_at(&input.revisions, start)?.mode == crate::planning_settings::PlanningMode::Cycle {
        let assigned = input
            .assignments
            .iter()
            .filter(|assignment| {
                assignment.user_id == input.member.id
                    && assignment.start_date <= input.end
                    && assignment.end_date.is_none_or(|end| end >= start)
            })
            .map(|assignment| assignment.start_date)
            .min();
        let Some(assigned) = assigned else {
            return Ok(None);
        };
        if assigned > start {
            start = assigned;
        }
    }
    Ok(Some(start))
}

pub fn normalize_shift_burden(row: &ShiftBurdenRow, capacity_minutes: Option<f64>) -> NormalizedShiftBurden {
    let capacity = capacity_minutes.filter(|n| *n > 0.0);
    NormalizedShiftBurden {
        capacity_minutes,
        load_ratio: capacity.map(|n| row.minutes / n),
        nights_per_100_hours: capacity.map(|n| row.nights as f64 * 6000.0 / n),
        weekends_per_100_hours: capacity.map(|n| row.weekends as f64 * 6000.0 / n),
    }
}

pub fn parse_shift_handover_content(input: &Value) -> Result<ShiftHandoverContent, DomainError> {
    let Some(object) = input.as_object() else {
        return Err(DomainError::new("invalid_handover", "Renseignez la relève."));
    };
    let text = |key: &str, limit: usize, required: bool| -> Result<String, DomainError> {
        let Some(value) = object.get(key).and_then(Value::as_str) else {
            return Err(invalid_handover());
        };
        let result = value.trim().to_string();
        if result.encode_utf16().count() > limit || (required && result.is_empty()) {
            return Err(if key == "title" {
                DomainError::new("invalid_handover", "Indiquez un titre de 1 à 160 caractères.")
            } else {
                DomainError::new("invalid_handover", "Chaque rubrique accepte au maximum 8 000 caractères.")
            });
        }
        Ok(result)
    };
    let result = ShiftHandoverContent {
        title: text("title", 160, true)?,
        instructions: text("instructions", 8_000, false)?,
        incidents: text("incidents", 8_000, false)?,
        follow_up: text("followUp", 8_000, false)?,
    };
    if result.instructions.is_empty() && result.incidents.is_empty() && result.follow_up.is_empty() {
        return Err(DomainError::new(
            "invalid_handover",
            "Renseignez au moins une consigne, un incident ou une action à reprendre.",
        ));
    }
    Ok(result)
}

pub fn validate_handover_date(date: &str) -> Result<(), DomainError> {
    if civil_date(date).is_none() {
        return Err(DomainError::new("invalid_handover_date", "Choisissez une journée de relève valide."));
    }
    Ok(())
}

pub fn handover_date_allowed(date: &str, periods: Option<&[HandoverPeriod]>) -> bool {
    let Some(periods) = periods else {
        return true;
    };
    periods.iter().any(|period| {
        period.start_date.as_deref().is_none_or(|start| start <= date)
            && period.end_date.as_deref().is_none_or(|end| end >= date)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::duration::{ScheduleDay, default_schedule};
    use crate::planning::{PlanningCycleAssignment, PlanningMember};
    use crate::planning_settings::{PlanningPosition, PlanningSlot, default_team_planning_settings};
    use serde_json::json;

    fn d(value: &str) -> NaiveDate {
        NaiveDate::parse_from_str(value, "%Y-%m-%d").unwrap()
    }

    fn member() -> PlanningMember {
        PlanningMember {
            id: "p".into(),
            primary_team_id: Some("t".into()),
            memberships: vec![],
            schedule: Some(default_schedule()),
            holidays: Default::default(),
            requests: vec![],
            skill_ids: vec![],
            skill_validity: None,
        }
    }

    fn input(start: &str, end: &str, revisions: Vec<TeamPlanningRevision>) -> PlanningCapacityInput {
        PlanningCapacityInput {
            team_id: "t".into(),
            start: d(start),
            end: d(end),
            member: member(),
            assignments: vec![],
            revisions,
        }
    }

    fn default_input(start: &str, end: &str) -> PlanningCapacityInput {
        let start_date = d(start);
        input(
            start,
            end,
            vec![TeamPlanningRevision {
                version: 1,
                effective_from: start_date,
                settings: default_team_planning_settings(start_date, None),
            }],
        )
    }

    #[test]
    fn range_bounds() {
        assert!(validate_equity_range(d("2030-04-08"), d("2031-04-08")).is_ok());
        assert_eq!(validate_equity_range(d("2030-04-08"), d("2031-04-09")).unwrap_err().code, "invalid_equity_range");
        assert!(validate_equity_range(d("2030-04-09"), d("2030-04-08")).is_err());
    }

    #[test]
    fn capacity_office_and_half_days() {
        assert_eq!(planning_capacity_minutes(&default_input("2030-04-08", "2030-04-12")).unwrap(), Some(2100.0));
        let mut input = default_input("2030-04-08", "2030-04-12");
        input.member.schedule =
            Some(default_schedule().into_iter().map(|day| ScheduleDay { afternoon_working: false, ..day }).collect());
        assert_eq!(planning_capacity_minutes(&input).unwrap(), Some(900.0));
    }

    #[test]
    fn capacity_excludes_holiday_and_confirmed_absence() {
        let mut input = default_input("2030-04-08", "2030-04-12");
        input.member.holidays.insert(d("2030-04-08"));
        input.member.requests.push(crate::presence::PresenceRequest {
            start_date: "2030-04-09".into(),
            end_date: "2030-04-09".into(),
            start_part: crate::duration::Part::Full,
            end_part: crate::duration::Part::Full,
            status: "APPROVED".into(),
        });
        assert_eq!(planning_capacity_minutes(&input).unwrap(), Some(1260.0));
    }

    #[test]
    fn capacity_cycle_unknown_and_named_cycle() {
        let mut settings = default_team_planning_settings(d("2030-04-08"), None);
        settings.mode = crate::planning_settings::PlanningMode::Cycle;
        settings.named_cycles = Some(vec![crate::planning_settings::PlanningNamedCycle {
            cycle: crate::planning_settings::PlanningCycle {
                anchor_date: d("2030-04-08"),
                days: vec![Some("AM".into()), None],
            },
            code: "SHORT".into(),
            label: "Court".into(),
        }]);
        let revisions = vec![TeamPlanningRevision { version: 1, effective_from: d("2030-04-08"), settings }];
        let mut input = input("2030-04-08", "2030-04-12", revisions.clone());
        assert_eq!(planning_capacity_minutes(&input).unwrap(), None);
        input.assignments.push(PlanningCycleAssignment {
            user_id: "p".into(),
            start_date: d("2030-04-08"),
            end_date: None,
            offset: 0,
            position_code: "GENERAL".into(),
            cycle_code: Some("SHORT".into()),
        });
        assert_eq!(planning_capacity_minutes(&input).unwrap(), Some(540.0));
    }

    #[test]
    fn equity_window_shortens_and_cycle_assignment() {
        let mut input = EquityWindowInput {
            start: d("2030-01-01"),
            end: d("2030-04-12"),
            member: EquityWindowMember { id: "p".into() },
            assignments: vec![],
            revisions: vec![TeamPlanningRevision {
                version: 1,
                effective_from: d("2030-04-08"),
                settings: default_team_planning_settings(d("2030-04-08"), None),
            }],
        };
        assert_eq!(equity_window_start(&input).unwrap(), Some(d("2030-04-08")));
        input.revisions[0].settings.mode = crate::planning_settings::PlanningMode::Cycle;
        assert_eq!(equity_window_start(&input).unwrap(), None);
        input.assignments.push(PlanningCycleAssignment {
            user_id: "p".into(),
            start_date: d("2030-04-10"),
            end_date: None,
            offset: 0,
            position_code: "GENERAL".into(),
            cycle_code: None,
        });
        assert_eq!(equity_window_start(&input).unwrap(), Some(d("2030-04-10")));
    }

    #[test]
    fn burden_normalization() {
        assert_eq!(
            normalize_shift_burden(&ShiftBurdenRow { minutes: 2100.0, nights: 1, weekends: 2 }, Some(2100.0))
                .load_ratio,
            Some(1.0)
        );
        assert_eq!(
            normalize_shift_burden(&ShiftBurdenRow { minutes: 420.0, nights: 1, weekends: 1 }, None).load_ratio,
            None
        );
        assert_eq!(
            normalize_shift_burden(&ShiftBurdenRow { minutes: 0.0, nights: 1, weekends: 0 }, Some(0.0))
                .nights_per_100_hours,
            None
        );
    }

    #[test]
    fn handover_content_validation() {
        assert!(
            parse_shift_handover_content(
                &json!({"title": "Service", "instructions": "", "incidents": "", "followUp": ""})
            )
            .is_err()
        );
        assert_eq!(
            parse_shift_handover_content(
                &json!({"title": "  Nuit  ", "instructions": "  Surveiller. ", "incidents": "", "followUp": ""})
            )
            .unwrap()
            .title,
            "Nuit"
        );
        assert!(
            parse_shift_handover_content(
                &json!({"title": "Nuit", "instructions": "a".repeat(8001), "incidents": "", "followUp": ""})
            )
            .is_err()
        );
        assert!(parse_shift_handover_content(&json!({"title": "Nuit"})).is_err());
    }

    #[test]
    fn handover_dates_and_periods() {
        assert!(validate_handover_date("2026-02-30").is_err());
        assert!(validate_handover_date("2026-09-12").is_ok());
        let periods =
            vec![HandoverPeriod { start_date: Some("2026-09-01".into()), end_date: Some("2026-09-12".into()) }];
        assert!(handover_date_allowed("2026-09-12", Some(&periods)));
        assert!(!handover_date_allowed("2026-09-13", Some(&periods)));
        assert!(!handover_date_allowed("2026-09-13", Some(&[])));
        assert!(handover_date_allowed("2026-09-13", None));
    }

    #[test]
    fn night_partial_absence_and_breaks() {
        let start = d("2030-04-08");
        let mut settings = default_team_planning_settings(start, None);
        settings.mode = crate::planning_settings::PlanningMode::Cycle;
        settings.slots = vec![PlanningSlot {
            code: "N".into(),
            label: "Nuit".into(),
            start_minute: 1320,
            end_minute: 360,
            end_day_offset: 1,
            break_minutes: 0,
            planned_breaks: None,
        }];
        settings.positions = vec![PlanningPosition {
            code: "GENERAL".into(),
            label: "Poste".into(),
            skill_ids: vec![],
            minimum_by_slot: Default::default(),
        }];
        settings.cycle = crate::planning_settings::PlanningCycle { anchor_date: start, days: vec![Some("N".into())] };
        let shifts = generate_team_planning(&crate::planning::GeneratePlanningInput {
            team_id: "t".into(),
            start,
            end: start,
            settings,
            revisions: None,
            members: vec![member()],
            assignments: vec![PlanningCycleAssignment {
                user_id: "p".into(),
                start_date: start,
                end_date: None,
                offset: 0,
                position_code: "GENERAL".into(),
                cycle_code: None,
            }],
        })
        .unwrap();
        let absence = crate::presence::PresenceRequest {
            start_date: start.to_string(),
            end_date: start.to_string(),
            start_part: crate::duration::Part::Afternoon,
            end_part: crate::duration::Part::Afternoon,
            status: "APPROVED".into(),
        };
        assert_eq!(
            available_planning_capacity_minutes(&shifts[0], &[absence.clone(), absence.clone()]).unwrap(),
            360.0
        );
        let mut planned = shifts[0].clone();
        planned.break_minutes = 30;
        planned.planned_breaks = Some(vec![crate::planning_settings::PlanningBreak {
            start_minute: 1380,
            day_offset: 0,
            duration_minutes: 30,
        }]);
        assert_eq!(available_planning_capacity_minutes(&planned, std::slice::from_ref(&absence)).unwrap(), 360.0);
        planned.planned_breaks = Some(vec![crate::planning_settings::PlanningBreak {
            start_minute: 180,
            day_offset: 1,
            duration_minutes: 30,
        }]);
        assert_eq!(available_planning_capacity_minutes(&planned, std::slice::from_ref(&absence)).unwrap(), 330.0);
        let mut unplaced = shifts[0].clone();
        unplaced.break_minutes = 30;
        assert_eq!(available_planning_capacity_minutes(&unplaced, &[absence]).unwrap(), 337.5);
    }

    #[test]
    fn invalid_timezone_becomes_unknown_capacity() {
        let mut input = default_input("2030-04-08", "2030-04-12");
        input.revisions[0].settings.timezone = "Mars/Paris".into();
        assert_eq!(planning_capacity_minutes(&input).unwrap(), None);
    }
}

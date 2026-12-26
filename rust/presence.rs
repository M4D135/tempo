use crate::duration::{Part, ScheduleDay};
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PresenceHalf {
    Morning,
    Afternoon,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PresenceState {
    NotScheduled,
    Present,
    Tentative,
    Away,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CalendarPresenceState {
    NotScheduled,
    Present,
    Tentative,
    Away,
    OutsideMembership,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceRequest {
    pub start_date: String,
    pub end_date: String,
    pub start_part: Part,
    pub end_part: Part,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceMember {
    pub active_start: String,
    pub active_end: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<Vec<ScheduleDay>>,
    pub requests: Vec<PresenceRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holidays: Option<BTreeSet<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned_halves: Option<BTreeMap<String, BTreeMap<PresenceHalf, bool>>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceHalfSummary {
    pub scheduled: usize,
    pub away: usize,
    pub tentative: usize,
    pub present: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifyPresenceInput<'a> {
    pub schedule: Option<&'a [ScheduleDay]>,
    pub requests: &'a [PresenceRequest],
    pub date: NaiveDate,
    pub half: PresenceHalf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub non_working: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifyCalendarPresenceInput<'a> {
    pub active_start: NaiveDate,
    pub active_end: NaiveDate,
    pub schedule: Option<&'a [ScheduleDay]>,
    pub requests: &'a [PresenceRequest],
    pub date: NaiveDate,
    pub half: PresenceHalf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub non_working: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizePresenceInput<'a> {
    pub members: &'a [PresenceMember],
    pub date: NaiveDate,
    pub half: PresenceHalf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub non_working: Option<bool>,
}

fn is_confirmed_away(status: &str) -> bool {
    matches!(status, "APPROVED" | "CANCELLATION_PENDING" | "SHORTEN_PENDING")
}

fn is_tentative(status: &str) -> bool {
    matches!(status, "PENDING" | "CHANGES_REQUESTED")
}

pub fn request_covers_half(
    start_date: NaiveDate,
    end_date: NaiveDate,
    start_part: Part,
    end_part: Part,
    date: NaiveDate,
    half: PresenceHalf,
) -> bool {
    if date < start_date || date > end_date {
        return false;
    }
    if start_date == end_date {
        return start_part == Part::Full || start_part == part_of(half);
    }
    if date == start_date && start_part == Part::Afternoon {
        return half == PresenceHalf::Afternoon;
    }
    if date == end_date && end_part == Part::Morning {
        return half == PresenceHalf::Morning;
    }
    true
}

pub fn request_covers_half_str(request: &PresenceRequest, date: NaiveDate, half: PresenceHalf) -> bool {
    let (Some(start), Some(end)) =
        (request.start_date.parse::<NaiveDate>().ok(), request.end_date.parse::<NaiveDate>().ok())
    else {
        return false;
    };
    request_covers_half(start, end, request.start_part, request.end_part, date, half)
}

fn part_of(half: PresenceHalf) -> Part {
    match half {
        PresenceHalf::Morning => Part::Morning,
        PresenceHalf::Afternoon => Part::Afternoon,
    }
}

pub fn is_scheduled_half(schedule: Option<&[ScheduleDay]>, date: NaiveDate, half: PresenceHalf) -> bool {
    let Some(schedule) = schedule else {
        return date.weekday().number_from_monday() <= 5;
    };
    if schedule.is_empty() {
        return date.weekday().number_from_monday() <= 5;
    }
    let Some(day) = schedule.iter().find(|item| item.weekday == date.weekday().number_from_monday()) else {
        return false;
    };
    if !day.working {
        return false;
    }
    match half {
        PresenceHalf::Morning => day.morning_working,
        PresenceHalf::Afternoon => day.afternoon_working,
    }
}

pub fn classify_presence_half(input: &ClassifyPresenceInput<'_>) -> PresenceState {
    if input.scheduled == Some(false) {
        return PresenceState::NotScheduled;
    }
    if input.scheduled.is_none()
        && (input.non_working == Some(true) || !is_scheduled_half(input.schedule, input.date, input.half))
    {
        return PresenceState::NotScheduled;
    }
    let mut tentative = false;
    for request in input.requests {
        if !request_covers_half_str(request, input.date, input.half) {
            continue;
        }
        if is_confirmed_away(&request.status) {
            return PresenceState::Away;
        }
        if is_tentative(&request.status) {
            tentative = true;
        }
    }
    if tentative { PresenceState::Tentative } else { PresenceState::Present }
}

pub fn classify_calendar_presence_half(input: &ClassifyCalendarPresenceInput<'_>) -> CalendarPresenceState {
    if input.date < input.active_start || input.date > input.active_end {
        return CalendarPresenceState::OutsideMembership;
    }
    match classify_presence_half(&ClassifyPresenceInput {
        schedule: input.schedule,
        requests: input.requests,
        date: input.date,
        half: input.half,
        non_working: input.non_working,
        scheduled: input.scheduled,
    }) {
        PresenceState::NotScheduled => CalendarPresenceState::NotScheduled,
        PresenceState::Present => CalendarPresenceState::Present,
        PresenceState::Tentative => CalendarPresenceState::Tentative,
        PresenceState::Away => CalendarPresenceState::Away,
    }
}

pub fn summarize_presence_half(input: &SummarizePresenceInput<'_>) -> PresenceHalfSummary {
    if input.non_working == Some(true) {
        return PresenceHalfSummary { scheduled: 0, away: 0, tentative: 0, present: 0 };
    }
    let mut scheduled = 0usize;
    let mut away = 0usize;
    let mut tentative = 0usize;
    for member in input.members {
        let (Ok(start), Ok(end)) = (member.active_start.parse::<NaiveDate>(), member.active_end.parse::<NaiveDate>())
        else {
            continue;
        };
        if input.date < start || input.date > end {
            continue;
        }
        let date_key = input.date.to_string();
        let state = classify_presence_half(&ClassifyPresenceInput {
            schedule: member.schedule.as_deref(),
            requests: &member.requests,
            date: input.date,
            half: input.half,
            non_working: member.holidays.as_ref().map(|h| h.contains(&date_key)),
            scheduled: member
                .planned_halves
                .as_ref()
                .and_then(|planned| planned.get(&date_key))
                .and_then(|halves| halves.get(&input.half))
                .copied(),
        });
        if state == PresenceState::NotScheduled {
            continue;
        }
        scheduled += 1;
        if state == PresenceState::Away {
            away += 1;
        } else if state == PresenceState::Tentative {
            tentative += 1;
        }
    }
    PresenceHalfSummary { scheduled, away, tentative, present: scheduled - away }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::duration::default_schedule;

    fn monday() -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 7, 20).unwrap()
    }

    fn saturday() -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 7, 25).unwrap()
    }

    fn request(status: &str, start_part: Part, end_part: Part) -> PresenceRequest {
        PresenceRequest {
            start_date: monday().to_string(),
            end_date: monday().to_string(),
            start_part,
            end_part,
            status: status.to_owned(),
        }
    }

    fn classify(requests: Vec<PresenceRequest>, date: NaiveDate, half: PresenceHalf) -> PresenceState {
        classify_presence_half(&ClassifyPresenceInput {
            schedule: Some(&default_schedule()),
            requests: &requests,
            date,
            half,
            non_working: None,
            scheduled: None,
        })
    }

    fn member(
        active_start: NaiveDate,
        active_end: NaiveDate,
        schedule: Vec<ScheduleDay>,
        requests: Vec<PresenceRequest>,
    ) -> PresenceMember {
        PresenceMember {
            active_start: active_start.to_string(),
            active_end: active_end.to_string(),
            schedule: Some(schedule),
            requests,
            holidays: None,
            planned_halves: None,
        }
    }

    #[test]
    fn defaut_lundi_vendredi() {
        assert!(is_scheduled_half(None, monday(), PresenceHalf::Morning));
        assert!(is_scheduled_half(Some(&[]), monday(), PresenceHalf::Morning));
        assert!(!is_scheduled_half(Some(&[]), saturday(), PresenceHalf::Morning));
    }

    #[test]
    fn rythme_apres_midi_seulement() {
        let mut schedule = default_schedule();
        if let Some(day) = schedule.iter_mut().find(|d| d.weekday == 1) {
            day.morning_working = false;
        }
        assert!(!is_scheduled_half(Some(&schedule), monday(), PresenceHalf::Morning));
        assert!(is_scheduled_half(Some(&schedule), monday(), PresenceHalf::Afternoon));
    }

    #[test]
    fn bornes_demande() {
        let morning = request("APPROVED", Part::Morning, Part::Morning);
        assert!(request_covers_half_str(&morning, monday(), PresenceHalf::Morning));
        assert!(!request_covers_half_str(&morning, monday(), PresenceHalf::Afternoon));
    }

    #[test]
    fn etats_confirme_tentatif() {
        for status in ["APPROVED", "CANCELLATION_PENDING", "SHORTEN_PENDING"] {
            assert_eq!(
                classify(vec![request(status, Part::Full, Part::Full)], monday(), PresenceHalf::Morning),
                PresenceState::Away
            );
        }
        for status in ["PENDING", "CHANGES_REQUESTED"] {
            assert_eq!(
                classify(vec![request(status, Part::Full, Part::Full)], monday(), PresenceHalf::Morning),
                PresenceState::Tentative
            );
        }
        assert_eq!(
            classify(
                vec![request("PENDING", Part::Full, Part::Full), request("APPROVED", Part::Full, Part::Full)],
                monday(),
                PresenceHalf::Afternoon
            ),
            PresenceState::Away
        );
    }

    #[test]
    fn non_travaille_jamais_present() {
        assert_eq!(
            classify(vec![request("PENDING", Part::Full, Part::Full)], saturday(), PresenceHalf::Morning),
            PresenceState::NotScheduled
        );
        assert_eq!(
            classify_presence_half(&ClassifyPresenceInput {
                schedule: Some(&default_schedule()),
                requests: &[],
                date: monday(),
                half: PresenceHalf::Morning,
                non_working: Some(true),
                scheduled: None,
            }),
            PresenceState::NotScheduled
        );
    }

    #[test]
    fn synthese_am_pm() {
        let mut afternoons = default_schedule();
        if let Some(day) = afternoons.iter_mut().find(|d| d.weekday == 1) {
            day.morning_working = false;
        }
        let members = vec![
            member(monday(), monday(), default_schedule(), vec![request("APPROVED", Part::Morning, Part::Morning)]),
            member(monday(), monday(), afternoons, vec![request("PENDING", Part::Afternoon, Part::Afternoon)]),
            member(
                NaiveDate::from_ymd_opt(2026, 7, 21).unwrap(),
                NaiveDate::from_ymd_opt(2026, 7, 31).unwrap(),
                default_schedule(),
                vec![],
            ),
        ];
        assert_eq!(
            summarize_presence_half(&SummarizePresenceInput {
                members: &members,
                date: monday(),
                half: PresenceHalf::Morning,
                non_working: None
            }),
            PresenceHalfSummary { scheduled: 1, away: 1, tentative: 0, present: 0 }
        );
        assert_eq!(
            summarize_presence_half(&SummarizePresenceInput {
                members: &members,
                date: monday(),
                half: PresenceHalf::Afternoon,
                non_working: None
            }),
            PresenceHalfSummary { scheduled: 2, away: 0, tentative: 1, present: 2 }
        );
    }

    #[test]
    fn non_travaille_et_feries_membres() {
        let mut with_holiday = member(monday(), monday(), default_schedule(), vec![]);
        with_holiday.holidays = Some(BTreeSet::from([monday().to_string()]));
        let members = vec![with_holiday, member(monday(), monday(), default_schedule(), vec![])];
        assert_eq!(
            summarize_presence_half(&SummarizePresenceInput {
                members: &members,
                date: monday(),
                half: PresenceHalf::Morning,
                non_working: None
            }),
            PresenceHalfSummary { scheduled: 1, away: 0, tentative: 0, present: 1 }
        );
        assert_eq!(
            summarize_presence_half(&SummarizePresenceInput {
                members: &members,
                date: monday(),
                half: PresenceHalf::Morning,
                non_working: Some(true)
            }),
            PresenceHalfSummary { scheduled: 0, away: 0, tentative: 0, present: 0 }
        );
    }

    #[test]
    fn calendrier_hors_rattachement_et_ferie() {
        assert_eq!(
            classify_calendar_presence_half(&ClassifyCalendarPresenceInput {
                active_start: NaiveDate::from_ymd_opt(2026, 7, 21).unwrap(),
                active_end: NaiveDate::from_ymd_opt(2026, 7, 31).unwrap(),
                schedule: Some(&default_schedule()),
                requests: &[],
                date: monday(),
                half: PresenceHalf::Afternoon,
                non_working: None,
                scheduled: None,
            }),
            CalendarPresenceState::OutsideMembership
        );
        assert_eq!(
            classify_calendar_presence_half(&ClassifyCalendarPresenceInput {
                active_start: monday(),
                active_end: monday(),
                schedule: Some(&default_schedule()),
                requests: &[request("APPROVED", Part::Full, Part::Full)],
                date: monday(),
                half: PresenceHalf::Morning,
                non_working: Some(true),
                scheduled: None,
            }),
            CalendarPresenceState::NotScheduled
        );
    }
}

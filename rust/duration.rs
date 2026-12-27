use crate::DomainError;
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "UPPERCASE")]
pub enum Part {
    #[default]
    Full,
    Morning,
    Afternoon,
}

impl Part {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Full => "FULL",
            Self::Morning => "MORNING",
            Self::Afternoon => "AFTERNOON",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleDay {
    pub weekday: u32,
    pub working: bool,
    pub morning_working: bool,
    pub afternoon_working: bool,
}

pub fn default_schedule() -> Vec<ScheduleDay> {
    (1..=7)
        .map(|weekday| {
            let working = weekday <= 5;
            ScheduleDay { weekday, working, morning_working: working, afternoon_working: working }
        })
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Period {
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub start_part: Part,
    pub end_part: Part,
}

impl Period {
    pub fn validate(self) -> Result<(), DomainError> {
        use std::cmp::Ordering::*;
        let message = match self.start_date.cmp(&self.end_date) {
            Greater => {
                return Err(DomainError::new("invalid_range", "La date de fin est antérieure à la date de début."));
            }
            Equal if self.start_part != self.end_part => {
                "Combinaison de demi-journées impossible sur une journée unique."
            }
            Less if self.start_part == Part::Morning => {
                "Un congé de plusieurs jours ne peut pas commencer par « matin uniquement »."
            }
            Less if self.end_part == Part::Afternoon => {
                "Un congé de plusieurs jours ne peut pas finir par « après-midi uniquement »."
            }
            _ => return Ok(()),
        };
        Err(DomainError::new("invalid_parts", message))
    }

    pub fn covers(self, date: NaiveDate, half: Part) -> bool {
        (self.start_date..=self.end_date).contains(&date)
            && !(date == self.start_date && self.start_part == Part::Afternoon && half == Part::Morning)
            && !(date == self.end_date && self.end_part == Part::Morning && half == Part::Afternoon)
    }

    pub fn days(self) -> impl Iterator<Item = NaiveDate> {
        self.start_date.iter_days().take_while(move |d| *d <= self.end_date)
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    Worked,
    Weekend,
    Holiday,
    NotScheduled,
}

#[derive(Debug, Serialize)]
pub struct Day {
    pub date: NaiveDate,
    pub charged: f64,
    pub reason: Reason,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Duration {
    pub calendar_days: usize,
    pub charged_days: f64,
    pub breakdown: Vec<Day>,
    pub holidays_skipped: Vec<NaiveDate>,
    pub non_working_skipped: usize,
}

pub fn compute(
    period: Period,
    schedule: &[ScheduleDay],
    holidays: &BTreeSet<NaiveDate>,
) -> Result<Duration, DomainError> {
    use Reason::*;
    period.validate()?;
    let mut result = Duration::default();
    for date in period.days() {
        let weekday = date.weekday().number_from_monday();
        let day = schedule.iter().rev().find(|d| d.weekday == weekday);
        let mut charged = 0.0;
        let reason = if holidays.contains(&date) {
            result.holidays_skipped.push(date);
            Holiday
        } else if let Some(d) = day.filter(|d| d.working) {
            if d.morning_working && period.covers(date, Part::Morning) {
                charged += 0.5;
            }
            if d.afternoon_working && period.covers(date, Part::Afternoon) {
                charged += 0.5;
            }
            if charged > 0.0 { Worked } else { NotScheduled }
        } else if weekday >= 6 {
            Weekend
        } else {
            NotScheduled
        };
        if matches!(reason, Weekend | NotScheduled) {
            result.non_working_skipped += 1;
        }
        result.charged_days += charged;
        result.breakdown.push(Day { date, charged, reason });
    }
    result.calendar_days = result.breakdown.len();
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_listed_half_days_can_be_charged() {
        let span = Period {
            start_date: "2031-02-11".parse().unwrap(),
            end_date: "2031-02-13".parse().unwrap(),
            start_part: Part::Full,
            end_part: Part::Full,
        };
        let wednesday = ScheduleDay { weekday: 3, working: true, morning_working: true, afternoon_working: false };
        let result = compute(span, &[wednesday], &BTreeSet::new()).unwrap();
        assert_eq!(result.calendar_days, 3);
        assert_eq!(result.charged_days, 0.5);
        assert_eq!(result.non_working_skipped, 2);
        assert_eq!(result.breakdown[0].reason, Reason::NotScheduled);
        assert_eq!(result.breakdown[2].reason, Reason::NotScheduled);
        let holidays = BTreeSet::from(["2031-02-12".parse().unwrap()]);
        assert_eq!(compute(span, &[wednesday], &holidays).unwrap().charged_days, 0.);
        assert_eq!(compute(span, &[], &BTreeSet::new()).unwrap().charged_days, 0.);
    }

    #[test]
    fn part_time_over_new_year() {
        let range = Period {
            start_date: "2026-12-31".parse().unwrap(),
            end_date: "2027-01-04".parse().unwrap(),
            start_part: Part::Afternoon,
            end_part: Part::Morning,
        };
        let mut schedule = default_schedule();
        schedule[0].morning_working = false;
        let holiday = "2027-01-01".parse().unwrap();
        let d = compute(range, &schedule, &BTreeSet::from([holiday])).unwrap();
        assert_eq!(d.charged_days, 0.5);
        assert_eq!(d.holidays_skipped, [holiday]);
        assert_eq!((d.calendar_days, d.non_working_skipped), (5, 3));
        assert_eq!(d.breakdown[4].reason, Reason::NotScheduled);
        assert_eq!(d.breakdown[2].reason, Reason::Weekend);
    }
}

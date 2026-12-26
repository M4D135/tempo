use crate::{
    DomainError,
    duration::{Part, Period, ScheduleDay},
    state::Status,
};
use chrono::{Datelike, NaiveDate, TimeDelta};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub fn validate(range: Period) -> Result<(), DomainError> {
    range.validate()?;
    if (range.end_date - range.start_date).num_days() > 62 {
        return Err(DomainError::new(
            "range_too_long",
            "L’aide au planning est disponible pour des périodes de 63 jours maximum.",
        ));
    }
    Ok(())
}

pub fn nearby(range: Period, today: NaiveDate) -> Result<Vec<Period>, DomainError> {
    validate(range)?;
    let mut candidates = Vec::new();
    for distance in 1..=14 {
        for delta in [TimeDelta::days(distance), TimeDelta::days(-distance)] {
            if let (Some(start_date), Some(end_date)) =
                (range.start_date.checked_add_signed(delta), range.end_date.checked_add_signed(delta))
                && start_date >= today
            {
                candidates.push(Period { start_date, end_date, ..range });
            }
        }
    }
    Ok(candidates)
}

const HALVES: [Part; 2] = [Part::Morning, Part::Afternoon];

pub fn overlap(a: Period, b: Period) -> bool {
    let first = a.start_date.max(b.start_date);
    let last = a.end_date.min(b.end_date);
    first < last || (first == last && HALVES.iter().any(|&h| a.covers(first, h) && b.covers(first, h)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Membership {
    pub team_id: String,
    pub start_date: Option<NaiveDate>,
    pub end_date: Option<NaiveDate>,
}

#[derive(Deserialize)]
pub struct Absence {
    #[serde(flatten)]
    pub period: Period,
    pub status: Status,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub primary_team_id: Option<String>,
    pub memberships: Vec<Membership>,
    pub schedule: Option<Vec<ScheduleDay>>,
    pub holidays: BTreeSet<NaiveDate>,
    pub requests: Vec<Absence>,
}

impl Member {
    fn teams(&self, date: NaiveDate) -> impl Iterator<Item = &str> {
        let other = self
            .memberships
            .iter()
            .filter(move |m| m.start_date.is_none_or(|start| start <= date) && m.end_date.is_none_or(|end| date <= end))
            .map(|m| m.team_id.as_str());
        self.primary_team_id.as_deref().into_iter().filter(|id| !id.is_empty()).chain(other)
    }

    fn works(&self, date: NaiveDate, half: Part) -> bool {
        if self.holidays.contains(&date) {
            return false;
        }
        let weekday = date.weekday().number_from_monday();
        let schedule = self.schedule.as_deref().unwrap_or_default();
        if schedule.is_empty() {
            return weekday <= 5;
        }
        schedule
            .iter()
            .find(|d| d.weekday == weekday)
            .is_some_and(|d| d.working && if half == Part::Morning { d.morning_working } else { d.afternoon_working })
    }
}

#[derive(Debug, Serialize)]
pub struct Conflict {
    pub date: NaiveDate,
    pub half: Part,
    pub tentative: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct Availability {
    pub total: usize,
    pub available: usize,
    pub tentative: usize,
    pub unavailable: usize,
    pub conflicts: Vec<Conflict>,
}

pub fn availability(range: Period, requester: &Member, backup: &Member) -> Result<Availability, DomainError> {
    use Status::*;
    validate(range)?;
    let mut result = Availability::default();
    for date in range.days() {
        let same_team = requester.teams(date).any(|id| backup.teams(date).any(|other| other == id));
        for half in HALVES {
            if !range.covers(date, half) || !requester.works(date, half) {
                continue;
            }
            result.total += 1;
            let mut away = !same_team || !backup.works(date, half);
            let mut pending = false;
            if !away {
                for request in &backup.requests {
                    if !request.period.covers(date, half) {
                        continue;
                    }
                    match request.status {
                        Approved | CancellationPending | ShortenPending => {
                            away = true;
                            break;
                        }
                        Pending | ChangesRequested => pending = true,
                        _ => (),
                    }
                }
            }
            if away {
                result.unavailable += 1;
            } else if pending {
                result.tentative += 1;
            } else {
                result.available += 1;
                continue;
            }
            if result.conflicts.len() < 6 {
                result.conflicts.push(Conflict { date, half, tentative: !away });
            }
        }
    }
    Ok(result)
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Scope {
    #[serde(flatten)]
    pub period: Period,
    pub backup_user_id: Option<String>,
    pub handover_note: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    #[serde(flatten)]
    pub scope: Scope,
    pub user_id: String,
    pub status: Status,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum Response {
    Requested,
    Accepted,
    Declined,
    Invalidated,
}

#[derive(Deserialize)]
pub struct Handover {
    #[serde(flatten)]
    pub scope: Scope,
    pub status: Response,
}

impl Request {
    fn invalidates(&self, previous: &Scope) -> bool {
        self.scope != *previous || matches!(self.status, Status::Cancelled | Status::Rejected)
    }

    pub fn invalidates_before(&self, before: &Request) -> bool {
        self.user_id != before.user_id || self.invalidates(&before.scope)
    }

    pub fn effective_status(&self, handover: &Handover) -> Response {
        if self.invalidates(&handover.scope) { Response::Invalidated } else { handover.status }
    }

    pub fn can_request(&self, today: NaiveDate) -> bool {
        self.scope.backup_user_id.as_ref().is_some_and(|id| !id.is_empty())
            && self.status.active()
            && self.scope.period.end_date >= today
    }

    pub fn can_respond(&self, handover: &Handover, today: NaiveDate) -> bool {
        self.can_request(today) && self.effective_status(handover) == Response::Requested
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn complementary_halves_can_follow_each_other() {
        let day = NaiveDate::from_ymd_opt(2026, 9, 7).unwrap();
        let one = |part| Period { start_date: day, end_date: day, start_part: part, end_part: part };
        assert!(!overlap(one(Part::Morning), one(Part::Afternoon)));
        assert!(overlap(one(Part::Full), one(Part::Afternoon)));
        let candidates = nearby(one(Part::Morning), day).unwrap();
        assert_eq!(candidates.len(), 14);
        assert_eq!(candidates[0].start_date, day.succ_opt().unwrap());
    }
}

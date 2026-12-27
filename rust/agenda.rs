//! Visibilité civile et effectifs du calendrier. Le filtrage de la liste des
//! personnes intervient après le calcul de l'effectif de l'équipe.
use crate::{
    calendar::{self, CalendarGroupMember},
    duration::{Part, Period, ScheduleDay},
    live::{PublishedPresence, published_scheduled_half},
    presence::{self, CalendarPresenceState as State, PresenceHalf as Half, PresenceRequest, PresenceState},
};
use chrono::NaiveDate;
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    pub start: NaiveDate,
    pub end: NaiveDate,
}
impl Span {
    pub fn contains(&self, d: NaiveDate) -> bool {
        self.start <= d && d <= self.end
    }
    pub fn overlap(self, other: Self) -> Option<Self> {
        let start = self.start.max(other.start);
        let end = self.end.min(other.end);
        (start <= end).then_some(Self { start, end })
    }
}
pub fn merge(mut periods: Vec<Span>) -> Vec<Span> {
    periods.sort_by_key(|p| p.start);
    let mut out: Vec<Span> = vec![];
    for p in periods {
        if let Some(last) = out.last_mut()
            && (p.start - last.end).num_days() <= 1
        {
            last.end = last.end.max(p.end);
        } else {
            out.push(p)
        }
    }
    out
}
pub fn selection(a: (NaiveDate, Half), b: (NaiveDate, Half)) -> Period {
    let (start_date, h1) = a.min(b);
    let (end_date, h2) = a.max(b);
    let (start_part, end_part) = if start_date == end_date {
        let part = if h1 != h2 {
            Part::Full
        } else if h1 == Half::Morning {
            Part::Morning
        } else {
            Part::Afternoon
        };
        (part, part)
    } else {
        (
            if h1 == Half::Afternoon { Part::Afternoon } else { Part::Full },
            if h2 == Half::Morning { Part::Morning } else { Part::Full },
        )
    };
    Period { start_date, end_date, start_part, end_part }
}
#[derive(Clone, Debug)]
pub struct Absence {
    pub request: PresenceRequest,
    pub label: String,
    pub code: Option<String>,
    pub color: Option<String>,
}
impl Absence {
    /// Une entrée par personne dans le calendrier, avec priorité aux congés validés.
    pub fn for_day<'a>(absences: &'a [Self], date: &str) -> Option<&'a Self> {
        absences
            .iter()
            .filter(|a| a.request.start_date.as_str() <= date && date <= a.request.end_date.as_str())
            .min_by_key(|a| crate::calendar::is_pending_leave_status(&a.request.status))
    }

    pub fn clipped(&self, window: Span) -> Option<Self> {
        let r = &self.request;
        let period = Span { start: r.start_date.parse().ok()?, end: r.end_date.parse().ok()? };
        let clipped = period.overlap(window)?;
        let mut copy = self.clone();
        if period.start != clipped.start {
            copy.request.start_date = clipped.start.to_string();
            copy.request.start_part = Part::Full;
        }
        if period.end != clipped.end {
            copy.request.end_date = clipped.end.to_string();
            copy.request.end_part = Part::Full;
        }
        Some(copy)
    }
}
pub struct Member {
    pub person: CalendarGroupMember,
    pub temporary: bool,
    pub teams: HashMap<String, Span>,
    pub visible: Vec<Span>,
    pub schedule: Vec<ScheduleDay>,
    pub holidays: BTreeMap<String, String>,
    pub absences: Vec<Absence>,
    pub birthdays: Vec<NaiveDate>,
}
impl Member {
    pub fn visible_on(&self, d: NaiveDate) -> bool {
        self.visible.iter().any(|v| v.contains(d))
    }
    pub fn pending(&self) -> bool {
        self.absences.iter().any(|a| calendar::is_pending_leave_status(&a.request.status))
    }
    pub fn project(&self, days: &[NaiveDate], planning: &PublishedPresence) -> Vec<[Cell; 2]> {
        let requests = self.absences.iter().map(|a| a.request.clone()).collect::<Vec<_>>();
        days.iter()
            .map(|&date| {
                if !self.visible_on(date) {
                    return [Cell::outside(); 2];
                }
                let date_str = date.to_string();
                let teams = self
                    .teams
                    .iter()
                    .filter(|(_, span)| span.contains(date))
                    .map(|(team, _)| team.clone())
                    .collect::<HashSet<_>>();
                let holiday = self.holidays.contains_key(&date_str);
                [Half::Morning, Half::Afternoon].map(|half| {
                    let scheduled = published_scheduled_half(Some(planning), &teams, &self.person.id, &date_str, half);
                    let state = match presence::classify_presence_half(&presence::ClassifyPresenceInput {
                        date,
                        half,
                        requests: &requests,
                        schedule: Some(&self.schedule),
                        scheduled,
                        non_working: Some(holiday),
                    }) {
                        PresenceState::Present => State::Present,
                        PresenceState::NotScheduled => State::NotScheduled,
                        PresenceState::Tentative => State::Tentative,
                        PresenceState::Away => State::Away,
                    };
                    let absence = if matches!(state, State::Away | State::Tentative) {
                        requests.iter().position(|r| {
                            calendar::is_pending_leave_status(&r.status) == (state == State::Tentative)
                                && presence::request_covers_half_str(r, date, half)
                        })
                    } else {
                        None
                    };
                    Cell { state, absence, holiday }
                })
            })
            .collect()
    }
}
#[derive(Clone, Copy, Debug)]
pub struct Cell {
    pub state: State,
    pub absence: Option<usize>,
    pub holiday: bool,
}
impl Cell {
    pub fn outside() -> Self {
        Self { state: State::OutsideMembership, absence: None, holiday: false }
    }
}
#[derive(Clone, Copy, Default)]
pub enum Threshold {
    #[default]
    Off,
    Absolute(usize),
    Percent(usize),
}
#[derive(Clone, Copy, Default, Debug)]
pub struct Count {
    pub scheduled: usize,
    pub away: usize,
    pub pending: usize,
    pub required: usize,
}
impl Count {
    pub fn present(self) -> usize {
        self.scheduled - self.away
    }
    pub fn projected(self) -> usize {
        self.present() - self.pending
    }
    pub fn short(self) -> bool {
        self.scheduled > 0 && self.projected() < self.required
    }
}
pub fn counts(rows: &[Vec<[Cell; 2]>], len: usize, threshold: Threshold) -> Vec<[Count; 2]> {
    let mut days = vec![[Count::default(); 2]; len];
    for row in rows {
        for (day, cells) in days.iter_mut().zip(row) {
            for (n, cell) in day.iter_mut().zip(cells) {
                match cell.state {
                    State::OutsideMembership | State::NotScheduled => continue,
                    State::Away => n.away += 1,
                    State::Tentative => n.pending += 1,
                    State::Present => {}
                }
                n.scheduled += 1;
            }
        }
    }
    for count in days.iter_mut().flatten() {
        count.required = match threshold {
            Threshold::Off => 0,
            Threshold::Absolute(n) => n,
            Threshold::Percent(n) => (n * count.scheduled).div_ceil(100),
        };
    }
    days
}

#[cfg(test)]
mod tests {
    use super::*;
    fn day(n: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(2031, 2, n).unwrap()
    }
    fn span(a: u32, b: u32) -> Span {
        Span { start: day(a), end: day(b) }
    }
    #[test]
    fn visibility_holes_and_edges() {
        assert_eq!(merge(vec![span(14, 15), span(1, 2), span(2, 7), span(8, 10)]), [span(1, 10), span(14, 15)]);
        let a = Absence {
            request: PresenceRequest {
                start_date: day(3).to_string(),
                end_date: day(14).to_string(),
                start_part: Part::Afternoon,
                end_part: Part::Morning,
                status: "APPROVED".into(),
            },
            label: String::new(),
            code: None,
            color: None,
        };
        let b = a.clipped(span(1, 10)).unwrap();
        assert_eq!(b.request.start_part, Part::Afternoon);
        assert_eq!(b.request.end_part, Part::Full);
        assert!(a.clipped(span(15, 18)).is_none());
        let mut pending = a.clone();
        pending.request.status = "PENDING".into();
        let both = [pending, b];
        assert_eq!(Absence::for_day(&both, &day(8).to_string()).unwrap().request.status, "APPROVED");
        assert_eq!(Absence::for_day(&both, &day(14).to_string()).unwrap().request.status, "PENDING");
        assert!(Absence::for_day(&both, &day(15).to_string()).is_none());
    }
    #[test]
    fn reverse_selection() {
        for i in [Half::Morning, Half::Afternoon] {
            for j in [Half::Morning, Half::Afternoon] {
                for d in [1, 2] {
                    let p = selection((day(d), i), (day(1), j));
                    assert_eq!(p, selection((day(1), j), (day(d), i)));
                    assert!(p.validate().is_ok());
                }
            }
        }
        assert_eq!(selection((day(1), Half::Afternoon), (day(2), Half::Morning)).end_part, Part::Morning);
    }
    #[test]
    fn minimum_uses_unfiltered_workforce_and_ceiling() {
        let row = |s| vec![[Cell { state: s, absence: None, holiday: false }; 2]];
        let days = counts(
            &[row(State::Present), row(State::Away), row(State::Tentative), row(State::OutsideMembership)],
            1,
            Threshold::Percent(50),
        );
        let a = days[0][0];
        assert_eq!((a.scheduled, a.present(), a.projected(), a.required), (3, 2, 1, 2));
        assert!(a.short());
    }
}

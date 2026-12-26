use crate::DomainError;
use crate::shift_time::{civil_minute_of, resolve_civil_time};
pub use crate::working_time::working_time_setting_notices;
use chrono::{DateTime, Duration, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NoticeSubject {
    Planning,
    Publication,
    Replacement,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoticeShift {
    pub id: String,
    pub user_id: String,
    pub date: NaiveDate,
    pub starts_at: i64,
    pub ends_at: i64,
    pub break_minutes: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeNoticeCode {
    ShortNotice,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeNoticeIssue {
    pub code: ChangeNoticeCode,
    pub level: String,
    pub date: NaiveDate,
    pub user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shift_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_publication: Option<bool>,
    pub message: String,
}

pub struct ChangeNoticeInput<'a> {
    pub previous: &'a [NoticeShift],
    pub next: &'a [NoticeShift],
    pub published_dates: HashSet<NaiveDate>,
    pub now: i64,
    pub notice_days_at: Box<dyn Fn(NaiveDate) -> i32 + 'a>,
    pub time_zone_at: Box<dyn Fn(NaiveDate) -> String + 'a>,
}

fn invalid_instant() -> DomainError {
    DomainError::new("invalid_notice_instant", "Instant de prévenance invalide.")
}
fn civil_date_of(instant: i64, time_zone: &str) -> Result<NaiveDate, DomainError> {
    let tz: chrono_tz::Tz = time_zone
        .parse()
        .map_err(|_| DomainError::new("invalid_time_zone", format!("Fuseau horaire invalide : {time_zone}")))?;
    let dt = DateTime::<Utc>::from_timestamp_millis(instant).ok_or_else(invalid_instant)?;
    Ok(dt.with_timezone(&tz).date_naive())
}
fn days_fr(count: i32) -> String {
    if count > 1 { format!("{count} jours") } else { format!("{count} jour") }
}

pub fn within_change_notice(starts_at: i64, now: i64, notice_days: i32, time_zone: &str) -> Result<bool, DomainError> {
    if notice_days <= 0 {
        return Ok(false);
    }
    if starts_at <= now {
        return Ok(false);
    }
    let today = civil_date_of(now, time_zone)?;
    let deadline_date = today.checked_add_signed(Duration::days(notice_days as i64)).ok_or_else(invalid_instant)?;
    let minute = civil_minute_of(now, time_zone)?;
    let deadline = resolve_civil_time(deadline_date, minute, time_zone)?.instant;
    Ok(starts_at < deadline + (now.rem_euclid(60_000)))
}

pub fn within_first_publication_notice(
    date: NaiveDate,
    now: i64,
    notice_days: i32,
    time_zone: &str,
) -> Result<bool, DomainError> {
    if notice_days <= 0 {
        return Ok(false);
    }
    let today = civil_date_of(now, time_zone)?;
    Ok(date >= today
        && date < today.checked_add_signed(Duration::days(notice_days as i64)).ok_or_else(invalid_instant)?)
}

pub fn change_notice_message(notice_days: i32, subject: NoticeSubject) -> String {
    match subject {
        NoticeSubject::Publication => format!(
            "Service publié moins de {} avant son début (première publication, délai de prévenance réglé pour l’équipe). Prévenez la personne et indiquez le motif de cette publication tardive.",
            days_fr(notice_days)
        ),
        NoticeSubject::Planning => format!(
            "Service publié modifié moins de {} avant son début (délai de prévenance réglé pour l’équipe). Prévenez la personne et indiquez le motif de ce changement.",
            days_fr(notice_days)
        ),
        NoticeSubject::Replacement => format!(
            "Ce service commence dans moins de {} : le remplacement intervient dans le délai de prévenance réglé pour l’équipe. Prévenez les personnes concernées et indiquez le motif de ce changement.",
            days_fr(notice_days)
        ),
    }
}

fn key(s: &NoticeShift) -> (String, i64, i64, i32) {
    (s.user_id.clone(), s.starts_at, s.ends_at, s.break_minutes)
}
fn unmatched<'a>(from: &'a [NoticeShift], against: &'a [NoticeShift]) -> Vec<&'a NoticeShift> {
    let mut remaining: HashMap<(String, i64, i64, i32), usize> = HashMap::new();
    for s in against {
        *remaining.entry(key(s)).or_insert(0) += 1;
    }
    from.iter()
        .filter(|s| {
            let k = key(s);
            match remaining.get_mut(&k) {
                Some(c) if *c > 0 => {
                    *c -= 1;
                    false
                }
                _ => true,
            }
        })
        .collect()
}

pub fn change_notice_issues(input: ChangeNoticeInput) -> Result<Vec<ChangeNoticeIssue>, DomainError> {
    #[derive(Clone, Copy)]
    struct Changed<'a> {
        shift: &'a NoticeShift,
        draft: bool,
    }
    let mut changed: Vec<Changed> = Vec::new();
    changed.extend(unmatched(input.previous, input.next).into_iter().map(|s| Changed { shift: s, draft: false }));
    changed.extend(
        unmatched(input.next, input.previous)
            .into_iter()
            .filter(|s| input.published_dates.contains(&s.date))
            .map(|s| Changed { shift: s, draft: true }),
    );
    changed.sort_by(|a, b| {
        a.shift.date.cmp(&b.shift.date).then(a.shift.user_id.cmp(&b.shift.user_id)).then(b.draft.cmp(&a.draft))
    });
    let mut issues: BTreeMap<(NaiveDate, String), ChangeNoticeIssue> = BTreeMap::new();
    for c in changed {
        let id = (c.shift.date, c.shift.user_id.clone());
        if issues.contains_key(&id) {
            continue;
        }
        let days = (input.notice_days_at)(c.shift.date);
        if !within_change_notice(c.shift.starts_at, input.now, days, &(input.time_zone_at)(c.shift.date))? {
            continue;
        }
        issues.insert(
            id,
            ChangeNoticeIssue {
                code: ChangeNoticeCode::ShortNotice,
                level: "warn".into(),
                date: c.shift.date,
                user_id: c.shift.user_id.clone(),
                shift_id: if c.draft { Some(c.shift.id.clone()) } else { None },
                first_publication: None,
                message: change_notice_message(days, NoticeSubject::Planning),
            },
        );
    }
    let published: HashSet<(String, NaiveDate)> = input.previous.iter().map(|s| (s.user_id.clone(), s.date)).collect();
    let mut next: Vec<&NoticeShift> = input.next.iter().collect();
    next.sort_by(|a, b| {
        a.date.cmp(&b.date).then(a.user_id.cmp(&b.user_id)).then(a.starts_at.cmp(&b.starts_at)).then(a.id.cmp(&b.id))
    });
    for s in next {
        let id = (s.date, s.user_id.clone());
        if issues.contains_key(&id) || published.contains(&(s.user_id.clone(), s.date)) {
            continue;
        }
        let days = (input.notice_days_at)(s.date);
        if !within_first_publication_notice(s.date, input.now, days, &(input.time_zone_at)(s.date))? {
            continue;
        }
        issues.insert(
            id,
            ChangeNoticeIssue {
                code: ChangeNoticeCode::ShortNotice,
                level: "warn".into(),
                date: s.date,
                user_id: s.user_id.clone(),
                shift_id: Some(s.id.clone()),
                first_publication: Some(true),
                message: change_notice_message(days, NoticeSubject::Publication),
            },
        );
    }
    Ok(issues.into_values().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shift_time::civil_time_to_instant;
    use crate::working_time::{WorkingTimeSettings, WorkingTimeSettingsWithDaily};
    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).unwrap()
    }
    fn ms(iso: &str) -> i64 {
        chrono::NaiveDateTime::parse_from_str(iso, "%Y-%m-%dT%H:%M:%S%.fZ").unwrap().and_utc().timestamp_millis()
    }
    fn at(date: &str, minute: i32) -> i64 {
        civil_time_to_instant(NaiveDate::parse_from_str(date, "%Y-%m-%d").unwrap(), minute, "Europe/Paris").unwrap()
    }
    fn shift(id: &str, user: &str, date: NaiveDate, start: i64) -> NoticeShift {
        NoticeShift {
            id: id.into(),
            user_id: user.into(),
            date,
            starts_at: start,
            ends_at: start + 8 * 3_600_000,
            break_minutes: 30,
        }
    }
    #[test]
    fn utc_threshold() {
        let now = ms("2030-01-01T12:00:00.000Z");
        assert!(within_change_notice(ms("2030-01-08T11:59:00.000Z"), now, 7, "UTC").unwrap());
        assert!(!within_change_notice(ms("2030-01-08T12:00:00.000Z"), now, 7, "UTC").unwrap());
        assert!(!within_change_notice(now, now, 7, "UTC").unwrap());
        assert!(!within_change_notice(ms("2030-01-02T12:00:00.000Z"), now, 0, "UTC").unwrap());
    }
    #[test]
    fn dst_fall_and_spring() {
        assert!(within_change_notice(at("2026-10-27", 570), at("2026-10-20", 600), 7, "Europe/Paris").unwrap());
        assert!(!within_change_notice(at("2026-10-27", 600), at("2026-10-20", 600), 7, "Europe/Paris").unwrap());
        assert!(!within_change_notice(at("2027-03-30", 630), at("2027-03-23", 600), 7, "Europe/Paris").unwrap());
        assert!(within_change_notice(at("2027-03-30", 599), at("2027-03-23", 600), 7, "Europe/Paris").unwrap());
    }
    #[test]
    fn seconds_and_gap() {
        let now = at("2026-10-20", 600) + 30_000;
        assert!(within_change_notice(at("2026-10-27", 600) + 29_000, now, 7, "Europe/Paris").unwrap());
        assert!(!within_change_notice(at("2026-10-27", 600) + 30_000, now, 7, "Europe/Paris").unwrap());
        let now = ms("2027-03-21T01:30:00.000Z");
        assert!(within_change_notice(ms("2027-03-28T00:59:00.000Z"), now, 7, "Europe/Paris").unwrap());
        assert!(!within_change_notice(ms("2027-03-28T01:00:00.000Z"), now, 7, "Europe/Paris").unwrap());
    }
    #[test]
    fn first_publication_bounds_and_tz() {
        let now = ms("2030-01-01T12:00:00.000Z");
        assert!(within_first_publication_notice(d(2030, 1, 1), now, 7, "UTC").unwrap());
        assert!(within_first_publication_notice(d(2030, 1, 7), now, 7, "UTC").unwrap());
        assert!(!within_first_publication_notice(d(2030, 1, 8), now, 7, "UTC").unwrap());
        assert!(!within_first_publication_notice(d(2029, 12, 31), now, 7, "UTC").unwrap());
        let now = ms("2030-01-01T03:00:00.000Z");
        assert!(!within_first_publication_notice(d(2030, 1, 7), now, 7, "America/New_York").unwrap());
        assert!(within_first_publication_notice(d(2030, 1, 6), now, 7, "America/New_York").unwrap());
    }
    #[test]
    fn issues_changed_and_first() {
        let now = ms("2030-01-01T12:00:00.000Z");
        let prev = vec![shift("p1", "a", d(2030, 1, 4), ms("2030-01-04T08:00:00.000Z"))];
        let next = vec![
            shift("d1", "a", d(2030, 1, 4), ms("2030-01-04T09:00:00.000Z")),
            shift("d2", "b", d(2030, 1, 3), ms("2030-01-03T08:00:00.000Z")),
        ];
        let mut pubd: HashSet<NaiveDate> = HashSet::new();
        pubd.insert(d(2030, 1, 4));
        let v = change_notice_issues(ChangeNoticeInput {
            previous: &prev,
            next: &next,
            published_dates: pubd,
            now,
            notice_days_at: Box::new(|_| 7),
            time_zone_at: Box::new(|_| "UTC".into()),
        })
        .unwrap();
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].user_id, "b");
        assert_eq!(v[0].first_publication, Some(true));
        assert_eq!(v[1].shift_id.as_deref(), Some("d1"));
        assert!(v[1].first_publication.is_none());
        let same = change_notice_issues(ChangeNoticeInput {
            previous: &prev,
            next: &prev,
            published_dates: HashSet::new(),
            now,
            notice_days_at: Box::new(|_| 7),
            time_zone_at: Box::new(|_| "UTC".into()),
        })
        .unwrap();
        assert!(same.is_empty());
    }
    #[test]
    fn messages_and_notices() {
        assert!(change_notice_message(7, NoticeSubject::Publication).starts_with("Service publié moins de 7 jours"));
        assert!(change_notice_message(1, NoticeSubject::Replacement).contains("moins de 1 jour"));
        let input = WorkingTimeSettingsWithDaily {
            settings: WorkingTimeSettings { change_notice_days: Some(3), ..Default::default() },
            min_rest_minutes: 660,
            max_week_minutes: 2880,
        };
        let n = working_time_setting_notices(&input);
        assert_eq!(n.len(), 1);
        assert!(n[0].contains("3 jours"));
        let input = WorkingTimeSettingsWithDaily {
            settings: WorkingTimeSettings::default(),
            min_rest_minutes: 660,
            max_week_minutes: 2880,
        };
        assert!(working_time_setting_notices(&input).is_empty());
    }
}

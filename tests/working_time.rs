#![cfg(not(target_arch = "wasm32"))]

use WorkingTimeIssueCode::*;
use chrono::{Duration, NaiveDate};
use tempo::{shift_time::resolve_civil_time, working_time::*};

fn shift(date: NaiveDate, from: i32, to: i32) -> WorkingTimeShift {
    let at = |date, time| resolve_civil_time(date, time, "Europe/Paris").unwrap().instant / 60000;
    let start = at(date, from);
    let end = at(if to <= from { date.succ_opt().unwrap() } else { date }, to);
    WorkingTimeShift {
        id: format!("{date}@{from}"),
        date,
        start,
        end,
        worked_minutes: (end - start) as i32,
        break_minutes: 0,
        breaks: None,
    }
}
fn days(start: &str, count: i64, from: i32, to: i32) -> Vec<WorkingTimeShift> {
    let d: NaiveDate = start.parse().unwrap();
    (0..count).map(|i| shift(d + Duration::days(i), from, to)).collect()
}
fn issues(
    shifts: &[WorkingTimeShift],
    focus: &[WorkingTimeShift],
    code: WorkingTimeIssueCode,
    settings: WorkingTimeSettings,
) -> Vec<WorkingTimeIssue> {
    working_time_issues(WorkingTimeIssueInput {
        shifts,
        focus_ids: focus.iter().map(|s| s.id.clone()).collect(),
        rules_at: Box::new(|_| working_time_rules(&settings)),
        time_zone_at: Box::new(|_| "Europe/Paris".into()),
    })
    .into_iter()
    .filter(|i| i.code == code)
    .collect()
}
#[test]
fn weekly_rest_includes_both_edges_of_horizon() {
    let rows = days("2026-11-02", 28, 360, 780);
    let rest = |n| {
        issues(&rows, &rows, WeeklyRest, WorkingTimeSettings { min_weekly_rest_minutes: Some(n), ..Default::default() })
    };
    assert_eq!(
        rest(2100).iter().map(|i| i.date.to_string()).collect::<Vec<_>>(),
        ["2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23"]
    );
    assert!(rest(0).is_empty());
    assert!(rest(1000).is_empty());
    let mut office = rows;
    office.retain(|s| iso_weekday(s.date) <= 5);
    assert!(issues(&office, &office, WeeklyRest, Default::default()).is_empty());
}
#[test]
fn weekly_rest_rechecks_published_week() {
    let mut previous = days("2026-11-02", 5, 360, 780);
    previous.push(shift("2026-11-07".parse().unwrap(), 840, 1320));
    assert!(issues(&previous, &previous, WeeklyRest, Default::default()).is_empty());
    for (from, expected) in [(360, 1), (540, 0)] {
        let following = days("2026-11-09", 5, from, from + 420);
        let all = [previous.clone(), following.clone()].concat();
        let warnings = issues(&all, &following, WeeklyRest, Default::default());
        assert_eq!(warnings.len(), expected);
        if expected > 0 {
            assert_eq!(warnings[0].date, previous[0].date);
            assert!(warnings[0].message.contains("26 h, au sein d’un repos continu de 32 h"));
        }
    }
}
#[test]
fn weekly_rest_uses_actual_hours_at_both_transitions() {
    for (monday, saturday_start, saturday_end, next_start, count) in [
        ("2027-03-22", 360, 1380, 660, 0),
        ("2027-03-22", 360, 1380, 659, 1),
        ("2027-03-22", 360, 1381, 780, 1),
        ("2026-10-19", 1020, 60, 660, 0),
        ("2026-10-19", 1020, 60, 659, 1),
        ("2026-10-12", 1020, 60, 660, 1),
    ] {
        let mut rows = days(monday, 5, 360, 780);
        let first = rows[0].date;
        rows.push(shift(first + Duration::days(5), saturday_start, saturday_end));
        rows.push(shift(first + Duration::days(7), next_start, 1080));
        assert_eq!(issues(&rows, &rows, WeeklyRest, Default::default()).len(), count, "{monday} {next_start}");
    }
}
#[test]
fn twelve_week_average_merges_intersections_and_selects_first_equal_window() {
    let mut rows = days("2027-01-04", 84, 360, 840);
    rows.retain(|s| iso_weekday(s.date) <= 6);
    for s in &mut rows {
        if iso_weekday(s.date) == 6 {
            s.end -= 240;
            s.worked_minutes -= 240;
        }
    }
    let mut overlap = rows[1].clone();
    overlap.id = "second".into();
    rows.push(overlap);
    let avg = |rows: &[WorkingTimeShift]| issues(rows, rows, AverageWeeklyHours, Default::default());
    assert!(avg(&rows).is_empty());
    rows[0].end += 1;
    rows[0].worked_minutes += 1;
    let findings = avg(&rows);
    assert_eq!(findings.len(), 1);
    assert!(findings[0].message.contains("repère de 44 h"));
    let first = &rows[..2];
    let one = issues(
        first,
        first,
        AverageWeeklyHours,
        WorkingTimeSettings { max_average_week_minutes: Some(60), ..Default::default() },
    );
    assert!(one[0].message.contains("2027-01-04 au 2027-03-28"));
}
#[test]
fn breaks_count_only_when_long_enough_and_at_the_right_time() {
    let date = "2026-11-03".parse().unwrap();
    let breaks = |rows: &[WorkingTimeShift]| issues(rows, rows, Break, Default::default());
    for (gap, count) in [(10, 1), (19, 1), (20, 0), (30, 0)] {
        let rows = [shift(date, 480, 720), shift(date, 720 + gap, 960)];
        assert_eq!(breaks(&rows).len(), count);
    }
    let mut row = shift(date, 480, 1080);
    row.break_minutes = 20;
    row.worked_minutes -= 20;
    assert!(breaks(&[row.clone()]).is_empty());
    row.breaks = Some(vec![WorkingTimeBreak { start: row.start + 30, end: row.start + 50 }]);
    assert!(breaks(&[row])[0].message.contains("9 h 10"));
    for (date, end, count) in
        [("2026-10-25", 330, 1), ("2027-03-28", 390, 0), ("2026-11-03", 360, 1), ("2026-11-03", 359, 0)]
    {
        assert_eq!(breaks(&[shift(date.parse().unwrap(), 0, end)]).len(), count);
    }
}

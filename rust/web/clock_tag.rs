//! L'ordre des champs suit les objets utilisés pour les validations historiques.
//! Le format JSON d'une date UTC inclut toujours les millisecondes.
use super::{clocking::*, expected::iso, *};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Policy<'a> {
    id: &'a str,
    organization_id: &'a str,
    team_id: &'a str,
    version: i32,
    effective_from: &'a str,
    time_zone: &'a str,
    attendance_enabled: bool,
    web_clock_enabled: bool,
    device_clock_enabled: bool,
    work_day_start_minutes: i32,
    attendance_tolerance_minutes: i32,
    created_by_id: &'a str,
    created_at: String,
}

impl<'a> From<&'a PolicyRow> for Policy<'a> {
    fn from(p: &'a PolicyRow) -> Self {
        Self {
            id: &p.id,
            organization_id: &p.organization_id,
            team_id: &p.team_id,
            version: p.version,
            effective_from: &p.effective_from,
            time_zone: &p.time_zone,
            attendance_enabled: p.attendance_enabled,
            web_clock_enabled: p.web_clock_enabled,
            device_clock_enabled: p.device_clock_enabled,
            work_day_start_minutes: p.work_day_start_minutes,
            attendance_tolerance_minutes: p.attendance_tolerance_minutes,
            created_by_id: &p.created_by_id,
            created_at: iso(p.created_at),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Expected<'a> {
    expected_minutes: Value,
    source: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    planned_start_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    planned_end_at: Option<String>,
    source_fingerprint: &'a str,
}
#[derive(Serialize)]
struct Sources<'a> {
    raw: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    approved: Option<Value>,
    policy: Option<Policy<'a>>,
    expected: Expected<'a>,
}

pub(super) fn day(
    raw: &[PunchRow],
    approved: Option<&CorrectionRow>,
    policy: Option<&PolicyRow>,
    e: &ExpectedResult,
) -> String {
    let instant = |at| chrono::DateTime::from_timestamp_millis(at).map(|d| iso(d.naive_utc()));
    let minutes = match e.expected_minutes {
        Some(m) if m.fract() == 0. => json!(m as i64),
        other => json!(other),
    };
    hash_value(&Sources {
        raw: raw.iter().map(|p| json!([p.id, p.kind, iso(p.occurred_at), iso(p.recorded_at), p.policy_id])).collect(),
        approved: approved.map(|a| json!([a.id, a.version, a.proposed_punches])),
        policy: policy.map(Policy::from),
        expected: Expected {
            expected_minutes: minutes,
            source: &e.source,
            planned_start_at: e.planned_start_at.and_then(instant),
            planned_end_at: e.planned_end_at.and_then(instant),
            source_fingerprint: &e.source_fingerprint,
        },
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot<'a> {
    pub actor_id: &'a str,
    pub organization_id: &'a str,
    pub team_id: &'a str,
    pub work_date: &'a str,
    pub policy_id: Option<&'a str>,
    pub latest: Option<Value>,
    pub correction: Option<Value>,
    pub day: &'a str,
    pub membership: bool,
    pub new_actions_enabled: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[derive(serde::Deserialize)]
    struct Legacy {
        raw: Vec<PunchRow>,
        policy: Option<PolicyRow>,
        approved: Option<CorrectionRow>,
        expected: ExpectedResult,
        result: String,
    }
    #[test]
    fn original_approval_fingerprints() {
        use std::io::{BufRead, BufReader};
        let data = include_bytes!("../../tests/fixtures/attendance.jsonl.gz");
        let cases = BufReader::new(flate2::read::GzDecoder::new(&data[..]));
        let mut count = 0;
        for (i, line) in cases.lines().enumerate() {
            let c: Legacy = serde_json::from_str(&line.unwrap()).unwrap();
            let tag = day(&c.raw, c.approved.as_ref(), c.policy.as_ref(), &c.expected);
            assert!(tag == c.result, "empreinte différente, cas {i}");
            count += 1;
        }
        assert_eq!(count, 288);
    }
}

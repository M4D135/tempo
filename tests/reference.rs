//! Résultats de la révision 07afb3b. Les entrées et les valeurs de référence
//! sont des données de test synthétiques. Le calcul historique ne tourne plus.
use flate2::read::GzDecoder;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, from_value, json};
use std::collections::HashSet;
use std::io::{BufRead, BufReader};
use tempo::{calendar::*, interchange::*, pilotage::*, school::*, working_time::*};

fn cases<T: DeserializeOwned>(data: &[u8], count: usize, check: impl Fn(usize, T)) {
    let mut total = 0;
    for (i, line) in BufReader::new(GzDecoder::new(data)).lines().enumerate() {
        check(i, serde_json::from_str(&line.unwrap()).unwrap());
        total += 1;
    }
    assert_eq!(total, count);
}

// JSON permet d'écrire 3 ou 3.0. Les quantités, ratios, clés, textes et
// l'ordre des listes doivent en revanche tous correspondre exactement.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x == y || ((x.is_f64() || y.is_f64()) && x.as_f64() == y.as_f64()),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(m, n)| same(m, n)),
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, m)| y.get(k).is_some_and(|n| same(m, n)))
        }
        _ => a == b,
    }
}
#[derive(Deserialize)]
struct Schedule {
    zone: String,
    settings: WorkingTimeSettings,
    shifts: Vec<WorkingTimeShift>,
    focus: HashSet<String>,
    expected: Vec<WorkingTimeIssue>,
}
#[test]
fn labor_rules_and_civil_time() {
    cases(include_bytes!("fixtures/working-time.jsonl.gz"), 420, |i, case: Schedule| {
        let actual = working_time_issues(WorkingTimeIssueInput {
            shifts: &case.shifts,
            focus_ids: case.focus,
            rules_at: Box::new(|_| working_time_rules(&case.settings)),
            time_zone_at: Box::new(|_| case.zone.clone()),
        });
        assert_eq!(actual, case.expected, "série {i}");
    });
}
#[derive(Deserialize)]
struct Rest {
    input: RestPlanningInput,
    expected: Value,
}
#[test]
fn rest_planning_history_and_alerts() {
    cases(include_bytes!("fixtures/rest.jsonl.gz"), 350, |i, c: Rest| {
        let actual = json!(compute_rest_planning(&c.input).unwrap());
        assert!(same(&actual, &c.expected), "repos {i}");
    });
}
#[test]
fn calendar_windows_and_links() {
    cases(include_bytes!("fixtures/calendar.jsonl.gz"), 720, |i, c: Value| {
        let period = calendar_period_window(&from_value(c["input"].clone()).unwrap()).unwrap();
        let window = calendar_window(&from_value(c["input"].clone()).unwrap()).unwrap();
        let actual = json!({"period":period,"window":window,"label":calendar_period_label(&period)});
        assert!(same(&actual, &c["expected"]), "calendrier {i}");
    });
}
#[test]
fn excel_mapping_colors_and_reconciliation() {
    cases(include_bytes!("fixtures/reconcile.jsonl.gz"), 511, |i, c: Value| {
        let result = reconcile_excel(
            &from_value(c["sheet"].clone()).unwrap(),
            &from_value(c["mapping"].clone()).unwrap(),
            &from_value::<Vec<_>>(c["users"].clone()).unwrap(),
            &from_value::<Vec<_>>(c["leaves"].clone()).unwrap(),
        );
        let actual = match result {
            Ok(a) => json!(a),
            Err(e) => json!(e.message),
        };
        assert!(same(&actual, &c["ref"]), "classeur {i}");
    });
}
#[test]
fn csv_content_and_escaping() {
    cases(include_bytes!("fixtures/csv.jsonl.gz"), 14, |i, c: Value| {
        let csv = build_requests_interchange_csv(&[from_value(c["input"].clone()).unwrap()]).unwrap();
        assert_eq!(csv, c["ref"], "CSV {i}");
    });
}
#[test]
fn school_vacations_and_coverage() {
    cases(include_bytes!("fixtures/school.jsonl.gz"), 64, |i, c: Value| {
        let zone = from_value(c["z"].clone()).unwrap();
        let periods = official_school_holiday_periods(zone, c["y"].as_i64().unwrap() as i32);
        let status = school_holiday_catalog_status(zone, from_value(c["date"].clone()).unwrap()).unwrap();
        assert_eq!(json!([periods, status]), c["ref"], "zone et année {i}");
    });
}

/// Les 10 969 comparaisons du moteur couvrent 12 282 appels. Le catalogue des
/// jours fériés valide la période avant d'établir la liste des dates.
#[test]
fn leave_decisions_and_ledger() {
    cases(include_bytes!("fixtures/decisions.jsonl.gz"), 12_282, |i, (input, expected): (Value, Value)| {
        let answer = tempo::bridge::dispatch(&serde_json::to_vec(&input).unwrap());
        let actual: Value = serde_json::from_slice(&answer).unwrap();
        assert!(same(&actual, &expected), "décision {i}");
    });
}

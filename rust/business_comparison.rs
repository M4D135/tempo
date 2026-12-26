//! Comparaison locale des relevés v1. Aucun accès à une base ni à la clé.
//! Seuls les noms, catégories et compteurs sortent du processus.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

const BAD: &str = "Relevé de contrôle invalide ou incompatible.";
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize)]
struct Table {
    table: String,
    category: String,
    rows: String,
    hmac: String,
}
#[derive(Deserialize, Serialize)]
struct Action {
    action: String,
    count: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    version: u8,
    started_at: String,
    tables: Vec<Table>,
    audit_since: Option<String>,
    audit_actions: Vec<Action>,
}
impl Report {
    fn parse(bytes: &[u8]) -> Result<Self> {
        let data: Self = serde_json::from_slice(bytes).map_err(|_| BAD)?;
        let mut names = BTreeSet::new();
        if data.version != 1
            || data.tables.is_empty()
            || !data.started_at.ends_with('Z')
            || chrono::DateTime::parse_from_rfc3339(&data.started_at).is_err()
        {
            return Err(BAD);
        }
        for t in &data.tables {
            if t.table.is_empty()
                || t.table.len() > 63
                || t.table.chars().any(char::is_control)
                || !names.insert(&t.table)
                || !matches!(t.category.as_str(), "business" | "operational")
                || t.rows.parse::<u64>().is_err()
                || t.hmac.len() != 64
                || !t.hmac.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(BAD);
            }
        }
        let mut actions = BTreeSet::new();
        for entry in &data.audit_actions {
            let code = &entry.action;
            if !code.starts_with(|c: char| c.is_ascii_lowercase())
                || code.len() > 120
                || !code.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_.:-".contains(&c))
                || entry.count.parse::<u64>().is_err()
                || !actions.insert(code)
            {
                return Err(BAD);
            }
        }
        Ok(data)
    }

    fn load(path: &str) -> Result<Self> {
        Self::parse(&crate::linux::read(Path::new(path), true, 4 * 1024 * 1024)?)
    }

    fn index(&self) -> BTreeMap<&str, &Table> {
        self.tables.iter().map(|t| (t.table.as_str(), t)).collect()
    }
}

pub(crate) fn started_at(path: &str) -> Result<String> {
    Ok(Report::load(path)?.started_at)
}

fn compare(before: &Report, after: &Report) -> Value {
    let a = before.index();
    let b = after.index();
    let mut changes = Vec::new();
    for key in a.keys().chain(b.keys()).collect::<BTreeSet<_>>() {
        let (kind, category, old, new) = match (a.get(key), b.get(key)) {
            (None, Some(t)) => ("added", &t.category, None, Some(&t.rows)),
            (Some(t), None) => ("missing", &t.category, Some(&t.rows), None),
            (Some(l), Some(r)) if l.hmac != r.hmac || l.rows != r.rows || l.category != r.category => {
                ("changed", &l.category, Some(&l.rows), Some(&r.rows))
            }
            _ => continue,
        };
        changes.push(json!({"table":key,"category":category,"change":kind,"before":old,"after":new}));
    }
    json!({"changes":changes,"auditSinceMatches":after.audit_since.as_ref()==Some(&before.started_at),
        "auditActions":after.audit_actions})
}

pub fn run(args: &[String]) -> Result<Value> {
    let [left, right] = args else { return Err("Usage · tempo compare-business-data AVANT.json APRÈS.json") };
    Ok(compare(&Report::load(left)?, &Report::load(right)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn row(name: &str, n: u64) -> Value {
        json!({"table":name,"category":"business","rows":n.to_string(),"hmac":"a".repeat(64)})
    }
    fn report(tables: Value) -> Result<Report> {
        let time = "2026-12-26T10:20:30.000Z";
        Report::parse(
            &serde_json::to_vec(&json!({"version":1,"startedAt":time,"tables":tables,
            "auditSince":time,"auditActions":[{"action":"leave.approved","count":"1","extra":"private"}]}))
            .unwrap(),
        )
    }
    #[test]
    fn only_differences_and_aggregate_counts_are_exposed() {
        let mut changed = row("B", 2);
        changed["hmac"] = json!("f".repeat(64));
        let before = report(json!([row("A", 1), row("B", 2), row("C", 3)])).unwrap();
        let after = report(json!([row("C", 3), changed, row("D", 0)])).unwrap();
        let diff = compare(&before, &after);
        assert_eq!(diff["changes"].as_array().unwrap().len(), 3);
        assert_eq!(diff["changes"][0]["change"], "missing");
        assert_eq!(diff["changes"][1]["change"], "changed");
        assert_eq!(diff["changes"][2]["change"], "added");
        assert_eq!(diff["auditSinceMatches"], true);
        assert_eq!(diff["auditActions"], json!([{"action":"leave.approved","count":"1"}]));
        assert!(!diff.to_string().contains("hmac") && !diff.to_string().contains(&"a".repeat(64)));
        assert_eq!(compare(&before, &before)["changes"], json!([]));
    }
    #[test]
    fn reject_ambiguous_or_malformed_proofs() {
        assert!(report(json!([row("A", 0), row("A", 9)])).is_err());
        assert!(report(json!([])).is_err());
        assert!(report(json!([row("A\n", 0)])).is_err());
        assert!(Report::parse(b"{}").is_err());
    }
}

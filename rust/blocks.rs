use crate::duration::Part;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub id: String,
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub charged_quantity: f64,
    #[serde(default)]
    pub start_part: Part,
    #[serde(default)]
    pub end_part: Part,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    pub request_ids: Vec<String>,
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub charged_quantity: f64,
}

pub fn merge(mut requests: Vec<Request>, gap: i64, join: impl Fn(&Request, &Request) -> bool) -> Vec<Block> {
    requests.sort_by_key(|r| (r.start_date, r.end_date));
    let mut blocks: Vec<Block> = Vec::new();
    let mut tail: Option<&Request> = None;
    for r in &requests {
        if let (Some(last), Some(previous)) = (blocks.last_mut(), tail)
            && (r.start_date - last.end_date).num_days() <= gap
            && join(previous, r)
        {
            last.request_ids.push(r.id.clone());
            last.charged_quantity += r.charged_quantity;
            if r.end_date > last.end_date {
                last.end_date = r.end_date;
                tail = Some(r);
            }
        } else {
            tail = Some(r);
            blocks.push(Block {
                request_ids: vec![r.id.clone()],
                start_date: r.start_date,
                end_date: r.end_date,
                charged_quantity: r.charged_quantity,
            });
        }
    }
    blocks
}

pub fn contiguous(current: Request, mut others: Vec<Request>, worked: &BTreeSet<NaiveDate>) -> Block {
    use std::ops::Bound::Excluded;
    let id = current.id.clone();
    others.retain(|r| r.id != id);
    others.insert(0, current);
    let blocks = merge(others, 14, |a, b| {
        b.start_date <= a.end_date
            || (a.end_part != Part::Morning
                && b.start_part != Part::Afternoon
                && worked.range((Excluded(a.end_date), Excluded(b.start_date))).next().is_none())
    });
    blocks.into_iter().find(|b| b.request_ids.contains(&id)).expect("la demande courante est toujours incluse")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_working_gap_splits_requests() {
        let request = |day| {
            let date = NaiveDate::from_ymd_opt(2026, 7, day).unwrap();
            Request {
                id: day.to_string(),
                start_date: date,
                end_date: date,
                charged_quantity: 1.0,
                start_part: Part::Full,
                end_part: Part::Full,
            }
        };
        let worked = BTreeSet::from([request(28).start_date]);
        let block = contiguous(request(27), vec![request(24), request(27), request(29)], &worked);
        assert_eq!(block.request_ids, ["24", "27"]);
        assert_eq!(block.charged_quantity, 2.0);
    }
}

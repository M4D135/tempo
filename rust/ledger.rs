use crate::DomainError;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Kind {
    Allocation,
    Accrual,
    Carryover,
    Adjustment,
    Reservation,
    ReservationRelease,
    Consumption,
    Restitution,
    Expiration,
    Migration,
    CarryoverOut,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Entry {
    #[serde(rename = "type")]
    pub kind: Kind,
    pub quantity: f64,
}

impl Entry {
    pub fn validate(self) -> Result<(), DomainError> {
        use Kind::*;
        let q = self.quantity;
        if !q.is_finite() || q == 0.0 {
            return Err(DomainError::new("invalid_quantity", "Quantité de transaction invalide."));
        }
        if q % 0.5 != 0.0 {
            return Err(DomainError::new(
                "invalid_granularity",
                "La granularité des quantités est la demi-journée (0,5).",
            ));
        }
        let positive = match self.kind {
            Adjustment => return Ok(()),
            Allocation | Accrual | Carryover | Migration | Restitution | ReservationRelease => true,
            Reservation | Consumption | Expiration | CarryoverOut => false,
        };
        if positive != (q > 0.0) {
            let name = serde_json::json!(self.kind);
            return Err(DomainError::new(
                "invalid_sign",
                format!("Signe invalide pour une transaction {}.", name.as_str().unwrap_or_default()),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Default, Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub entitled: f64,
    pub adjusted: f64,
    pub reserved: f64,
    pub consumed: f64,
    pub expired: f64,
    pub carried_out: f64,
    pub available: f64,
}

pub fn summarize(entries: &[Entry]) -> Summary {
    use Kind::*;
    let mut s = Summary::default();
    for &Entry { kind, quantity: q } in entries {
        s.available += q;
        match kind {
            Allocation | Accrual | Carryover | Migration => s.entitled += q,
            Adjustment => s.adjusted += q,
            Reservation | ReservationRelease => s.reserved -= q,
            Consumption | Restitution => s.consumed -= q,
            Expiration => s.expired -= q,
            CarryoverOut => s.carried_out -= q,
        }
    }
    s
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    pub balance_required: bool,
    pub allow_negative: bool,
    pub negative_limit: f64,
}

#[derive(Debug, Serialize)]
pub struct Sufficiency {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
    pub projected: f64,
}

pub fn check(available: f64, quantity: f64, policy: Policy) -> Sufficiency {
    let projected = available - quantity;
    let ok =
        !policy.balance_required || projected >= 0.0 || (policy.allow_negative && projected >= -policy.negative_limit);
    let code = (!ok).then_some(if policy.allow_negative { "negative_limit" } else { "insufficient" });
    Sufficiency { ok, code, projected }
}

pub fn carryover_limit_error(limit: Option<f64>) -> Option<&'static str> {
    let n = limit?;
    (!(0.0..=365.0).contains(&n) || n % 0.5 != 0.0).then_some(
        "Plafond de report invalide : laissez vide pour un report illimité, ou indiquez de 0 à 365 jours par pas de 0,5."
    )
}

// À égale distance, le grand livre historique arrondit vers +∞.
fn half(q: f64) -> f64 {
    (q * 2.0 + 0.5).floor() / 2.0
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Closeout {
    pub expired: f64,
    pub carryover: f64,
    pub debt: f64,
}

pub fn closeout(available: f64, limit: Option<f64>) -> Closeout {
    let balance = half(available);
    let credit = balance.max(0.0);
    let carried = limit.map_or(credit, |cap| cap.max(0.0).min(credit));
    Closeout { expired: half(credit - carried), carryover: half(carried), debt: (0.0 - balance).max(0.0) }
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Settlement {
    pub repay: f64,
    pub carry: f64,
    pub expire: f64,
}

pub fn settle(value: f64, debt: f64, cap: Option<f64>, carried: f64) -> Settlement {
    let credit = half(value).max(0.0);
    let repay = half(credit.min(debt.max(0.0)));
    let remainder = credit - repay;
    let carry = cap.map_or(remainder, |n| remainder.min((n - carried.max(0.0)).max(0.0)));
    Settlement { repay, carry: half(carry), expire: half((remainder - carry).max(0.0)) }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Projection {
    pub projected_balance: f64,
    pub lost_days: f64,
}

pub fn project(available: f64, accrual: f64, scenario: f64, cap: Option<f64>) -> Projection {
    let projected_balance = available + accrual - scenario;
    let lost_days = cap.map_or(0.0, |n| (projected_balance - n).max(0.0));
    Projection { projected_balance, lost_days }
}

#[cfg(test)]
mod tests {
    use super::{Kind::*, *};

    #[test]
    fn release_then_consume_and_restore() {
        let entries = [
            (Allocation, 25.0),
            (Reservation, -1.5),
            (ReservationRelease, 1.5),
            (Consumption, -1.5),
            (Restitution, 1.5),
        ]
        .map(|(kind, quantity)| Entry { kind, quantity });
        assert!(entries.iter().all(|e| e.validate().is_ok()));
        assert_eq!(summarize(&entries[..2]).reserved, 1.5);
        assert_eq!(summarize(&entries[..4]).available, 23.5);
        assert_eq!(summarize(&entries), Summary { entitled: 25.0, available: 25.0, ..Default::default() });
    }

    #[test]
    fn refuse_invalid_entries() {
        for q in [f64::NAN, f64::INFINITY, 0.0, -0.25, 1.5] {
            assert!(Entry { kind: Reservation, quantity: q }.validate().is_err());
        }
    }

    #[test]
    fn every_half_day_is_accounted_for() {
        for i in -50..=100 {
            let q = f64::from(i) / 2.0;
            for limit in [None, Some(0.0), Some(2.5), Some(5.0)] {
                let c = closeout(q, limit);
                assert_eq!(c.carryover + c.expired - c.debt, q);
                let s = settle(q, 1.5, limit, 0.5);
                assert_eq!(s.repay + s.carry + s.expire, q.max(0.0));
                assert!(s.repay <= 1.5 && s.carry >= 0.0 && s.expire >= 0.0);
            }
        }
        assert_eq!(closeout(-1.25, None).debt, 1.0);
    }
}

//! Règles de Tempo. Aucune horloge, lecture de base ou décision d'accès implicite.
pub mod accrual;
pub mod assistance;
pub mod blocks;
pub mod bridge;
pub mod coverage;
pub mod duration;
pub mod holidays;
pub mod ledger;
pub mod rights;
pub mod state;
pub mod workflow;

use serde::Serialize;

#[derive(Debug, PartialEq, Serialize)]
pub struct DomainError {
    pub code: &'static str,
    pub message: String,
}

impl DomainError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

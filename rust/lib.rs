//! Règles de Tempo. Aucune horloge, lecture de base ou décision d'accès implicite.
pub mod accrual;
pub mod assistance;
#[cfg(not(target_arch = "wasm32"))]
mod banner_ink;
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

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DomainError {
    pub code: &'static str,
    pub message: String,
}

impl DomainError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub mod agenda;
#[cfg(not(target_arch = "wasm32"))]
pub mod artifacts;
#[cfg(not(target_arch = "wasm32"))]
pub mod attendance;
#[cfg(not(target_arch = "wasm32"))]
pub mod attendance_review;
#[cfg(not(target_arch = "wasm32"))]
pub mod attendance_time;
#[cfg(not(target_arch = "wasm32"))]
pub mod calendar;
#[cfg(not(target_arch = "wasm32"))]
pub mod daily;
#[cfg(not(target_arch = "wasm32"))]
pub mod decisions;
#[cfg(not(target_arch = "wasm32"))]
pub mod equity;
#[cfg(not(target_arch = "wasm32"))]
pub mod events;
#[cfg(not(target_arch = "wasm32"))]
pub mod exports;
#[cfg(not(target_arch = "wasm32"))]
pub mod family;
pub mod features;
#[cfg(not(target_arch = "wasm32"))]
pub mod ics;
#[cfg(not(target_arch = "wasm32"))]
pub mod imports;
#[cfg(not(target_arch = "wasm32"))]
pub mod interchange;
#[cfg(not(target_arch = "wasm32"))]
pub mod jobs;
#[cfg(not(target_arch = "wasm32"))]
pub mod live;
#[cfg(not(target_arch = "wasm32"))]
pub mod membership;
#[cfg(not(target_arch = "wasm32"))]
pub mod migrations;
#[cfg(not(target_arch = "wasm32"))]
pub mod notice;
#[cfg(not(target_arch = "wasm32"))]
pub mod people;
pub mod period;
#[cfg(not(target_arch = "wasm32"))]
pub mod pilotage;
#[cfg(not(target_arch = "wasm32"))]
pub mod planning;
#[cfg(not(target_arch = "wasm32"))]
pub mod planning_settings;
#[cfg(not(target_arch = "wasm32"))]
pub mod presence;
#[cfg(not(target_arch = "wasm32"))]
pub mod privacy;
#[cfg(not(target_arch = "wasm32"))]
pub mod recharge;
#[cfg(not(target_arch = "wasm32"))]
pub mod recording;
#[cfg(not(target_arch = "wasm32"))]
pub mod replacements;
#[cfg(not(target_arch = "wasm32"))]
pub mod risk;
#[cfg(not(target_arch = "wasm32"))]
pub mod rotation;
#[cfg(not(target_arch = "wasm32"))]
pub mod rules;
#[cfg(not(target_arch = "wasm32"))]
pub mod school;
#[cfg(not(target_arch = "wasm32"))]
pub mod setup;
#[cfg(not(target_arch = "wasm32"))]
pub mod shift_time;
#[cfg(not(target_arch = "wasm32"))]
pub mod simulation;
#[cfg(not(target_arch = "wasm32"))]
pub mod swaps;
#[cfg(not(target_arch = "wasm32"))]
pub mod teams;
#[cfg(not(target_arch = "wasm32"))]
pub mod tenant;
#[cfg(not(target_arch = "wasm32"))]
pub mod user_import;
#[cfg(not(target_arch = "wasm32"))]
pub mod visual;
#[cfg(not(target_arch = "wasm32"))]
pub mod web;
#[cfg(not(target_arch = "wasm32"))]
pub mod workbook;
#[cfg(not(target_arch = "wasm32"))]
pub mod working_time;

#[cfg(not(target_arch = "wasm32"))]
pub mod celebrations;

#[cfg(not(target_arch = "wasm32"))]
pub mod devdb;

#[cfg(not(target_arch = "wasm32"))]
pub mod services;

#[cfg(not(target_arch = "wasm32"))]
pub mod linux;

#[cfg(not(target_arch = "wasm32"))]
pub mod vps;

#[cfg(not(target_arch = "wasm32"))]
pub mod specs;

#[cfg(not(target_arch = "wasm32"))]
pub mod business_comparison;

//! Interface JSON du moteur de règles pur. Le serveur appelle directement les fonctions Rust.
use crate::{
    DomainError, accrual,
    assistance::{self, Handover, Member, Request, Scope},
    blocks, coverage,
    duration::{self, Period, ScheduleDay},
    holidays::{self, Existing, Holiday, Years},
    ledger::{self, Entry, Policy},
    rights::{self, Adjustment, Credit},
    state::{self, Action, Status},
    workflow,
};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Call {
    BuildApprovalChain(workflow::BuildChainInput),
    SimulateCoverage(Box<coverage::CoverageInput>),
    MergeCoverageResults(Vec<coverage::CoverageResult>),
    MinimumRequiredForTeamSlot(coverage::CoverageTeam, usize),
    MergeConsecutiveRequests(Vec<blocks::Request>, i64),
    ContiguousBlockFor(blocks::Request, Vec<blocks::Request>, BTreeSet<NaiveDate>),
    BlockCalendarDays(NaiveDate, NaiveDate),
    BalanceAdjustmentDraft(Value),
    BalanceAdjustmentDecision(Value),
    SameBalanceAdjustmentPayload(Adjustment, Adjustment),
    LeaveEntitlementDraft(Value),
    LeaveEntitlementDecision(Value),
    CreditPreconditions(Credit),
    HolidayRangeError(Years),
    FrenchHolidays(Years, String),
    PlanFrenchHolidaySync(Vec<Existing>, Vec<Holiday>, Years),
    MonthlyAccrualPeriod(String),
    AccrualCatchupMonths(accrual::Catchup, String),
    ValidateAssistanceRange(Period),
    NearbyLeaveRanges(Period, NaiveDate),
    LeaveRangesOverlap(Period, Period),
    SummarizeBackupAvailability(Period, Box<Member>, Box<Member>),
    SameHandoverScope(Scope, Scope),
    ShouldInvalidateHandover(Request, Request),
    EffectiveHandoverStatus(Handover, Request),
    CanRequestHandover(Request, NaiveDate),
    CanRespondToHandover(Handover, Request, NaiveDate),
    DefaultSchedule,
    ValidateParts(Period),
    ComputeDuration(Period, Vec<ScheduleDay>, BTreeSet<NaiveDate>),
    NextStatus(Status, Action),
    IsActive(Status),
    IsEditable(Status),
    HasStarted(NaiveDate, NaiveDate),
    DirectLeaveReason(bool, Option<Vec<String>>),
    ValidateEntry(Entry),
    Summarize(Vec<Entry>),
    CheckSufficiency(f64, f64, Policy),
    IsUnfundedFutureExercise(f64, i32, i32),
    CarryoverLimitError(Option<f64>),
    ComputeCloseout(f64, Option<f64>),
    PlanSettlement(f64, f64, Option<f64>, f64),
    CalculateProjection(f64, f64, f64, Option<f64>),
}

fn encode<T: Serialize>(result: Result<T, DomainError>) -> Vec<u8> {
    serde_json::to_vec(&result).expect("réponse sérialisable")
}

pub fn dispatch(bytes: &[u8]) -> Vec<u8> {
    use Call::*;
    let Ok(call) = serde_json::from_slice::<Call>(bytes) else {
        return encode::<()>(Err(DomainError::new("invalid_input", "Paramètres de calcul invalides.")));
    };
    match call {
        BuildApprovalChain(input) => encode(workflow::build_approval_chain(input)),
        SimulateCoverage(input) => encode(coverage::simulate_coverage(*input)),
        MergeCoverageResults(results) => encode(Ok(coverage::merge_coverage_results(results))),
        MinimumRequiredForTeamSlot(team, scheduled) => {
            encode(Ok(coverage::minimum_required_for_team_slot(&team, scheduled)))
        }
        MergeConsecutiveRequests(rows, gap) => encode(Ok(blocks::merge(rows, gap, |_, _| true))),
        ContiguousBlockFor(current, others, worked) => encode(Ok(blocks::contiguous(current, others, &worked))),
        BlockCalendarDays(a, b) => encode(Ok((b - a).num_days() + 1)),
        BalanceAdjustmentDraft(v) => encode(rights::adjustment(&v)),
        BalanceAdjustmentDecision(v) => encode(rights::adjustment_decision(&v)),
        SameBalanceAdjustmentPayload(a, b) => encode(Ok(a == b)),
        LeaveEntitlementDraft(v) => encode(rights::entitlement(&v)),
        LeaveEntitlementDecision(v) => encode(rights::decision(&v)),
        CreditPreconditions(c) => encode(Ok(match rights::check_credit(c) {
            Ok(()) => json!({"ok":true}),
            Err(e) => json!({"ok":false,"code":e.code,"message":e.message}),
        })),
        HolidayRangeError(range) => encode(Ok(range.error())),
        FrenchHolidays(range, zone) => encode(holidays::catalogue(range, &zone)),
        PlanFrenchHolidaySync(rows, expected, range) => encode(holidays::sync(&rows, &expected, range)),
        MonthlyAccrualPeriod(date) => encode(accrual::monthly(&date)),
        AccrualCatchupMonths(input, latest) => encode(accrual::months(input, &latest)),
        ValidateAssistanceRange(period) => encode(assistance::validate(period)),
        NearbyLeaveRanges(period, today) => encode(assistance::nearby(period, today)),
        LeaveRangesOverlap(a, b) => encode(Ok(assistance::overlap(a, b))),
        SummarizeBackupAvailability(period, requester, backup) => {
            encode(assistance::availability(period, &requester, &backup))
        }
        SameHandoverScope(a, b) => encode(Ok(a == b)),
        ShouldInvalidateHandover(before, after) => encode(Ok(after.invalidates_before(&before))),
        EffectiveHandoverStatus(handover, request) => encode(Ok(request.effective_status(&handover))),
        CanRequestHandover(request, today) => encode(Ok(request.can_request(today))),
        CanRespondToHandover(handover, request, today) => encode(Ok(request.can_respond(&handover, today))),
        DefaultSchedule => encode(Ok(duration::default_schedule())),
        ValidateParts(range) => encode(range.validate()),
        ComputeDuration(range, schedule, holidays) => encode(duration::compute(range, &schedule, &holidays)),
        NextStatus(status, action) => encode(Ok(status.next(action))),
        IsActive(status) => encode(Ok(status.active())),
        IsEditable(status) => encode(Ok(status.editable())),
        HasStarted(start, today) => encode(Ok(start <= today)),
        DirectLeaveReason(auto, permissions) => encode(Ok(state::direct_leave_reason(auto, permissions))),
        ValidateEntry(entry) => encode(entry.validate()),
        Summarize(entries) => encode(Ok(ledger::summarize(&entries))),
        CheckSufficiency(available, quantity, policy) => encode(Ok(ledger::check(available, quantity, policy))),
        IsUnfundedFutureExercise(entitled, year, current) => encode(Ok(year > current && entitled == 0.0)),
        CarryoverLimitError(n) => encode(Ok(ledger::carryover_limit_error(n))),
        ComputeCloseout(available, limit) => encode(Ok(ledger::closeout(available, limit))),
        PlanSettlement(q, debt, cap, carried) => encode(Ok(ledger::settle(q, debt, cap, carried))),
        CalculateProjection(balance, accrual, scenario, cap) => {
            encode(Ok(ledger::project(balance, accrual, scenario, cap)))
        }
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use std::cell::RefCell;

    // Un appel synchrone par instance, aucun pointeur fourni par l'appelant.
    thread_local! {
        static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn prepare(size: usize) -> *mut u8 {
        BUFFER.with_borrow_mut(|b| {
            b.resize(size, 0);
            b.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn run() -> *const u8 {
        BUFFER.with_borrow_mut(|b| {
            *b = super::dispatch(b);
            b.as_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn size() -> usize {
        BUFFER.with_borrow(Vec::len)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn wire_contract() {
        let run = |v: Value| serde_json::from_slice::<Value>(&dispatch(&serde_json::to_vec(&v).unwrap())).unwrap();
        assert_eq!(run(json!({"nextStatus":["CHANGES_REQUESTED","submit"]})), json!({"Ok":"PENDING"}));
        assert_eq!(run(json!({"nextStatus":["CANCELLED","approve"]})), json!({"Ok":null}));
        assert_eq!(run(json!({"validateEntry":{"type":"ADJUSTMENT","quantity":0}}))["Err"]["code"], "invalid_quantity");
        for bad in [json!({"nextStatus":["DRAFT","bad"]}), json!({"hasStarted":["2026-02-29","2026-03-01"]}), json!({})]
        {
            assert_eq!(run(bad)["Err"]["code"], "invalid_input");
        }
    }
}

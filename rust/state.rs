use serde::{Deserialize, Serialize};

#[derive(Debug, Copy, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Status {
    Draft,
    Pending,
    ChangesRequested,
    Approved,
    Rejected,
    CancellationPending,
    Cancelled,
    ShortenPending,
}

#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Submit,
    Approve,
    Reject,
    RequestChanges,
    Reopen,
    Cancel,
    RequestCancellation,
    ApproveCancellation,
    RejectCancellation,
    RequestShortening,
    ApproveShortening,
    RejectShortening,
    OffboardCancel,
}

impl Status {
    pub fn next(self, action: Action) -> Option<Self> {
        use Action::*;
        use Status::*;
        Some(match (self, action) {
            (Draft | ChangesRequested, Submit) => Pending,
            (Pending, Approve) => Approved,
            (Pending, Reject) => Rejected,
            (Pending, RequestChanges) => ChangesRequested,
            (ChangesRequested, Reopen) => Draft,
            (Draft | Pending | ChangesRequested, Cancel) => Cancelled,
            (Approved, RequestCancellation) => CancellationPending,
            (CancellationPending, ApproveCancellation) => Cancelled,
            (CancellationPending, RejectCancellation) => Approved,
            (Approved, RequestShortening) => ShortenPending,
            (ShortenPending, ApproveShortening | RejectShortening) => Approved,
            (Draft | Pending | ChangesRequested | Approved | CancellationPending | ShortenPending, OffboardCancel) => {
                Cancelled
            }
            _ => return None,
        })
    }

    pub fn active(self) -> bool {
        matches!(self, Self::Pending | Self::Approved | Self::CancellationPending | Self::ShortenPending)
    }

    pub fn editable(self) -> bool {
        matches!(self, Self::Draft | Self::ChangesRequested)
    }
}

pub fn direct_leave_reason(auto: bool, permissions: Option<Vec<String>>) -> Option<&'static str> {
    if permissions?.iter().any(|p| matches!(p.as_str(), "request.approve.team" | "request.approve.any")) {
        Some("responsibility")
    } else {
        auto.then_some("trust")
    }
}

#[cfg(test)]
mod tests {
    use super::{Action::*, Status::*};

    #[test]
    fn cancellation_and_shortening_require_approval() {
        assert_eq!(Approved.next(Cancel), None);
        let pending = Approved.next(RequestCancellation).unwrap();
        assert!(pending.active() && !pending.editable());
        assert_eq!(pending.next(RejectCancellation), Some(Approved));
        assert_eq!(pending.next(ApproveCancellation), Some(Cancelled));
        assert_eq!(Approved.next(RequestShortening).unwrap().next(ApproveShortening), Some(Approved));
    }

    #[test]
    fn terminal_states_are_immutable() {
        for status in [Cancelled, Rejected] {
            for action in [
                Submit,
                Approve,
                Reject,
                RequestChanges,
                Reopen,
                Cancel,
                RequestCancellation,
                ApproveCancellation,
                RejectCancellation,
                RequestShortening,
                ApproveShortening,
                RejectShortening,
                OffboardCancel,
            ] {
                assert_eq!(status.next(action), None);
            }
        }
    }
}

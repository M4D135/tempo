use serde::{Deserialize, Serialize};

pub const PRIVATE_REASON_READ_ACTION: &str = "leave_request.private_reason_read";
pub const TRANSFERRED_ON_OFFBOARD_EVENT: &str = "transferred_on_offboard";
pub const TRANSFER_REVERTED_EVENT: &str = "transfer_reverted";
pub const TRANSFER_REVERTED_ACTION: &str = "leave_request.transfer_reverted";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PrivateReasonChannel {
    Page,
    Api,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivateReasonAuthorInput {
    pub reader_id: String,
    pub request_user_id: String,
    pub event_types: Vec<String>,
}

pub fn is_private_reason_author(input: &PrivateReasonAuthorInput) -> bool {
    input.reader_id == input.request_user_id && !is_transferred_on_offboard(&input.event_types)
}

pub fn is_transferred_on_offboard(event_types: &[String]) -> bool {
    let mut pending: i32 = 0;
    for t in event_types {
        if t.as_str() == TRANSFERRED_ON_OFFBOARD_EVENT {
            pending += 1;
        } else if t.as_str() == TRANSFER_REVERTED_EVENT {
            pending -= 1;
        }
    }
    pending > 0
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestEvent {
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivateReasonRequest {
    pub user_id: String,
    pub events: Vec<RequestEvent>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all_fields = "camelCase", untagged)]
pub enum PrivateReasonSubject {
    Transferred { owner_id: Option<String>, holder_id: String, transferred: bool },
    Simple { owner_id: String },
}

pub fn private_reason_subject(request: &PrivateReasonRequest) -> PrivateReasonSubject {
    let types: Vec<String> = request.events.iter().map(|e| e.event_type.clone()).collect();
    if !is_transferred_on_offboard(&types) {
        return PrivateReasonSubject::Simple { owner_id: request.user_id.clone() };
    }
    let Some(transfer) = request.events.iter().find(|e| e.event_type == TRANSFERRED_ON_OFFBOARD_EVENT) else {
        return PrivateReasonSubject::Simple { owner_id: request.user_id.clone() };
    };
    let from = transfer
        .data
        .as_ref()
        .and_then(|d| d.get("fromUserId"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    PrivateReasonSubject::Transferred { owner_id: from, holder_id: request.user_id.clone(), transferred: true }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestTexts {
    #[serde(default)]
    pub public_comment: Option<String>,
    #[serde(default)]
    pub private_reason: Option<String>,
    #[serde(default)]
    pub handover_note: Option<String>,
}

fn blank(v: &Option<String>) -> bool {
    v.as_deref().is_none_or(|s| s.trim().is_empty())
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestTextsOnUpdateInput {
    pub transferred: bool,
    pub stored: RequestTexts,
    pub submitted: RequestTexts,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all_fields = "camelCase", untagged)]
pub enum RequestTextsUpdate {
    Ok { ok: bool, texts: RequestTexts },
    Err { ok: bool, reason: &'static str },
}

pub fn request_texts_on_update(input: &RequestTextsOnUpdateInput) -> RequestTextsUpdate {
    if !input.transferred {
        return RequestTextsUpdate::Ok { ok: true, texts: input.submitted.clone() };
    }
    if !blank(&input.submitted.private_reason) {
        return RequestTextsUpdate::Err { ok: false, reason: "inherited_private_reason" };
    }
    RequestTextsUpdate::Ok {
        ok: true,
        texts: RequestTexts {
            private_reason: input.stored.private_reason.clone(),
            public_comment: if blank(&input.submitted.public_comment) {
                input.stored.public_comment.clone()
            } else {
                input.submitted.public_comment.clone()
            },
            handover_note: if blank(&input.submitted.handover_note) {
                input.stored.handover_note.clone()
            } else {
                input.submitted.handover_note.clone()
            },
        },
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivateReasonDisclosureInput {
    pub is_owner: bool,
    pub can_view_all: bool,
    #[serde(default)]
    pub private_reason: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivateReasonDisclosure {
    pub visible: bool,
    pub audit: bool,
}

pub fn private_reason_disclosure(input: &PrivateReasonDisclosureInput) -> PrivateReasonDisclosure {
    if input.private_reason.as_deref().is_none_or(|s| s.trim().is_empty()) {
        return PrivateReasonDisclosure { visible: false, audit: false };
    }
    if input.is_owner {
        PrivateReasonDisclosure { visible: true, audit: false }
    } else if input.can_view_all {
        PrivateReasonDisclosure { visible: true, audit: true }
    } else {
        PrivateReasonDisclosure { visible: false, audit: false }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivateReasonReadKeyInput {
    pub organization_id: String,
    pub reader_id: String,
    pub request_id: String,
    pub day: String,
}

pub fn private_reason_read_key(input: &PrivateReasonReadKeyInput) -> String {
    format!(
        "tempo:private-reason-read:{}:{}:{}:{}",
        input.organization_id, input.reader_id, input.request_id, input.day
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferRepairSkipReason {
    AlreadyReverted,
    OriginNotFound,
    OriginOtherOrganization,
    OriginDeleted,
    HolderChanged,
    LedgerEntries,
    PendingApproval,
    Handover,
}

pub const TRANSFER_REPAIR_SKIP_REASONS: [TransferRepairSkipReason; 8] = [
    TransferRepairSkipReason::AlreadyReverted,
    TransferRepairSkipReason::OriginNotFound,
    TransferRepairSkipReason::OriginOtherOrganization,
    TransferRepairSkipReason::OriginDeleted,
    TransferRepairSkipReason::HolderChanged,
    TransferRepairSkipReason::LedgerEntries,
    TransferRepairSkipReason::PendingApproval,
    TransferRepairSkipReason::Handover,
];

#[derive(Clone, Debug, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct TransferRepairSkipCounts {
    pub already_reverted: u64,
    pub origin_not_found: u64,
    pub origin_other_organization: u64,
    pub origin_deleted: u64,
    pub holder_changed: u64,
    pub ledger_entries: u64,
    pub pending_approval: u64,
    pub handover: u64,
}

pub fn empty_skip_counts() -> TransferRepairSkipCounts {
    TransferRepairSkipCounts::default()
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferRepairOrigin {
    pub organization_id: String,
    pub deleted: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferredRequestFacts {
    pub organization_id: String,
    pub user_id: String,
    pub events: Vec<RequestEvent>,
    #[serde(default)]
    pub origin: Option<TransferRepairOrigin>,
    #[serde(default)]
    pub ledger_entries: u64,
    #[serde(default)]
    pub pending_approval_steps: u64,
    #[serde(default)]
    pub has_handover: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all_fields = "camelCase", untagged)]
pub enum TransferRepairDecision {
    Revert { action: &'static str, holder_id: String, author_id: String },
    Skip { action: &'static str, reason: TransferRepairSkipReason },
}

fn party(data: &Option<serde_json::Value>, key: &str) -> Option<String> {
    data.as_ref().and_then(|d| d.get(key)).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string)
}

fn transfers_of(events: &[RequestEvent]) -> Vec<&RequestEvent> {
    events.iter().filter(|e| e.event_type == TRANSFERRED_ON_OFFBOARD_EVENT).collect()
}

pub fn transfer_origin_id(events: &[RequestEvent]) -> Option<String> {
    transfers_of(events).first().and_then(|e| party(&e.data, "fromUserId"))
}

pub fn classify_transferred_request(facts: &TransferredRequestFacts) -> TransferRepairDecision {
    let skip = |reason: TransferRepairSkipReason| TransferRepairDecision::Skip { action: "skip", reason };
    let transfers = transfers_of(&facts.events);
    let author_id = transfer_origin_id(&facts.events);
    let types: Vec<String> = facts.events.iter().map(|e| e.event_type.clone()).collect();
    if !is_transferred_on_offboard(&types) || author_id.as_ref().is_some_and(|a| facts.user_id == *a) {
        return skip(TransferRepairSkipReason::AlreadyReverted);
    }
    let Some(author_id) = author_id else {
        return skip(TransferRepairSkipReason::OriginNotFound);
    };
    let Some(origin) = &facts.origin else {
        return skip(TransferRepairSkipReason::OriginNotFound);
    };
    if origin.organization_id != facts.organization_id {
        return skip(TransferRepairSkipReason::OriginOtherOrganization);
    }
    if origin.deleted {
        return skip(TransferRepairSkipReason::OriginDeleted);
    }
    if transfers.len() != 1 || party(&transfers[0].data, "toUserId").as_deref() != Some(facts.user_id.as_str()) {
        return skip(TransferRepairSkipReason::HolderChanged);
    }
    if facts.ledger_entries > 0 {
        return skip(TransferRepairSkipReason::LedgerEntries);
    }
    if facts.pending_approval_steps > 0 {
        return skip(TransferRepairSkipReason::PendingApproval);
    }
    if facts.has_handover {
        return skip(TransferRepairSkipReason::Handover);
    }
    TransferRepairDecision::Revert { action: "revert", holder_id: facts.user_id.clone(), author_id }
}

pub fn can_manage_protected_account(actor_is_super_admin: bool, target_is_super_admin: bool) -> bool {
    !target_is_super_admin || actor_is_super_admin
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ev(t: &str) -> RequestEvent {
        RequestEvent { event_type: t.to_string(), data: None }
    }
    fn evd(t: &str, data: serde_json::Value) -> RequestEvent {
        RequestEvent { event_type: t.to_string(), data: Some(data) }
    }
    fn transfer(from: serde_json::Value, to: serde_json::Value) -> RequestEvent {
        evd("transferred_on_offboard", json!({ "fromUserId": from, "toUserId": to }))
    }
    fn reverted(from: &str, to: &str) -> RequestEvent {
        evd("transfer_reverted", json!({ "fromUserId": from, "toUserId": to }))
    }
    fn strs(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }
    fn disc(owner: bool, all: bool, r: Option<&str>) -> PrivateReasonDisclosure {
        private_reason_disclosure(&PrivateReasonDisclosureInput {
            is_owner: owner,
            can_view_all: all,
            private_reason: r.map(str::to_string),
        })
    }
    fn texts(c: Option<&str>, r: Option<&str>, h: Option<&str>) -> RequestTexts {
        RequestTexts {
            public_comment: c.map(str::to_string),
            private_reason: r.map(str::to_string),
            handover_note: h.map(str::to_string),
        }
    }
    fn facts(over: impl FnOnce(&mut TransferredRequestFacts)) -> TransferredRequestFacts {
        let mut f = TransferredRequestFacts {
            organization_id: "org".into(),
            user_id: "chef".into(),
            events: vec![ev("created"), ev("approved"), transfer(json!("partant"), json!("chef"))],
            origin: Some(TransferRepairOrigin { organization_id: "org".into(), deleted: false }),
            ledger_entries: 0,
            pending_approval_steps: 0,
            has_handover: false,
        };
        over(&mut f);
        f
    }
    fn skip(r: TransferRepairSkipReason) -> TransferRepairDecision {
        TransferRepairDecision::Skip { action: "skip", reason: r }
    }

    #[test]
    fn disclosure() {
        assert_eq!(disc(true, false, Some("Rendez-vous")), PrivateReasonDisclosure { visible: true, audit: false });
        assert_eq!(disc(true, true, Some("Rendez-vous")), PrivateReasonDisclosure { visible: true, audit: false });
        assert_eq!(disc(false, true, Some("Rendez-vous")), PrivateReasonDisclosure { visible: true, audit: true });
        assert_eq!(disc(false, false, Some("Rendez-vous")), PrivateReasonDisclosure { visible: false, audit: false });
        for r in [None, Some(""), Some("   ")] {
            assert_eq!(disc(false, true, r), PrivateReasonDisclosure { visible: false, audit: false });
        }
    }

    #[test]
    fn author_and_transferred() {
        assert!(is_private_reason_author(&PrivateReasonAuthorInput {
            reader_id: "moi".into(),
            request_user_id: "moi".into(),
            event_types: strs(&["created", "submitted"])
        }));
        assert!(!is_private_reason_author(&PrivateReasonAuthorInput {
            reader_id: "autre".into(),
            request_user_id: "moi".into(),
            event_types: vec![]
        }));
        assert!(!is_private_reason_author(&PrivateReasonAuthorInput {
            reader_id: "chef".into(),
            request_user_id: "chef".into(),
            event_types: strs(&["created", "transferred_on_offboard"])
        }));
        assert!(is_transferred_on_offboard(&strs(&["created", "transferred_on_offboard"])));
        assert!(!is_transferred_on_offboard(&strs(&["created"])));
        assert!(!is_transferred_on_offboard(&strs(&["transfer_reverted", "transferred_on_offboard"])));
        assert!(is_transferred_on_offboard(&strs(&[
            "transferred_on_offboard",
            "transferred_on_offboard",
            "transfer_reverted"
        ])));
    }

    #[test]
    fn update_texts() {
        let stored = texts(Some("Ancien"), Some("Ancien motif"), Some("Ancienne consigne"));
        let submitted = texts(None, Some("Nouveau motif"), None);
        assert_eq!(
            request_texts_on_update(&RequestTextsOnUpdateInput {
                transferred: false,
                stored,
                submitted: submitted.clone()
            }),
            RequestTextsUpdate::Ok { ok: true, texts: submitted }
        );
        let stored = texts(Some("Commentaire du partant"), Some("Motif du partant"), Some("Consigne du partant"));
        assert_eq!(
            request_texts_on_update(&RequestTextsOnUpdateInput {
                transferred: true,
                stored: stored.clone(),
                submitted: texts(None, None, Some("  "))
            }),
            RequestTextsUpdate::Ok { ok: true, texts: stored.clone() }
        );
        assert_eq!(
            request_texts_on_update(&RequestTextsOnUpdateInput {
                transferred: true,
                stored: stored.clone(),
                submitted: texts(Some("Le mien"), Some(""), Some("La mienne"))
            }),
            RequestTextsUpdate::Ok {
                ok: true,
                texts: texts(Some("Le mien"), Some("Motif du partant"), Some("La mienne"))
            }
        );
        assert_eq!(
            request_texts_on_update(&RequestTextsOnUpdateInput {
                transferred: true,
                stored: stored.clone(),
                submitted: texts(None, Some("Mon motif"), None)
            }),
            RequestTextsUpdate::Err { ok: false, reason: "inherited_private_reason" }
        );
        let mut s2 = stored.clone();
        s2.private_reason = None;
        assert_eq!(
            request_texts_on_update(&RequestTextsOnUpdateInput {
                transferred: true,
                stored: s2,
                submitted: texts(None, Some("Mon motif"), None)
            }),
            RequestTextsUpdate::Err { ok: false, reason: "inherited_private_reason" }
        );
    }

    #[test]
    fn subject() {
        assert_eq!(
            private_reason_subject(&PrivateReasonRequest { user_id: "moi".into(), events: vec![ev("created")] }),
            PrivateReasonSubject::Simple { owner_id: "moi".into() }
        );
        assert_eq!(
            private_reason_subject(&PrivateReasonRequest {
                user_id: "chef".into(),
                events: vec![
                    ev("created"),
                    transfer(json!("partant"), json!("chef")),
                    transfer(json!("chef"), json!("autre"))
                ]
            }),
            PrivateReasonSubject::Transferred {
                owner_id: Some("partant".into()),
                holder_id: "chef".into(),
                transferred: true
            }
        );
        assert_eq!(
            private_reason_subject(&PrivateReasonRequest {
                user_id: "chef".into(),
                events: vec![evd("transferred_on_offboard", serde_json::Value::Null)]
            }),
            PrivateReasonSubject::Transferred { owner_id: None, holder_id: "chef".into(), transferred: true }
        );
        assert_eq!(
            private_reason_subject(&PrivateReasonRequest {
                user_id: "partant".into(),
                events: vec![transfer(json!("partant"), json!("chef")), reverted("chef", "partant")]
            }),
            PrivateReasonSubject::Simple { owner_id: "partant".into() }
        );
    }

    #[test]
    fn read_key() {
        let base = PrivateReasonReadKeyInput {
            organization_id: "org".into(),
            reader_id: "reader".into(),
            request_id: "request".into(),
            day: "2031-03-04".into(),
        };
        let k = private_reason_read_key(&base);
        assert_eq!(k, "tempo:private-reason-read:org:reader:request:2031-03-04");
        let mut v = base.clone();
        v.reader_id = "other".into();
        assert_ne!(private_reason_read_key(&v), k);
        v = base.clone();
        v.request_id = "other".into();
        assert_ne!(private_reason_read_key(&v), k);
        v = base.clone();
        v.day = "2031-03-05".into();
        assert_ne!(private_reason_read_key(&v), k);
        v = base.clone();
        v.organization_id = "other".into();
        assert_ne!(private_reason_read_key(&v), k);
    }

    #[test]
    fn repair_revert_and_origin() {
        assert_eq!(
            classify_transferred_request(&facts(|_| {})),
            TransferRepairDecision::Revert { action: "revert", holder_id: "chef".into(), author_id: "partant".into() }
        );
        assert_eq!(transfer_origin_id(&facts(|_| {}).events).as_deref(), Some("partant"));
        assert_eq!(
            transfer_origin_id(&[transfer(json!("partant"), json!("chef")), transfer(json!("chef"), json!("autre"))])
                .as_deref(),
            Some("partant")
        );
        assert_eq!(transfer_origin_id(&[evd("transferred_on_offboard", serde_json::Value::Null)]), None);
        assert_eq!(transfer_origin_id(&[transfer(json!(""), json!("chef"))]), None);
        assert_eq!(transfer_origin_id(&[transfer(json!(42), json!("chef"))]), None);
        assert_eq!(transfer_origin_id(&[ev("created")]), None);
    }

    #[test]
    fn repair_skips() {
        assert_eq!(
            classify_transferred_request(&facts(|f| {
                f.user_id = "partant".into();
                f.events = vec![transfer(json!("partant"), json!("chef")), reverted("chef", "partant")];
            })),
            skip(TransferRepairSkipReason::AlreadyReverted)
        );
        assert_eq!(
            classify_transferred_request(&facts(|f| f.user_id = "partant".into())),
            skip(TransferRepairSkipReason::AlreadyReverted)
        );
        assert_eq!(
            classify_transferred_request(&facts(|f| {
                f.user_id = "partant".into();
                f.events = vec![reverted("chef", "partant"), transfer(json!("partant"), json!("chef"))];
            })),
            skip(TransferRepairSkipReason::AlreadyReverted)
        );
        assert_eq!(
            classify_transferred_request(&facts(|f| f.origin = None)),
            skip(TransferRepairSkipReason::OriginNotFound)
        );
        assert_eq!(
            classify_transferred_request(&facts(|f| f.events = vec![transfer(serde_json::Value::Null, json!("chef"))])),
            skip(TransferRepairSkipReason::OriginNotFound)
        );
        assert_eq!(
            classify_transferred_request(&facts(
                |f| f.origin = Some(TransferRepairOrigin { organization_id: "autre-org".into(), deleted: false })
            )),
            skip(TransferRepairSkipReason::OriginOtherOrganization)
        );
        assert_eq!(
            classify_transferred_request(&facts(
                |f| f.origin = Some(TransferRepairOrigin { organization_id: "org".into(), deleted: true })
            )),
            skip(TransferRepairSkipReason::OriginDeleted)
        );
        assert_eq!(
            classify_transferred_request(&facts(|f| f.user_id = "autre".into())),
            skip(TransferRepairSkipReason::HolderChanged)
        );
        assert_eq!(
            classify_transferred_request(&facts(
                |f| f.events = vec![transfer(json!("partant"), serde_json::Value::Null)]
            )),
            skip(TransferRepairSkipReason::HolderChanged)
        );
        assert_eq!(
            classify_transferred_request(&facts(|f| {
                f.user_id = "autre".into();
                f.events = vec![transfer(json!("partant"), json!("chef")), transfer(json!("chef"), json!("autre"))];
            })),
            skip(TransferRepairSkipReason::HolderChanged)
        );
        assert_eq!(
            classify_transferred_request(&facts(|f| {
                f.events = vec![
                    transfer(json!("partant"), json!("chef")),
                    transfer(json!("chef"), json!("autre")),
                    transfer(json!("autre"), json!("chef")),
                ];
            })),
            skip(TransferRepairSkipReason::HolderChanged)
        );
        assert_eq!(
            classify_transferred_request(&facts(|f| f.ledger_entries = 1)),
            skip(TransferRepairSkipReason::LedgerEntries)
        );
        assert_eq!(
            classify_transferred_request(&facts(|f| f.pending_approval_steps = 2)),
            skip(TransferRepairSkipReason::PendingApproval)
        );
        assert_eq!(
            classify_transferred_request(&facts(|f| f.has_handover = true)),
            skip(TransferRepairSkipReason::Handover)
        );
    }

    #[test]
    fn skip_counts_and_protection() {
        assert_eq!(empty_skip_counts(), TransferRepairSkipCounts::default());
        assert_eq!(TRANSFER_REPAIR_SKIP_REASONS.len(), 8);
        assert!(!can_manage_protected_account(false, true));
        assert!(can_manage_protected_account(false, false));
        assert!(can_manage_protected_account(true, true));
        assert!(can_manage_protected_account(true, false));
    }
}

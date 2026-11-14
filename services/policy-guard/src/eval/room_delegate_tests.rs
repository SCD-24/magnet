//! Room delegation evaluation tests.

use serde_json::{json, Value};

use super::super::{AgentMode, Outcome, RiskClass};
use super::*;
use crate::config::{DELEGATE_TOOL_REF, MAX_DELEGATION_DEPTH};

const LEAD: &str = "LEAD";
const MEMBER: &str = "MEMBER";
const OUTSIDER: &str = "OUTSIDER";

/// The inputs a test varies; everything else is a fixed untainted normal-mode delegation.
struct Case {
    sender: &'static str,
    taint: Vec<String>,
    targets: Vec<String>,
    depth: i32,
    lead: Option<&'static str>,
    members: Vec<String>,
    in_room: bool,
    parent_in_room: bool,
}

impl Case {
    /// The lead of a room `[LEAD, MEMBER]` delegating, with an empty `can_delegate_to`.
    fn room() -> Self {
        Self {
            sender: LEAD,
            taint: vec![],
            targets: vec![],
            depth: 0,
            lead: Some(LEAD),
            members: vec![LEAD.to_string(), MEMBER.to_string()],
            in_room: true,
            parent_in_room: false,
        }
    }

    /// A delegation outside any room, by a task not delegated from one.
    fn one_to_one() -> Self {
        Self {
            in_room: false,
            targets: vec![MEMBER.to_string()],
            ..Self::room()
        }
    }

    fn eval(&self, recipient: &Recipient<'_>) -> Decision {
        let args: Value = json!({ "recipient_agent_id": MEMBER, "task_sha256": "0".repeat(64) });
        let ctx = EvalCtx {
            agent_id: self.sender,
            tool_ref: DELEGATE_TOOL_REF,
            destination: "",
            host: None,
            arguments: &args,
            taint: &self.taint,
            justification: "",
            mode: AgentMode::Normal,
            risk: RiskClass::WriteReversible,
            allowed_domains: &[],
            credential_handle: "",
            destination_arg: "",
            grant: None,
            rules: &[],
            approved: false,
            control_held_by_user: false,
            unattended: false,
            restart: None,
        };
        let room = DelegationRoom {
            lead: self.lead,
            members: &self.members,
        };
        let facts = RoomDelegationFacts {
            room: self.in_room.then_some(room),
            parent_in_room: self.parent_in_room,
        };
        evaluate_room_delegate(&ctx, recipient, &self.targets, self.depth, &facts)
    }
}

fn verdict(d: &Decision) -> (Outcome, &str, &str) {
    (d.outcome, d.stage.as_str(), d.reason.as_str())
}

fn blocked(reason: &str) -> (Outcome, &str, &str) {
    (Outcome::Block, "hard_rules", reason)
}

#[test]
fn lead_may_delegate_to_a_member_without_can_delegate_to() {
    let d = Case::room().eval(&Recipient::Owned(MEMBER));
    assert_eq!(verdict(&d), (Outcome::Allow, "grant", "delegate_allow"));
}

#[test]
fn non_lead_is_blocked() {
    let mut c = Case::room();
    c.sender = MEMBER;
    c.targets = vec![LEAD.to_string()];
    let d = c.eval(&Recipient::Owned(LEAD));
    assert_eq!(verdict(&d), blocked(REASON_ROOM_DELEGATE_NOT_LEAD));
    c.lead = None;
    let d = c.eval(&Recipient::Owned(LEAD));
    assert_eq!(verdict(&d), blocked(REASON_ROOM_DELEGATE_NOT_LEAD));
}

#[test]
fn non_member_self_and_invalid_targets_are_blocked() {
    let mut c = Case::room();
    c.targets = vec![OUTSIDER.to_string(), LEAD.to_string()];
    for r in [
        Recipient::Owned(OUTSIDER),
        Recipient::Owned(LEAD),
        Recipient::NotOwned(MEMBER),
        Recipient::Invalid,
    ] {
        assert_eq!(
            verdict(&c.eval(&r)),
            blocked(REASON_ROOM_DELEGATE_NOT_MEMBER)
        );
    }
}

#[test]
fn task_delegated_out_of_a_room_cannot_delegate() {
    let mut c = Case::one_to_one();
    c.parent_in_room = true;
    let d = c.eval(&Recipient::Owned(MEMBER));
    assert_eq!(verdict(&d), blocked(REASON_ROOM_DELEGATION_DEPTH_EXCEEDED));
}

#[test]
fn room_task_whose_parent_is_a_room_task_follows_the_room_rule() {
    let mut c = Case::room();
    c.parent_in_room = true;
    let d = c.eval(&Recipient::Owned(MEMBER));
    assert_eq!(d.outcome, Outcome::Allow);
}

#[test]
fn room_delegation_keeps_depth_and_taint() {
    let mut c = Case::room();
    c.depth = MAX_DELEGATION_DEPTH;
    let d = c.eval(&Recipient::Owned(MEMBER));
    assert_eq!(verdict(&d), blocked("delegation_depth_exceeded"));
    let mut c = Case::room();
    c.taint = vec!["web".to_string()];
    let d = c.eval(&Recipient::Owned(MEMBER));
    assert_eq!(verdict(&d), (Outcome::Ask, "taint", "tainted_input"));
}

#[test]
fn one_to_one_delegation_is_unchanged() {
    let mut c = Case::one_to_one();
    assert_eq!(c.eval(&Recipient::Owned(MEMBER)).outcome, Outcome::Allow);
    let d = c.eval(&Recipient::Owned(OUTSIDER));
    assert_eq!(verdict(&d), blocked("delegate_target_not_allowed"));
    c.depth = MAX_DELEGATION_DEPTH;
    let d = c.eval(&Recipient::Owned(MEMBER));
    assert_eq!(verdict(&d), blocked("delegation_depth_exceeded"));
    c.depth = MAX_DELEGATION_DEPTH - 1;
    assert_eq!(c.eval(&Recipient::Owned(MEMBER)).outcome, Outcome::Allow);
}

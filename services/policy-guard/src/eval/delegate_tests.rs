//! Delegation evaluation tests.

use serde_json::{json, Value};

use super::super::{
    lift_handoff, AgentMode, Outcome, RiskClass, Rule, RuleMode, Scope, REASON_HANDOFF_LIFTED,
};
use super::*;
use crate::config::{GateMode, DELEGATE_TOOL_REF};

const SENDER: &str = "SENDER";
const TARGET: &str = "TARGET";

/// The inputs a test varies; everything else is a fixed untainted normal-mode delegation.
struct Case {
    args: Value,
    taint: Vec<String>,
    rules: Vec<Rule>,
    targets: Vec<String>,
    depth: i32,
}

impl Case {
    fn new() -> Self {
        Self {
            args: json!({
                "acceptance_criteria_sha256": null,
                "recipient_agent_id": TARGET,
                "task_sha256": "0".repeat(64),
            }),
            taint: vec![],
            rules: vec![],
            targets: vec![TARGET.to_string()],
            depth: 0,
        }
    }

    fn eval(&self, recipient: &Recipient<'_>) -> Decision {
        let ctx = EvalCtx {
            agent_id: SENDER,
            tool_ref: DELEGATE_TOOL_REF,
            destination: "",
            host: None,
            arguments: &self.args,
            taint: &self.taint,
            justification: "",
            mode: AgentMode::Normal,
            risk: RiskClass::WriteReversible,
            allowed_domains: &[],
            credential_handle: "",
            destination_arg: "",
            grant: None,
            rules: &self.rules,
            approved: false,
            control_held_by_user: false,
            unattended: false,
            restart: None,
        };
        evaluate_delegate(&ctx, recipient, &self.targets, self.depth)
    }
}

fn verdict(d: &Decision) -> (Outcome, &str, &str) {
    (d.outcome, d.stage.as_str(), d.reason.as_str())
}

#[test]
fn allowed_target_is_allowed() {
    let d = Case::new().eval(&Recipient::Owned(TARGET));
    assert_eq!(verdict(&d), (Outcome::Allow, "grant", "delegate_allow"));
}

#[test]
fn recipient_outside_can_delegate_to_is_blocked() {
    let mut c = Case::new();
    let d = c.eval(&Recipient::Owned("OTHER"));
    let blocked = (Outcome::Block, "hard_rules", "delegate_target_not_allowed");
    assert_eq!(verdict(&d), blocked);
    c.targets.clear();
    assert_eq!(verdict(&c.eval(&Recipient::Owned(TARGET))), blocked);
}

#[test]
fn message_hard_rules_apply_first() {
    let mut c = Case::new();
    c.targets.push(SENDER.to_string());
    let d = c.eval(&Recipient::Owned(SENDER));
    assert_eq!(d.reason, "recipient_is_sender");
    assert_eq!(
        c.eval(&Recipient::NotOwned(TARGET)).reason,
        "recipient_not_owned"
    );
    assert_eq!(c.eval(&Recipient::Invalid).reason, "destination_invalid");
}

#[test]
fn depth_beyond_the_limit_is_blocked() {
    let mut c = Case::new();
    c.depth = MAX_DELEGATION_DEPTH - 1;
    assert_eq!(c.eval(&Recipient::Owned(TARGET)).outcome, Outcome::Allow);
    c.depth = MAX_DELEGATION_DEPTH;
    let d = c.eval(&Recipient::Owned(TARGET));
    let blocked = (Outcome::Block, "hard_rules", "delegation_depth_exceeded");
    assert_eq!(verdict(&d), blocked);
}

#[test]
fn tainted_task_asks() {
    let mut c = Case::new();
    c.taint = vec!["web".to_string()];
    let d = c.eval(&Recipient::Owned(TARGET));
    assert_eq!(verdict(&d), (Outcome::Ask, "taint", "tainted_input"));
}

#[test]
fn always_ask_rule_asks() {
    let mut c = Case::new();
    c.rules.push(Rule {
        scope: Scope::Tool,
        scope_ref: Some(DELEGATE_TOOL_REF.to_string()),
        conditions: json!({}),
        mode: RuleMode::Allow,
        always_ask: true,
        expired: false,
    });
    let d = c.eval(&Recipient::Owned(TARGET));
    assert_eq!(verdict(&d), (Outcome::Ask, "always_ask", "always_ask_rule"));
}

fn tool_rule(mode: RuleMode, always_ask: bool) -> Rule {
    Rule {
        scope: Scope::Tool,
        scope_ref: Some(DELEGATE_TOOL_REF.to_string()),
        conditions: json!({}),
        mode,
        always_ask,
        expired: false,
    }
}

/// A tainted delegation with the changes `f` makes, in `gate`: the evaluation, then the lift.
fn tainted_in(gate: GateMode, f: impl FnOnce(&mut Case)) -> Decision {
    let mut c = Case::new();
    c.taint = vec!["web".to_string()];
    f(&mut c);
    lift_handoff(gate, c.eval(&Recipient::Owned(TARGET)))
}

#[test]
fn enforce_lifts_the_taint_ask_and_off_and_shadow_do_not() {
    let d = tainted_in(GateMode::Enforce, |_| {});
    let lifted = (Outcome::Allow, "taint", REASON_HANDOFF_LIFTED);
    assert_eq!(verdict(&d), lifted);
    for gate in [GateMode::Off, GateMode::Shadow] {
        let d = tainted_in(gate, |_| {});
        assert_eq!(verdict(&d), (Outcome::Ask, "taint", "tainted_input"));
    }
}

#[test]
fn enforce_keeps_rules_and_collaboration_limits_on_a_tainted_delegation() {
    let gate = GateMode::Enforce;
    let d = tainted_in(gate, |c| c.rules = vec![tool_rule(RuleMode::Ask, false)]);
    assert_eq!((d.outcome, d.stage.as_str()), (Outcome::Ask, "user_rules"));
    let d = tainted_in(gate, |c| c.rules = vec![tool_rule(RuleMode::Deny, false)]);
    assert_eq!(
        (d.outcome, d.stage.as_str()),
        (Outcome::Block, "user_rules")
    );
    let d = tainted_in(gate, |c| c.rules = vec![tool_rule(RuleMode::Allow, true)]);
    assert_eq!((d.outcome, d.stage.as_str()), (Outcome::Ask, "always_ask"));
    let d = tainted_in(gate, |c| c.targets.clear());
    assert_eq!(d.reason, "delegate_target_not_allowed");
    let d = tainted_in(gate, |c| c.depth = MAX_DELEGATION_DEPTH);
    assert_eq!(d.reason, "delegation_depth_exceeded");
}

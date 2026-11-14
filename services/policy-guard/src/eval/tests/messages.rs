use super::*;
use crate::config::GateMode;
use crate::eval::room_chain::{ChainScope, RoomChainFacts, TaskRoom, REASON_ROOM_CHAIN_APPROVED};

const MSG_TOOL: &str = "magnet.send_agent_message";

fn eval_msg(
    c: &Case,
    recipient: &Recipient<'_>,
    taint: &[String],
    mode: AgentMode,
    approved: bool,
) -> Decision {
    eval_msg_unattended(c, recipient, (taint, mode, approved), false)
}

fn eval_msg_unattended(
    c: &Case,
    recipient: &Recipient<'_>,
    (taint, mode, approved): (&[String], AgentMode, bool),
    unattended: bool,
) -> Decision {
    let ctx = msg_ctx(c, (taint, mode, approved), unattended);
    evaluate_message(&ctx, recipient, None)
}

fn msg_ctx<'a>(
    c: &'a Case,
    (taint, mode, approved): (&'a [String], AgentMode, bool),
    unattended: bool,
) -> EvalCtx<'a> {
    EvalCtx {
        agent_id: "SENDER",
        tool_ref: MSG_TOOL,
        destination: "",
        host: None,
        arguments: &c.args,
        taint,
        justification: "",
        mode,
        risk: RiskClass::WriteReversible,
        allowed_domains: &[],
        credential_handle: "",
        destination_arg: "",
        grant: None,
        rules: &c.rules,
        approved,
        control_held_by_user: false,
        unattended,
        restart: None,
    }
}

fn msg(c: &Case, recipient: &Recipient<'_>) -> Decision {
    eval_msg(c, recipient, &[], AgentMode::Normal, false)
}

#[test]
fn message_owned_allows_by_default() {
    let d = msg(&Case::new(), &Recipient::Owned("OTHER"));
    assert_eq!(stage_of(&d), (Outcome::Allow, "grant"));
    assert_eq!(d.reason, "message_allow");
}

#[test]
fn message_hard_blocks() {
    let c = Case::new();
    let d = msg(&c, &Recipient::Owned("SENDER"));
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "recipient_is_sender");
    let d = msg(&c, &Recipient::NotOwned("X"));
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "recipient_not_owned");
    let d = msg(&c, &Recipient::Invalid);
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "destination_invalid");
}

#[test]
fn message_rules_tighten() {
    let mut c = Case::new();
    c.rules
        .push(rule(RuleMode::Ask, Scope::Tool, Some(MSG_TOOL)));
    let r = Recipient::Owned("OTHER");
    assert_eq!(stage_of(&msg(&c, &r)), (Outcome::Ask, "user_rules"));
    let d = eval_msg(&c, &r, &[], AgentMode::Normal, true);
    assert_eq!(d.outcome, Outcome::Allow);
    c.rules = vec![rule(RuleMode::Deny, Scope::Tool, Some(MSG_TOOL))];
    assert_eq!(stage_of(&msg(&c, &r)), (Outcome::Block, "user_rules"));
}

#[test]
fn message_mode_and_taint_tighten() {
    let c = Case::new();
    let r = Recipient::Owned("OTHER");
    let d = eval_msg(&c, &r, &[], AgentMode::Proactive, false);
    assert_eq!(stage_of(&d), (Outcome::Block, "mode"));
    let taint = vec!["web".to_string()];
    let d = eval_msg(&c, &r, &taint, AgentMode::Normal, false);
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
}

#[test]
fn c1_c2_tainted_message_asks_and_untainted_control_is_allowed() {
    let c = Case::new();
    let r = Recipient::Owned("OTHER");
    let taint = vec!["web".to_string()];
    let d = eval_msg(&c, &r, &taint, AgentMode::Normal, false);
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
    let d = eval_msg(&c, &r, &[], AgentMode::Normal, false);
    assert_eq!(stage_of(&d), (Outcome::Allow, "grant"));
    assert_eq!(d.reason, "message_allow");
}

#[test]
fn c3_an_allow_rule_does_not_loosen_the_taint_ask() {
    let mut c = Case::new();
    c.rules
        .push(rule(RuleMode::Allow, Scope::Tool, Some(MSG_TOOL)));
    let r = Recipient::Owned("OTHER");
    let d = eval_msg(&c, &r, &[], AgentMode::Normal, false);
    assert_eq!(stage_of(&d), (Outcome::Allow, "user_rules"));
    let taint = vec!["web".to_string()];
    let d = eval_msg(&c, &r, &taint, AgentMode::Normal, false);
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn c4_proactive_mode_wins_over_taint() {
    let c = Case::new();
    let r = Recipient::Owned("OTHER");
    let taint = vec!["web".to_string()];
    let d = eval_msg(&c, &r, &taint, AgentMode::Proactive, false);
    assert_eq!(stage_of(&d), (Outcome::Block, "mode"));
}

#[test]
fn c7_unattended_tainted_message_asks_it_is_not_blocked_as_high_risk() {
    // A message is a reversible write, so hard::unattended (high risk only) does not apply: the
    // taint ASK stands and record.rs gives the unattended approval its fixed 24 h lifetime.
    let c = Case::new();
    let r = Recipient::Owned("OTHER");
    let taint = vec!["web".to_string()];
    let d = eval_msg_unattended(&c, &r, (&taint, AgentMode::Normal, false), true);
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
    let d = eval_msg_unattended(&c, &r, (&[], AgentMode::Normal, false), true);
    assert_eq!(stage_of(&d), (Outcome::Allow, "grant"));
}

const ROOM: &str = "ROOM";
const CHAIN: &str = "CHAIN";
const USER: &str = "USER";

fn members() -> Vec<String> {
    vec!["SENDER".to_string(), "OTHER".to_string()]
}

/// The task's place (user `USER`, room `ROOM`, chain `CHAIN`) with a live scope for exactly it.
fn chain_facts(members: &[String]) -> RoomChainFacts<'_> {
    RoomChainFacts {
        task: TaskRoom {
            user_id: USER,
            room_id: ROOM,
            chain_id: CHAIN,
            members,
        },
        scope: Some(ChainScope {
            user_id: USER,
            room_id: ROOM,
            chain_id: CHAIN,
            expired: false,
        }),
    }
}

fn eval_chain(c: &Case, r: &Recipient<'_>, facts: &RoomChainFacts<'_>) -> Decision {
    let taint = vec!["web".to_string()];
    let ctx = msg_ctx(c, (&taint, AgentMode::Normal, false), false);
    evaluate_message(&ctx, r, Some(facts))
}

fn assert_taint_ask(d: &Decision) {
    assert_eq!(stage_of(d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn room_chain_scope_allows_a_tainted_message_to_a_room_member() {
    let m = members();
    let d = eval_chain(&Case::new(), &Recipient::Owned("OTHER"), &chain_facts(&m));
    assert_eq!(stage_of(&d), (Outcome::Allow, "taint"));
    assert_eq!(d.reason, REASON_ROOM_CHAIN_APPROVED);
}

#[test]
fn room_chain_scope_of_another_chain_asks() {
    let m = members();
    let mut f = chain_facts(&m);
    f.task.chain_id = "OTHER_CHAIN";
    assert_taint_ask(&eval_chain(&Case::new(), &Recipient::Owned("OTHER"), &f));
}

#[test]
fn room_chain_scope_of_another_room_asks() {
    let m = members();
    let mut f = chain_facts(&m);
    f.task.room_id = "OTHER_ROOM";
    assert_taint_ask(&eval_chain(&Case::new(), &Recipient::Owned("OTHER"), &f));
}

#[test]
fn room_chain_scope_asks_for_a_recipient_outside_the_room() {
    let m = members();
    let d = eval_chain(
        &Case::new(),
        &Recipient::Owned("OUTSIDER"),
        &chain_facts(&m),
    );
    assert_taint_ask(&d);
}

#[test]
fn room_chain_scope_of_another_user_asks() {
    let m = members();
    let mut f = chain_facts(&m);
    f.task.user_id = "OTHER_USER";
    assert_taint_ask(&eval_chain(&Case::new(), &Recipient::Owned("OTHER"), &f));
}

#[test]
fn room_chain_expired_or_missing_scope_asks() {
    let m = members();
    let mut f = chain_facts(&m);
    f.scope = f.scope.map(|s| ChainScope { expired: true, ..s });
    assert_taint_ask(&eval_chain(&Case::new(), &Recipient::Owned("OTHER"), &f));
    f.scope = None;
    assert_taint_ask(&eval_chain(&Case::new(), &Recipient::Owned("OTHER"), &f));
}

#[test]
fn room_chain_scope_never_lifts_a_deny_a_rule_ask_or_a_hard_block() {
    let m = members();
    let f = chain_facts(&m);
    let mut c = Case::new();
    c.rules = vec![rule(RuleMode::Deny, Scope::Tool, Some(MSG_TOOL))];
    let d = eval_chain(&c, &Recipient::Owned("OTHER"), &f);
    assert_eq!(stage_of(&d), (Outcome::Block, "user_rules"));
    c.rules = vec![rule(RuleMode::Ask, Scope::Tool, Some(MSG_TOOL))];
    let d = eval_chain(&c, &Recipient::Owned("OTHER"), &f);
    assert_eq!(stage_of(&d), (Outcome::Ask, "user_rules"));
    let d = eval_chain(&Case::new(), &Recipient::Owned("SENDER"), &f);
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
}

#[test]
fn room_chain_scope_does_not_reach_a_tainted_delegation() {
    // Delegation has no room-chain input at all: the same tainted context that a scope lets
    // through as a message still asks as a delegation.
    let m = members();
    let c = Case::new();
    let r = Recipient::Owned("OTHER");
    assert_eq!(eval_chain(&c, &r, &chain_facts(&m)).outcome, Outcome::Allow);
    let taint = vec!["web".to_string()];
    let ctx = EvalCtx {
        tool_ref: crate::config::DELEGATE_TOOL_REF,
        ..msg_ctx(&c, (&taint, AgentMode::Normal, false), false)
    };
    assert_taint_ask(&evaluate_delegate(&ctx, &r, &["OTHER".to_string()], 0));
}

/// A tainted message in `mode`, as the guard decides it: the evaluation, then the lift.
fn tainted_msg_in(
    gate: GateMode,
    c: &Case,
    r: &Recipient<'_>,
    agent_mode: AgentMode,
    chain: Option<&RoomChainFacts<'_>>,
) -> Decision {
    let taint = vec!["web".to_string()];
    let ctx = msg_ctx(c, (&taint, agent_mode, false), false);
    lift_handoff(gate, evaluate_message(&ctx, r, chain))
}

#[test]
fn enforce_lifts_the_taint_ask_on_a_message_in_a_room_and_a_direct_chat() {
    let (c, r) = (Case::new(), Recipient::Owned("OTHER"));
    let m = members();
    let mut no_scope = chain_facts(&m);
    no_scope.scope = None;
    for chain in [None, Some(&no_scope)] {
        let d = tainted_msg_in(GateMode::Enforce, &c, &r, AgentMode::Normal, chain);
        assert_eq!(stage_of(&d), (Outcome::Allow, "taint"));
        assert_eq!(d.reason, REASON_HANDOFF_LIFTED);
    }
}

#[test]
fn off_and_shadow_keep_the_taint_ask_and_the_room_chain_scope_on_a_message() {
    let (c, r) = (Case::new(), Recipient::Owned("OTHER"));
    let m = members();
    let live = chain_facts(&m);
    for gate in [GateMode::Off, GateMode::Shadow] {
        assert_taint_ask(&tainted_msg_in(gate, &c, &r, AgentMode::Normal, None));
        let d = tainted_msg_in(gate, &c, &r, AgentMode::Normal, Some(&live));
        assert_eq!(d.reason, REASON_ROOM_CHAIN_APPROVED);
    }
}

#[test]
fn enforce_keeps_rules_mode_and_hard_rules_on_a_tainted_message() {
    let r = Recipient::Owned("OTHER");
    let gate = GateMode::Enforce;
    let mut c = Case::new();
    c.rules = vec![rule(RuleMode::Ask, Scope::Tool, Some(MSG_TOOL))];
    let d = tainted_msg_in(gate, &c, &r, AgentMode::Normal, None);
    assert_eq!(stage_of(&d), (Outcome::Ask, "user_rules"));
    c.rules = vec![rule(RuleMode::Deny, Scope::Tool, Some(MSG_TOOL))];
    let d = tainted_msg_in(gate, &c, &r, AgentMode::Normal, None);
    assert_eq!(stage_of(&d), (Outcome::Block, "user_rules"));
    let mut always = rule(RuleMode::Allow, Scope::Tool, Some(MSG_TOOL));
    always.always_ask = true;
    c.rules = vec![always];
    let d = tainted_msg_in(gate, &c, &r, AgentMode::Normal, None);
    assert_eq!(stage_of(&d), (Outcome::Ask, "always_ask"));
    let c = Case::new();
    let d = tainted_msg_in(gate, &c, &r, AgentMode::Proactive, None);
    assert_eq!(stage_of(&d), (Outcome::Block, "mode"));
    let sender = Recipient::Owned("SENDER");
    let d = tainted_msg_in(gate, &c, &sender, AgentMode::Normal, None);
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
}

#[test]
fn the_judge_sees_taint_except_when_the_gate_enforces() {
    let taint = vec!["web".to_string(), "email".to_string()];
    assert_eq!(judge_taint(GateMode::Off, &taint), taint);
    assert_eq!(judge_taint(GateMode::Shadow, &taint), taint);
    assert_eq!(judge_taint(GateMode::Enforce, &taint), Vec::<String>::new());
}

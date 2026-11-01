use super::*;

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
    let ctx = EvalCtx {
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
    };
    evaluate_message(&ctx, recipient)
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

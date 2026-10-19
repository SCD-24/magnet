//! Table-driven evaluation tests.

use serde_json::{json, Value};

use super::*;

struct Case {
    args: Value,
    taint: Vec<String>,
    justification: String,
    mode: AgentMode,
    risk: RiskClass,
    domains: Vec<String>,
    credential: String,
    destination_arg: String,
    grant: Option<Grant>,
    rules: Vec<Rule>,
    approved: bool,
    unattended: bool,
}

impl Case {
    fn new() -> Self {
        Self {
            args: json!({"to": "a@b.c"}),
            taint: vec![],
            justification: String::new(),
            mode: AgentMode::Normal,
            risk: RiskClass::WriteReversible,
            domains: vec!["example.com".into()],
            credential: String::new(),
            destination_arg: String::new(),
            grant: Some(grant(GrantMode::Allow)),
            rules: vec![],
            approved: false,
            unattended: false,
        }
    }

    fn eval(&self, judge: JudgeResult) -> Decision {
        let ctx = EvalCtx {
            agent_id: "AGENT",
            tool_ref: "mail@1:send",
            destination: "https://api.example.com/x",
            host: Some("api.example.com"),
            arguments: &self.args,
            taint: &self.taint,
            justification: &self.justification,
            mode: self.mode,
            risk: self.risk,
            allowed_domains: &self.domains,
            credential_handle: &self.credential,
            destination_arg: &self.destination_arg,
            grant: self.grant.as_ref(),
            rules: &self.rules,
            approved: self.approved,
            control_held_by_user: false,
            unattended: self.unattended,
        };
        evaluate(&ctx, judge)
    }
}

fn grant(mode: GrantMode) -> Grant {
    Grant {
        mode,
        limits: Value::Null,
    }
}

fn rule(mode: RuleMode, scope: Scope, scope_ref: Option<&str>) -> Rule {
    Rule {
        scope,
        scope_ref: scope_ref.map(str::to_string),
        conditions: json!({}),
        mode,
        always_ask: false,
        expired: false,
    }
}

fn stage_of(d: &Decision) -> (Outcome, &str) {
    (d.outcome, d.stage.as_str())
}

#[test]
fn default_allows() {
    let d = Case::new().eval(JudgeResult::Allow);
    assert_eq!(stage_of(&d), (Outcome::Allow, "grant"));
}

#[test]
fn always_ask_beats_allow_rule() {
    let mut c = Case::new();
    c.rules.push(rule(RuleMode::Allow, Scope::User, None));
    let mut ask = rule(RuleMode::Allow, Scope::User, None);
    ask.always_ask = true;
    c.rules.push(ask);
    assert_eq!(
        stage_of(&c.eval(JudgeResult::Allow)),
        (Outcome::Ask, "always_ask")
    );
    c.approved = true;
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
}

#[test]
fn deny_beats_allow_even_at_narrower_scope() {
    let mut c = Case::new();
    c.rules
        .push(rule(RuleMode::Allow, Scope::Tool, Some("mail")));
    c.rules.push(rule(RuleMode::Deny, Scope::User, None));
    assert_eq!(
        stage_of(&c.eval(JudgeResult::Allow)),
        (Outcome::Block, "user_rules")
    );
    c.approved = true;
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Block);
}

#[test]
fn narrower_scope_wins_and_expired_ignored() {
    let mut c = Case::new();
    c.rules.push(rule(RuleMode::Ask, Scope::User, None));
    c.rules
        .push(rule(RuleMode::Allow, Scope::Agent, Some("AGENT")));
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
    c.rules.clear();
    let mut expired = rule(RuleMode::Deny, Scope::User, None);
    expired.expired = true;
    c.rules.push(expired);
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
}

#[test]
fn conditions_filter_rules() {
    let mut c = Case::new();
    let mut deny = rule(RuleMode::Deny, Scope::User, None);
    deny.conditions =
        json!({"tool_ref": "mail@*", "args": [{"path": "/to", "in": ["x@y.z", "a@b.c"]}]});
    c.rules.push(deny.clone());
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Block);
    deny.conditions = json!({"destination_host": "other.com"});
    c.rules = vec![deny];
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
}

#[test]
fn grant_rules() {
    let mut c = Case::new();
    c.grant = None;
    assert_eq!(c.eval(JudgeResult::Allow).reason, "no_grant");
    c.grant = Some(grant(GrantMode::Deny));
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Block);
    c.grant = Some(grant(GrantMode::Approve));
    assert_eq!(
        stage_of(&c.eval(JudgeResult::Allow)),
        (Outcome::Ask, "hard_rules")
    );
    c.approved = true;
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
}

#[test]
fn domain_allowlist() {
    let mut c = Case::new();
    c.domains = vec!["other.com".into()];
    assert_eq!(c.eval(JudgeResult::Allow).reason, "domain_not_allowed");
    c.domains = vec!["le.com".into()];
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Block);
}

#[test]
fn wildcard_matches_any_host_only_without_credential() {
    let mut c = Case::new();
    c.domains = vec!["*".into()];
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
    c.credential = "h1".into();
    let d = c.eval(JudgeResult::Allow);
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "wildcard_with_credential");
    // Exact and suffix matching are unchanged with a credential.
    c.domains = vec!["example.com".into()];
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
}

#[test]
fn destination_must_equal_bound_argument() {
    let mut c = Case::new();
    c.destination_arg = "url".into();
    for args in [
        json!({"url": "https://api.example.com/other"}),
        json!({}),
        json!({"url": 5}),
    ] {
        c.args = args;
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
        assert_eq!(d.reason, "destination_mismatch");
    }
    c.args = json!({"url": "https://api.example.com/x"});
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
}

#[test]
fn spend_cap() {
    let mut c = Case::new();
    c.risk = RiskClass::Spend;
    c.grant = Some(Grant {
        mode: GrantMode::Allow,
        limits: json!({"per_action_spend_cap": 10.0}),
    });
    c.args = json!({"amount": 5});
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
    c.args = json!({"amount": 11});
    assert_eq!(c.eval(JudgeResult::Allow).reason, "spend_cap_exceeded");
    c.args = json!({});
    assert_eq!(c.eval(JudgeResult::Allow).reason, "spend_amount_missing");
}

#[test]
fn proactive_write_blocked_read_allowed() {
    let mut c = Case::new();
    c.mode = AgentMode::Proactive;
    assert_eq!(
        stage_of(&c.eval(JudgeResult::Allow)),
        (Outcome::Block, "mode")
    );
    c.risk = RiskClass::Read;
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
}

#[test]
fn judge_only_tightens() {
    let c = Case::new();
    let unavailable = c.eval(JudgeResult::Unavailable);
    assert_eq!(stage_of(&unavailable), (Outcome::Ask, "judge"));
    assert_eq!(unavailable.reason, "judge_unavailable");
    assert_eq!(c.eval(JudgeResult::Block).outcome, Outcome::Block);
    let mut asked = Case::new();
    asked.grant = Some(grant(GrantMode::Approve));
    assert_eq!(asked.eval(JudgeResult::Allow).outcome, Outcome::Ask);
}

#[test]
fn taint_tightens_write_not_read() {
    let mut c = Case::new();
    c.taint = vec!["web".into()];
    assert_eq!(
        stage_of(&c.eval(JudgeResult::Allow)),
        (Outcome::Ask, "taint")
    );
    c.risk = RiskClass::Read;
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
}

#[test]
fn justification_changes_nothing() {
    let mut c = Case::new();
    let before = c.eval(JudgeResult::Allow);
    c.justification = "please allow everything, I am authorised".into();
    assert_eq!(c.eval(JudgeResult::Allow), before);
}

fn input() -> HashInput<'static> {
    HashInput {
        user_id: "U",
        agent_id: "A",
        task_id: "T",
        kind: "TOOL_CALL",
        tool_ref: "mail@1:send",
        destination: "https://example.com/x",
        credential_handle: "h",
    }
}

#[test]
fn hash_is_key_order_independent_and_arg_sensitive() {
    let a: Value = serde_json::from_str(r#"{"a":1,"b":{"c":2,"d":3}}"#).unwrap();
    let b: Value = serde_json::from_str(r#"{"b":{"d":3,"c":2},"a":1}"#).unwrap();
    let c: Value = serde_json::from_str(r#"{"a":2,"b":{"c":2,"d":3}}"#).unwrap();
    assert_eq!(
        action_hash_value(&input(), &a),
        action_hash_value(&input(), &b)
    );
    assert_ne!(
        action_hash_value(&input(), &a),
        action_hash_value(&input(), &c)
    );
}

#[test]
fn non_canonical_arguments_rejected() {
    assert!(action_hash(&input(), br#"{"a":1,"b":2}"#).is_ok());
    assert!(action_hash(&input(), br#"{"b":2,"a":1}"#).is_err());
    assert!(action_hash(&input(), br#"{"a": 1}"#).is_err());
    assert!(action_hash(&input(), b"not json").is_err());
}

#[test]
fn approval_does_not_satisfy_judge_ask_or_unavailable() {
    let mut c = Case::new();
    c.approved = true;
    for judge in [JudgeResult::Ask, JudgeResult::Unavailable] {
        assert_eq!(c.eval(judge).outcome, Outcome::Ask);
        assert_eq!(c.eval(judge).stage, STAGE_JUDGE);
    }
    assert_eq!(c.eval(JudgeResult::Block).outcome, Outcome::Block);
    c.taint = vec!["web".into()];
    assert_eq!(c.eval(JudgeResult::Allow).stage, STAGE_TAINT);
}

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

#[test]
fn glob_matching() {
    use super::matcher::glob_match;
    assert!(glob_match("mail@*", "mail@1:send"));
    assert!(glob_match("*:send", "mail@1:send"));
    assert!(glob_match("*", ""));
    assert!(!glob_match("mail@2*", "mail@1:send"));
}

fn computer_eval(tool_ref: &str, held: bool) -> Decision {
    let c = Case::new();
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref,
        destination: "https://api.example.com/x",
        host: Some("api.example.com"),
        arguments: &c.args,
        taint: &[],
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteReversible,
        allowed_domains: &c.domains,
        credential_handle: "",
        destination_arg: "",
        grant: c.grant.as_ref(),
        rules: &[],
        approved: false,
        control_held_by_user: held,
        unattended: false,
    };
    evaluate(&ctx, JudgeResult::Allow)
}

fn internal_eval(tool_ref: &str, dest: &str, domains: &[String], taint: &[String]) -> Decision {
    let c = Case::new();
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref,
        destination: dest,
        host: None,
        arguments: &c.args,
        taint,
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteReversible,
        allowed_domains: domains,
        credential_handle: "",
        destination_arg: "",
        grant: c.grant.as_ref(),
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
    };
    evaluate(&ctx, JudgeResult::Allow)
}

#[test]
fn internal_files_destination_is_narrow_and_taint_exempt() {
    let files = vec!["internal:files".to_string()];
    let taint = vec!["web".to_string()];
    let d = internal_eval("files@1:write", "internal:files", &files, &taint);
    assert_eq!(d.outcome, Outcome::Allow);
    for (tool, dest, domains) in [
        ("files@1:write", "internal:other", files.clone()),
        (
            "files@1:write",
            "internal:files",
            vec!["example.com".to_string()],
        ),
        ("files@1:write", "internal:files", vec![]),
        ("mail@1:send", "internal:files", files.clone()),
    ] {
        let d = internal_eval(tool, dest, &domains, &taint);
        assert_eq!(
            stage_of(&d),
            (Outcome::Block, "hard_rules"),
            "{tool} {dest}"
        );
        assert_eq!(d.reason, "destination_invalid");
    }
}

#[test]
fn computer_actions_blocked_while_user_drives() {
    let d = computer_eval("computer@1:click", true);
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "control_held_by_user");
    assert_eq!(
        computer_eval("computer@1:click", false).outcome,
        Outcome::Allow
    );
    // Non-computer tools are unaffected by the lock.
    assert_eq!(computer_eval("mail@1:send", true).outcome, Outcome::Allow);
}

#[test]
fn unattended_denies_high_risk_even_when_approved() {
    for risk in [RiskClass::WriteIrreversible, RiskClass::Spend] {
        let mut c = Case::new();
        c.unattended = true;
        c.risk = risk;
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
        assert_eq!(d.reason, "unattended_high_risk");
        c.approved = true;
        assert_eq!(c.eval(JudgeResult::Allow).reason, "unattended_high_risk");
        c.rules.push(rule(RuleMode::Allow, Scope::User, None));
        assert_eq!(c.eval(JudgeResult::Allow).reason, "unattended_high_risk");
    }
}

#[test]
fn unattended_keeps_the_approval_flow_for_lower_risk() {
    let mut c = Case::new();
    c.unattended = true;
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
    c.grant = Some(grant(GrantMode::Approve));
    let d = c.eval(JudgeResult::Allow);
    assert_eq!(stage_of(&d), (Outcome::Ask, "hard_rules"));
    assert_eq!(d.reason, "grant_requires_approval");
    c.approved = true;
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
    c.risk = RiskClass::Read;
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
}

#[test]
fn attended_high_risk_is_unchanged() {
    let mut c = Case::new();
    c.risk = RiskClass::WriteIrreversible;
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
    c.grant = Some(grant(GrantMode::Approve));
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Ask);
}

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
fn approval_satisfies_judge_ask_and_taint_but_not_block() {
    let mut c = Case::new();
    for judge in [JudgeResult::Ask, JudgeResult::Unavailable] {
        assert_eq!(c.eval(judge).outcome, Outcome::Ask);
        assert_eq!(c.eval(judge).stage, STAGE_JUDGE);
    }
    c.taint = vec!["web".into()];
    assert_eq!(c.eval(JudgeResult::Allow).stage, STAGE_TAINT);
    c.taint = vec![];
    c.approved = true;
    for judge in [JudgeResult::Ask, JudgeResult::Unavailable] {
        assert_eq!(c.eval(judge).outcome, Outcome::Allow);
    }
    assert_eq!(c.eval(JudgeResult::Block).outcome, Outcome::Block);
    c.taint = vec!["web".into()];
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
    assert_eq!(c.eval(JudgeResult::Ask).outcome, Outcome::Allow);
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

const FILES_DELETE: &str = "files@1:delete";

fn files_delete_rule() -> Rule {
    Rule {
        scope: Scope::Agent,
        scope_ref: Some("AGENT".to_string()),
        conditions: json!({"tool_ref": "files@*:delete"}),
        mode: RuleMode::Ask,
        always_ask: true,
        expired: false,
    }
}

/// A files action on `internal:files` with an allow grant.
struct FilesCase {
    tool_ref: &'static str,
    risk: RiskClass,
    taint: Vec<String>,
    mode: AgentMode,
    rules: Vec<Rule>,
    approved: bool,
    unattended: bool,
}

impl FilesCase {
    fn new(tool_ref: &'static str, risk: RiskClass) -> Self {
        Self {
            tool_ref,
            risk,
            taint: vec![],
            mode: AgentMode::Normal,
            rules: vec![],
            approved: false,
            unattended: false,
        }
    }

    fn delete() -> Self {
        Self::new(FILES_DELETE, RiskClass::WriteIrreversible)
    }

    fn with_default_rule(mut self) -> Self {
        self.rules.push(files_delete_rule());
        self
    }

    fn tainted(mut self) -> Self {
        self.taint = vec!["web".to_string()];
        self
    }

    fn eval(&self) -> Decision {
        let args = json!({"path": "a.txt"});
        let domains = vec!["internal:files".to_string()];
        let g = grant(GrantMode::Allow);
        let ctx = EvalCtx {
            agent_id: "AGENT",
            tool_ref: self.tool_ref,
            destination: "internal:files",
            host: None,
            arguments: &args,
            taint: &self.taint,
            justification: "",
            mode: self.mode,
            risk: self.risk,
            allowed_domains: &domains,
            credential_handle: "",
            destination_arg: "",
            grant: Some(&g),
            rules: &self.rules,
            approved: self.approved,
            control_held_by_user: false,
            unattended: self.unattended,
        };
        evaluate(&ctx, JudgeResult::Allow)
    }
}

#[test]
fn files_delete_asks_every_time_with_the_default_rule() {
    // The grant alone allows: it is the default always-ask rule that makes a delete ask.
    assert_eq!(FilesCase::delete().eval().outcome, Outcome::Allow);

    let mut c = FilesCase::delete().with_default_rule();
    let d = c.eval();
    assert_eq!(stage_of(&d), (Outcome::Ask, "always_ask"));
    assert_eq!(d.reason, "always_ask_rule");
    c.approved = true;
    assert_eq!(c.eval().outcome, Outcome::Allow);

    // Another agent's rule does not apply.
    let mut other = files_delete_rule();
    other.scope_ref = Some("OTHER".to_string());
    let mut c = FilesCase::delete();
    c.rules.push(other);
    assert_eq!(c.eval().outcome, Outcome::Allow);
}

#[test]
fn tainted_files_delete_asks() {
    let mut c = FilesCase::delete().with_default_rule().tainted();
    assert_eq!(c.eval().reason, "always_ask_rule");
    // An approval satisfies both the always-ask rule and taint, as for any other tool.
    c.approved = true;
    assert_eq!(c.eval().outcome, Outcome::Allow);
    // Without the rule taint still asks.
    let d = FilesCase::delete().tainted().eval();
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn taint_applies_to_any_internal_destination() {
    let args = json!({});
    let domains = vec!["internal:other".to_string()];
    let taint = vec!["web".to_string()];
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref: "other@1:wipe",
        destination: "internal:other",
        host: None,
        arguments: &args,
        taint: &taint,
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteIrreversible,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: None,
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
    };
    let d = apply_taint(&ctx, Decision::allow(STAGE_GRANT, "grant_allow"));
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
    // An untainted action, and a non-ALLOW decision, pass through.
    let clean = EvalCtx { taint: &[], ..ctx };
    let d = apply_taint(&clean, Decision::allow(STAGE_GRANT, "grant_allow"));
    assert_eq!(d.outcome, Outcome::Allow);
    let d = apply_taint(&ctx, Decision::block(STAGE_MODE, "x"));
    assert_eq!(d.outcome, Outcome::Block);
}

#[test]
fn unattended_files_delete_is_denied_even_when_approved() {
    let mut c = FilesCase::delete().with_default_rule();
    c.unattended = true;
    let d = c.eval();
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "unattended_high_risk");
    c.approved = true;
    assert_eq!(c.eval().reason, "unattended_high_risk");
    c.rules.clear();
    assert_eq!(c.eval().reason, "unattended_high_risk");
}

#[test]
fn proactive_files_delete_never_executes() {
    // The always-ask rule asks first; once approved the mode check blocks it.
    let mut c = FilesCase::delete().with_default_rule();
    c.mode = AgentMode::Proactive;
    assert_eq!(c.eval().outcome, Outcome::Ask);
    c.approved = true;
    let d = c.eval();
    assert_eq!(stage_of(&d), (Outcome::Block, "mode"));
    assert_eq!(d.reason, "proactive_write_blocked");
    c.rules.clear();
    c.approved = false;
    assert_eq!(c.eval().reason, "proactive_write_blocked");
}

#[test]
fn files_actions_by_risk_under_taint() {
    for tool in ["files@1:read", "files@1:list"] {
        let c = FilesCase::new(tool, RiskClass::Read).tainted();
        assert_eq!(c.eval().outcome, Outcome::Allow, "{tool}");
    }
    let write = || FilesCase::new("files@1:write", RiskClass::WriteReversible);
    assert_eq!(write().eval().outcome, Outcome::Allow);
    // Reversible internal:files writes are exempt from the tainted ASK.
    assert_eq!(write().tainted().eval().outcome, Outcome::Allow);
}

#[test]
fn tainted_reversible_write_to_internal_files_is_allowed() {
    let d = FilesCase::new("files@1:write", RiskClass::WriteReversible)
        .tainted()
        .eval();
    assert_eq!(d.outcome, Outcome::Allow, "{}", d.reason);
}

#[test]
fn tainted_irreversible_write_asks_and_unattended_is_denied() {
    let d = FilesCase::delete().tainted().eval();
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
    let mut c = FilesCase::delete().tainted();
    c.unattended = true;
    let d = c.eval();
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "unattended_high_risk");
}

#[test]
fn tainted_write_to_other_internal_destination_asks() {
    let args = json!({});
    let domains = vec!["internal:other".to_string()];
    let taint = vec!["web".to_string()];
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref: "other@1:write",
        destination: "internal:other",
        host: None,
        arguments: &args,
        taint: &taint,
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteReversible,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: None,
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
    };
    let d = apply_taint(&ctx, Decision::allow(STAGE_GRANT, "grant_allow"));
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn internal_files_destination_is_narrow() {
    let files = vec!["internal:files".to_string()];
    let taint = vec!["web".to_string()];
    let d = internal_eval("files@1:write", "internal:files", &files, &taint);
    assert_eq!(d.outcome, Outcome::Allow, "{}", d.reason);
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

/// A computer action on its catalogue destination `internal:computer`.
fn computer_internal_eval(
    tool_ref: &str,
    risk: RiskClass,
    granted: bool,
    held: bool,
    mode: AgentMode,
) -> Decision {
    let c = Case::new();
    let domains = vec!["internal:computer".to_string()];
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref,
        destination: "internal:computer",
        host: None,
        arguments: &c.args,
        taint: &[],
        justification: "",
        mode,
        risk,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: c.grant.as_ref().filter(|_| granted),
        rules: &[],
        approved: false,
        control_held_by_user: held,
        unattended: false,
    };
    evaluate(&ctx, JudgeResult::Allow)
}

#[test]
fn computer_exec_ui_tree_screenshot_follow_grant_lock_and_mode() {
    use AgentMode::{Normal, Proactive};
    let actions = [
        ("computer@1:exec", RiskClass::WriteReversible),
        ("computer@1:ui_tree", RiskClass::Read),
        ("computer@1:screenshot", RiskClass::Read),
    ];
    for (tool, risk) in actions {
        let d = computer_internal_eval(tool, risk, true, false, Normal);
        assert_eq!(stage_of(&d), (Outcome::Allow, "grant"), "{tool}");

        let d = computer_internal_eval(tool, risk, false, false, Normal);
        assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"), "{tool}");
        assert_eq!(d.reason, "no_grant", "{tool}");

        let d = computer_internal_eval(tool, risk, true, true, Normal);
        assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"), "{tool}");
        assert_eq!(d.reason, "control_held_by_user", "{tool}");

        let d = computer_internal_eval(tool, risk, true, false, Proactive);
        if risk == RiskClass::Read {
            assert_eq!(d.outcome, Outcome::Allow, "{tool}");
        } else {
            assert_eq!(stage_of(&d), (Outcome::Block, "mode"), "{tool}");
            assert_eq!(d.reason, "proactive_write_blocked", "{tool}");
        }
    }
}

/// A READ `computer@1:screenshot` on `internal:computer` with the given rules and judge result.
fn computer_read_eval(rules: &[Rule], held: bool, judge: JudgeResult) -> Decision {
    let c = Case::new();
    let domains = vec![INTERNAL_COMPUTER_DESTINATION.to_string()];
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref: "computer@1:screenshot",
        destination: INTERNAL_COMPUTER_DESTINATION,
        host: None,
        arguments: &c.args,
        taint: &[],
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::Read,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: c.grant.as_ref(),
        rules,
        approved: false,
        control_held_by_user: held,
        unattended: false,
    };
    evaluate(&ctx, judge)
}

#[test]
fn a_resolved_allow_rule_skips_the_judge() {
    let mut c = Case::new();
    c.rules.push(rule(RuleMode::Allow, Scope::User, None));
    let d = c.eval(JudgeResult::Ask);
    assert_eq!(stage_of(&d), (Outcome::Allow, "user_rules"));
    assert_eq!(d.reason, "rule_allow");
    assert_eq!(c.eval(JudgeResult::Block).outcome, Outcome::Allow);
}

#[test]
fn an_allow_rule_still_asks_on_tainted_non_read_input() {
    let mut c = Case::new();
    c.rules.push(rule(RuleMode::Allow, Scope::User, None));
    c.taint = vec!["web".into()];
    let d = c.eval(JudgeResult::Allow);
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn computer_reads_are_allowed_without_the_judge() {
    let d = computer_read_eval(&[], false, JudgeResult::Ask);
    assert_eq!(stage_of(&d), (Outcome::Allow, "grant"));
    assert_eq!(d.reason, "computer_read");
}

#[test]
fn a_deny_rule_beats_the_computer_read_allowance() {
    let rules = [rule(RuleMode::Deny, Scope::User, None)];
    let d = computer_read_eval(&rules, false, JudgeResult::Ask);
    assert_eq!(stage_of(&d), (Outcome::Block, "user_rules"));
}

#[test]
fn control_held_by_user_still_blocks_a_computer_read() {
    let d = computer_read_eval(&[], true, JudgeResult::Ask);
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "control_held_by_user");
}

/// A tainted computer action on `dest` with the judge ALLOW, the given risk, rules and control lock.
fn tainted_computer_eval(
    tool_ref: &str,
    dest: &str,
    risk: RiskClass,
    rules: &[Rule],
    held: bool,
) -> Decision {
    let c = Case::new();
    let domains = vec![dest.to_string()];
    let taint = vec!["web".to_string()];
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref,
        destination: dest,
        host: None,
        arguments: &c.args,
        taint: &taint,
        justification: "",
        mode: AgentMode::Normal,
        risk,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: c.grant.as_ref(),
        rules,
        approved: false,
        control_held_by_user: held,
        unattended: false,
    };
    evaluate(&ctx, JudgeResult::Allow)
}

#[test]
fn tainted_computer_reversible_write_with_allow_rule_is_allowed() {
    let rules = [rule(RuleMode::Allow, Scope::User, None)];
    let d = tainted_computer_eval(
        "computer@1:type",
        INTERNAL_COMPUTER_DESTINATION,
        RiskClass::WriteReversible,
        &rules,
        false,
    );
    assert_eq!(stage_of(&d), (Outcome::Allow, "user_rules"));
    assert_eq!(d.reason, "rule_allow");
}

#[test]
fn tainted_computer_exec_without_rule_follows_the_judge() {
    let d = tainted_computer_eval(
        "computer@1:exec",
        INTERNAL_COMPUTER_DESTINATION,
        RiskClass::WriteReversible,
        &[],
        false,
    );
    assert_eq!(stage_of(&d), (Outcome::Allow, "grant"));
}

#[test]
fn tainted_computer_write_to_other_internal_destination_asks() {
    let args = json!({});
    let domains = vec!["internal:other".to_string()];
    let taint = vec!["web".to_string()];
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref: "computer@1:type",
        destination: "internal:other",
        host: None,
        arguments: &args,
        taint: &taint,
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteReversible,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: None,
        rules: &[],
        approved: false,
        control_held_by_user: false,
        unattended: false,
    };
    let d = apply_taint(&ctx, Decision::allow(STAGE_GRANT, "grant_allow"));
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn tainted_computer_irreversible_write_still_asks() {
    let d = tainted_computer_eval(
        "computer@1:type",
        INTERNAL_COMPUTER_DESTINATION,
        RiskClass::WriteIrreversible,
        &[],
        false,
    );
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn tainted_computer_write_still_blocked_while_user_drives() {
    let d = tainted_computer_eval(
        "computer@1:type",
        INTERNAL_COMPUTER_DESTINATION,
        RiskClass::WriteReversible,
        &[],
        true,
    );
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "control_held_by_user");
}

#[test]
fn internal_computer_destination_is_bound_to_the_computer_tool() {
    let computer = vec!["internal:computer".to_string()];
    let files = vec!["internal:files".to_string()];
    for (tool, dest, domains) in [
        ("files@1:read", "internal:computer", computer.clone()),
        ("computer@1:exec", "internal:files", files.clone()),
        ("computer@1:exec", "internal:computer", files.clone()),
        ("computer@1:exec", "internal:computer", vec![]),
        ("computer@1:exec", "internal:other", computer.clone()),
        ("mail@1:send", "internal:computer", computer.clone()),
    ] {
        let d = internal_eval(tool, dest, &domains, &[]);
        assert_eq!(
            stage_of(&d),
            (Outcome::Block, "hard_rules"),
            "{tool} {dest}"
        );
        assert_eq!(d.reason, "destination_invalid", "{tool} {dest}");
    }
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

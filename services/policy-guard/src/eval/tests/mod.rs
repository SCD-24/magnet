//! Table-driven evaluation tests.

use serde_json::{json, Value};

use super::*;

mod computer;
mod desktop_programs;
mod files;
mod install;
mod messages;
mod programs;
mod restart_continuation;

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
            restart: None,
        };
        evaluate(&ctx, judge)
    }
}

fn grant(mode: GrantMode) -> Grant {
    Grant {
        mode,
        limits: Value::Null,
        actions: Some(crate::eval::every_test_actions()),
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
        restart: None,
    };
    evaluate(&ctx, JudgeResult::Allow)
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

fn grant_with_actions(actions: Option<&[&str]>) -> Grant {
    Grant {
        actions: actions.map(|a| a.iter().map(|s| (*s).to_string()).collect()),
        ..grant(GrantMode::Allow)
    }
}

#[test]
fn a_grant_with_actions_blocks_another_action_of_the_same_tool() {
    let mut c = Case::new(); // proposes mail@1:send
    c.grant = Some(grant_with_actions(Some(&["list"])));
    // Not approvable and not a judge input: an approval, an allow rule and an allowing judge
    // change nothing.
    c.approved = true;
    c.rules = vec![rule(RuleMode::Allow, Scope::User, None)];
    let d = c.eval(JudgeResult::Allow);
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "action_not_granted");
    c.grant = Some(grant_with_actions(Some(&["list", "send"])));
    assert_eq!(c.eval(JudgeResult::Allow).outcome, Outcome::Allow);
}

/// #804 G4: an action list is matched literally and case-sensitively. A wildcard, an empty entry,
/// another case or padding in the list covers no real action, so a list can only fail closed.
#[test]
fn an_action_list_is_matched_literally_so_wildcards_cases_and_blanks_cover_nothing() {
    for listed in [
        "*",
        "",
        "Send",
        "SEND",
        "send ",
        " send",
        "se*",
        "send|read",
    ] {
        let mut c = Case::new(); // proposes mail@1:send
        c.grant = Some(grant_with_actions(Some(&[listed])));
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"), "{listed:?}");
        assert_eq!(d.reason, "action_not_granted", "{listed:?}");
    }
    // The exact entry, alone or among others, is what covers it.
    for listed in [&["send"][..], &["*", "", "send"][..]] {
        let mut c = Case::new();
        c.grant = Some(grant_with_actions(Some(listed)));
        assert_eq!(
            c.eval(JudgeResult::Allow).outcome,
            Outcome::Allow,
            "{listed:?}"
        );
    }
    // An empty list covers nothing either.
    let mut c = Case::new();
    c.grant = Some(grant_with_actions(Some(&[])));
    assert_eq!(c.eval(JudgeResult::Allow).reason, "action_not_granted");
}

/// #804 G4: a tool ref without an action has the empty action, which no list covers, not even a
/// list holding an empty entry.
#[test]
fn a_tool_ref_without_an_action_is_not_covered_even_by_an_empty_entry() {
    let g = grant_with_actions(Some(&["", "read"]));
    assert!(!g.covers_action(""));
    assert!(g.covers_action("read"));
    assert!(!g.covers_action("READ"));
    assert!(!g.covers_action("*"));
    let wildcard = grant_with_actions(Some(&["*"]));
    for action in ["read", "write", "delete", "format"] {
        assert!(!wildcard.covers_action(action), "{action}");
    }
}

/// #804 L1 regression: a call the grant blocks is blocked before any always-ask, so no approval
/// card opens for it, and an approval changes nothing.
#[test]
fn an_ungranted_action_is_blocked_without_an_approval_card_even_when_always_ask_matches() {
    let mut always = rule(RuleMode::Allow, Scope::User, None);
    always.always_ask = true;
    let mut c = Case::new(); // proposes mail@1:send
    c.grant = Some(grant_with_actions(Some(&["list"])));
    c.rules = vec![always];
    for approved in [false, true] {
        c.approved = approved;
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"), "{approved}");
        assert_eq!(d.reason, "action_not_granted");
    }
    // Granted again: the always-ask is what asks.
    c.approved = false;
    c.grant = Some(grant_with_actions(Some(&["send"])));
    assert_eq!(
        stage_of(&c.eval(JudgeResult::Allow)),
        (Outcome::Ask, "always_ask")
    );
}

/// The built-in always-asks (install, desktop start, signed-in page read, connector) and a
/// denied grant come after the grant checks too.
#[test]
fn an_ungranted_builtin_always_ask_action_is_blocked_not_asked() {
    let desktop = json!({"desktop": true});
    let only_click = grant_with_actions(Some(&["click"]));
    for (tool_ref, args) in [
        ("computer@1:install_packages", json!({})),
        ("computer@1:start_program", desktop.clone()),
    ] {
        fn ctx_of<'a>(tool_ref: &'a str, args: &'a Value, grant: &'a Grant) -> EvalCtx<'a> {
            EvalCtx {
                agent_id: "AGENT",
                tool_ref,
                destination: "internal:computer",
                host: None,
                arguments: args,
                taint: &[],
                justification: "",
                mode: AgentMode::Normal,
                risk: RiskClass::WriteReversible,
                allowed_domains: &[],
                credential_handle: "",
                destination_arg: "",
                grant: Some(grant),
                rules: &[],
                approved: false,
                control_held_by_user: false,
                unattended: false,
                restart: None,
            }
        }
        let d = evaluate(&ctx_of(tool_ref, &args, &only_click), JudgeResult::Allow);
        assert_eq!(
            (d.outcome, d.reason.as_str()),
            (Outcome::Block, "action_not_granted"),
            "{tool_ref}"
        );
        let denied = grant(GrantMode::Deny);
        let d = evaluate(&ctx_of(tool_ref, &args, &denied), JudgeResult::Allow);
        assert_eq!(d.reason, "grant_denied", "{tool_ref}");
        // Granted: the built-in always-ask asks, as before.
        let listed = grant_with_actions(Some(&[tool_ref.rsplit(':').next().unwrap()]));
        let d = evaluate(&ctx_of(tool_ref, &args, &listed), JudgeResult::Allow);
        assert_eq!(d.outcome, Outcome::Ask, "{tool_ref}");
    }
}

#[test]
fn a_null_action_list_fails_closed_and_a_listed_action_is_still_allowed() {
    // #830: a non-deny grant without an action list (NULL, legacy) covers no action.
    for mode in [GrantMode::Allow, GrantMode::Approve] {
        let mut c = Case::new(); // proposes mail@1:send
        c.grant = Some(Grant {
            actions: None,
            ..grant(mode)
        });
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(
            (stage_of(&d), d.reason.as_str()),
            ((Outcome::Block, "hard_rules"), "action_not_granted"),
            "{mode:?}"
        );
        // An approval does not lift it.
        c.approved = true;
        assert_eq!(c.eval(JudgeResult::Allow).reason, "action_not_granted");
    }
    // The action in the list is allowed, another action of the same tool is not.
    let mut c = Case::new();
    c.grant = Some(grant_with_actions(Some(&["send"])));
    assert_eq!(
        stage_of(&c.eval(JudgeResult::Allow)),
        (Outcome::Allow, "grant")
    );
    c.grant = Some(grant_with_actions(Some(&["list"])));
    assert_eq!(c.eval(JudgeResult::Allow).reason, "action_not_granted");
    // An empty list covers no action either.
    c.grant = Some(grant_with_actions(Some(&[])));
    assert_eq!(c.eval(JudgeResult::Allow).reason, "action_not_granted");
}

#[test]
fn a_deny_grant_denies_whatever_its_action_list_holds() {
    // A deny grant with an empty or NULL list must not read as "denies nothing" (#830).
    for actions in [None, Some(&[][..]), Some(&["send"][..])] {
        let mut c = Case::new();
        c.grant = Some(Grant {
            mode: GrantMode::Deny,
            ..grant_with_actions(actions)
        });
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(
            (stage_of(&d), d.reason.as_str()),
            ((Outcome::Block, "hard_rules"), "grant_denied"),
            "{actions:?}"
        );
    }
}

#[test]
fn a_tool_ref_without_an_action_is_blocked_by_a_grant_with_actions() {
    let g = grant_with_actions(Some(&["send"]));
    assert!(g.covers_action("send"));
    assert!(!g.covers_action(""));
    assert!(!g.covers_action("delete"));
    // A ref without an action is not a ref, so it has no action at all.
    assert_eq!(crate::eval::parse_tool_ref("mail@1"), None);
    // NULL covers nothing, not even an empty action.
    assert!(!grant_with_actions(None).covers_action(""));
    assert!(!grant_with_actions(None).covers_action("send"));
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
        actions: Some(crate::eval::every_test_actions()),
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

#[test]
fn glob_matching() {
    use super::matcher::glob_match;
    assert!(glob_match("mail@*", "mail@1:send"));
    assert!(glob_match("*:send", "mail@1:send"));
    assert!(glob_match("*", ""));
    assert!(!glob_match("mail@2*", "mail@1:send"));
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

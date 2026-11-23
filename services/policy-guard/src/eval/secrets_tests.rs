//! Evaluation tests for the worker-executed `secrets@` tool on `internal:secrets`.

use serde_json::json;

use super::*;

const SECRETS_DEST: &str = "internal:secrets";
const REQUEST: &str = "secrets@1:request";
const LIST: &str = "secrets@1:list";

/// A secrets action; `destination` and `domains` default to the legitimate pairing.
struct SecretsCase {
    tool_ref: &'static str,
    destination: &'static str,
    domains: Vec<String>,
    risk: RiskClass,
    taint: Vec<String>,
    rules: Vec<Rule>,
    granted: bool,
}

impl SecretsCase {
    fn new(tool_ref: &'static str, risk: RiskClass) -> Self {
        Self {
            tool_ref,
            destination: SECRETS_DEST,
            domains: vec![SECRETS_DEST.to_string()],
            risk,
            taint: vec![],
            rules: vec![],
            granted: true,
        }
    }

    fn with_rule(mut self, mode: RuleMode) -> Self {
        self.rules = vec![Rule {
            scope: Scope::Tool,
            scope_ref: Some("secrets".to_string()),
            conditions: json!({"tool_ref": "secrets@*"}),
            mode,
            always_ask: false,
            expired: false,
        }];
        self
    }

    fn eval(&self, judge: JudgeResult) -> Decision {
        let args = json!({});
        let g = Grant {
            mode: GrantMode::Allow,
            limits: serde_json::Value::Null,
            actions: Some(crate::eval::every_test_actions()),
        };
        let ctx = EvalCtx {
            agent_id: "AGENT",
            tool_ref: self.tool_ref,
            destination: self.destination,
            host: None,
            arguments: &args,
            taint: &self.taint,
            justification: "",
            mode: AgentMode::Normal,
            risk: self.risk,
            allowed_domains: &self.domains,
            credential_handle: "",
            destination_arg: "",
            grant: self.granted.then_some(&g),
            rules: &self.rules,
            approved: false,
            control_held_by_user: false,
            unattended: false,
            restart: None,
        };
        evaluate(&ctx, judge)
    }
}

fn both() -> [SecretsCase; 2] {
    [
        SecretsCase::new(REQUEST, RiskClass::WriteReversible),
        SecretsCase::new(LIST, RiskClass::Read),
    ]
}

#[test]
fn secrets_tools_are_worker_executed_so_no_token_is_minted() {
    assert!(is_worker_executed(REQUEST));
    assert!(is_worker_executed(LIST));
    assert!(!is_runtime_executed(REQUEST));
}

#[test]
fn request_and_list_skip_the_judge() {
    for (c, reason) in both().into_iter().zip(["secrets_request", "secrets_read"]) {
        for judge in [
            JudgeResult::Ask,
            JudgeResult::Unavailable,
            JudgeResult::Block,
        ] {
            let d = c.eval(judge);
            assert_eq!(d.outcome, Outcome::Allow, "{} {judge:?}", c.tool_ref);
            assert_eq!(d.reason, reason, "{} {judge:?}", c.tool_ref);
        }
    }
}

#[test]
fn without_the_grant_both_are_refused() {
    for mut c in both() {
        c.granted = false;
        let d = c.eval(JudgeResult::Allow);
        assert_eq!((d.outcome, d.reason.as_str()), (Outcome::Block, "no_grant"));
    }
}

#[test]
fn a_user_deny_rule_denies_and_an_ask_rule_asks() {
    for c in both() {
        let denied = c.with_rule(RuleMode::Deny).eval(JudgeResult::Allow);
        assert_eq!(
            (denied.outcome, denied.reason.as_str()),
            (Outcome::Block, "rule_deny")
        );
    }
    for c in both() {
        let asked = c.with_rule(RuleMode::Ask).eval(JudgeResult::Allow);
        assert_eq!(
            (asked.outcome, asked.reason.as_str()),
            (Outcome::Ask, "rule_ask")
        );
    }
}

#[test]
fn a_tainted_request_stays_allowed() {
    let mut c = SecretsCase::new(REQUEST, RiskClass::WriteReversible);
    c.taint = vec!["web".to_string()];
    let d = c.eval(JudgeResult::Ask);
    assert_eq!(
        (d.outcome, d.reason.as_str()),
        (Outcome::Allow, "secrets_request")
    );
}

#[test]
fn a_wrong_prefix_or_destination_is_invalid() {
    let wrong_tool = SecretsCase::new("other@1:request", RiskClass::WriteReversible);
    let mut wrong_dest = SecretsCase::new(REQUEST, RiskClass::WriteReversible);
    wrong_dest.destination = "internal:skills";
    wrong_dest.domains = vec!["internal:skills".to_string()];
    let mut wrong_domains = SecretsCase::new(LIST, RiskClass::Read);
    wrong_domains.domains = vec![SECRETS_DEST.to_string(), "example.com".to_string()];
    let files_on_secrets = SecretsCase::new("files@1:read", RiskClass::Read);
    for c in [wrong_tool, wrong_dest, wrong_domains, files_on_secrets] {
        let d = c.eval(JudgeResult::Allow);
        assert_eq!(d.outcome, Outcome::Block, "{}", c.tool_ref);
        assert_eq!(d.reason, "destination_invalid", "{}", c.tool_ref);
    }
}

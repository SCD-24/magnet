use super::*;

const START_PROGRAM: &str = "computer@1:start_program";

fn desktop_eval(args: &Value, rules: &[Rule], mode: AgentMode, approved: bool) -> Decision {
    let domains = vec![INTERNAL_COMPUTER_DESTINATION.to_string()];
    let g = grant(GrantMode::Allow);
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref: START_PROGRAM,
        destination: INTERNAL_COMPUTER_DESTINATION,
        host: None,
        arguments: args,
        taint: &[],
        justification: "",
        mode,
        risk: RiskClass::WriteIrreversible,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: Some(&g),
        rules,
        approved,
        control_held_by_user: false,
        unattended: false,
    };
    evaluate(&ctx, JudgeResult::Allow)
}

fn desktop_args() -> Value {
    json!({"name": "app", "command": "xterm", "desktop": true})
}

#[test]
fn desktop_start_asks_without_rules_and_when_the_user_rule_is_relaxed() {
    let d = desktop_eval(&desktop_args(), &[], AgentMode::Normal, false);
    assert_eq!(stage_of(&d), (Outcome::Ask, "always_ask"));
    assert_eq!(d.reason, "always_ask_builtin");
    let mut allow = rule(RuleMode::Allow, Scope::Agent, Some("AGENT"));
    allow.conditions = json!({"tool_ref": "computer@*:start_program"});
    let d = desktop_eval(&desktop_args(), &[allow], AgentMode::Normal, false);
    assert_eq!(d.reason, "always_ask_builtin");
}

#[test]
fn approved_desktop_start_is_allowed() {
    let d = desktop_eval(&desktop_args(), &[], AgentMode::Normal, true);
    assert_eq!(d.outcome, Outcome::Allow);
}

#[test]
fn only_boolean_true_desktop_triggers_the_built_in() {
    for args in [
        json!({"name": "app", "desktop": false}),
        json!({"name": "app"}),
        json!({"name": "app", "desktop": "true"}),
        json!({"name": "app", "desktop": 1}),
    ] {
        let d = desktop_eval(&args, &[], AgentMode::Normal, false);
        assert_eq!(stage_of(&d), (Outcome::Allow, "grant"), "{args}");
    }
}

#[test]
fn proactive_desktop_start_is_blocked_never_asked() {
    for approved in [false, true] {
        let d = desktop_eval(&desktop_args(), &[], AgentMode::Proactive, approved);
        assert_eq!(stage_of(&d), (Outcome::Block, "mode"));
        assert_eq!(d.reason, "proactive_write_blocked");
    }
}

use super::*;
use crate::eval::builtin::INSTALL_PACKAGES_TOOL_REF;

/// `tool_ref` on `internal:computer` as an irreversible write, with the given rules and state.
fn install_eval(tool_ref: &str, rules: &[Rule], mode: AgentMode, approved: bool) -> Decision {
    let c = Case::new();
    let domains = vec![INTERNAL_COMPUTER_DESTINATION.to_string()];
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref,
        destination: INTERNAL_COMPUTER_DESTINATION,
        host: None,
        arguments: &c.args,
        taint: &[],
        justification: "",
        mode,
        risk: RiskClass::WriteIrreversible,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: c.grant.as_ref(),
        rules,
        approved,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    };
    evaluate(&ctx, JudgeResult::Allow)
}

fn allow_rules() -> Vec<Rule> {
    let mut by_tool = rule(RuleMode::Allow, Scope::Tool, Some("computer"));
    by_tool.conditions = json!({"tool_ref": INSTALL_PACKAGES_TOOL_REF});
    vec![
        rule(RuleMode::Allow, Scope::User, None),
        rule(RuleMode::Allow, Scope::Agent, Some("AGENT")),
        rule(RuleMode::Allow, Scope::Tool, Some("computer")),
        rule(
            RuleMode::Allow,
            Scope::Tool,
            Some(INSTALL_PACKAGES_TOOL_REF),
        ),
        by_tool,
    ]
}

#[test]
fn install_packages_asks_without_rules_and_with_any_allow_rule() {
    let normal = AgentMode::Normal;
    let d = install_eval(INSTALL_PACKAGES_TOOL_REF, &[], normal, false);
    assert_eq!(stage_of(&d), (Outcome::Ask, "always_ask"));
    assert_eq!(d.reason, "always_ask_builtin");
    for r in allow_rules() {
        let d = install_eval(INSTALL_PACKAGES_TOOL_REF, &[r], normal, false);
        assert_eq!(stage_of(&d), (Outcome::Ask, "always_ask"));
        assert_eq!(d.reason, "always_ask_builtin");
    }
    let d = install_eval("computer@2:install_packages", &allow_rules(), normal, false);
    assert_eq!(d.reason, "always_ask_builtin");
}

#[test]
fn approved_install_packages_retry_is_allowed() {
    let d = install_eval(INSTALL_PACKAGES_TOOL_REF, &[], AgentMode::Normal, true);
    assert_eq!(d.outcome, Outcome::Allow);
    let d = install_eval(
        INSTALL_PACKAGES_TOOL_REF,
        &allow_rules(),
        AgentMode::Normal,
        true,
    );
    assert_eq!(d.outcome, Outcome::Allow);
}

#[test]
fn proactive_install_packages_is_blocked_never_asked() {
    for approved in [false, true] {
        for rules in [vec![], allow_rules()] {
            let d = install_eval(
                INSTALL_PACKAGES_TOOL_REF,
                &rules,
                AgentMode::Proactive,
                approved,
            );
            assert_eq!(stage_of(&d), (Outcome::Block, "mode"));
            assert_eq!(d.reason, "proactive_write_blocked");
        }
    }
}

#[test]
fn other_computer_actions_are_not_built_in_always_ask() {
    let normal = AgentMode::Normal;
    for tool in [
        "computer@1:exec",
        "computer@1:install_packages_x",
        "mail@1:install_packages",
    ] {
        let d = install_eval(tool, &[], normal, false);
        assert_ne!(d.stage, "always_ask", "{tool}");
        assert_ne!(d.reason, "always_ask_builtin", "{tool}");
    }
}

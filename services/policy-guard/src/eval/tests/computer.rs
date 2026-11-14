use super::*;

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
        restart: None,
    };
    evaluate(&ctx, JudgeResult::Allow)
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
        restart: None,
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
        ("computer@1:wait_for", RiskClass::Read),
        ("computer@1:set_value", RiskClass::WriteReversible),
        ("computer@1:start_program", RiskClass::WriteIrreversible),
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
        restart: None,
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
fn computer_wait_for_is_allowed_without_the_judge_even_when_tainted() {
    for tainted in [false, true] {
        let risk = RiskClass::Read;
        let d = computer_judged_eval("computer@1:wait_for", risk, &[], tainted, JudgeResult::Ask);
        assert_eq!(stage_of(&d), (Outcome::Allow, "grant"), "{tainted}");
        assert_eq!(d.reason, "computer_read", "{tainted}");
    }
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
        restart: None,
    };
    evaluate(&ctx, JudgeResult::Allow)
}

#[test]
fn tainted_computer_reversible_write_with_allow_rule_asks_until_the_vm_gate_enforces() {
    let rules = [rule(RuleMode::Allow, Scope::User, None)];
    let d = tainted_computer_eval(
        "computer@1:type",
        INTERNAL_COMPUTER_DESTINATION,
        RiskClass::WriteReversible,
        &rules,
        false,
    );
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn tainted_computer_exec_asks_without_the_judge_until_the_vm_gate_enforces() {
    let d = tainted_computer_eval(
        "computer@1:exec",
        INTERNAL_COMPUTER_DESTINATION,
        RiskClass::WriteReversible,
        &[],
        false,
    );
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

/// A `computer@1:*` action on `internal:computer` with the given risk, rules, taint and judge.
fn computer_judged_eval(
    tool_ref: &str,
    risk: RiskClass,
    rules: &[Rule],
    tainted: bool,
    judge: JudgeResult,
) -> Decision {
    let c = Case::new();
    let domains = vec![INTERNAL_COMPUTER_DESTINATION.to_string()];
    let taint = if tainted {
        vec!["web".to_string()]
    } else {
        vec![]
    };
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref,
        destination: INTERNAL_COMPUTER_DESTINATION,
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
        control_held_by_user: false,
        unattended: false,
        restart: None,
    };
    evaluate(&ctx, judge)
}

#[test]
fn computer_reversible_writes_skip_the_judge() {
    for tool in ["computer@1:move", "computer@1:exec", "computer@1:set_value"] {
        let risk = RiskClass::WriteReversible;
        let clean = computer_judged_eval(tool, risk, &[], false, JudgeResult::Ask);
        assert_eq!(stage_of(&clean), (Outcome::Allow, "grant"), "{tool}");
        assert_eq!(clean.reason, "computer_write", "{tool}");
        // The judge's Ask is not the decision: taint asks while the VM gate is off.
        let tainted = computer_judged_eval(tool, risk, &[], true, JudgeResult::Ask);
        assert_eq!(stage_of(&tainted), (Outcome::Ask, "taint"), "{tool}");
        assert_eq!(tainted.reason, "tainted_input", "{tool}");
    }
}

#[test]
fn a_deny_rule_beats_the_computer_write_allowance() {
    let rules = [rule(RuleMode::Deny, Scope::User, None)];
    let risk = RiskClass::WriteReversible;
    let d = computer_judged_eval("computer@1:move", risk, &rules, false, JudgeResult::Ask);
    assert_eq!(stage_of(&d), (Outcome::Block, "user_rules"));
}

#[test]
fn computer_irreversible_actions_are_still_judged() {
    let risk = RiskClass::WriteIrreversible;
    let d = computer_judged_eval("computer@1:exec", risk, &[], false, JudgeResult::Ask);
    assert_eq!(stage_of(&d), (Outcome::Ask, "judge"));
    assert_eq!(d.reason, "judge_ask");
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
        restart: None,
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

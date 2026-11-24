use super::*;

const START_PROGRAM: &str = "computer@1:start_program";

/// The default agent-scope always-ask rule for `start_program`, exactly as the registry seeds it.
fn start_program_rule() -> Rule {
    Rule {
        scope: Scope::Agent,
        scope_ref: Some("AGENT".to_string()),
        conditions: json!({"tool_ref": "computer@*:start_program"}),
        mode: RuleMode::Ask,
        always_ask: true,
        expired: false,
    }
}

/// A computer action on `internal:computer` with an allow grant, the way the catalogue risk-classes
/// the program actions: `start_program` is irreversible, which is what keeps it out of the
/// reversible-write taint exemption.
fn program_eval(tool_ref: &str, risk: RiskClass, rules: &[Rule], taint: &[String]) -> Decision {
    let args = json!({"name": "web", "command": "python3 -m http.server"});
    let domains = vec![INTERNAL_COMPUTER_DESTINATION.to_string()];
    let g = grant(GrantMode::Allow);
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref,
        destination: INTERNAL_COMPUTER_DESTINATION,
        host: None,
        arguments: &args,
        taint,
        justification: "",
        mode: AgentMode::Normal,
        risk,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: Some(&g),
        rules,
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart: None,
    };
    evaluate(&ctx, JudgeResult::Allow)
}

fn start(rules: &[Rule], taint: &[String]) -> Decision {
    program_eval(START_PROGRAM, RiskClass::WriteIrreversible, rules, taint)
}

fn web_taint() -> Vec<String> {
    vec!["web".to_string()]
}

#[test]
fn start_program_asks_by_default_through_the_default_rule() {
    let d = start(&[start_program_rule()], &[]);
    assert_eq!(stage_of(&d), (Outcome::Ask, "always_ask"));
    assert_eq!(d.reason, "always_ask_rule");

    // Another agent's rule does not apply to this agent.
    let mut other = start_program_rule();
    other.scope_ref = Some("OTHER".to_string());
    assert_eq!(start(&[other], &[]).outcome, Outcome::Allow);
}

#[test]
fn a_user_who_relaxes_the_rule_gets_allow_on_an_untainted_start() {
    let d = start(&[], &[]);
    assert_eq!(stage_of(&d), (Outcome::Allow, "grant"));
}

#[test]
fn a_tainted_start_still_asks_after_the_rule_is_relaxed() {
    let d = start(&[], &web_taint());
    assert_eq!(stage_of(&d), (Outcome::Ask, "taint"));
    assert_eq!(d.reason, "tainted_input");
}

#[test]
fn the_start_rule_leaves_stop_list_and_logs_alone() {
    let rules = [start_program_rule()];
    let actions = [
        ("computer@1:stop_program", RiskClass::WriteReversible),
        ("computer@1:list_programs", RiskClass::Read),
        ("computer@1:program_logs", RiskClass::Read),
    ];
    for (tool, risk) in actions {
        let d = program_eval(tool, risk, &rules, &web_taint());
        if risk == RiskClass::Read {
            assert_eq!(d.outcome, Outcome::Allow, "{tool}");
        } else {
            // The start rule does not apply. Taint asks while the VM gate is off.
            assert_eq!(stage_of(&d), (Outcome::Ask, "taint"), "{tool}");
            assert_eq!(d.reason, "tainted_input", "{tool}");
        }
    }
}

/// `tool_ref` during a hold, on `destination`, under grant `g`.
fn held_eval(
    tool_ref: &str,
    g: Option<&Grant>,
    destination: &str,
    risk: RiskClass,
    approved: bool,
) -> Decision {
    let args = json!({"name": "web"});
    let domains = vec![INTERNAL_COMPUTER_DESTINATION.to_string()];
    let host = destination
        .strip_prefix("https://")
        .map(|d| d.split('/').next().unwrap());
    let ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref,
        destination,
        host,
        arguments: &args,
        taint: &[],
        justification: "",
        mode: AgentMode::Normal,
        risk,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: g,
        rules: &[],
        approved,
        control_held_by_user: true,
        unattended: false,
        restart: None,
    };
    evaluate(&ctx, JudgeResult::Allow)
}

/// `tool_ref` during a hold under an allow grant, as an approved call when `approved`.
fn held_allowed(tool_ref: &str, approved: bool) -> Decision {
    // The grant lists the proposed action: a grant without a list covers none (#830).
    let action = super::super::parse_tool_ref(tool_ref).map_or("", |(_, _, action)| action);
    let g = Grant {
        actions: Some(vec![action.to_string()]),
        ..grant(GrantMode::Allow)
    };
    let dest = INTERNAL_COMPUTER_DESTINATION;
    held_eval(tool_ref, Some(&g), dest, RiskClass::Read, approved)
}

#[test]
fn the_guards_control_free_list_is_the_shared_definition() {
    assert_eq!(
        super::super::hard::CONTROL_FREE_ACTIONS,
        token_verify::input::CONTROL_FREE_KINDS
    );
    assert!(super::super::hard::CONTROL_FREE_ACTIONS.contains(&"keep_program_awake"));
}

#[test]
fn the_control_free_program_and_wake_actions_pass_during_a_hold() {
    for tool in [
        "computer@1:list_programs",
        "computer@1:program_logs",
        "computer@1:stop_program",
        "computer@1:keep_program_awake",
        "computer@1:wake_when",
        "computer@1:list_wakes",
        "computer@1:cancel_wake",
    ] {
        assert_eq!(held_allowed(tool, false).outcome, Outcome::Allow, "{tool}");
    }
}

#[test]
fn everything_else_on_the_computer_tool_stays_blocked_during_a_hold() {
    for tool in [
        "computer@1:screenshot",
        "computer@1:ui_tree",
        "computer@1:wait_for",
        "computer@1:exec",
        "computer@1:start_program",
        "computer@1:click",
        "computer@1:type",
        "computer@1:key",
        "computer@1:scroll",
        "computer@1:set_value",
        "computer@1:stop_program_x",
        "computer@1:xstop_program",
        "computer@1:STOP_PROGRAM",
        "computer@1:stop_program:x",
        "computer@1:x:stop_program",
        "computer@1:",
        "computer@1",
        "computer@2:stop_program",
        "computer@:stop_program",
        "computer@stop_program",
    ] {
        let d = held_allowed(tool, false);
        assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"), "{tool}");
        // A tool ref that does not parse has no action, which no grant covers: the grant gate answers first.
        let want = if super::super::parse_tool_ref(tool).is_none() {
            "action_not_granted"
        } else {
            "control_held_by_user"
        };
        assert_eq!(d.reason, want, "{tool}");
    }
}

/// The built-in always-ask rule answers `install_packages` before the hard rules, as it did before
/// the carve-out: it never allows, and the approved retry is what meets the hold.
#[test]
fn install_packages_asks_first_and_its_approved_retry_is_blocked_during_a_hold() {
    const INSTALL: &str = "computer@1:install_packages";
    assert_eq!(held_allowed(INSTALL, false).outcome, Outcome::Ask);
    let d = held_allowed(INSTALL, true);
    assert_eq!(stage_of(&d), (Outcome::Block, "hard_rules"));
    assert_eq!(d.reason, "control_held_by_user");
}

#[test]
fn the_same_action_name_on_another_tool_is_not_carved_out() {
    // A hold has never applied to other tools, so these answer as they do with no hold; what
    // matters is that the carve-out names only the computer tool.
    for tool in [
        "files@1:stop_program",
        "computerx@1:stop_program",
        "xcomputer@1:stop_program",
    ] {
        assert!(!super::super::hard::is_control_free_action(tool), "{tool}");
    }
}

#[test]
fn the_carve_out_skips_only_the_hold_and_every_other_hard_check_still_runs() {
    const STOP: &str = "computer@1:stop_program";
    let internal = INTERNAL_COMPUTER_DESTINATION;
    let reason_of = |g: Option<&Grant>, dest: &str, risk| {
        let d = held_eval(STOP, g, dest, risk, false);
        (d.outcome, d.reason)
    };
    assert_eq!(
        reason_of(None, internal, RiskClass::Read),
        (Outcome::Block, "no_grant".to_string())
    );
    let denied = grant(GrantMode::Deny);
    assert_eq!(
        reason_of(Some(&denied), internal, RiskClass::Read),
        (Outcome::Block, "grant_denied".to_string())
    );
    let allow = grant(GrantMode::Allow);
    assert_eq!(
        reason_of(Some(&allow), "https://evil.example/x", RiskClass::Read),
        (Outcome::Block, "domain_not_allowed".to_string())
    );
    assert_eq!(
        reason_of(Some(&allow), internal, RiskClass::Spend),
        (Outcome::Ask, "spend_requires_approval".to_string())
    );
    let approve = grant(GrantMode::Approve);
    assert_eq!(
        reason_of(Some(&approve), internal, RiskClass::Read),
        (Outcome::Ask, "grant_requires_approval".to_string())
    );
}

use super::*;
use crate::eval::switches::{
    skip_all_decision, GateSwitches, REASON_AGENT_SKIP_ALL_LIFTED, REASON_SKIP_ALL_LIFTED,
};

const START_PROGRAM: &str = "computer@1:start_program";

const SKIP_ALL: GateSwitches = GateSwitches {
    skip_all: true,
    agent_skip_all: false,
    agent_override: false,
};
const AGENT_SKIP_ALL: GateSwitches = GateSwitches {
    skip_all: false,
    agent_skip_all: true,
    agent_override: false,
};

static APPROVE_GRANT: std::sync::LazyLock<Grant> = std::sync::LazyLock::new(|| Grant {
    mode: GrantMode::Approve,
    limits: Value::Null,
    actions: Some(crate::eval::every_test_actions()),
});

/// The decision the Guard's switch path reaches (the gate stage aside), after `edit` changes the
/// attended, allowed, irreversible base call.
fn desktop_with(
    args: &Value,
    rules: &[Rule],
    edit: impl FnOnce(&mut EvalCtx<'_>),
    switches: GateSwitches,
) -> Decision {
    call_with(args, rules, None, edit, switches)
}

/// [`desktop_with`] with `restart` as the call's restart-continuation facts.
pub(super) fn call_with(
    args: &Value,
    rules: &[Rule],
    restart: Option<RestartFacts<'_>>,
    edit: impl FnOnce(&mut EvalCtx<'_>),
    switches: GateSwitches,
) -> Decision {
    let domains = vec![INTERNAL_COMPUTER_DESTINATION.to_string()];
    let g = grant(GrantMode::Allow);
    let mut ctx = EvalCtx {
        agent_id: "AGENT",
        tool_ref: START_PROGRAM,
        destination: INTERNAL_COMPUTER_DESTINATION,
        host: None,
        arguments: args,
        taint: &[],
        justification: "",
        mode: AgentMode::Normal,
        risk: RiskClass::WriteIrreversible,
        allowed_domains: &domains,
        credential_handle: "",
        destination_arg: "",
        grant: Some(&g),
        rules,
        approved: false,
        control_held_by_user: false,
        unattended: false,
        restart,
    };
    edit(&mut ctx);
    switch_path(&ctx, switches)
}

fn switch_path(ctx: &EvalCtx<'_>, switches: GateSwitches) -> Decision {
    let modes = (GateMode::Off, GateMode::Off);
    if switches.skips_all() {
        return skip_all_decision(modes, ctx, Some(JudgeResult::Allow), false, switches);
    }
    match run_stages(modes.0, modes.1, ctx) {
        Stage::Done(d) => d,
        Stage::NeedsJudge(base) => finish(modes.0, modes.1, ctx, base, JudgeResult::Allow),
    }
}

fn desktop_eval(args: &Value, rules: &[Rule], mode: AgentMode, approved: bool) -> Decision {
    let edit = |c: &mut EvalCtx<'_>| {
        c.mode = mode;
        c.approved = approved;
    };
    desktop_with(args, rules, edit, GateSwitches::default())
}

pub(super) fn desktop_args() -> Value {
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
fn only_boolean_true_desktop_triggers_the_built_in_and_skip_all_leaves_the_rest_alone() {
    for args in [
        json!({"name": "app", "desktop": false}),
        json!({"name": "app"}),
        json!({"name": "app", "desktop": "true"}),
        json!({"name": "app", "desktop": 1}),
    ] {
        let d = desktop_eval(&args, &[], AgentMode::Normal, false);
        assert_eq!(d, Decision::allow("grant", "grant_allow"), "{args}");
        for switches in [SKIP_ALL, AGENT_SKIP_ALL] {
            assert_eq!(desktop_with(&args, &[], |_| {}, switches), d, "{args}");
        }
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

#[test]
fn either_skip_all_lets_a_desktop_start_through_with_an_audited_reason() {
    for (switches, reason) in [
        (SKIP_ALL, REASON_SKIP_ALL_LIFTED),
        (AGENT_SKIP_ALL, REASON_AGENT_SKIP_ALL_LIFTED),
    ] {
        let d = desktop_with(&desktop_args(), &[], |_| {}, switches);
        assert_eq!(d, Decision::allow("grant", reason));
    }
    let only_override = GateSwitches {
        agent_override: true,
        ..GateSwitches::default()
    };
    let d = desktop_with(&desktop_args(), &[], |_| {}, only_override);
    assert_eq!(d, Decision::ask("always_ask", "always_ask_builtin"));
}

#[test]
fn skip_all_lets_an_unattended_low_risk_desktop_start_through_but_never_a_high_risk_or_proactive_one(
) {
    let unattended = |risk| {
        move |c: &mut EvalCtx<'_>| {
            c.unattended = true;
            c.risk = risk;
        }
    };
    let proactive = |c: &mut EvalCtx<'_>| c.mode = AgentMode::Proactive;
    for (switches, reason) in [
        (SKIP_ALL, REASON_SKIP_ALL_LIFTED),
        (AGENT_SKIP_ALL, REASON_AGENT_SKIP_ALL_LIFTED),
    ] {
        let high = desktop_with(
            &desktop_args(),
            &[],
            unattended(RiskClass::WriteIrreversible),
            switches,
        );
        assert_eq!(high, Decision::block("hard_rules", "unattended_high_risk"));
        let low = desktop_with(
            &desktop_args(),
            &[],
            unattended(RiskClass::WriteReversible),
            switches,
        );
        assert_eq!((low.outcome, low.reason.as_str()), (Outcome::Allow, reason));
        let d = desktop_with(&desktop_args(), &[], proactive, switches);
        assert_eq!(d, Decision::block("mode", "proactive_write_blocked"));
    }
}

#[test]
fn a_lifted_desktop_start_satisfies_always_ask_rules_and_grant_approve_but_meets_deny_and_hold() {
    let mut always = rule(RuleMode::Allow, Scope::User, None);
    always.always_ask = true;
    let (always, deny) = ([always], [rule(RuleMode::Deny, Scope::User, None)]);
    let held = |c: &mut EvalCtx<'_>| c.control_held_by_user = true;
    let approve = |c: &mut EvalCtx<'_>| c.grant = Some(&*APPROVE_GRANT);
    for (switches, reason) in [
        (SKIP_ALL, REASON_SKIP_ALL_LIFTED),
        (AGENT_SKIP_ALL, REASON_AGENT_SKIP_ALL_LIFTED),
    ] {
        let d = desktop_with(&desktop_args(), &always, |_| {}, switches);
        assert_eq!((d.outcome, d.reason.as_str()), (Outcome::Allow, reason));
        let d = desktop_with(&desktop_args(), &deny, |_| {}, switches);
        assert_eq!(d, Decision::block("user_rules", "rule_deny"));
        let d = desktop_with(&desktop_args(), &[], held, switches);
        assert_eq!(d, Decision::block("hard_rules", "control_held_by_user"));
        let d = desktop_with(&desktop_args(), &[], approve, switches);
        assert_eq!((d.outcome, d.reason.as_str()), (Outcome::Allow, reason));
    }
}

const READ_PAGE: &str = "computer@1:read_page";

fn login_read(args: &Value, edit: impl FnOnce(&mut EvalCtx<'_>)) -> Decision {
    let edit = |c: &mut EvalCtx<'_>| {
        c.tool_ref = READ_PAGE;
        c.risk = RiskClass::Read;
        edit(c);
    };
    desktop_with(args, &[], edit, GateSwitches::default())
}

#[test]
fn a_login_read_page_is_blocked_unattended_and_proactive_and_asks_attended() {
    let args = json!({"url": "https://example.com", "use_login": true});
    let d = login_read(&args, |c| c.unattended = true);
    assert_eq!(d, Decision::block("hard_rules", "unattended_login_read"));
    for approved in [false, true] {
        let d = login_read(&args, |c| {
            c.mode = AgentMode::Proactive;
            c.approved = approved;
        });
        assert_eq!(d, Decision::block("mode", "proactive_write_blocked"));
    }
    let d = login_read(&args, |_| {});
    assert_eq!(d, Decision::ask("always_ask", "always_ask_builtin"));
    let d = login_read(&args, |c| c.approved = true);
    assert_eq!(d.outcome, Outcome::Allow);
}

#[test]
fn a_page_read_without_login_is_an_ordinary_read() {
    for args in [
        json!({"url": "https://example.com", "use_login": false}),
        json!({"url": "https://example.com"}),
    ] {
        for unattended in [false, true] {
            let d = login_read(&args, |c| c.unattended = unattended);
            assert_eq!(d, Decision::allow("grant", "computer_read"), "{args}");
        }
    }
}

#[test]
fn a_non_boolean_use_login_is_treated_as_login() {
    for value in [
        json!("true"),
        json!("false"),
        json!(1),
        json!(0),
        Value::Null,
    ] {
        let args = json!({"url": "https://example.com", "use_login": value});
        let d = login_read(&args, |c| c.unattended = true);
        assert_eq!(d.reason, "unattended_login_read", "{args}");
        let d = login_read(&args, |_| {});
        assert_eq!(
            d,
            Decision::ask("always_ask", "always_ask_builtin"),
            "{args}"
        );
    }
}

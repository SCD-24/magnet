use super::*;
use crate::eval::switches::{
    lift_rule_ask, mark_lifted, GateSwitches, REASON_AGENT_SKIP_ALL_LIFTED, REASON_SKIP_ALL_LIFTED,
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

static APPROVE_GRANT: Grant = Grant {
    mode: GrantMode::Approve,
    limits: Value::Null,
};

/// The decision the Guard's switch path reaches (the gate stage aside), after `edit` changes the
/// attended, allowed, irreversible base call.
fn desktop_with(
    args: &Value,
    rules: &[Rule],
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
    };
    edit(&mut ctx);
    switch_path(&ctx, switches)
}

fn switch_path(ctx: &EvalCtx<'_>, switches: GateSwitches) -> Decision {
    let staged = run_stages(GateMode::Off, GateMode::Off, ctx);
    let (stage, lifted) = lift_rule_ask(GateMode::Off, GateMode::Off, ctx, staged, switches);
    let decision = match stage {
        Stage::Done(d) => d,
        Stage::NeedsJudge(base) => {
            finish(GateMode::Off, GateMode::Off, ctx, base, JudgeResult::Allow)
        }
    };
    mark_lifted(decision, lifted, switches)
}

fn desktop_eval(args: &Value, rules: &[Rule], mode: AgentMode, approved: bool) -> Decision {
    let edit = |c: &mut EvalCtx<'_>| {
        c.mode = mode;
        c.approved = approved;
    };
    desktop_with(args, rules, edit, GateSwitches::default())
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
fn skip_all_never_lets_a_desktop_start_through_unattended_or_proactive() {
    let unattended = |risk| {
        move |c: &mut EvalCtx<'_>| {
            c.unattended = true;
            c.risk = risk;
        }
    };
    let proactive = |c: &mut EvalCtx<'_>| c.mode = AgentMode::Proactive;
    for switches in [SKIP_ALL, AGENT_SKIP_ALL] {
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
        assert_eq!(low, Decision::ask("always_ask", "always_ask_builtin"));
        let d = desktop_with(&desktop_args(), &[], proactive, switches);
        assert_eq!(d, Decision::block("mode", "proactive_write_blocked"));
    }
}

#[test]
fn a_lifted_desktop_start_still_meets_always_ask_and_deny_rules_and_hard_rules() {
    let mut always = rule(RuleMode::Allow, Scope::User, None);
    always.always_ask = true;
    let (always, deny) = ([always], [rule(RuleMode::Deny, Scope::User, None)]);
    let held = |c: &mut EvalCtx<'_>| c.control_held_by_user = true;
    let approve = |c: &mut EvalCtx<'_>| c.grant = Some(&APPROVE_GRANT);
    for switches in [SKIP_ALL, AGENT_SKIP_ALL] {
        let d = desktop_with(&desktop_args(), &always, |_| {}, switches);
        assert_eq!(d, Decision::ask("always_ask", "always_ask_rule"));
        let d = desktop_with(&desktop_args(), &deny, |_| {}, switches);
        assert_eq!(d, Decision::block("user_rules", "rule_deny"));
        let d = desktop_with(&desktop_args(), &[], held, switches);
        assert_eq!(d, Decision::block("hard_rules", "control_held_by_user"));
        let d = desktop_with(&desktop_args(), &[], approve, switches);
        assert_eq!(d, Decision::ask("hard_rules", "grant_requires_approval"));
    }
}

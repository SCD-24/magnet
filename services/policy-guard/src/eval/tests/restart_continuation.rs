//! Restart continuations: a `computer-runtime:restart` task starting again a program the runtime
//! recorded.

use super::desktop_programs::{call_with, desktop_args};
use super::*;
use crate::eval::hard::{RESTART_CAP, RESTART_WINDOW_S};
use crate::eval::switches::GateSwitches;
use crate::store::{RecordedProgram, TaskPrincipal};

/// Decision time of every continuation here, in epoch seconds.
const NOW: i64 = 1_800_000_000;

/// The continuation task the Computer Runtime creates after a restart, owned by `AGENT`.
fn continuation() -> TaskPrincipal {
    TaskPrincipal {
        user_id: "USER".into(),
        owner_agent_id: Some("AGENT".into()),
        mode: "normal".into(),
        definition_version: None,
        goal: None,
        hop: 0,
        delegation_depth: 0,
        requested_by: Some(RESTART_REQUESTER.into()),
        routine_id: None,
        inherited_taint: Vec::new(),
        goal_author: None,
        unattended: false,
    }
}

/// `AGENT`'s recorded background program `app` running `xterm`.
fn recorded() -> RecordedProgram {
    RecordedProgram {
        user_id: "USER".into(),
        agent_id: "AGENT".into(),
        name: "app".into(),
        command: "xterm".into(),
        desktop: false,
        args: background_args(),
        restart_count: 0,
        restarts_window_start: None,
    }
}

fn background_args() -> Value {
    json!({"name": "app", "command": "xterm"})
}

/// The unattended start of `args` by `tp`'s task with `found` as the store's answer, after `edit`.
fn restart(
    args: &Value,
    tp: &TaskPrincipal,
    found: Option<&RecordedProgram>,
    rules: &[Rule],
    edit: impl FnOnce(&mut EvalCtx<'_>),
) -> Decision {
    let facts = RestartFacts {
        principal: tp,
        recorded: found,
        now: NOW,
    };
    let unattended = |c: &mut EvalCtx<'_>| {
        c.unattended = true;
        edit(c);
    };
    call_with(
        args,
        rules,
        Some(facts),
        unattended,
        GateSwitches::default(),
    )
}

#[test]
fn a_restart_continuation_starts_its_recorded_program_again_with_an_audited_reason() {
    let (tp, desktop_row) = (continuation(), desktop_recorded());
    let allow = Decision::allow("grant", REASON_RESTART_CONTINUATION);
    let d = restart(&background_args(), &tp, Some(&recorded()), &[], |_| {});
    assert_eq!(d, allow);
    let d = restart(&desktop_args(), &tp, Some(&desktop_row), &[], |_| {});
    assert_eq!(d, allow, "both lifted");
    let d = restart(&desktop_args(), &tp, Some(&desktop_row), &[], low_risk);
    assert_eq!(d, allow, "only the desktop ask lifted");
}

/// `AGENT`'s recorded desktop program `app` running `xterm`.
fn desktop_recorded() -> RecordedProgram {
    RecordedProgram {
        desktop: true,
        args: desktop_args(),
        ..recorded()
    }
}

/// Low risk, so the unattended block is out of the way and the desktop built-in shows.
fn low_risk(c: &mut EvalCtx<'_>) {
    c.risk = RiskClass::WriteReversible;
}

fn assert_builtin_ask(why: &str, d: &Decision) {
    let ask = Decision::ask("always_ask", "always_ask_builtin");
    assert_eq!(d, &ask, "{why}");
}

fn assert_blocked(why: &str, d: &Decision) {
    let blocked = Decision::block("hard_rules", "unattended_high_risk");
    assert_eq!(d, &blocked, "{why}");
}

#[test]
fn a_call_that_differs_from_the_recorded_program_stays_blocked_unattended() {
    let (tp, row) = (continuation(), recorded());
    for args in [
        json!({"name": "app", "command": "xterm -e sh"}),
        json!({"name": "app2", "command": "xterm"}),
        json!({"name": "app", "command": "xterm", "desktop": true}),
    ] {
        let d = restart(&args, &tp, Some(&row), &[], |_| {});
        assert_blocked(&args.to_string(), &d);
    }
    let mut rows = [recorded(), recorded(), recorded(), recorded()];
    rows[0].command = "sh".into();
    rows[1].name = "app2".into();
    rows[2].agent_id = "B".into();
    rows[3].user_id = "V".into();
    for r in &rows {
        let d = restart(&background_args(), &tp, Some(r), &[], |_| {});
        assert_blocked(&format!("{r:?}"), &d);
    }
    for args in [background_args(), desktop_args()] {
        let d = restart(&args, &tp, None, &[], |_| {});
        assert_blocked("no row, or the store failed", &d);
    }
}

#[test]
fn an_unrecorded_desktop_program_still_meets_the_builtin_ask_in_a_continuation() {
    let tp = continuation();
    let d = restart(&desktop_args(), &tp, None, &[], low_risk);
    assert_builtin_ask("unrecorded desktop program", &d);
    let d = restart(&desktop_args(), &tp, Some(&recorded()), &[], low_risk);
    assert_builtin_ask("recorded as a background program", &d);
}

#[test]
fn only_the_runtimes_top_level_continuation_task_of_the_agent_qualifies() {
    let (row, desktop_row) = (recorded(), desktop_recorded());
    let edits: [fn(&mut TaskPrincipal); 7] = [
        |t| t.owner_agent_id = Some("B".into()),
        |t| t.routine_id = Some("R".into()),
        |t| t.requested_by = Some("computer-runtime".into()),
        |t| t.requested_by = Some("agent:x".into()),
        |t| t.requested_by = None,
        |t| t.hop = 1,
        |t| t.delegation_depth = 1,
    ];
    for (i, edit) in edits.iter().enumerate() {
        let mut tp = continuation();
        edit(&mut tp);
        let d = restart(&background_args(), &tp, Some(&row), &[], |_| {});
        assert_blocked(&format!("principal edit {i}: {tp:?}"), &d);
        let d = restart(&desktop_args(), &tp, Some(&desktop_row), &[], |_| {});
        assert_blocked(&format!("desktop, principal edit {i}: {tp:?}"), &d);
        let d = restart(&desktop_args(), &tp, Some(&desktop_row), &[], low_risk);
        assert_builtin_ask(&format!("desktop, principal edit {i}: {tp:?}"), &d);
    }
}

#[test]
fn only_a_non_proactive_computer_v1_start_program_qualifies() {
    let (tp, row) = (continuation(), recorded());
    for tool_ref in ["computer@1:install_packages", "computer@2:start_program"] {
        let edit = |c: &mut EvalCtx<'_>| c.tool_ref = tool_ref;
        let d = restart(&background_args(), &tp, Some(&row), &[], edit);
        assert_blocked(tool_ref, &d);
    }
    let proactive = |c: &mut EvalCtx<'_>| c.mode = AgentMode::Proactive;
    let d = restart(&background_args(), &tp, Some(&row), &[], proactive);
    assert_blocked("proactive", &d);
    let low_proactive = |c: &mut EvalCtx<'_>| {
        low_risk(c);
        c.mode = AgentMode::Proactive;
    };
    let desktop_row = desktop_recorded();
    let d = restart(&desktop_args(), &tp, Some(&desktop_row), &[], low_proactive);
    assert_eq!(d, Decision::block("mode", "proactive_write_blocked"));
}

/// Unlike a skip-all, a continuation satisfies no user-written always-ask rule: it lifts only the
/// unattended block and the built-in desktop ask, so a rule the user wrote still asks.
#[test]
fn a_restart_continuation_lifts_only_the_unattended_block_and_the_builtin_desktop_ask() {
    let tp = continuation();
    let deny = [rule(RuleMode::Deny, Scope::User, None)];
    let held = |c: &mut EvalCtx<'_>| c.control_held_by_user = true;
    let mut always = rule(RuleMode::Allow, Scope::User, None);
    always.always_ask = true;
    let always = [always];
    // The edit closure takes any lifetime, so the taint it sets must be 'static.
    let taint: &'static [String] = vec!["web".to_string()].leak();
    let tainted = |c: &mut EvalCtx<'_>| c.taint = taint;
    for (args, row) in [
        (background_args(), recorded()),
        (desktop_args(), desktop_recorded()),
    ] {
        let d = restart(&args, &tp, Some(&row), &deny, |_| {});
        assert_eq!(d, Decision::block("user_rules", "rule_deny"), "{args}");
        let d = restart(&args, &tp, Some(&row), &[], held);
        let held_block = Decision::block("hard_rules", "control_held_by_user");
        assert_eq!(d, held_block, "{args}");
        let d = restart(&args, &tp, Some(&row), &always, |_| {});
        assert_eq!(stage_of(&d), (Outcome::Ask, "always_ask"), "{args}");
        assert_ne!(d.reason, "always_ask_builtin", "{args}");
        let d = restart(&args, &tp, Some(&row), &[], tainted);
        assert_eq!(stage_of(&d), (Outcome::Ask, "taint"), "{args}");
    }
}

#[test]
fn a_continuation_must_carry_exactly_the_recorded_arguments() {
    let tp = continuation();
    let row = RecordedProgram {
        args: json!({"name": "app", "command": "xterm", "keep_awake_minutes": 30}),
        ..recorded()
    };
    let same = json!({"keep_awake_minutes": 30, "command": "xterm", "name": "app"});
    let d = restart(&same, &tp, Some(&row), &[], |_| {});
    assert_eq!(d, Decision::allow("grant", REASON_RESTART_CONTINUATION));
    for args in [
        background_args(),
        json!({"name": "app", "command": "xterm", "keep_awake_minutes": 60}),
        json!({"name": "app", "command": "xterm", "keep_awake_minutes": "30"}),
        json!({"name": "app", "command": "xterm", "keep_awake_minutes": 30, "display": ":1"}),
    ] {
        let d = restart(&args, &tp, Some(&row), &[], |_| {});
        assert_blocked(&args.to_string(), &d);
    }
    let extra = json!({"name": "app", "command": "xterm", "keep_awake_minutes": 30});
    let d = restart(&extra, &tp, Some(&recorded()), &[], |_| {});
    assert_blocked("keep_awake_minutes the row lacks", &d);
}

#[test]
fn a_program_at_its_restart_cap_is_not_lifted_until_its_window_ends() {
    let tp = continuation();
    let row = |restart_count, start| RecordedProgram {
        restart_count,
        restarts_window_start: Some(start),
        ..recorded()
    };
    let capped = row(RESTART_CAP, NOW - RESTART_WINDOW_S + 1);
    let d = restart(&background_args(), &tp, Some(&capped), &[], |_| {});
    assert_blocked("capped within the window", &d);
    let allow = Decision::allow("grant", REASON_RESTART_CONTINUATION);
    for (why, r) in [
        ("window ended", row(RESTART_CAP, NOW - RESTART_WINDOW_S)),
        ("under the cap", row(RESTART_CAP - 1, NOW)),
    ] {
        let d = restart(&background_args(), &tp, Some(&r), &[], |_| {});
        assert_eq!(d, allow, "{why}");
    }
}

/// The reason is renamed only where the lift let the start through: an approved desktop start the
/// built-in ask would not have stopped keeps its own allow reason; an unattended high-risk one,
/// otherwise blocked, is named a continuation even under an allow rule.
#[test]
fn a_continuation_names_only_the_allows_its_lift_made() {
    let (tp, row) = (continuation(), desktop_recorded());
    let allow_rule = [rule(RuleMode::Allow, Scope::User, None)];
    let approved_low = |c: &mut EvalCtx<'_>| {
        low_risk(c);
        c.approved = true;
    };
    let d = restart(&desktop_args(), &tp, Some(&row), &allow_rule, approved_low);
    assert_eq!(d, Decision::allow("user_rules", "rule_allow"));
    let d = restart(&desktop_args(), &tp, Some(&row), &[], approved_low);
    assert_eq!(d, Decision::allow("grant", "computer_write"));
    let d = restart(&desktop_args(), &tp, Some(&row), &allow_rule, |_| {});
    assert_eq!(
        d,
        Decision::allow("user_rules", REASON_RESTART_CONTINUATION)
    );
}

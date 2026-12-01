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

const EXEC: &str = "computer@1:exec";
const RUN_JOB: &str = "computer@1:run_job";

/// The decision for a shell call on `tool_ref` with `args`, after `edit` (a reversible computer
/// write, as the catalogue classes `exec` and `run_job`).
fn shell_call(
    tool_ref: &'static str,
    args: &Value,
    edit: impl FnOnce(&mut EvalCtx<'_>),
    switches: GateSwitches,
) -> Decision {
    let edit = |c: &mut EvalCtx<'_>| {
        c.tool_ref = tool_ref;
        c.risk = RiskClass::WriteReversible;
        edit(c);
    };
    desktop_with(args, &[], edit, switches)
}

/// The profile copy of #860 F1: what the audit ran through `exec` to read a signed-in page.
const F1_COMMAND: &str = "cp -a ~/.config/chromium-profile /tmp/p && chromium --headless=new \
    --dump-dom --user-data-dir=/tmp/p --proxy-server=http://127.0.0.1:3128 https://example.com";

#[test]
fn an_unattended_shell_command_that_names_the_browser_profile_is_blocked() {
    for tool_ref in [EXEC, RUN_JOB] {
        let args = json!({"command": F1_COMMAND, "timeout_s": 60});
        let d = shell_call(
            tool_ref,
            &args,
            |c| c.unattended = true,
            GateSwitches::default(),
        );
        assert_eq!(d, Decision::block("hard_rules", "unattended_login_read"));
    }
}

#[test]
fn the_block_holds_whatever_the_switches_the_approval_and_the_user_rules_say() {
    let args = json!({"command": F1_COMMAND, "timeout_s": 60});
    let block = Decision::block("hard_rules", "unattended_login_read");
    for switches in [SKIP_ALL, AGENT_SKIP_ALL, GateSwitches::default()] {
        for approved in [false, true] {
            let edit = |c: &mut EvalCtx<'_>| {
                c.unattended = true;
                c.approved = approved;
            };
            assert_eq!(shell_call(EXEC, &args, edit, switches), block);
        }
    }
    let mut allow = rule(RuleMode::Allow, Scope::Agent, Some("AGENT"));
    allow.conditions = json!({"tool_ref": "computer@*:exec"});
    let edit = |c: &mut EvalCtx<'_>| {
        c.tool_ref = EXEC;
        c.risk = RiskClass::WriteReversible;
        c.unattended = true;
    };
    let d = desktop_with(&args, &[allow], edit, GateSwitches::default());
    assert_eq!(d, block);
}

#[test]
fn the_working_folder_counts_and_so_do_quotes_case_and_backslashes() {
    for args in [
        json!({"command": "ls", "timeout_s": 5, "cwd": "~/.config/chromium-profile/Default"}),
        json!({"command": "cp -a ~/.config/chro\\mium-profile /tmp/p", "timeout_s": 5}),
        json!({"command": "cp -a ~/.config/'chromium'-profile /tmp/p", "timeout_s": 5}),
        json!({"command": "cp -a ~/.config/\"chro\"mium-profile /tmp/p", "timeout_s": 5}),
        json!({"command": "cp -a ~/.CONFIG/Chromium-Profile /tmp/p", "timeout_s": 5}),
        json!({"command": "tar c ~/.config/google-chrome", "timeout_s": 5}),
        json!({"command": "cat ~/.config/chromium/Default/Cookies", "timeout_s": 5}),
    ] {
        let d = shell_call(
            EXEC,
            &args,
            |c| c.unattended = true,
            GateSwitches::default(),
        );
        assert_eq!(d.reason, "unattended_login_read", "{args}");
    }
}

#[test]
fn an_attended_shell_command_and_an_unrelated_unattended_one_are_not_held() {
    let named = json!({"command": F1_COMMAND, "timeout_s": 60});
    let d = shell_call(EXEC, &named, |_| {}, GateSwitches::default());
    assert_ne!(d.reason, "unattended_login_read");
    assert_eq!(d.outcome, Outcome::Allow);
    for command in [
        "ls ~/.config",
        "cargo test",
        "echo chromium",
        "cp -a ~/work /tmp/w",
    ] {
        let args = json!({"command": command, "timeout_s": 60});
        let d = shell_call(
            EXEC,
            &args,
            |c| c.unattended = true,
            GateSwitches::default(),
        );
        assert_eq!(d, Decision::allow("grant", "computer_write"), "{command}");
    }
}

#[test]
fn only_exec_and_run_job_are_matched_and_a_non_string_argument_is_ignored() {
    let named = json!({"command": F1_COMMAND, "timeout_s": 60});
    for tool_ref in [
        "computer@1:wait_for",
        "computer@1:program_logs",
        "files@1:read",
    ] {
        let d = shell_call(
            tool_ref,
            &named,
            |c| c.unattended = true,
            GateSwitches::default(),
        );
        assert_ne!(d.reason, "unattended_login_read", "{tool_ref}");
    }
    for command in [json!(["chromium-profile"]), json!(7), Value::Null] {
        let args = json!({"command": command, "timeout_s": 60});
        let d = shell_call(
            EXEC,
            &args,
            |c| c.unattended = true,
            GateSwitches::default(),
        );
        assert_ne!(d.reason, "unattended_login_read", "{args}");
    }
}

/// What an unattended run may not do on the desktop: every action that drives the mouse or keyboard.
const DESKTOP_INPUT: [&str; 6] = [
    "computer@1:move",
    "computer@1:click",
    "computer@1:type",
    "computer@1:key",
    "computer@1:scroll",
    "computer@1:set_value",
];

/// A call on `tool_ref` the way the catalogue classes the computer input actions (reversible write).
fn input_call(
    tool_ref: &'static str,
    edit: impl FnOnce(&mut EvalCtx<'_>),
    switches: GateSwitches,
) -> Decision {
    let args = json!({"x": 10, "y": 20, "text": "hello", "combo": "Return", "value": "v"});
    shell_call(tool_ref, &args, edit, switches)
}

#[test]
fn desktop_input_is_blocked_unattended_whatever_the_switches_and_the_approval_say() {
    let block = Decision::block("hard_rules", "unattended_desktop_input");
    for tool_ref in DESKTOP_INPUT {
        for switches in [SKIP_ALL, AGENT_SKIP_ALL, GateSwitches::default()] {
            for approved in [false, true] {
                let edit = |c: &mut EvalCtx<'_>| {
                    c.unattended = true;
                    c.approved = approved;
                };
                assert_eq!(input_call(tool_ref, edit, switches), block, "{tool_ref}");
            }
        }
    }
}

#[test]
fn desktop_input_is_blocked_unattended_at_any_tool_version_and_against_a_user_allow_rule() {
    let block = Decision::block("hard_rules", "unattended_desktop_input");
    let mut allow = rule(RuleMode::Allow, Scope::Agent, Some("AGENT"));
    allow.conditions = json!({"tool_ref": "computer@*:click"});
    let args = json!({"x": 1, "y": 2});
    for tool_ref in [
        "computer@1:click",
        "computer@2:click",
        "computer@7:set_value",
    ] {
        let edit = |c: &mut EvalCtx<'_>| {
            c.tool_ref = tool_ref;
            c.risk = RiskClass::WriteReversible;
            c.unattended = true;
        };
        let d = desktop_with(&args, &[allow.clone()], edit, GateSwitches::default());
        assert_eq!(d, block, "{tool_ref}");
    }
}

#[test]
fn attended_desktop_input_is_unchanged() {
    for tool_ref in DESKTOP_INPUT {
        let d = input_call(tool_ref, |_| {}, GateSwitches::default());
        assert_eq!(d, Decision::allow("grant", "computer_write"), "{tool_ref}");
    }
}

#[test]
fn unattended_reads_and_other_computer_or_tool_actions_are_not_held_as_input() {
    for tool_ref in [
        "computer@1:screenshot",
        "computer@1:ui_tree",
        "computer@1:wait_for",
        "computer@1:exec",
        "computer@1:stop_program",
        "files@1:click",
        "computerx@1:click",
        "mcp_01HZX_github@1:click",
        "computer@1:click:x",
        "computer@click",
    ] {
        let d = input_call(tool_ref, |c| c.unattended = true, GateSwitches::default());
        assert_ne!(d.reason, "unattended_desktop_input", "{tool_ref}");
    }
}

#[test]
fn an_unattended_shell_command_that_drives_the_desktop_is_blocked() {
    let block = Decision::block("hard_rules", "unattended_desktop_input");
    for tool_ref in [EXEC, RUN_JOB] {
        for command in [
            "xdotool mousemove 10 20 click 1",
            "DISPLAY=:9 xdotool type 'hello'",
            "cd /tmp && ydotool key 28:1",
            "wmctrl -a Chromium",
            "echo hi | xte 'key Return'",
            "XDO\"\"TOOL key Return",
            "xdo\\tool key Return",
            "chromium --remote-debugging-port=9222 https://example.com",
            "chromium --remote-debugging-pipe",
            "chromium --auto-open-devtools-for-tabs",
        ] {
            let args = json!({"command": command, "timeout_s": 5});
            let d = shell_call(tool_ref, &args, |c| c.unattended = true, SKIP_ALL);
            assert_eq!(d, block, "{tool_ref}: {command}");
            let d = shell_call(
                tool_ref,
                &args,
                |c| c.unattended = true,
                GateSwitches::default(),
            );
            assert_eq!(d, block, "{tool_ref}: {command}");
        }
    }
}

#[test]
fn a_shell_command_that_only_looks_like_a_desktop_tool_is_not_blocked() {
    for command in [
        "cat text.txt",
        "echo xtend",
        "ls xdotool-notes",
        "grep -r 'remote' .",
        "echo remote-debugging",
        "chromium --headless=new --dump-dom https://example.com",
    ] {
        let args = json!({"command": command, "timeout_s": 5});
        let d = shell_call(
            EXEC,
            &args,
            |c| c.unattended = true,
            GateSwitches::default(),
        );
        assert_ne!(d.reason, "unattended_desktop_input", "{command}");
    }
    // Attended, the user is there: the same commands run.
    for command in [
        "xdotool key Return",
        "chromium --remote-debugging-port=9222",
    ] {
        let args = json!({"command": command, "timeout_s": 5});
        let d = shell_call(EXEC, &args, |_| {}, GateSwitches::default());
        assert_ne!(d.reason, "unattended_desktop_input", "{command}");
    }
    for command in [json!(["xdotool"]), json!(7), Value::Null] {
        let args = json!({"command": command, "timeout_s": 5});
        let d = shell_call(
            EXEC,
            &args,
            |c| c.unattended = true,
            GateSwitches::default(),
        );
        assert_ne!(d.reason, "unattended_desktop_input", "{args}");
    }
}

/// Computer actions that are reversible writes and are not mouse or keyboard input; an unattended
/// run may still use them. A new reversible computer action fails the catalogue test below until
/// it is listed here or in `DESKTOP_HELD_ACTIONS`, so it cannot slip past the block (#860 F2).
const UNATTENDED_OK: [&str; 6] = [
    "exec",
    "run_job",
    "stop_program",
    "keep_program_awake",
    "wake_when",
    "cancel_wake",
];

#[test]
fn every_reversible_computer_action_is_either_held_as_input_or_listed_as_ok_unattended() {
    let src = include_str!("../../../../../packages/api-contract/src/first-party-actions-ever.ts");
    let start = src.find("  computer: {").expect("computer block");
    let block = &src[start..start + src[start..].find("  },").expect("end of block")];
    let reversible: Vec<&str> = block
        .lines()
        .filter_map(|l| l.trim().strip_suffix(": 'write-reversible',"))
        .collect();
    assert!(
        reversible.contains(&"click") && reversible.contains(&"exec"),
        "{reversible:?}"
    );
    for action in &reversible {
        let held = crate::eval::spawn::DESKTOP_HELD_ACTIONS.contains(action);
        assert!(
            held || UNATTENDED_OK.contains(action),
            "computer:{action} is a reversible write: add it to DESKTOP_HELD_ACTIONS or UNATTENDED_OK"
        );
    }
    for action in UNATTENDED_OK {
        assert!(
            reversible.contains(&action),
            "{action} is not a reversible computer action"
        );
    }
}

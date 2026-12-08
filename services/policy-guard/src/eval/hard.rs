//! Hard rules: grant mode, risk class, domain allowlist and per-action spend cap.

use serde_json::Value;

use super::builtin::{is_desktop_input_shell, is_desktop_start_program};
use super::matcher::strip_root_dot;
use super::spawn::DESKTOP_HELD_ACTIONS;
use super::{
    is_ask_user_tool, is_computer_tool, AgentMode, Decision, EvalCtx, GrantMode, Outcome,
    Recipient, RiskClass, Stage, STAGE_HARD,
};
use crate::store::{RecordedProgram, TaskPrincipal};

/// Default JSON pointer of the spend amount in the arguments.
const DEFAULT_AMOUNT_PATH: &str = "/amount";

/// Allowed-domain entry matching any host (credential-less tools only).
const WILDCARD: &str = "*";

/// The one pinned version of the computer tool whose actions the VM daemon carries out.
const COMPUTER_ACTION_PREFIX: &str = "computer@1:";

/// The only computer actions that run while the user holds control: they never touch the display,
/// and an agent must always be able to see and stop its own programs. Kept here so the Guard's
/// hard rule stays self-contained; a test holds it equal to the definition the runtime and the VM
/// daemon share (`token_verify::input::CONTROL_FREE_KINDS`).
pub(super) const CONTROL_FREE_ACTIONS: [&str; 7] = [
    "list_programs",
    "program_logs",
    "stop_program",
    "keep_program_awake",
    "wake_when",
    "list_wakes",
    "cancel_wake",
];

/// Whether `tool_ref` is exactly a pinned computer call of a [`CONTROL_FREE_ACTIONS`] action; never
/// a prefix or substring match, and a `tool_ref` that does not parse is not one.
pub(super) fn is_control_free_action(tool_ref: &str) -> bool {
    tool_ref
        .strip_prefix(COMPUTER_ACTION_PREFIX)
        .is_some_and(|action| CONTROL_FREE_ACTIONS.contains(&action))
}

/// The destination must equal the argument named by `destination_arg` (when set).
fn destination_bound(ctx: &EvalCtx<'_>) -> bool {
    ctx.destination_arg.is_empty()
        || ctx
            .arguments
            .get(ctx.destination_arg)
            .and_then(Value::as_str)
            .is_some_and(|u| u == ctx.destination)
}

/// Whether `allowed` holds the any-host wildcard.
pub(crate) fn has_wildcard(allowed: &[String]) -> bool {
    allowed.iter().any(|d| d == WILDCARD)
}

/// `*` matches any host; callers must reject it for credentialed actions first. A domain stored
/// with a trailing dot matches as its dotless form, like the host.
fn domain_ok(host: &str, allowed: &[String]) -> bool {
    allowed.iter().any(|d| {
        let d = strip_root_dot(d);
        d == WILDCARD || host == d || host.strip_suffix(d).is_some_and(|p| p.ends_with('.'))
    })
}

fn cap(limits: &Value) -> Option<f64> {
    limits.get("per_action_spend_cap")?.as_f64()
}

fn spend(ctx: &EvalCtx<'_>, limits: &Value) -> Option<Decision> {
    if ctx.risk != RiskClass::Spend {
        return None;
    }
    let Some(cap) = cap(limits) else {
        return (!ctx.approved).then(|| Decision::ask(STAGE_HARD, "spend_requires_approval"));
    };
    let path = limits
        .get("amount_path")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_AMOUNT_PATH);
    match ctx.arguments.pointer(path).and_then(Value::as_f64) {
        Some(amount) if amount <= cap => None,
        Some(_) => Some(Decision::block(STAGE_HARD, "spend_cap_exceeded")),
        None => Some(Decision::block(STAGE_HARD, "spend_amount_missing")),
    }
}

/// `requested_by` of the continuation task the Computer Runtime creates after a restart; only that
/// trusted runtime writes it (an agent's own tasks carry `agent:<id>`).
pub const RESTART_REQUESTER: &str = "computer-runtime:restart";
/// Reason of an unattended `start_program` let through as a restart continuation.
pub const REASON_RESTART_CONTINUATION: &str = "restart_continuation";
/// The one tool ref a restart continuation may start a recorded program with.
pub const START_PROGRAM_TOOL_REF: &str = "computer@1:start_program";

/// Most restarts of one program within one [`RESTART_WINDOW_S`]; mirrors `RESTART_CAP` in
/// `services/computer-runtime/src/vm_programs.rs`, which counts them.
pub(super) const RESTART_CAP: i32 = 3;
/// Length of the rolling restart window, in seconds (24 h); mirrors `RESTART_WINDOW_S` in
/// `services/computer-runtime/src/vm_programs.rs`.
pub(super) const RESTART_WINDOW_S: i64 = 24 * 60 * 60;

/// What a restart continuation is judged on: the task's principal and the program the runtime
/// recorded under the call's name and command (`None` when there is none or it was unreadable).
#[derive(Debug, Clone, Copy)]
pub struct RestartFacts<'a> {
    /// The task's principal.
    pub principal: &'a TaskPrincipal,
    /// The recorded program matching the call's name and command, if any.
    pub recorded: Option<&'a RecordedProgram>,
    /// Decision time, in epoch seconds.
    pub now: i64,
}

/// The `name`, `command` and `desktop` flag (boolean `true` only) of `start_program` arguments.
#[must_use]
pub fn program_call(arguments: &Value) -> Option<(&str, &str, bool)> {
    let name = arguments.get("name")?.as_str()?;
    let command = arguments.get("command")?.as_str()?;
    let desktop = arguments.get("desktop").and_then(Value::as_bool) == Some(true);
    Some((name, command, desktop))
}

/// Whether the unattended block on `ctx` would apply.
fn unattended_blocks(ctx: &EvalCtx<'_>) -> bool {
    let high = matches!(ctx.risk, RiskClass::WriteIrreversible | RiskClass::Spend);
    ctx.unattended && high
}

/// Whether `tp` is the runtime's restart continuation of `agent_id`'s own top-level task: the exact
/// trusted requester, owned by the proposing agent, no hop, no delegation, no routine.
fn restart_principal(tp: &TaskPrincipal, agent_id: &str) -> bool {
    tp.requested_by.as_deref() == Some(RESTART_REQUESTER)
        && tp.owner_agent_id.as_deref() == Some(agent_id)
        && tp.hop == 0
        && tp.delegation_depth == 0
        && tp.routine_id.is_none()
}

/// Whether `row` is the proposing agent's own record of exactly the program `ctx` starts, with
/// exactly the arguments the Guard authorized then (key order aside).
fn recorded_matches(ctx: &EvalCtx<'_>, tp: &TaskPrincipal, row: &RecordedProgram) -> bool {
    program_call(ctx.arguments).is_some_and(|(name, command, desktop)| {
        row.agent_id == ctx.agent_id
            && row.user_id == tp.user_id
            && row.name == name
            && row.command == command
            && row.desktop == desktop
            && row.args == *ctx.arguments
    })
}

/// Whether `row` used up its restarts in a window that has not ended at `now`, as the runtime's
/// `VmProgram::bump` counts them.
fn restart_capped(row: &RecordedProgram, now: i64) -> bool {
    let open = row
        .restarts_window_start
        .is_some_and(|start| now - start < RESTART_WINDOW_S);
    open && row.restart_count >= RESTART_CAP
}

/// Whether `ctx` starts again, in a non-proactive restart continuation, a program the runtime
/// recorded for the proposing agent; only `computer@1:start_program` qualifies.
fn restart_continuation(ctx: &EvalCtx<'_>) -> bool {
    let Some(RestartFacts {
        principal,
        recorded: Some(row),
        now,
    }) = ctx.restart
    else {
        return false;
    };
    ctx.tool_ref == START_PROGRAM_TOOL_REF
        && ctx.mode != AgentMode::Proactive
        && restart_principal(principal, ctx.agent_id)
        && recorded_matches(ctx, principal, row)
        && !restart_capped(row, now)
}

/// Names the restart continuation on an ALLOW `stage` reached through the lifted unattended block
/// or the lifted built-in desktop ask; an ALLOW the lifted stage would not have stopped (an
/// approved desktop start not otherwise blocked) keeps its own reason.
pub(super) fn mark_restart(ctx: &EvalCtx<'_>, stage: Stage) -> Stage {
    // A continuation is never proactive, so the built-in ask stops it exactly when unapproved.
    let desktop_ask_lifted = restart_desktop_lifted(ctx) && !ctx.approved;
    if !restart_lifted(ctx) && !desktop_ask_lifted {
        return stage;
    }
    let mark = |d: Decision| match d.outcome {
        Outcome::Allow => Decision::allow(&d.stage, REASON_RESTART_CONTINUATION),
        _ => d,
    };
    match stage {
        Stage::Done(d) => Stage::Done(mark(d)),
        Stage::NeedsJudge(d) => Stage::NeedsJudge(mark(d)),
    }
}

/// Whether the unattended block on `ctx` is lifted as a restart continuation.
pub(super) fn restart_lifted(ctx: &EvalCtx<'_>) -> bool {
    unattended_blocks(ctx) && restart_continuation(ctx)
}

/// Whether the built-in desktop always-ask on `ctx` is lifted: an unattended restart continuation
/// starting again the desktop program the runtime recorded. User-written always-ask rules stand.
pub(super) fn restart_desktop_lifted(ctx: &EvalCtx<'_>) -> bool {
    ctx.unattended
        && is_desktop_start_program(ctx.tool_ref, ctx.arguments)
        && restart_continuation(ctx)
}

/// Unattended runs (routines) may never take a high-risk action, approved or not; the only
/// exception is a restart continuation ([`restart_lifted`]), which lifts this block alone.
pub(super) fn unattended(ctx: &EvalCtx<'_>) -> Option<Decision> {
    if ask_user_unattended(ctx) {
        return Some(Decision::block(STAGE_HARD, REASON_UNATTENDED_ASK_USER));
    }
    if desktop_input_unattended(ctx) {
        return Some(Decision::block(STAGE_HARD, REASON_UNATTENDED_DESKTOP_INPUT));
    }
    (unattended_blocks(ctx) && !restart_lifted(ctx))
        .then(|| Decision::block(STAGE_HARD, "unattended_high_risk"))
}

/// Reason: an unattended run asked the user a question; nobody is there to answer it.
pub const REASON_UNATTENDED_ASK_USER: &str = "unattended_ask_user";

/// Reason: an unattended run tried to drive the desktop with the mouse or keyboard (#860 F2).
pub const REASON_UNATTENDED_DESKTOP_INPUT: &str = "unattended_desktop_input";

/// Whether `ctx` is mouse or keyboard input on the desktop (a `computer` input action at any
/// version) or a shell command that drives it (`xdotool` and the like) in an unattended run. No
/// user is there to watch the screen, and a browser a user signed in to earlier may still be
/// open on it. Reads (`screenshot`, `ui_tree`, `wait_for`) are not input. The shell part is a text
/// match, advisory only, as for the profile match (#860 F1): `exec` is a general shell.
fn desktop_input_unattended(ctx: &EvalCtx<'_>) -> bool {
    if !ctx.unattended {
        return false;
    }
    let is_input = super::parse_tool_ref(ctx.tool_ref).is_some_and(|(tool, _version, action)| {
        tool == "computer" && DESKTOP_HELD_ACTIONS.contains(&action)
    });
    is_input || is_desktop_input_shell(ctx.tool_ref, ctx.arguments)
}

/// Whether `ctx` is an ask-user call of an unattended run (a routine). Any `ask_user@` ref counts,
/// whatever its risk class: a question needs a user, and an unattended task would wait on it.
fn ask_user_unattended(ctx: &EvalCtx<'_>) -> bool {
    ctx.unattended && is_ask_user_tool(ctx.tool_ref)
}

/// Hard rules of a message to another agent; `Some` is terminal.
pub(super) fn message(sender: &str, recipient: &Recipient<'_>) -> Option<Decision> {
    match recipient {
        Recipient::Owned(id) if *id == sender => {
            Some(Decision::block(STAGE_HARD, "recipient_is_sender"))
        }
        Recipient::Owned(_) => None,
        Recipient::NotOwned(_) => Some(Decision::block(STAGE_HARD, "recipient_not_owned")),
        Recipient::Invalid => Some(Decision::block(STAGE_HARD, "destination_invalid")),
    }
}

/// Reason: the grant lists actions and the proposed one is not among them (or has none).
pub const REASON_ACTION_NOT_GRANTED: &str = "action_not_granted";

/// The grant checks of the hard rules: no grant, a denied grant, an action the grant does not
/// list. `Some` is a terminal BLOCK. They run before the always-asks (#804 L1), so the user is
/// never shown an approval card for an action the grant blocks anyway: no approval lifts any of
/// them.
pub(super) fn grant_gate(ctx: &EvalCtx<'_>) -> Option<Decision> {
    let Some(grant) = ctx.grant else {
        return Some(Decision::block(STAGE_HARD, "no_grant"));
    };
    if grant.mode == GrantMode::Deny {
        return Some(Decision::block(STAGE_HARD, "grant_denied"));
    }
    // A ref that does not parse has no action, which no grant covers.
    let action = super::parse_tool_ref(ctx.tool_ref).map_or("", |(_, _, action)| action);
    if !grant.covers_action(action) {
        return Some(Decision::block(STAGE_HARD, REASON_ACTION_NOT_GRANTED));
    }
    None
}

/// Evaluates the hard rules; `Some` is terminal.
pub(super) fn check(ctx: &EvalCtx<'_>) -> Option<Decision> {
    // Only the hold is skipped: grant, destination, spend and approval below still apply.
    if ctx.control_held_by_user
        && is_computer_tool(ctx.tool_ref)
        && !is_control_free_action(ctx.tool_ref)
    {
        return Some(Decision::block(STAGE_HARD, "control_held_by_user"));
    }
    // Also run before every always-ask ([`grant_gate`]); repeated here so `check` stands alone.
    if let Some(d) = grant_gate(ctx) {
        return Some(d);
    }
    let grant = ctx.grant?;
    match ctx.host {
        // `secrets@1:send` names the user's own secret, whose host and path prefixes the Guard
        // compared with the URL before it built this context (`secrets_send::check_secret`), and
        // whose destination it already tied to the `url` argument; whatever domains the tool is
        // registered with, none of the rules below applies.
        Some(_) if super::secrets_send::is_secrets_send(ctx.tool_ref) => {}
        Some(_) if has_wildcard(ctx.allowed_domains) && !ctx.credential_handle.is_empty() => {
            return Some(Decision::block(STAGE_HARD, "wildcard_with_credential"));
        }
        Some(_) if !destination_bound(ctx) => {
            return Some(Decision::block(STAGE_HARD, "destination_mismatch"));
        }
        Some(h) if domain_ok(h, ctx.allowed_domains) => {}
        Some(_) => return Some(Decision::block(STAGE_HARD, "domain_not_allowed")),
        None if super::is_internal_runtime(ctx) => {}
        None => return Some(Decision::block(STAGE_HARD, "destination_invalid")),
    }
    if let Some(d) = spend(ctx, &grant.limits) {
        return Some(d);
    }
    (grant.mode == GrantMode::Approve && !ctx.approved)
        .then(|| Decision::ask(STAGE_HARD, "grant_requires_approval"))
}

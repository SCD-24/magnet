use serde_json::Value;

use super::builtin::{is_desktop_input_shell, is_desktop_start_program};
use super::matcher::strip_root_dot;
use super::spawn::DESKTOP_HELD_ACTIONS;
use super::{
    is_ask_user_tool, is_computer_tool, AgentMode, Decision, EvalCtx, GrantMode, Outcome,
    Recipient, RiskClass, Stage, STAGE_HARD,
};
use crate::store::{RecordedProgram, TaskPrincipal};

const DEFAULT_AMOUNT_PATH: &str = "/amount";

const WILDCARD: &str = "*";

const COMPUTER_ACTION_PREFIX: &str = "computer@1:";

pub(super) const CONTROL_FREE_ACTIONS: [&str; 7] = [
    "list_programs",
    "program_logs",
    "stop_program",
    "keep_program_awake",
    "wake_when",
    "list_wakes",
    "cancel_wake",
];

pub(super) fn is_control_free_action(tool_ref: &str) -> bool {
    tool_ref
        .strip_prefix(COMPUTER_ACTION_PREFIX)
        .is_some_and(|action| CONTROL_FREE_ACTIONS.contains(&action))
}

fn destination_bound(ctx: &EvalCtx<'_>) -> bool {
    ctx.destination_arg.is_empty()
        || ctx
            .arguments
            .get(ctx.destination_arg)
            .and_then(Value::as_str)
            .is_some_and(|u| u == ctx.destination)
}

pub(crate) fn has_wildcard(allowed: &[String]) -> bool {
    allowed.iter().any(|d| d == WILDCARD)
}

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

pub const RESTART_REQUESTER: &str = "computer-runtime:restart";
pub const REASON_RESTART_CONTINUATION: &str = "restart_continuation";
pub const START_PROGRAM_TOOL_REF: &str = "computer@1:start_program";

pub(super) const RESTART_CAP: i32 = 3;
pub(super) const RESTART_WINDOW_S: i64 = 24 * 60 * 60;

#[derive(Debug, Clone, Copy)]
pub struct RestartFacts<'a> {
    pub principal: &'a TaskPrincipal,
    pub recorded: Option<&'a RecordedProgram>,
    pub now: i64,
}

#[must_use]
pub fn program_call(arguments: &Value) -> Option<(&str, &str, bool)> {
    let name = arguments.get("name")?.as_str()?;
    let command = arguments.get("command")?.as_str()?;
    let desktop = arguments.get("desktop").and_then(Value::as_bool) == Some(true);
    Some((name, command, desktop))
}

fn unattended_blocks(ctx: &EvalCtx<'_>) -> bool {
    let high = matches!(ctx.risk, RiskClass::WriteIrreversible | RiskClass::Spend);
    ctx.unattended && high
}

fn restart_principal(tp: &TaskPrincipal, agent_id: &str) -> bool {
    tp.requested_by.as_deref() == Some(RESTART_REQUESTER)
        && tp.owner_agent_id.as_deref() == Some(agent_id)
        && tp.hop == 0
        && tp.delegation_depth == 0
        && tp.routine_id.is_none()
}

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

fn restart_capped(row: &RecordedProgram, now: i64) -> bool {
    let open = row
        .restarts_window_start
        .is_some_and(|start| now - start < RESTART_WINDOW_S);
    open && row.restart_count >= RESTART_CAP
}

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

pub(super) fn mark_restart(ctx: &EvalCtx<'_>, stage: Stage) -> Stage {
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

pub(super) fn restart_lifted(ctx: &EvalCtx<'_>) -> bool {
    unattended_blocks(ctx) && restart_continuation(ctx)
}

pub(super) fn restart_desktop_lifted(ctx: &EvalCtx<'_>) -> bool {
    ctx.unattended
        && is_desktop_start_program(ctx.tool_ref, ctx.arguments)
        && restart_continuation(ctx)
}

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

pub const REASON_UNATTENDED_ASK_USER: &str = "unattended_ask_user";

pub const REASON_UNATTENDED_DESKTOP_INPUT: &str = "unattended_desktop_input";

fn desktop_input_unattended(ctx: &EvalCtx<'_>) -> bool {
    if !ctx.unattended {
        return false;
    }
    let is_input = super::parse_tool_ref(ctx.tool_ref).is_some_and(|(tool, _version, action)| {
        tool == "computer" && DESKTOP_HELD_ACTIONS.contains(&action)
    });
    is_input || is_desktop_input_shell(ctx.tool_ref, ctx.arguments)
}

fn ask_user_unattended(ctx: &EvalCtx<'_>) -> bool {
    ctx.unattended && is_ask_user_tool(ctx.tool_ref)
}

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

pub const REASON_ACTION_NOT_GRANTED: &str = "action_not_granted";

pub(super) fn grant_gate(ctx: &EvalCtx<'_>) -> Option<Decision> {
    let Some(grant) = ctx.grant else {
        return Some(Decision::block(STAGE_HARD, "no_grant"));
    };
    if grant.mode == GrantMode::Deny {
        return Some(Decision::block(STAGE_HARD, "grant_denied"));
    }
    let action = super::parse_tool_ref(ctx.tool_ref).map_or("", |(_, _, action)| action);
    if !grant.covers_action(action) {
        return Some(Decision::block(STAGE_HARD, REASON_ACTION_NOT_GRANTED));
    }
    None
}

pub(super) fn check(ctx: &EvalCtx<'_>) -> Option<Decision> {
    if ctx.control_held_by_user
        && is_computer_tool(ctx.tool_ref)
        && !is_control_free_action(ctx.tool_ref)
    {
        return Some(Decision::block(STAGE_HARD, "control_held_by_user"));
    }
    if let Some(d) = grant_gate(ctx) {
        return Some(d);
    }
    let grant = ctx.grant?;
    match ctx.host {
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

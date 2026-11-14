//! Hard rules: grant mode, risk class, domain allowlist and per-action spend cap.

use serde_json::Value;

use super::matcher::strip_root_dot;
use super::{is_computer_tool, Decision, EvalCtx, GrantMode, Recipient, RiskClass, STAGE_HARD};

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

/// Unattended runs (routines) may never take a high-risk action, approved or not.
pub(super) fn unattended(ctx: &EvalCtx<'_>) -> Option<Decision> {
    let high = matches!(ctx.risk, RiskClass::WriteIrreversible | RiskClass::Spend);
    (ctx.unattended && high).then(|| Decision::block(STAGE_HARD, "unattended_high_risk"))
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

/// Evaluates the hard rules; `Some` is terminal.
pub(super) fn check(ctx: &EvalCtx<'_>) -> Option<Decision> {
    // Only the hold is skipped: grant, destination, spend and approval below still apply.
    if ctx.control_held_by_user
        && is_computer_tool(ctx.tool_ref)
        && !is_control_free_action(ctx.tool_ref)
    {
        return Some(Decision::block(STAGE_HARD, "control_held_by_user"));
    }
    let Some(grant) = ctx.grant else {
        return Some(Decision::block(STAGE_HARD, "no_grant"));
    };
    if grant.mode == GrantMode::Deny {
        return Some(Decision::block(STAGE_HARD, "grant_denied"));
    }
    match ctx.host {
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

//! Hard rules: grant mode, risk class, domain allowlist and per-action spend cap.

use serde_json::Value;

use super::{is_computer_tool, Decision, EvalCtx, GrantMode, Recipient, RiskClass, STAGE_HARD};

/// Default JSON pointer of the spend amount in the arguments.
const DEFAULT_AMOUNT_PATH: &str = "/amount";

fn domain_ok(host: &str, allowed: &[String]) -> bool {
    allowed.iter().any(|d| {
        host == d.as_str()
            || host
                .strip_suffix(d.as_str())
                .is_some_and(|p| p.ends_with('.'))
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
    if ctx.control_held_by_user && is_computer_tool(ctx.tool_ref) {
        return Some(Decision::block(STAGE_HARD, "control_held_by_user"));
    }
    let Some(grant) = ctx.grant else {
        return Some(Decision::block(STAGE_HARD, "no_grant"));
    };
    if grant.mode == GrantMode::Deny {
        return Some(Decision::block(STAGE_HARD, "grant_denied"));
    }
    match ctx.host {
        Some(h) if domain_ok(h, ctx.allowed_domains) => {}
        Some(_) => return Some(Decision::block(STAGE_HARD, "domain_not_allowed")),
        None if super::is_internal_files(ctx) => {}
        None => return Some(Decision::block(STAGE_HARD, "destination_invalid")),
    }
    if let Some(d) = spend(ctx, &grant.limits) {
        return Some(d);
    }
    (grant.mode == GrantMode::Approve && !ctx.approved)
        .then(|| Decision::ask(STAGE_HARD, "grant_requires_approval"))
}

//! Evaluation of a task delegated to another agent (`DELEGATE`).

use super::{
    apply_taint, hard, mode_check, rules, Decision, EvalCtx, Recipient, STAGE_GRANT, STAGE_HARD,
    STAGE_USER_RULES,
};
use crate::config::MAX_DELEGATION_DEPTH;

/// Hard rules of a delegation; `Some` is terminal. The message rules apply first (owned, not
/// self), then the sender's allowed targets, then the depth limit.
fn hard_rules(
    sender: &str,
    recipient: &Recipient<'_>,
    can_delegate_to: &[String],
    delegation_depth: i32,
) -> Option<Decision> {
    if let Some(d) = hard::message(sender, recipient) {
        return Some(d);
    }
    let allowed = matches!(recipient, Recipient::Owned(id)
        if can_delegate_to.iter().any(|t| t == id));
    if !allowed {
        return Some(Decision::block(STAGE_HARD, "delegate_target_not_allowed"));
    }
    (delegation_depth.saturating_add(1) > MAX_DELEGATION_DEPTH)
        .then(|| Decision::block(STAGE_HARD, "delegation_depth_exceeded"))
}

/// Evaluates a delegation to another agent: hard rules, always-ask, user rules and mode, then
/// taint. There is no judge and no grant; the default is ALLOW. `can_delegate_to` is the sender
/// principal's allowed targets; `delegation_depth` is the delegating task's depth (0 top-level).
#[must_use]
pub fn evaluate_delegate(
    ctx: &EvalCtx<'_>,
    recipient: &Recipient<'_>,
    can_delegate_to: &[String],
    delegation_depth: i32,
) -> Decision {
    if let Some(d) = hard_rules(ctx.agent_id, recipient, can_delegate_to, delegation_depth) {
        return d;
    }
    if let Some(d) = rules::always_ask(ctx) {
        return d;
    }
    let resolved = rules::resolve(ctx);
    if let Some(d) = rules::tighten(&resolved, ctx.approved).or_else(|| mode_check(ctx)) {
        return d;
    }
    let allow = if resolved == rules::Resolved::Allow {
        Decision::allow(STAGE_USER_RULES, "rule_allow")
    } else {
        Decision::allow(STAGE_GRANT, "delegate_allow")
    };
    apply_taint(ctx, allow)
}

#[cfg(test)]
#[path = "delegate_tests.rs"]
mod tests;

//! Built-in always-ask: actions that need the user's approval on every request, whatever the
//! user's rules, scope, grant, judge or sandbox exemptions say. Only a desktop program start's is
//! lifted, by a skip-all and never in an unattended task ([`lift_desktop_ask`]).

use super::mcp::is_mcp_tool;
use super::{
    after_desktop, AgentMode, Decision, EvalCtx, Outcome, RiskClass, Stage, COMPUTER_TOOL_PREFIX,
    STAGE_ALWAYS_ASK, STAGE_MODE,
};
use crate::config::GateMode;
use serde_json::Value;

/// Canonical tool ref of the Debian package install action (runs as root in the agent's VM).
pub const INSTALL_PACKAGES_TOOL_REF: &str = "computer@1:install_packages";

/// Action name of [`INSTALL_PACKAGES_TOOL_REF`]; matched for any tool version.
const INSTALL_PACKAGES_ACTION: &str = "install_packages";

/// Action name of the computer tool's program start; matched for any tool version.
const START_PROGRAM_ACTION: &str = "start_program";

/// Reason code of a built-in always-ask ASK.
const REASON_ALWAYS_ASK_BUILTIN: &str = "always_ask_builtin";

/// Reason code of the always-ask ASK on an irreversible or spending MCP tool call.
const REASON_ALWAYS_ASK_CONNECTOR: &str = "always_ask_connector";

/// Reason code of a proactive-mode block (same as the mode stage's write block).
const REASON_PROACTIVE_WRITE: &str = "proactive_write_blocked";

/// Whether `tool_ref` is the computer tool's `install_packages` action, at any version.
#[must_use]
pub fn is_install_packages(tool_ref: &str) -> bool {
    tool_ref
        .strip_prefix(COMPUTER_TOOL_PREFIX)
        .and_then(|rest| rest.split_once(':'))
        .is_some_and(|(_version, action)| action == INSTALL_PACKAGES_ACTION)
}

/// Whether the call is the computer tool's `start_program` with `desktop` set to boolean true.
pub(crate) fn is_desktop_start_program(tool_ref: &str, arguments: &Value) -> bool {
    let is_start = tool_ref
        .strip_prefix(COMPUTER_TOOL_PREFIX)
        .and_then(|rest| rest.split_once(':'))
        .is_some_and(|(_version, action)| action == START_PROGRAM_ACTION);
    is_start && arguments.pointer("/desktop").and_then(Value::as_bool) == Some(true)
}

/// The reason code of the built-in always-ask `ctx` hits, if any, besides a desktop program start.
fn builtin_reason(ctx: &EvalCtx<'_>) -> Option<&'static str> {
    if is_install_packages(ctx.tool_ref) {
        return Some(REASON_ALWAYS_ASK_BUILTIN);
    }
    let irreversible = matches!(ctx.risk, RiskClass::WriteIrreversible | RiskClass::Spend);
    (is_mcp_tool(ctx.tool_ref) && irreversible).then_some(REASON_ALWAYS_ASK_CONNECTOR)
}

/// Stage 1: a built-in always-ask action asks unless the request carries its approval. A
/// proactive task is blocked first, so it can never open an approval for the action. An MCP tool
/// call classed write-irreversible or spend is one; its other classes are not.
pub(super) fn always_ask(ctx: &EvalCtx<'_>) -> Option<Decision> {
    ask_unless_approved(ctx, builtin_reason(ctx)?)
}

/// Stage 1 for a desktop program start, run before the other always-asks so a skip-all can lift
/// it alone ([`lift_desktop_ask`]).
pub(super) fn desktop_always_ask(ctx: &EvalCtx<'_>) -> Option<Decision> {
    if !is_desktop_start_program(ctx.tool_ref, ctx.arguments) {
        return None;
    }
    ask_unless_approved(ctx, REASON_ALWAYS_ASK_BUILTIN)
}

fn ask_unless_approved(ctx: &EvalCtx<'_>, reason: &str) -> Option<Decision> {
    if ctx.mode == AgentMode::Proactive {
        return Some(Decision::block(STAGE_MODE, REASON_PROACTIVE_WRITE));
    }
    (!ctx.approved).then(|| Decision::ask(STAGE_ALWAYS_ASK, reason))
}

/// Under a skip-all, runs the stages after a desktop program start's built-in ask, which then
/// meet every other always-ask, hard and user rule; the bool says it did. An unattended task keeps
/// the ask, and a proactive one was blocked, not asked.
pub(super) fn lift_desktop_ask(
    gate_mode: GateMode,
    vm_gate: GateMode,
    ctx: &EvalCtx<'_>,
    stage: Stage,
    skips_all: bool,
) -> (Stage, bool) {
    let asked = matches!(&stage, Stage::Done(d) if d.outcome == Outcome::Ask
        && d.stage == STAGE_ALWAYS_ASK && d.reason == REASON_ALWAYS_ASK_BUILTIN);
    let desktop = is_desktop_start_program(ctx.tool_ref, ctx.arguments);
    if !skips_all || ctx.unattended || !asked || !desktop {
        return (stage, false);
    }
    (after_desktop(gate_mode, vm_gate, ctx), true)
}

/// The mode stage: a proactive task may only read.
pub(super) fn mode_check(ctx: &EvalCtx<'_>) -> Option<Decision> {
    (ctx.mode == AgentMode::Proactive && ctx.risk != RiskClass::Read)
        .then(|| Decision::block(STAGE_MODE, REASON_PROACTIVE_WRITE))
}

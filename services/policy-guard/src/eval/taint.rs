//! What taint does to a decision: the ASK on non-READ actions, and, once the destination gate
//! enforces, the lift of that ASK on agent hand-offs and on reversible writes to a host the gate
//! already decided. The judge always sees the taint labels, in every gate mode (#804): they can
//! only make its answer stricter. Off and shadow never lift. An
//! approval, or a skip-all counting the call approved, satisfies the ASK ([`super::switches`]).
//! Taint itself stays on the action for provenance.

use super::ask_user::ASK_USER_ASK_REF;
use super::gate::DestinationFacts;
use super::mcp::is_mcp_tool;
use super::memory::{search_brings_outside_content, MEMORY_SEARCH_REF};
use super::plan::plan_shows_content;
use super::rooms::{ROOMS_POST_TOOL_REF, ROOMS_READ_TOOL_REF};
use super::shared_root::reads_shared_root;
use super::vm_home::{shows_vm_home_content, writes_vm_home};
use super::wake::cancels_other_agents_wake;
use super::work_item::{is_work_item_write, shows_work_item_content};
use super::{
    is_computer_tool, is_runtime_executed, is_worker_executed, Decision, EvalCtx, Outcome,
    RiskClass, INTERNAL_COMPUTER_DESTINATION, INTERNAL_FILES_DESTINATION,
    INTERNAL_PLAN_DESTINATION, INTERNAL_SECRETS_DESTINATION, INTERNAL_SKILLS_DESTINATION,
    STAGE_TAINT,
};
use crate::config::GateMode;
use serde_json::Value;

/// The only taint label, spelled as the agent worker's `VM_OUTPUT_TAINT` and web results are.
pub const TAINT_LABEL_WEB: &str = "web";
const WEB_FETCH_PREFIX: &str = "web_fetch@";
const WEB_SEARCH_PREFIX: &str = "web_search@";
const RESOLVE_LINK_PREFIX: &str = "resolve_link@";
const LINKEDIN_JOBS_PREFIX: &str = "linkedin_jobs@";
/// The exact tool ref of a pinned view of an attachment.
pub(super) const FILES_VIEW_TOOL_REF: &str = "files@1:view";

/// Reason of a tainted hand-off allowed because the destination gate enforces.
pub const REASON_HANDOFF_LIFTED: &str = "handoff_taint_lifted";
/// Reason of a tainted reversible write allowed because the gate already decided its host.
pub const REASON_TAINT_LIFTED_APPROVED_HOST: &str = "taint_lifted_approved_host";
/// Reason code of the taint ASK on an MCP tool call; no lift applies to it.
pub const REASON_TAINTED_CONNECTOR: &str = "tainted_connector_input";
const REASON_TAINTED_INPUT: &str = "tainted_input";

/// Whether the action is a `WriteReversible` exempt from the taint ASK: `internal:files` or
/// `internal:secrets` (a request only creates a pending row the user fills), `internal:plan` (a
/// write to the agent's own plan store; no irreversible or spend action exists there, and one would
/// still ask), or `internal:computer`
/// and a files write or edit of a `~/` home path (it can run code in the VM) only when both the
/// Guard destination gate and the VM egress gate enforce. Either gate off or
/// shadow leaves a VM `exec` asking, so a drifted config cannot reopen that path. The handlers
/// pass [`crate::api::Deps::effective_vm_gate`], which is off without the proxy's fresh report.
///
/// `internal:work_item` is deliberately not in this list (ADR 0003, Taint): an item is shared with
/// other agents and its writes can wake them, so a tainted item write asks, typed fields (state,
/// ref) included. Only [`lift_room_post`] lifts that ASK, and only when the gate enforces.
///
/// A `computer@1:cancel_wake` naming another agent's wakes (`agent_id` present and not the caller)
/// is not exempt in any gate mode: it acts on another agent, so tainted content must not silently
/// cancel that agent's wake-ups. No lift applies to it either ([`taint_lift_host`]).
fn is_taint_exempt(gate_mode: GateMode, vm_gate: GateMode, ctx: &EvalCtx<'_>) -> bool {
    if ctx.risk != RiskClass::WriteReversible
        || cancels_other_agents_wake(ctx.tool_ref, ctx.arguments, ctx.agent_id)
    {
        return false;
    }
    let computer = gate_mode == GateMode::Enforce && vm_gate == GateMode::Enforce;
    match ctx.destination {
        INTERNAL_FILES_DESTINATION if writes_vm_home(ctx.tool_ref, ctx.arguments) => computer,
        INTERNAL_FILES_DESTINATION
        | INTERNAL_SECRETS_DESTINATION
        | INTERNAL_SKILLS_DESTINATION
        | INTERNAL_PLAN_DESTINATION => true,
        INTERNAL_COMPUTER_DESTINATION => computer,
        _ => false,
    }
}

/// Taint tightens a non-READ ALLOW to ASK unless the action is approved. [`apply_taint`] passes
/// off for both gates, so a tainted computer write asks. [`apply_taint_in`] keeps that write
/// allowed only when both gates enforce. Irreversible writes (including `files@1:delete`), spend,
/// other `internal:*` destinations and external destinations ask.
#[must_use]
pub fn apply_taint(ctx: &EvalCtx<'_>, d: Decision) -> Decision {
    apply_taint_in(GateMode::Off, GateMode::Off, ctx, d)
}

/// [`apply_taint`] with the Guard destination gate and the VM egress gate.
#[must_use]
pub(super) fn apply_taint_in(
    gate_mode: GateMode,
    vm_gate: GateMode,
    ctx: &EvalCtx<'_>,
    d: Decision,
) -> Decision {
    let tighten = d.outcome == Outcome::Allow
        && !ctx.approved
        && !ctx.taint.is_empty()
        && ctx.risk != RiskClass::Read;
    if !tighten || is_taint_exempt(gate_mode, vm_gate, ctx) {
        return d;
    }
    Decision::ask(STAGE_TAINT, taint_ask_reason(ctx.tool_ref))
}

fn taint_ask_reason(tool_ref: &str) -> &'static str {
    if is_mcp_tool(tool_ref) {
        return REASON_TAINTED_CONNECTOR;
    }
    REASON_TAINTED_INPUT
}

/// Whether `d` is a taint ASK that a lift may turn into an ALLOW: an MCP tool call's never is.
fn is_liftable_taint_ask(d: &Decision) -> bool {
    d.outcome == Outcome::Ask && d.stage == STAGE_TAINT && d.reason != REASON_TAINTED_CONNECTOR
}

/// Lifts a hand-off's taint ASK to ALLOW when the gate enforces; every other decision (a block, a
/// deny, a rule or always-ask ASK) is returned unchanged. Agent messages, delegations and sub-agent
/// spawns come through here, and `rooms@1:post`, `ask_user@1:ask` and the `work_item@1:` writes
/// through [`lift_room_post`]. A tool call to a host
/// keeps its taint ASK unless [`lift_approved_host`] lifts it.
#[must_use]
pub fn lift_handoff(gate_mode: GateMode, d: Decision) -> Decision {
    let taint_ask = d.outcome == Outcome::Ask && d.stage == STAGE_TAINT;
    if gate_mode == GateMode::Enforce && taint_ask {
        return Decision::allow(STAGE_TAINT, REASON_HANDOFF_LIFTED);
    }
    d
}

/// Lifts the taint ASK of `rooms@1:post` and `ask_user@1:ask` as [`lift_handoff`] does: a post is
/// a hand-off with no host. Every other tool call, and every other decision on them, is returned
/// unchanged.
///
/// `ask_user@1:ask` only appends a question to the user's own thread, so it is not an outbound
/// hand-off. It is still not taint-exempt (`is_taint_exempt`): tainted text could phish the user
/// through a question. It is kept identical to the room post on purpose: lifted only when the
/// destination gate enforces, so off and shadow still ask, and a user ASK rule still asks.
///
/// The five `work_item@1:` writes (`create`, `fact`, `state`, `handoff`, `update`; exact refs) are
/// lifted the same way (ADR 0003, Taint): an item write hands work to other agents, it is not
/// taint-exempt, and off and shadow still ask. Another version or action is never lifted.
#[must_use]
pub fn lift_room_post(gate_mode: GateMode, ctx: &EvalCtx<'_>, d: Decision) -> Decision {
    if ctx.tool_ref == ROOMS_POST_TOOL_REF
        || ctx.tool_ref == ASK_USER_ASK_REF
        || is_work_item_write(ctx.tool_ref)
    {
        return lift_handoff(gate_mode, d);
    }
    d
}

/// The normalized host whose facts decide whether a taint ASK lifts; `None` when nothing could lift
/// it: another mode, another stage, a risk above a reversible write, or no real host.
#[must_use]
pub fn taint_lift_host(gate_mode: GateMode, ctx: &EvalCtx<'_>, d: &Decision) -> Option<String> {
    let liftable = gate_mode == GateMode::Enforce
        && is_liftable_taint_ask(d)
        && !is_mcp_tool(ctx.tool_ref)
        && !cancels_other_agents_wake(ctx.tool_ref, ctx.arguments, ctx.agent_id)
        && ctx.risk == RiskClass::WriteReversible;
    ctx.host.filter(|_| liftable).map(str::to_owned)
}

/// Lifts a reversible write's taint ASK to ALLOW when an allowlist entry or a live grant covers its
/// host; every other decision is returned unchanged. The facts say nothing of the user's switches,
/// so a host that passed only by a switch keeps its ASK.
#[must_use]
pub fn lift_approved_host(
    gate_mode: GateMode,
    ctx: &EvalCtx<'_>,
    facts: &DestinationFacts,
    d: Decision,
) -> Decision {
    let liftable = taint_lift_host(gate_mode, ctx, &d).is_some();
    if liftable && (facts.allowlisted || facts.granted) {
        return Decision::allow(STAGE_TAINT, REASON_TAINT_LIFTED_APPROVED_HOST);
    }
    d
}

/// Whether a successful result of this call carries outside content, as the agent worker taints it.
/// A `plan@1:show` and a `plan@1:map` read count: the Guard decides before the call runs, so it
/// labels every one, as it does `rooms@1:read`. A `work_item@1:show` and a `work_item@1:list`
/// count in the same way (ADR 0003, Taint). A `memory@1:search` counts unless its `sources` name
/// only `memory` and `skills`.
fn brings_outside_content(tool_ref: &str, risk: RiskClass, arguments: &Value) -> bool {
    if is_mcp_tool(tool_ref) {
        return true;
    }
    let web_prefixes = [
        WEB_FETCH_PREFIX,
        WEB_SEARCH_PREFIX,
        RESOLVE_LINK_PREFIX,
        LINKEDIN_JOBS_PREFIX,
    ];
    if web_prefixes.iter().any(|p| tool_ref.starts_with(p)) {
        return true;
    }
    if is_computer_tool(tool_ref) {
        return true;
    }
    if tool_ref == FILES_VIEW_TOOL_REF || tool_ref == ROOMS_READ_TOOL_REF {
        return true;
    }
    if reads_shared_root(tool_ref, arguments) || shows_vm_home_content(tool_ref, arguments) {
        return true;
    }
    if plan_shows_content(tool_ref, arguments) || shows_work_item_content(tool_ref) {
        return true;
    }
    if tool_ref == MEMORY_SEARCH_REF {
        return search_brings_outside_content(arguments);
    }
    // The response of `secrets@1:send` is the upstream's, whatever the method.
    if super::secrets_send::is_secrets_send(tool_ref) {
        return true;
    }
    !is_runtime_executed(tool_ref) && !is_worker_executed(tool_ref) && risk == RiskClass::Read
}

/// The labels a call's result adds to its task's taint, which the Guard writes only once the gate
/// enforces, except for an MCP tool of any risk class, written in every mode: `["web"]` for a web tool, a dispatched read connector, any computer action,
/// `files@1:view`, `files@1:read`, `files@1:grep`, `files@1:glob`, `files@1:edit` or `files@1:list` of a '/'-prefixed
/// or `~/`-prefixed (VM home) path or prefix, `rooms@1:read`, `plan@1:show`, `plan@1:map` with `op` `read`, `work_item@1:show`, `work_item@1:list` and `memory@1:search` whose `sources` are not all `memory` or `skills`; empty for everything else and, MCP tools aside, in every other mode. `arguments` are the
/// canonical arguments of the action.
#[must_use]
pub fn labels_to_write(
    tool_ref: &str,
    risk: RiskClass,
    arguments: &Value,
    gate_mode: GateMode,
) -> Vec<String> {
    let writes = gate_mode == GateMode::Enforce || is_mcp_tool(tool_ref);
    if writes && brings_outside_content(tool_ref, risk, arguments) {
        return vec![TAINT_LABEL_WEB.to_string()];
    }
    Vec::new()
}

#[cfg(test)]
#[path = "taint_tests.rs"]
mod tests;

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

pub const TAINT_LABEL_WEB: &str = "web";
const WEB_FETCH_PREFIX: &str = "web_fetch@";
const WEB_SEARCH_PREFIX: &str = "web_search@";
const RESOLVE_LINK_PREFIX: &str = "resolve_link@";
const LINKEDIN_JOBS_PREFIX: &str = "linkedin_jobs@";
pub(super) const FILES_VIEW_TOOL_REF: &str = "files@1:view";

pub const REASON_HANDOFF_LIFTED: &str = "handoff_taint_lifted";
pub const REASON_TAINT_LIFTED_APPROVED_HOST: &str = "taint_lifted_approved_host";
pub const REASON_TAINTED_CONNECTOR: &str = "tainted_connector_input";
const REASON_TAINTED_INPUT: &str = "tainted_input";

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

#[must_use]
pub fn apply_taint(ctx: &EvalCtx<'_>, d: Decision) -> Decision {
    apply_taint_in(GateMode::Off, GateMode::Off, ctx, d)
}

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

fn is_liftable_taint_ask(d: &Decision) -> bool {
    d.outcome == Outcome::Ask && d.stage == STAGE_TAINT && d.reason != REASON_TAINTED_CONNECTOR
}

#[must_use]
pub fn lift_handoff(gate_mode: GateMode, d: Decision) -> Decision {
    let taint_ask = d.outcome == Outcome::Ask && d.stage == STAGE_TAINT;
    if gate_mode == GateMode::Enforce && taint_ask {
        return Decision::allow(STAGE_TAINT, REASON_HANDOFF_LIFTED);
    }
    d
}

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

#[must_use]
pub fn taint_lift_host(gate_mode: GateMode, ctx: &EvalCtx<'_>, d: &Decision) -> Option<String> {
    let liftable = gate_mode == GateMode::Enforce
        && is_liftable_taint_ask(d)
        && !is_mcp_tool(ctx.tool_ref)
        && !cancels_other_agents_wake(ctx.tool_ref, ctx.arguments, ctx.agent_id)
        && ctx.risk == RiskClass::WriteReversible;
    ctx.host.filter(|_| liftable).map(str::to_owned)
}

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
    if super::secrets_send::is_secrets_send(tool_ref) {
        return true;
    }
    !is_runtime_executed(tool_ref) && !is_worker_executed(tool_ref) && risk == RiskClass::Read
}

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

mod ask_user;
#[cfg(test)]
mod ask_user_tests;
pub mod builtin;
mod decision;
#[cfg(test)]
mod decision_tests;
mod delegate;
mod dest;
pub mod gate;
mod hard;
mod job;
#[cfg(test)]
mod job_tests;
pub mod matcher;
pub mod mcp;
mod memory;
#[cfg(test)]
mod memory_tests;
mod paste_view;
mod plan;
#[cfg(test)]
mod plan_tests;
pub mod pr;
#[cfg(test)]
mod pr_push_tests;
#[cfg(test)]
mod pr_tests;
mod reviewer;
#[cfg(test)]
mod reviewer_tests;
pub mod room_chain;
pub mod room_delegate;
mod rooms;
#[cfg(test)]
mod rooms_tests;
pub mod routine_grant;
#[cfg(test)]
mod routine_grant_tests;
mod routines;
#[cfg(test)]
mod routines_tests;
mod rules;
mod sandbox;
mod secrets;
pub mod secrets_exec;
pub mod secrets_send;
#[cfg(test)]
mod secrets_tests;
mod shared_root;
#[cfg(test)]
mod shared_root_tests;
mod skills;
mod skills_propose;
#[cfg(test)]
mod skills_tests;
pub mod spawn;
pub mod switches;
mod taint;
#[cfg(test)]
mod tests;
pub mod tool_ref;
mod types;
#[cfg(test)]
pub(crate) use types::every_test_actions;
mod vm_home;
#[cfg(test)]
mod vm_home_tests;
pub mod wake;
mod work_item;
#[cfg(test)]
mod work_item_tests;
mod workspace;

use crate::config::GateMode;

pub use ::action_hash::{
    action_hash, action_hash_value, canonical_arguments, HashInput, InvalidArguments,
};
pub use ask_user::{
    is_ask_user_tool, ASK_USER_ASK_REF, ASK_USER_DESTINATION as INTERNAL_ASK_USER_DESTINATION,
    ASK_USER_PREFIX,
};
use builtin::mode_check;
pub use decision::{
    is_decision_action, is_decision_tool, DECISION_DESTINATION as INTERNAL_DECISION_DESTINATION,
    DECISION_PREFIX, DECISION_RECORD_REF,
};
pub use delegate::evaluate_delegate;
pub use dest::{parse_agent_destination, parse_destination};
pub(crate) use hard::has_wildcard;
pub use hard::{
    program_call, RestartFacts, REASON_RESTART_CONTINUATION, RESTART_REQUESTER,
    START_PROGRAM_TOOL_REF,
};
pub use job::{job_minutes, job_over_cap, REASON_RUN_JOB_OVER_SETTING, RUN_JOB_MINUTES_DEFAULT};
pub use memory::{
    is_memory_tool, MEMORY_DESTINATION as INTERNAL_MEMORY_DESTINATION, MEMORY_PREFIX,
};
pub use paste_view::{labels_after_paste_view, paste_lookup_path, ViewCall};
pub use plan::{
    is_plan_action, is_plan_tool, plan_check, PlanCaller, INTERNAL_PLAN_DESTINATION,
    PLAN_TOOL_PREFIX,
};
pub use reviewer::{reviewer_check, REVIEWER_REFS};
pub use rooms::{is_rooms_action, is_rooms_tool, INTERNAL_ROOMS_DESTINATION};
pub use routines::{is_routines_tool, INTERNAL_ROUTINES_DESTINATION, ROUTINES_TOOL_PREFIX};
use sandbox::is_internal_runtime;
pub use secrets::{is_secrets_tool, INTERNAL_SECRETS_DESTINATION, SECRETS_TOOL_PREFIX};
pub use skills::{is_skills_tool, INTERNAL_SKILLS_DESTINATION, SKILLS_TOOL_PREFIX};
pub use skills_propose::skills_propose_check;
use taint::apply_taint_in;
pub use taint::{
    apply_taint, labels_to_write, lift_approved_host, lift_handoff, lift_room_post,
    taint_lift_host, REASON_HANDOFF_LIFTED, REASON_TAINT_LIFTED_APPROVED_HOST,
};
pub use tool_ref::parse_tool_ref;
pub use types::{
    AgentMode, Decision, EvalCtx, Grant, GrantMode, JudgeResult, Outcome, RiskClass, Rule,
    RuleMode, Scope, Stage,
};
pub use work_item::{
    is_work_item_action, is_work_item_tool,
    WORK_ITEM_DESTINATION as INTERNAL_WORK_ITEM_DESTINATION, WORK_ITEM_PREFIX, WORK_ITEM_REFS,
};
pub(crate) use workspace::RUN_JOB_TOOL_REF;
pub use workspace::{spawn_repo_ok, workspace_check, Confined, WORKSPACE_REFS};

pub const STAGE_ALWAYS_ASK: &str = "always_ask";
pub const STAGE_HARD: &str = "hard_rules";
pub const STAGE_USER_RULES: &str = "user_rules";
pub const STAGE_MODE: &str = "mode";
pub const STAGE_JUDGE: &str = "judge";
pub const STAGE_TAINT: &str = "taint";
pub const STAGE_GRANT: &str = "grant";

pub const COMPUTER_TOOL_PREFIX: &str = "computer@";

pub const FILES_TOOL_PREFIX: &str = "files@";

pub const INTERNAL_FILES_DESTINATION: &str = "internal:files";

#[must_use]
pub fn is_computer_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(COMPUTER_TOOL_PREFIX)
}

#[must_use]
pub fn is_files_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(FILES_TOOL_PREFIX)
}

#[must_use]
pub fn is_runtime_executed(tool_ref: &str) -> bool {
    is_computer_tool(tool_ref) || is_files_tool(tool_ref)
}

#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    routines::is_worker_executed(tool_ref)
        || skills::is_worker_executed(tool_ref)
        || rooms::is_worker_executed(tool_ref)
        || secrets::is_worker_executed(tool_ref)
        || plan::is_worker_executed(tool_ref)
        || memory::is_worker_executed(tool_ref)
        || ask_user::is_worker_executed(tool_ref)
        || work_item::is_worker_executed(tool_ref)
        || decision::is_worker_executed(tool_ref)
}

pub const INTERNAL_COMPUTER_DESTINATION: &str = "internal:computer";

#[must_use]
pub fn run_stages(gate_mode: GateMode, vm_gate: GateMode, ctx: &EvalCtx<'_>) -> Stage {
    let early = hard::unattended(ctx)
        .or_else(|| hard::grant_gate(ctx))
        .or_else(|| builtin::desktop_always_ask(ctx));
    let stage = early.map_or_else(|| after_desktop(gate_mode, vm_gate, ctx), Stage::Done);
    hard::mark_restart(ctx, stage)
}

fn after_desktop(gate_mode: GateMode, vm_gate: GateMode, ctx: &EvalCtx<'_>) -> Stage {
    if let Some(d) = rules::always_ask(ctx).or_else(|| hard::check(ctx)) {
        return Stage::Done(d);
    }
    let resolved = rules::resolve(ctx);
    if let Some(d) = rules::tighten(&resolved, ctx.approved).or_else(|| mode_check(ctx)) {
        return Stage::Done(d);
    }
    if resolved == rules::Resolved::Allow {
        let allow = Decision::allow(STAGE_USER_RULES, "rule_allow");
        return Stage::Done(apply_taint_in(gate_mode, vm_gate, ctx, allow));
    }
    after_rules(gate_mode, vm_gate, ctx)
}

fn after_rules(gate_mode: GateMode, vm_gate: GateMode, ctx: &EvalCtx<'_>) -> Stage {
    if let Some(reason) = sandbox::sandbox_allow_reason(ctx) {
        let allow = Decision::allow(STAGE_GRANT, reason);
        return Stage::Done(apply_taint_in(gate_mode, vm_gate, ctx, allow));
    }
    Stage::NeedsJudge(Decision::allow(STAGE_GRANT, "grant_allow"))
}

#[must_use]
pub fn finish(
    gate_mode: GateMode,
    vm_gate: GateMode,
    ctx: &EvalCtx<'_>,
    base: Decision,
    judge: JudgeResult,
) -> Decision {
    let judged = match judge {
        JudgeResult::Allow => base,
        JudgeResult::Block => Decision::block(STAGE_JUDGE, "judge_block"),
        JudgeResult::Ask | JudgeResult::Unavailable if ctx.approved => base,
        JudgeResult::Ask => Decision::ask(STAGE_JUDGE, "judge_ask"),
        JudgeResult::Unavailable => Decision::ask(STAGE_JUDGE, "judge_unavailable"),
    };
    apply_taint_in(gate_mode, vm_gate, ctx, judged)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recipient<'a> {
    Owned(&'a str),
    NotOwned(&'a str),
    Invalid,
}

#[must_use]
pub fn evaluate_message(
    ctx: &EvalCtx<'_>,
    recipient: &Recipient<'_>,
    chain: Option<&room_chain::RoomChainFacts<'_>>,
) -> Decision {
    if let Some(d) = hard::message(ctx.agent_id, recipient) {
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
        Decision::allow(STAGE_GRANT, "message_allow")
    };
    room_chain::lift_taint(apply_taint(ctx, allow), chain, recipient)
}

#[must_use]
pub fn evaluate(ctx: &EvalCtx<'_>, judge: JudgeResult) -> Decision {
    match run_stages(GateMode::Off, GateMode::Off, ctx) {
        Stage::Done(d) => d,
        Stage::NeedsJudge(base) => finish(GateMode::Off, GateMode::Off, ctx, base, judge),
    }
}

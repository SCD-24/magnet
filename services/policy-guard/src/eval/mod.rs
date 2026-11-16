//! Pure policy evaluation: no I/O, no clock.
//!
//! Stage order: always-ask, hard rules, user rules, mode, destination gate, judge, then taint.

pub mod builtin;
mod delegate;
mod dest;
pub mod gate;
mod hard;
pub mod matcher;
pub mod mcp;
pub mod room_chain;
pub mod room_delegate;
mod rooms;
#[cfg(test)]
mod rooms_tests;
mod routines;
#[cfg(test)]
mod routines_tests;
mod rules;
mod sandbox;
mod secrets;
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
mod vm_home;
#[cfg(test)]
mod vm_home_tests;

use serde_json::Value;

use crate::config::GateMode;

pub use ::action_hash::{
    action_hash, action_hash_value, canonical_arguments, HashInput, InvalidArguments,
};
use builtin::mode_check;
pub use delegate::evaluate_delegate;
pub use dest::{parse_agent_destination, parse_destination};
pub(crate) use hard::has_wildcard;
pub use hard::{
    program_call, RestartFacts, REASON_RESTART_CONTINUATION, RESTART_REQUESTER,
    START_PROGRAM_TOOL_REF,
};
pub use rooms::{is_rooms_action, is_rooms_tool, INTERNAL_ROOMS_DESTINATION};
pub use routines::{is_routines_tool, INTERNAL_ROUTINES_DESTINATION, ROUTINES_TOOL_PREFIX};
use sandbox::is_internal_runtime;
pub use secrets::{is_secrets_tool, INTERNAL_SECRETS_DESTINATION, SECRETS_TOOL_PREFIX};
pub use skills::{is_skills_tool, INTERNAL_SKILLS_DESTINATION, SKILLS_TOOL_PREFIX};
pub use skills_propose::skills_propose_check;
use taint::apply_taint_in;
pub use taint::{
    apply_taint, judge_taint, labels_to_write, lift_approved_host, lift_handoff, lift_room_post,
    taint_lift_host, REASON_HANDOFF_LIFTED, REASON_TAINT_LIFTED_APPROVED_HOST,
};

/// Stage name: always-ask rules.
pub const STAGE_ALWAYS_ASK: &str = "always_ask";
/// Stage name: hard rules.
pub const STAGE_HARD: &str = "hard_rules";
/// Stage name: user rules.
pub const STAGE_USER_RULES: &str = "user_rules";
/// Stage name: agent mode.
pub const STAGE_MODE: &str = "mode";
/// Stage name: intent judge.
pub const STAGE_JUDGE: &str = "judge";
/// Stage name: taint.
pub const STAGE_TAINT: &str = "taint";
/// Stage name: grant (default allow).
pub const STAGE_GRANT: &str = "grant";

/// Tool-ref prefix of the computer tool: its actions drive the agent's virtual computer.
pub const COMPUTER_TOOL_PREFIX: &str = "computer@";

/// Tool-ref prefix of the files tool: its actions work on the agent's own shared folder.
pub const FILES_TOOL_PREFIX: &str = "files@";

/// The only `internal:` destination: the Computer Runtime's `ExecuteFileAction`.
pub const INTERNAL_FILES_DESTINATION: &str = "internal:files";

/// Whether `tool_ref` names a computer action.
#[must_use]
pub fn is_computer_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(COMPUTER_TOOL_PREFIX)
}

/// Whether `tool_ref` names a files action.
#[must_use]
pub fn is_files_tool(tool_ref: &str) -> bool {
    tool_ref.starts_with(FILES_TOOL_PREFIX)
}

/// Whether the Computer Runtime executes `tool_ref` itself after re-checking the decision (a
/// computer or files action): the guard mints no token and dispatches nothing for it.
#[must_use]
pub fn is_runtime_executed(tool_ref: &str) -> bool {
    is_computer_tool(tool_ref) || is_files_tool(tool_ref)
}

/// Whether the agent worker executes `tool_ref` itself after an ALLOW: a routines, skills, rooms
/// or secrets action.
#[must_use]
pub fn is_worker_executed(tool_ref: &str) -> bool {
    routines::is_worker_executed(tool_ref)
        || skills::is_worker_executed(tool_ref)
        || rooms::is_worker_executed(tool_ref)
        || secrets::is_worker_executed(tool_ref)
}

/// The only `internal:` destination of the computer tool: the Computer Runtime's VM actions.
pub const INTERNAL_COMPUTER_DESTINATION: &str = "internal:computer";

/// Evaluation outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Execute.
    Allow,
    /// Needs an approval.
    Ask,
    /// Refused.
    Block,
}

/// A decision with the stage and reason that produced it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    /// Outcome.
    pub outcome: Outcome,
    /// Stage that produced it.
    pub stage: String,
    /// Reason code.
    pub reason: String,
}

impl Decision {
    fn new(outcome: Outcome, stage: &str, reason: &str) -> Self {
        Self {
            outcome,
            stage: stage.to_string(),
            reason: reason.to_string(),
        }
    }

    /// An ALLOW decision.
    #[must_use]
    pub fn allow(stage: &str, reason: &str) -> Self {
        Self::new(Outcome::Allow, stage, reason)
    }

    /// An ASK decision.
    #[must_use]
    pub fn ask(stage: &str, reason: &str) -> Self {
        Self::new(Outcome::Ask, stage, reason)
    }

    /// A BLOCK decision.
    #[must_use]
    pub fn block(stage: &str, reason: &str) -> Self {
        Self::new(Outcome::Block, stage, reason)
    }
}

/// Agent mode of the task.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentMode {
    /// Normal interactive mode.
    Normal,
    /// Proactive mode: only READ actions.
    Proactive,
}

/// Side-effect class of the tool action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RiskClass {
    /// No side effects.
    Read,
    /// Reversible write.
    WriteReversible,
    /// Irreversible write.
    WriteIrreversible,
    /// Spends money.
    Spend,
}

/// Mode of a tool grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantMode {
    /// Allowed.
    Allow,
    /// Needs approval.
    Approve,
    /// Denied.
    Deny,
}

/// A tool grant with its limits.
#[derive(Debug, Clone, PartialEq)]
pub struct Grant {
    /// Grant mode.
    pub mode: GrantMode,
    /// Limits JSON (`per_action_spend_cap`, `amount_path`).
    pub limits: Value,
}

/// Rule scope.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// All of the user's agents.
    User,
    /// One agent (`scope_ref` = agent id).
    Agent,
    /// One tool (`scope_ref` = tool id or `tool_ref` glob).
    Tool,
}

/// Rule mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuleMode {
    /// Allow.
    Allow,
    /// Ask.
    Ask,
    /// Deny.
    Deny,
}

/// A user policy rule.
#[derive(Debug, Clone, PartialEq)]
pub struct Rule {
    /// Scope.
    pub scope: Scope,
    /// Scope reference.
    pub scope_ref: Option<String>,
    /// Conditions JSON (`tool_ref`, `destination_host`, `args`).
    pub conditions: Value,
    /// Mode.
    pub mode: RuleMode,
    /// Always ask regardless of other rules.
    pub always_ask: bool,
    /// True when the rule has expired (ignored).
    pub expired: bool,
}

/// The intent judge's answer, or its absence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JudgeResult {
    /// Judge agrees.
    Allow,
    /// Judge asks for approval.
    Ask,
    /// Judge blocks.
    Block,
    /// Judge unreachable or unusable.
    Unavailable,
}

/// Everything the evaluation needs.
#[derive(Debug, Clone, Copy)]
pub struct EvalCtx<'a> {
    /// Proposing agent.
    pub agent_id: &'a str,
    /// Tool reference.
    pub tool_ref: &'a str,
    /// The raw destination, as proposed.
    pub destination: &'a str,
    /// Destination host, if the destination parsed.
    pub host: Option<&'a str>,
    /// Parsed arguments.
    pub arguments: &'a Value,
    /// Untrusted taint labels.
    pub taint: &'a [String],
    /// Untrusted justification: never consulted by any stage.
    pub justification: &'a str,
    /// Task mode.
    pub mode: AgentMode,
    /// Tool risk class.
    pub risk: RiskClass,
    /// Domains the tool may reach.
    pub allowed_domains: &'a [String],
    /// Credential handle of the action (empty when none).
    pub credential_handle: &'a str,
    /// Name of the argument that must carry the destination URL (empty when none).
    pub destination_arg: &'a str,
    /// Grant for the tool, if any.
    pub grant: Option<&'a Grant>,
    /// The user's rules.
    pub rules: &'a [Rule],
    /// An approved approval satisfies ask / always-ask outcomes, a judge ASK or unavailable
    /// judge, and taint; it never overrides a deny, a block or a judge BLOCK.
    pub approved: bool,
    /// The user holds the agent's computer input lock (`computer.control_lock`); only
    /// consulted for computer tools.
    pub control_held_by_user: bool,
    /// No human is attending the task (a routine run): high-risk actions are denied.
    pub unattended: bool,
    /// Facts of a possible restart continuation (`None` when not loaded): consulted only to lift
    /// the unattended block and the built-in desktop ask for a program the runtime recorded.
    pub restart: Option<RestartFacts<'a>>,
}

/// Result of the stages before the judge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stage {
    /// A stage decided: a tightening, or an ALLOW that skips the judge.
    Done(Decision),
    /// Nothing tightened; the judge may still tighten this ALLOW.
    NeedsJudge(Decision),
}

/// Stages before the judge. A tainted computer write stays allowed only when both gates enforce.
#[must_use]
pub fn run_stages(gate_mode: GateMode, vm_gate: GateMode, ctx: &EvalCtx<'_>) -> Stage {
    let early = hard::unattended(ctx).or_else(|| builtin::desktop_always_ask(ctx));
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

/// Judge then taint. An approval satisfies a judge ask or an unavailable judge; a block stands.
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

/// The recipient of a message to another agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recipient<'a> {
    /// An agent owned by the action's user.
    Owned(&'a str),
    /// An agent that does not exist or belongs to another user.
    NotOwned(&'a str),
    /// The destination is not a valid agent destination.
    Invalid,
}

/// Evaluates a message to another agent: hard rules, user rules and mode, then taint.
/// There is no judge and no grant; the default is ALLOW. A live room-chain scope in `chain`
/// lifts only the taint ASK (see [`room_chain::lift_taint`]).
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

/// Full evaluation. Both gates are off, so a tainted computer write asks, as in [`apply_taint`].
#[must_use]
pub fn evaluate(ctx: &EvalCtx<'_>, judge: JudgeResult) -> Decision {
    match run_stages(GateMode::Off, GateMode::Off, ctx) {
        Stage::Done(d) => d,
        Stage::NeedsJudge(base) => finish(GateMode::Off, GateMode::Off, ctx, base, judge),
    }
}

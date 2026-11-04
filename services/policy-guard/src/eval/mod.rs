//! Pure policy evaluation: no I/O, no clock.
//!
//! Stage order: always-ask, hard rules, user rules, mode, judge, then taint.

pub mod builtin;
mod delegate;
mod dest;
mod hard;
pub mod matcher;
pub mod room_chain;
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
mod skills;
#[cfg(test)]
mod skills_tests;
#[cfg(test)]
mod tests;

use serde_json::Value;

pub use ::action_hash::{
    action_hash, action_hash_value, canonical_arguments, HashInput, InvalidArguments,
};
pub use delegate::evaluate_delegate;
pub use dest::{parse_agent_destination, parse_destination};
pub(crate) use hard::has_wildcard;
pub use rooms::{is_rooms_action, is_rooms_tool, INTERNAL_ROOMS_DESTINATION};
pub use routines::{is_routines_tool, INTERNAL_ROUTINES_DESTINATION, ROUTINES_TOOL_PREFIX};
use sandbox::is_internal_runtime;
pub use secrets::{is_secrets_tool, INTERNAL_SECRETS_DESTINATION, SECRETS_TOOL_PREFIX};
pub use skills::{is_skills_tool, INTERNAL_SKILLS_DESTINATION, SKILLS_TOOL_PREFIX};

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
}

/// Result of the stages before the judge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stage {
    /// A stage decided: a tightening, or an ALLOW that skips the judge.
    Done(Decision),
    /// Nothing tightened; the judge may still tighten this ALLOW.
    NeedsJudge(Decision),
}

fn mode_check(ctx: &EvalCtx<'_>) -> Option<Decision> {
    (ctx.mode == AgentMode::Proactive && ctx.risk != RiskClass::Read)
        .then(|| Decision::block(STAGE_MODE, "proactive_write_blocked"))
}

/// Runs always-ask, hard rules, user rules and mode. A user-rule ALLOW or `sandbox_allow_reason`
/// match skips the judge (taint applies); any other ALLOW needs it.
#[must_use]
pub fn run_stages(ctx: &EvalCtx<'_>) -> Stage {
    let early = hard::unattended(ctx)
        .or_else(|| rules::always_ask(ctx))
        .or_else(|| hard::check(ctx));
    if let Some(d) = early {
        return Stage::Done(d);
    }
    let resolved = rules::resolve(ctx);
    if let Some(d) = rules::tighten(&resolved, ctx.approved).or_else(|| mode_check(ctx)) {
        return Stage::Done(d);
    }
    if resolved == rules::Resolved::Allow {
        let allow = Decision::allow(STAGE_USER_RULES, "rule_allow");
        return Stage::Done(apply_taint(ctx, allow));
    }
    if let Some(reason) = sandbox::sandbox_allow_reason(ctx) {
        return Stage::Done(apply_taint(ctx, Decision::allow(STAGE_GRANT, reason)));
    }
    Stage::NeedsJudge(Decision::allow(STAGE_GRANT, "grant_allow"))
}

/// Applies the judge (tightening only) and then taint to a base ALLOW. An approval satisfies a
/// judge ASK or unavailable judge (the base ALLOW stands); a judge BLOCK still blocks.
#[must_use]
pub fn finish(ctx: &EvalCtx<'_>, base: Decision, judge: JudgeResult) -> Decision {
    let judged = match judge {
        JudgeResult::Allow => base,
        JudgeResult::Block => Decision::block(STAGE_JUDGE, "judge_block"),
        JudgeResult::Ask | JudgeResult::Unavailable if ctx.approved => base,
        JudgeResult::Ask => Decision::ask(STAGE_JUDGE, "judge_ask"),
        JudgeResult::Unavailable => Decision::ask(STAGE_JUDGE, "judge_unavailable"),
    };
    apply_taint(ctx, judged)
}

/// Whether the action is a `WriteReversible` on one of the destinations exempt from the taint ASK:
/// `internal:files`, `internal:computer` or `internal:secrets` (a request only creates a pending
/// row the user fills).
fn is_taint_exempt(ctx: &EvalCtx<'_>) -> bool {
    ctx.risk == RiskClass::WriteReversible
        && matches!(
            ctx.destination,
            INTERNAL_FILES_DESTINATION
                | INTERNAL_COMPUTER_DESTINATION
                | INTERNAL_SECRETS_DESTINATION
        )
}

/// Taint tightens a non-READ ALLOW to ASK unless the action is approved. The narrow exemptions are
/// a `WriteReversible` action on `internal:files` and on `internal:computer`, which stay ALLOW. The
/// computer exemption is a user decision: `internal:computer` is the agent's own sandboxed VM, and
/// its internet egress still goes through the Egress Proxy. When unapproved, irreversible writes
/// (including `files@1:delete`), spend, other `internal:*` destinations and external destinations
/// ask: taint tracking can miss a path, and a future internal tool must not reopen the hole.
#[must_use]
pub fn apply_taint(ctx: &EvalCtx<'_>, d: Decision) -> Decision {
    if d.outcome == Outcome::Allow
        && !ctx.approved
        && !ctx.taint.is_empty()
        && ctx.risk != RiskClass::Read
    {
        if is_taint_exempt(ctx) {
            return d;
        }
        return Decision::ask(STAGE_TAINT, "tainted_input");
    }
    d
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

/// Full evaluation with an already-known judge answer.
#[must_use]
pub fn evaluate(ctx: &EvalCtx<'_>, judge: JudgeResult) -> Decision {
    match run_stages(ctx) {
        Stage::Done(d) => d,
        Stage::NeedsJudge(base) => finish(ctx, base, judge),
    }
}

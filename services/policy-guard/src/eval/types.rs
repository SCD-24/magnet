//! The types an evaluation reads and returns.

use super::RestartFacts;
use serde_json::Value;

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
    /// Actions of the tool the grant covers (#804, #830). `None` (a NULL list, a legacy grant) is
    /// fail-closed: it covers no action, like `Some(vec![])`.
    pub actions: Option<Vec<String>>,
}

/// Every action name the unit tests propose, for a grant that must cover them all (#830: a grant
/// without an action list covers none).
#[cfg(test)]
pub(crate) fn every_test_actions() -> Vec<String> {
    [
        "cancel_wake",
        "click",
        "create",
        "create_issue",
        "delete",
        "edit",
        "exec",
        "fetch",
        "glob",
        "grep",
        "install_packages",
        "keep_program_awake",
        "key",
        "list",
        "list_programs",
        "list_wakes",
        "lookup",
        "map",
        "move",
        "post",
        "program_logs",
        "propose",
        "read",
        "read_page",
        "record_review",
        "request",
        "resolve",
        "run_job",
        "screenshot",
        "scroll",
        "search",
        "send",
        "set_value",
        "show",
        "start_program",
        "stop_program",
        "type",
        "ui_tree",
        "update",
        "view",
        "wait_for",
        "wake_when",
        "write",
    ]
    .map(String::from)
    .to_vec()
}

impl Grant {
    /// Whether the grant covers `action`: only an action in its list. A grant without a list
    /// (NULL, legacy) covers none, and an empty `action` (a tool ref without one) is never covered.
    #[must_use]
    pub fn covers_action(&self, action: &str) -> bool {
        self.actions
            .as_ref()
            .is_some_and(|list| !action.is_empty() && list.iter().any(|a| a == action))
    }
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

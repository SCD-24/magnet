use super::RestartFacts;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Allow,
    Ask,
    Block,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub outcome: Outcome,
    pub stage: String,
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

    #[must_use]
    pub fn allow(stage: &str, reason: &str) -> Self {
        Self::new(Outcome::Allow, stage, reason)
    }

    #[must_use]
    pub fn ask(stage: &str, reason: &str) -> Self {
        Self::new(Outcome::Ask, stage, reason)
    }

    #[must_use]
    pub fn block(stage: &str, reason: &str) -> Self {
        Self::new(Outcome::Block, stage, reason)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentMode {
    Normal,
    Proactive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RiskClass {
    Read,
    WriteReversible,
    WriteIrreversible,
    Spend,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantMode {
    Allow,
    Approve,
    Deny,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Grant {
    pub mode: GrantMode,
    pub limits: Value,
    pub actions: Option<Vec<String>>,
}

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
    #[must_use]
    pub fn covers_action(&self, action: &str) -> bool {
        self.actions
            .as_ref()
            .is_some_and(|list| !action.is_empty() && list.iter().any(|a| a == action))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    User,
    Agent,
    Tool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuleMode {
    Allow,
    Ask,
    Deny,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Rule {
    pub scope: Scope,
    pub scope_ref: Option<String>,
    pub conditions: Value,
    pub mode: RuleMode,
    pub always_ask: bool,
    pub expired: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JudgeResult {
    Allow,
    Ask,
    Block,
    Unavailable,
}

#[derive(Debug, Clone, Copy)]
pub struct EvalCtx<'a> {
    pub agent_id: &'a str,
    pub tool_ref: &'a str,
    pub destination: &'a str,
    pub host: Option<&'a str>,
    pub arguments: &'a Value,
    pub taint: &'a [String],
    pub justification: &'a str,
    pub mode: AgentMode,
    pub risk: RiskClass,
    pub allowed_domains: &'a [String],
    pub credential_handle: &'a str,
    pub destination_arg: &'a str,
    pub grant: Option<&'a Grant>,
    pub rules: &'a [Rule],
    pub approved: bool,
    pub control_held_by_user: bool,
    pub unattended: bool,
    pub restart: Option<RestartFacts<'a>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stage {
    Done(Decision),
    NeedsJudge(Decision),
}

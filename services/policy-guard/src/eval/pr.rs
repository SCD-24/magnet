use std::collections::HashMap;

use serde_json::Value;

use super::{Decision, Outcome};

pub const STAGE_PR: &str = "pr_approval";
pub const REASON_PR_APPROVAL: &str = "pr_approval";
pub const REASON_PR_NEEDS_USER: &str = "pr_needs_user";
pub const REASON_PR_APPROVAL_STALE: &str = "pr_approval_stale";
pub const REASON_PR_ARGS_UNREADABLE: &str = "pr_args_unreadable";
pub const REASON_PR_EXPECTED_HEAD_MISMATCH: &str = "pr_expected_head_mismatch";
pub const REASON_GATE_NO_PLAN: &str = "gate_no_plan";
pub const REASON_GATE_NOT_PASSED: &str = "gate_not_passed";
pub const REASON_GATE_PUSH_MISSING: &str = "gate_push_missing";
pub const REASON_WORK_ITEM_REF_MISMATCH: &str = "work_item_ref_mismatch";
const GATE_PASSED: &str = "passed";
const MAX_NAME_CHARS: usize = 200;
const DEFAULT_HTTPS_PORT: &str = ":443";
const LOCAL_PREFIX: &str = "local:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrRole {
    OpenPr,
    MergePr,
}

impl PrRole {
    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "open_pr" => Some(Self::OpenPr),
            "merge_pr" => Some(Self::MergePr),
            _ => None,
        }
    }

    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenPr => "open_pr",
            Self::MergePr => "merge_pr",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrChoice {
    Ask,
    Auto,
}

impl PrChoice {
    #[must_use]
    pub fn parse(value: Option<&str>) -> Option<Self> {
        match value {
            Some("ask") => Some(Self::Ask),
            Some("auto") => Some(Self::Auto),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProbeSpec {
    pub mcp_tool: String,
    pub args_json: String,
    pub sha_pointer: String,
    pub ref_pointer: String,
    pub base_ref_pointer: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevInfo {
    pub role: PrRole,
    pub dev_args: HashMap<String, String>,
    pub code_web_host: String,
    pub fold_repo_case: bool,
    pub head_probe: Option<ProbeSpec>,
    pub base_probe: Option<ProbeSpec>,
}

impl DevInfo {
    #[must_use]
    pub fn new(
        dev_role: &str,
        dev_args: HashMap<String, String>,
        code_web_host: String,
        fold_repo_case: bool,
    ) -> Option<Self> {
        Some(Self {
            role: PrRole::parse(dev_role)?,
            dev_args,
            code_web_host,
            fold_repo_case,
            head_probe: None,
            base_probe: None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevCall {
    pub role: PrRole,
    pub repo_key: Option<String>,
    pub branch: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BranchGate {
    pub required: bool,
    pub plan_id: Option<String>,
    pub plan_agent_id: Option<String>,
    pub plan_status: Option<String>,
    pub base_ref: Option<String>,
    pub gate_state: Option<String>,
    pub gate_commit: Option<String>,
    pub gate_acked: bool,
    pub gate_remote_base: Option<String>,
}

impl BranchGate {
    #[must_use]
    pub fn passed(&self) -> bool {
        self.gate_state.as_deref() == Some(GATE_PASSED)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PushPlan {
    pub repo_key: String,
    pub plan_agent_id: String,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub status: String,
    pub gate_commit: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[allow(clippy::struct_excessive_bools)]
pub struct PrCtx {
    pub approved: bool,
    pub skip_all: bool,
    pub unattended: bool,
    pub gate_passed: bool,
    pub gate_acked: bool,
    pub head_verified: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrStage {
    pub decision: Decision,
    pub ask_once: bool,
}

fn name_segment(value: &str) -> Option<&str> {
    let bad = |c: char| c == '/' || c == '?' || c == '#' || c.is_whitespace() || c.is_control();
    let ok = !value.is_empty() && value.chars().count() <= MAX_NAME_CHARS && !value.contains(bad);
    ok.then_some(value)
}

fn repo_key(host: &str, owner: Option<&str>, repo: Option<&str>) -> Option<String> {
    let host = name_segment(host)
        .filter(|h| !h.contains('@'))?
        .to_lowercase();
    let host = host.strip_suffix(DEFAULT_HTTPS_PORT).unwrap_or(&host);
    let owner = name_segment(owner?)?;
    let repo = name_segment(repo?)?;
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    let key = format!("{host}/{owner}/{repo}");
    (!repo.is_empty() && !host.is_empty() && !key.starts_with(LOCAL_PREFIX)).then_some(key)
}

fn branch_name(value: &str) -> Option<String> {
    let bad = |c: char| c == ':' || c.is_whitespace() || c.is_control();
    let ok = !value.is_empty() && value.chars().count() <= MAX_NAME_CHARS && !value.contains(bad);
    ok.then(|| value.to_string())
}

#[must_use]
pub fn dev_call(info: &DevInfo, arguments: &Value) -> DevCall {
    let arg = |key: &str| {
        let name = info.dev_args.get(key)?;
        arguments.get(name.as_str())?.as_str()
    };
    let branch = match info.role {
        PrRole::OpenPr => arg("head").and_then(branch_name),
        PrRole::MergePr => None,
    };
    DevCall {
        role: info.role,
        repo_key: repo_key(&info.code_web_host, arg("owner"), arg("repo")),
        branch,
    }
}

#[must_use]
pub fn gate_rule(call: &DevCall, facts: &BranchGate, pushed: bool) -> Option<Decision> {
    if call.role != PrRole::OpenPr || !facts.required {
        return None;
    }
    let reason = if call.repo_key.is_none() || call.branch.is_none() {
        REASON_PR_ARGS_UNREADABLE
    } else if facts.plan_id.is_none() {
        REASON_GATE_NO_PLAN
    } else if !facts.passed() {
        REASON_GATE_NOT_PASSED
    } else if !pushed {
        REASON_GATE_PUSH_MISSING
    } else {
        return None;
    };
    Some(Decision::block(STAGE_PR, reason))
}

#[must_use]
pub fn approval_stage(role: PrRole, choice: Option<PrChoice>, ctx: PrCtx) -> Option<PrStage> {
    if ctx.unattended && role == PrRole::MergePr {
        return Some(PrStage {
            decision: Decision::block(STAGE_PR, REASON_PR_NEEDS_USER),
            ask_once: false,
        });
    }
    if ctx.approved {
        return None;
    }
    let choice = match role {
        PrRole::MergePr => choice.filter(|c| *c == PrChoice::Ask),
        PrRole::OpenPr => choice,
    };
    let auto_ok = ctx.gate_passed && !ctx.gate_acked && ctx.head_verified;
    if role == PrRole::OpenPr && choice == Some(PrChoice::Auto) && auto_ok {
        return None;
    }
    if ctx.unattended && choice.is_none() {
        return Some(PrStage {
            decision: Decision::block(STAGE_PR, REASON_PR_NEEDS_USER),
            ask_once: false,
        });
    }
    Some(PrStage {
        decision: Decision::ask(STAGE_PR, REASON_PR_APPROVAL),
        ask_once: role == PrRole::OpenPr && ctx.skip_all && choice.is_none(),
    })
}

fn rank(outcome: Outcome) -> u8 {
    match outcome {
        Outcome::Allow => 0,
        Outcome::Ask => 1,
        Outcome::Block => 2,
    }
}

#[must_use]
pub fn stricter(pr: Decision, pipeline: Decision) -> Decision {
    let (p, q) = (rank(pr.outcome), rank(pipeline.outcome));
    if p > q || (p == q && pr.outcome == Outcome::Ask) {
        pr
    } else {
        pipeline
    }
}

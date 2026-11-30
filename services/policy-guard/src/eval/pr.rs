//! The pull-request stage: the dev gate's rule on opening a pull request, and the `pr_approval`
//! stage that the user's skip-all does not lift. Pure: the caller loads the facts.
//!
//! The stage and the existing pipeline are each worked out on their own and the stricter result
//! wins ([`stricter`]): BLOCK beats ASK beats ALLOW.

use std::collections::HashMap;

use serde_json::Value;

use super::{Decision, Outcome};

/// Stage name of every decision this module makes.
pub const STAGE_PR: &str = "pr_approval";
/// Reason of the stage's ASK.
pub const REASON_PR_APPROVAL: &str = "pr_approval";
/// Reason of the BLOCK of a call no user can answer.
pub const REASON_PR_NEEDS_USER: &str = "pr_needs_user";
/// Reason of the BLOCK of a call whose decided approval was not given by this stage for its role
/// on the gate commit the branch has now: the agent proposes the call again (a new request), and a
/// new approval is asked on the current commit.
pub const REASON_PR_APPROVAL_STALE: &str = "pr_approval_stale";
/// Reason of the BLOCK of a gated call whose repository or branch could not be read.
pub const REASON_PR_ARGS_UNREADABLE: &str = "pr_args_unreadable";
/// Reason of the BLOCK of a merge that names another head commit than the one the Guard's probe
/// read: the agent would merge a commit the Guard did not check.
pub const REASON_PR_EXPECTED_HEAD_MISMATCH: &str = "pr_expected_head_mismatch";
/// Reason of the BLOCK of a gated call on a branch no plan owns.
pub const REASON_GATE_NO_PLAN: &str = "gate_no_plan";
/// Reason of the BLOCK of a gated call whose plan's gate has not passed.
pub const REASON_GATE_NOT_PASSED: &str = "gate_not_passed";
/// Reason of the BLOCK of a gated call whose passed gate's commit was never seen pushed to the
/// plan's branch.
pub const REASON_GATE_PUSH_MISSING: &str = "gate_push_missing";
/// Reason of the BLOCK of a merge whose pull request is linked to a work item that pins another
/// commit than the head the Guard's own probe read.
pub const REASON_WORK_ITEM_REF_MISMATCH: &str = "work_item_ref_mismatch";
/// Gate state that counts as passed; `stale` and every other state do not.
const GATE_PASSED: &str = "passed";
/// Longest owner, repository or branch name read from a call's arguments.
const MAX_NAME_CHARS: usize = 200;
/// Port an https remote uses when none is given; `repoKey` drops it from the key.
const DEFAULT_HTTPS_PORT: &str = ":443";
/// Prefix `repoKey` reserves for a repository local to one agent.
const LOCAL_PREFIX: &str = "local:";

/// A tool's role in shipping code, from its registry entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrRole {
    /// Opens a pull request.
    OpenPr,
    /// Merges a pull request.
    MergePr,
}

impl PrRole {
    /// The role named by the registry's `dev_role`; `None` for an empty or unknown name.
    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "open_pr" => Some(Self::OpenPr),
            "merge_pr" => Some(Self::MergePr),
            _ => None,
        }
    }

    /// The stored name of the role.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenPr => "open_pr",
            Self::MergePr => "merge_pr",
        }
    }
}

/// What the user chose for a pull-request step.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrChoice {
    /// Ask every time.
    Ask,
    /// Do not ask when the gate passed (opening only).
    Auto,
}

impl PrChoice {
    /// The stored choice; `None` (unset) for a missing or unknown value.
    #[must_use]
    pub fn parse(value: Option<&str>) -> Option<Self> {
        match value {
            Some("ask") => Some(Self::Ask),
            Some("auto") => Some(Self::Auto),
            _ => None,
        }
    }
}

/// A catalogue read of the commit a pull-request call acts on (`HeadProbe` of the registry).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProbeSpec {
    /// Name of the read tool on the remote MCP server.
    pub mcp_tool: String,
    /// JSON object of arguments; string values may be `$owner`, `$repo`, `$head`, `$base`,
    /// `$number`.
    pub args_json: String,
    /// JSON pointer to the commit in the read's answer.
    pub sha_pointer: String,
    /// JSON pointer to the head branch name; empty when not read.
    pub ref_pointer: String,
    /// JSON pointer to the base branch name; empty when not read.
    pub base_ref_pointer: String,
}

/// The registry facts of a tool with a role in shipping code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevInfo {
    /// The tool's role.
    pub role: PrRole,
    /// The keys `owner`, `repo`, `head`, `base`, `number` and `head_sha` (a merge's optional argument
    /// naming the head it may merge) mapped to the tool's argument names.
    pub dev_args: HashMap<String, String>,
    /// Web host of the code host the tool's connection serves.
    pub code_web_host: String,
    /// Whether owner and repository names are case-insensitive on the code host.
    pub fold_repo_case: bool,
    /// Read of the head commit of the change; `None` when the catalogue names none.
    pub head_probe: Option<ProbeSpec>,
    /// Read of the base commit of the change; `None` when the catalogue names none.
    pub base_probe: Option<ProbeSpec>,
}

impl DevInfo {
    /// The facts of a tool whose `dev_role` names a known role; `None` for any other tool.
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

/// What a pull-request call acts on, as read from its arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevCall {
    /// The tool's role.
    pub role: PrRole,
    /// The repository's key, as `repoKey` gives it for its https remote; `None` when unreadable.
    pub repo_key: Option<String>,
    /// The head branch of an opened pull request; `None` when unreadable or for a merge.
    pub branch: Option<String>,
}

/// The dev gate of the plan a branch belongs to (`policy.dev_branch_gate`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BranchGate {
    /// Whether the gate is required for the branch.
    pub required: bool,
    /// The newest non-abandoned plan on the branch.
    pub plan_id: Option<String>,
    /// That plan's agent.
    pub plan_agent_id: Option<String>,
    /// That plan's status.
    pub plan_status: Option<String>,
    /// That plan's base branch.
    pub base_ref: Option<String>,
    /// The gate's state (`passed`, `failed`, `needs_ack`, `stale`); `None` without a gate.
    pub gate_state: Option<String>,
    /// The commit the gate was computed on.
    pub gate_commit: Option<String>,
    /// Whether the user acknowledged the gate on that commit.
    pub gate_acked: bool,
    /// The remote base commit the gate was computed against.
    pub gate_remote_base: Option<String>,
}

impl BranchGate {
    /// Whether the gate passed (a `stale` pass does not count).
    #[must_use]
    pub fn passed(&self) -> bool {
        self.gate_state.as_deref() == Some(GATE_PASSED)
    }
}

/// One plan of the user on a pushed host (`policy.dev_push_plans`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PushPlan {
    /// The plan's repository key.
    pub repo_key: String,
    /// The plan's agent.
    pub plan_agent_id: String,
    /// The plan's branch, when set.
    pub branch: Option<String>,
    /// The plan's base ref, as stored.
    pub base_ref: Option<String>,
    /// The plan's status.
    pub status: String,
    /// The commit of a passed gate of a `ready_to_ship` plan; `None` otherwise.
    pub gate_commit: Option<String>,
}

/// The facts the approval stage reads.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[allow(clippy::struct_excessive_bools)] // six independent facts, each a yes or no.
pub struct PrCtx {
    /// An approval valid for the current gate commit was given.
    pub approved: bool,
    /// A skip-all (the user's or the agent's) is on.
    pub skip_all: bool,
    /// No user attends the task.
    pub unattended: bool,
    /// The branch's gate passed.
    pub gate_passed: bool,
    /// The user acknowledged the gate.
    pub gate_acked: bool,
    /// The Guard's own head probe shows the branch is the gate's commit.
    pub head_verified: bool,
}

/// The approval stage's answer: an ASK or a BLOCK.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrStage {
    /// The decision.
    pub decision: Decision,
    /// Whether the ASK asks once: "ask every time, or stop asking when the gate passed?".
    pub ask_once: bool,
}

/// `value` when it is a usable name: non-empty, at most 200 characters, without `/`, `?`, `#`,
/// whitespace or control characters.
fn name_segment(value: &str) -> Option<&str> {
    let bad = |c: char| c == '/' || c == '?' || c == '#' || c.is_whitespace() || c.is_control();
    let ok = !value.is_empty() && value.chars().count() <= MAX_NAME_CHARS && !value.contains(bad);
    ok.then_some(value)
}

/// The key `repoKey` gives `https://<host>/<owner>/<repo>`: the host lower-cased without the
/// default port, the names as given, one trailing `.git` dropped.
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

/// A head branch name: a usable name that may hold `/`, never the `user:branch` form.
fn branch_name(value: &str) -> Option<String> {
    let bad = |c: char| c == ':' || c.is_whitespace() || c.is_control();
    let ok = !value.is_empty() && value.chars().count() <= MAX_NAME_CHARS && !value.contains(bad);
    ok.then(|| value.to_string())
}

/// What the call acts on, read from `arguments` through the registry's `dev_args`.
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

/// The dev gate's rule on opening a pull request; `Some` is a BLOCK. A merge is decided at
/// dispatch, not here. `pushed` says whether the gate's commit was seen pushed to the branch.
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

/// The `pr_approval` stage; `None` when it lets the call through. A merge has no `auto`: any
/// stored value other than `ask` counts as unset.
#[must_use]
pub fn approval_stage(role: PrRole, choice: Option<PrChoice>, ctx: PrCtx) -> Option<PrStage> {
    // An unattended merge is blocked whatever was approved: no user is there to see it land.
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

/// How strict an outcome is: BLOCK beats ASK beats ALLOW.
fn rank(outcome: Outcome) -> u8 {
    match outcome {
        Outcome::Allow => 0,
        Outcome::Ask => 1,
        Outcome::Block => 2,
    }
}

/// The stricter of the stage's decision `pr` and the pipeline's `pipeline`. Of two BLOCKs (or two
/// ALLOWs) the pipeline's is kept; of two ASKs the stage's, so the approval reads as the stage's.
#[must_use]
pub fn stricter(pr: Decision, pipeline: Decision) -> Decision {
    let (p, q) = (rank(pr.outcome), rank(pipeline.outcome));
    if p > q || (p == q && pr.outcome == Outcome::Ask) {
        pr
    } else {
        pipeline
    }
}

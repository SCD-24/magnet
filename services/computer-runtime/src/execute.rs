//! `ExecuteComputerAction`: the Computer Runtime carries out a computer action only after it
//! re-checks the Policy Guard's ALLOW decision itself. This module holds the pure parts of that
//! check (decision validation, tool-to-input mapping), the store seam that records each executed
//! decision, and the in-memory store used by tests.

mod mem;
#[cfg(test)]
mod tests;

use std::fmt;

use action_hash::{action_hash_value, HashInput, KIND_TOOL_CALL};
use async_trait::async_trait;
use serde_json::{json, Value};
use tonic::Status;

use crate::store::StoreError;

pub use mem::{MemActions, MemEvent};

/// Event appended when an action was carried out.
pub const EVENT_EXECUTED: &str = "computer.action_executed";
/// Event appended when an action was refused or failed.
pub const EVENT_REFUSED: &str = "computer.action_refused";
/// `computer.action_execution.status` while the action is being carried out.
pub const STATUS_STARTED: &str = "started";
/// `computer.action_execution.status` once the desktop carried the action out.
pub const STATUS_EXECUTED: &str = "executed";
/// `computer.action_execution.status` when carrying the action out failed.
pub const STATUS_FAILED: &str = "failed";
/// `computer.action_execution.status` when a temporary failure gave the claim back: the same
/// request may claim the decision again.
pub const STATUS_RELEASED: &str = "released";
/// Refusal reason recorded when the decision was valid but the desktop could not carry it out.
pub const REASON_EXECUTION_FAILED: &str = "execution_failed";
/// Refusal reason recorded when a temporary failure released the claim before anything ran.
pub const REASON_EXECUTION_RETRYABLE: &str = "execution_retryable";
/// How many times [`finish_durably`] tries to record the end of an execution.
const FINISH_ATTEMPTS: usize = 3;
/// Prefix of the tool references this runtime executes.
const TOOL_PREFIX: &str = "computer@1:";

/// Why a decision does not authorize an execution.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    /// No such decision is visible to the user.
    DecisionNotFound,
    /// The decision's outcome is not `allow`.
    DecisionNotAllowed,
    /// The decision is older than the allowed age.
    DecisionExpired,
    /// The request does not describe the action the decision was made for.
    DecisionMismatch,
    /// The decision was executed before.
    DecisionUsed,
    /// The user holds the desktop's input lock.
    ControlHeldByUser,
}

impl Reason {
    /// The stable code sent to the caller and written to the audit event.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DecisionNotFound => "decision_not_found",
            Self::DecisionNotAllowed => "decision_not_allowed",
            Self::DecisionExpired => "decision_expired",
            Self::DecisionMismatch => "decision_mismatch",
            Self::DecisionUsed => "decision_used",
            Self::ControlHeldByUser => "control_held_by_user",
        }
    }

    /// The gRPC status of a refusal.
    #[must_use]
    pub fn status(self) -> Status {
        Status::failed_precondition(self.as_str())
    }
}

impl fmt::Display for Reason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A validated `ExecuteComputerActionRequest`, with the Action Hash recomputed from it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionRequest {
    /// The Policy Guard decision that allowed the action.
    pub decision_id: String,
    /// Request the action was proposed under.
    pub request_id: String,
    /// Task.
    pub task_id: String,
    /// Owning user.
    pub user_id: String,
    /// Acting agent.
    pub agent_id: String,
    /// Pinned tool reference.
    pub tool_ref: String,
    /// Action Hash recomputed from the request's own fields.
    pub action_hash: [u8; 32],
}

/// What the runtime reads of a stored Policy Guard decision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    /// Owning user.
    pub user_id: String,
    /// Proposing agent.
    pub agent_id: String,
    /// Task.
    pub task_id: String,
    /// Request the decision answered.
    pub request_id: Option<String>,
    /// Tool reference the decision was made for.
    pub tool_ref: Option<String>,
    /// Action Hash the decision was made for.
    pub action_hash: Vec<u8>,
    /// Whether the outcome is `allow`.
    pub allowed: bool,
    /// Whether a fresh decision under the same request id replaced this one.
    pub superseded: bool,
    /// Unix seconds the decision was made.
    pub decided_at: i64,
}

/// What a successful claim of a decision means for the caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Claim {
    /// The decision is now claimed: carry the action out.
    Run,
    /// The decision was executed before: do nothing, answer with the recorded redacted summary.
    Executed(String),
}

/// How `execute_action` ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// The action was carried out by this call.
    Executed,
    /// An earlier call carried it out; this one only replays the recorded summary.
    Replayed(String),
}

/// The redacted summary recorded when an action was executed: identifiers only, never the
/// arguments or anything the desktop replied.
#[must_use]
pub fn result_summary(req: &ActionRequest) -> String {
    json!({
        "status": STATUS_EXECUTED,
        "decision_id": req.decision_id,
        "tool_ref": req.tool_ref,
    })
    .to_string()
}

/// Whether `decision` authorizes `req` at `now`, given that decisions live `ttl` seconds.
/// Whether it was already used is the store's call: only the insert can decide that atomically.
pub fn check(
    decision: Option<&Decision>,
    req: &ActionRequest,
    now: i64,
    ttl: i64,
) -> Result<(), Reason> {
    let d = decision.ok_or(Reason::DecisionNotFound)?;
    if d.user_id != req.user_id {
        return Err(Reason::DecisionNotFound);
    }
    if !d.allowed {
        return Err(Reason::DecisionNotAllowed);
    }
    if d.superseded {
        return Err(Reason::DecisionExpired);
    }
    if now.saturating_sub(d.decided_at) > ttl {
        return Err(Reason::DecisionExpired);
    }
    let same = d.agent_id == req.agent_id
        && d.task_id == req.task_id
        && d.request_id.as_deref() == Some(req.request_id.as_str())
        && d.tool_ref.as_deref() == Some(req.tool_ref.as_str())
        && d.action_hash == req.action_hash;
    if same {
        Ok(())
    } else {
        Err(Reason::DecisionMismatch)
    }
}

/// Whether `decision` is the one `req` was made for, whatever its age: the rule a replay of an
/// executed decision is answered under.
#[must_use]
pub fn replayable(decision: Option<&Decision>, req: &ActionRequest) -> bool {
    decision.is_some_and(|d| check(Some(d), req, d.decided_at, 0).is_ok())
}

/// The Action Hash of a computer tool call, recomputed exactly as the guard records it.
#[must_use]
pub fn hash_of(
    user_id: &str,
    agent_id: &str,
    task_id: &str,
    tool_ref: &str,
    destination: &str,
    credential_handle: &str,
    arguments: &Value,
) -> [u8; 32] {
    action_hash_value(
        &HashInput {
            user_id,
            agent_id,
            task_id,
            kind: KIND_TOOL_CALL,
            tool_ref,
            destination,
            credential_handle,
        },
        arguments,
    )
}

/// One input action for the VM daemon's `AgentInput`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Input {
    /// `move`, `click`, `scroll`, `type` or `key`.
    pub kind: &'static str,
    /// The kind's arguments, as the daemon expects them.
    pub args: Vec<String>,
}

fn text(args: &Value, key: &str) -> Option<String> {
    match args.get(key)? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) if n.is_i64() || n.is_u64() => Some(n.to_string()),
        _ => None,
    }
}

/// Maps a pinned tool reference and its arguments to a desktop input. `None` for anything this
/// runtime cannot perform; the daemon validates the values again before touching the host.
#[must_use]
pub fn input_of(tool_ref: &str, arguments: &Value) -> Option<Input> {
    let name = tool_ref.strip_prefix(TOOL_PREFIX)?;
    let obj = arguments.as_object()?;
    let (kind, keys): (&'static str, &[&str]) = match name {
        "move" => ("move", &["x", "y"]),
        "click" => ("click", &["button"]),
        "scroll" => ("scroll", &["direction"]),
        "type" => ("type", &["text"]),
        "key" => ("key", &["combo"]),
        _ => return None,
    };
    if obj.len() != keys.len() {
        return None;
    }
    let args = keys
        .iter()
        .map(|k| text(arguments, k))
        .collect::<Option<Vec<_>>>()?;
    Some(Input { kind, args })
}

/// Records which decisions were executed. Every call appends its own audit event in the same
/// transaction; events never carry the arguments.
#[async_trait]
pub trait ActionStore: Send + Sync {
    /// The recorded summary when the decision of `req` was already executed to completion and
    /// `req` is the very request it was made for ([`replayable`]), else `None`. Reads only
    /// (scoped to `req.user_id`) and appends nothing.
    async fn executed(&self, req: &ActionRequest) -> Result<Option<String>, StoreError>;

    /// Atomically re-checks the decision and claims it for execution: reads it (scoped to
    /// `req.user_id`), applies [`check`] at `arrived` (when the call arrived), refuses with
    /// `ControlHeldByUser` when `held_by_user`, and records the decision as used.
    /// `Ok(Err(reason))` appends `computer.action_refused` dated `now`; of any number of
    /// concurrent claims of one decision exactly one returns `Ok(Ok(Claim::Run))`. A decision that
    /// was already executed to completion, asked again by the very request it was made for,
    /// returns `Claim::Executed` with the recorded summary whatever its age or the input lock,
    /// and appends nothing. Any other execution row of that request's decision refuses it as
    /// `DecisionUsed` whatever its age, except a `released` one: that decision is judged like a
    /// fresh one.
    async fn claim(
        &self,
        req: &ActionRequest,
        held_by_user: bool,
        arrived: i64,
        now: i64,
        ttl: i64,
    ) -> Result<Result<Claim, Reason>, StoreError>;

    /// Records the end of a claimed execution: `computer.action_executed` when `executed`,
    /// otherwise `computer.action_refused` with reason `execution_failed`. Only a `started` row
    /// ends; on any other row (a retry after a lost reply) nothing changes or is appended.
    async fn finish(&self, req: &ActionRequest, executed: bool, now: i64)
        -> Result<(), StoreError>;

    /// Gives back the claim of an execution that failed temporarily before anything ran. Only a
    /// `started` row is released, appending `computer.action_refused` with reason
    /// `execution_retryable` in the same transaction; any other row is left as it is and nothing
    /// is appended. A released decision can be claimed again by the same request (with the
    /// usual [`check`]).
    async fn release(&self, req: &ActionRequest, now: i64) -> Result<(), StoreError>;
}

/// Records the end of a claimed execution, retrying `finish` at once up to `FINISH_ATTEMPTS`
/// times. When none lands, the failure is logged and the call answers `INTERNAL`
/// (`audit_not_recorded`): an execution whose audit is missing never reports success.
#[allow(clippy::result_large_err)]
pub async fn finish_durably(
    store: &dyn ActionStore,
    req: &ActionRequest,
    executed: bool,
    now: i64,
) -> Result<(), Status> {
    let mut last = None;
    for _ in 0..FINISH_ATTEMPTS {
        match store.finish(req, executed, now).await {
            Ok(()) => return Ok(()),
            Err(e) => last = Some(e),
        }
    }
    if let Some(e) = last {
        tracing::error!(
            error = %e,
            decision_id = %req.decision_id,
            attempts = FINISH_ATTEMPTS,
            "action execution end not recorded"
        );
    }
    Err(Status::internal("audit_not_recorded"))
}

/// Releases the claim of `req` after a temporary failure, retrying `release` at once up to
/// `FINISH_ATTEMPTS` times. When none lands, the failure is logged only: the caller still
/// answers the original failure, and the decision stays claimed.
pub async fn release_claim(store: &dyn ActionStore, req: &ActionRequest, now: i64) {
    let mut last = None;
    for _ in 0..FINISH_ATTEMPTS {
        match store.release(req, now).await {
            Ok(()) => return,
            Err(e) => last = Some(e),
        }
    }
    if let Some(e) = last {
        tracing::error!(
            error = %e,
            decision_id = %req.decision_id,
            attempts = FINISH_ATTEMPTS,
            "action claim not released"
        );
    }
}

/// The audit payload of `req`: identifiers only, never the arguments.
#[must_use]
pub fn event_payload(req: &ActionRequest, reason: Option<&str>) -> Value {
    let mut p = json!({
        "decision_id": req.decision_id,
        "request_id": req.request_id,
        "task_id": req.task_id,
        "agent_id": req.agent_id,
        "tool_ref": req.tool_ref,
        "action_hash": hex::encode(req.action_hash),
    });
    if let Some(r) = reason {
        p["reason"] = json!(r);
    }
    p
}

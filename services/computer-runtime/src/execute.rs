//! `ExecuteComputerAction`: the Computer Runtime carries out a computer action only under an
//! action token the Policy Guard signed for exactly that request, and only while the decision it
//! names is neither superseded nor used. This module holds the pure parts of that check (the
//! claim verdict, tool-to-input mapping), the store seam that records each executed decision, and
//! the in-memory store used by tests.

mod mem;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};

use action_hash::{action_hash_value, HashInput, KIND_TOOL_CALL};
use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::{watch, Mutex as AsyncMutex};
use tonic::Status;

use crate::desktop::AgentOutput;
use crate::store::StoreError;

pub use mem::{MemActions, MemEvent};
pub use token_verify::input::{input_of, Input};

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
/// Largest daemon output (bytes) a fresh execution passes on to the caller. A bigger output is
/// refused (`RESOURCE_EXHAUSTED` `result_too_large`), never truncated: a cut JSON document or
/// PNG would read as a whole one. The action has already run by then, so the audit event still
/// records `executed` and the real size, and a retry replays the summary.
pub const MAX_RESULT_BYTES: usize = 4 * 1024 * 1024;
/// Event appended with [`EVENT_EXECUTED`], in the same transaction, for the task's outcome log.
pub const EVENT_TOOL_OUTCOME: &str = "tool.outcome";
/// Longest `errorClass` a `tool.outcome` payload carries (characters).
const MAX_ERROR_CLASS_CHARS: usize = 64;
/// How many times [`finish_durably`] tries to record the end of an execution.
const FINISH_ATTEMPTS: usize = 3;

/// Why a decision does not authorize an execution.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    /// No such decision is visible to the user.
    DecisionNotFound,
    /// The decision was superseded, or its token had expired when the call arrived.
    DecisionExpired,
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
            Self::DecisionExpired => "decision_expired",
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

/// A validated execute request whose action token was verified on arrival, with the Action Hash
/// recomputed from it. The token is a bearer credential: it is never logged (`Debug` redacts
/// it), and neither [`event_payload`] nor [`result_summary`] carries it or the arguments.
#[derive(Clone, PartialEq, Eq)]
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
    /// The verified token's `exp` (plus the clock-skew leeway) had passed when the call arrived:
    /// only a replay of an executed decision may still be answered.
    pub token_expired: bool,
    /// The Policy Guard's action token, as received. Never logged or stored.
    pub execution_token: String,
    /// The request's argument bytes, which are canonical: the execute RPCs refuse any other form
    /// (`arguments_not_canonical_json`). Never logged or stored.
    pub arguments: Vec<u8>,
    /// Destination the action was proposed with.
    pub destination: String,
    /// Credential handle the action was proposed with.
    pub credential_handle: String,
}

impl fmt::Debug for ActionRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ActionRequest")
            .field("decision_id", &self.decision_id)
            .field("request_id", &self.request_id)
            .field("task_id", &self.task_id)
            .field("user_id", &self.user_id)
            .field("agent_id", &self.agent_id)
            .field("tool_ref", &self.tool_ref)
            .field("action_hash", &hex::encode(self.action_hash))
            .field("token_expired", &self.token_expired)
            .finish_non_exhaustive()
    }
}

/// What the runtime reads of a stored Policy Guard decision: the action token already binds the
/// request to it, so only whether it was superseded is left to judge.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    /// Whether a fresh decision under the same request id replaced this one.
    pub superseded: bool,
    /// The reason the Policy Guard wrote on the decision, when it wrote one. It comes from the
    /// stored row, never from the request.
    pub reason: Option<String>,
}

/// What a successful claim of a decision means for the caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Claim {
    /// The decision is now claimed under this claim id: carry the action out, then end or
    /// release the claim with the same id.
    Run(String),
    /// The decision was executed before: do nothing, answer with the recorded redacted summary.
    Executed(String),
}

/// How `execute_action` ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// The action was carried out by this call, with the daemon's output (empty for the kinds
    /// that return none). The output is neither stored nor audited beyond its size.
    Executed(AgentOutput),
    /// An earlier call carried it out; this one only replays the recorded summary.
    Replayed(String),
    /// Another call of this runtime was carrying the same decision out when this one claimed it:
    /// this one ran nothing and answers that call's output. The caller sees no difference from
    /// [`Outcome::Executed`]; only the one call that ran answers `Executed`.
    Joined(AgentOutput),
}

/// The decisions this runtime is carrying out right now, keyed by `(user_id, decision_id)`, so
/// that a retried execute of a decision still in flight joins it instead of being refused as
/// `decision_used`. Per [`crate::lifecycle::Lifecycle`] instance; an entry lives exactly while
/// a call of its decision is inside [`execute_once`].
#[derive(Default)]
pub struct InFlight(Mutex<HashMap<(String, String), Held>>);

/// The slot of a decision in flight and how many calls hold it.
type Held = (Arc<Slot>, usize);

/// One decision in flight: the lock that serializes its claims in this runtime, and how its
/// latest run stands.
struct Slot {
    claim: AsyncMutex<()>,
    run: watch::Sender<Run>,
}

/// How the latest run of a decision in this runtime stands.
#[derive(Clone)]
enum Run {
    /// No call has run it here.
    Idle,
    /// A call claimed it and is carrying it out.
    Running,
    /// The run ended: with its output, or `None` when it failed, panicked or was cancelled.
    Done(Option<Arc<AgentOutput>>),
}

/// A counted reference to the slot of one decision; the last one dropped removes the entry.
struct Entry<'a> {
    map: &'a InFlight,
    key: (String, String),
    slot: Arc<Slot>,
}

impl InFlight {
    fn enter(&self, req: &ActionRequest) -> Entry<'_> {
        let key = (req.user_id.clone(), req.decision_id.clone());
        let mut map = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let (slot, refs) = map.entry(key.clone()).or_insert_with(|| {
            let slot = Slot {
                claim: AsyncMutex::new(()),
                run: watch::Sender::new(Run::Idle),
            };
            (Arc::new(slot), 0)
        });
        *refs += 1;
        Entry {
            map: self,
            key,
            slot: Arc::clone(slot),
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).len()
    }
}

impl Drop for Entry<'_> {
    fn drop(&mut self) {
        let mut map = self.map.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, refs)) = map.get_mut(&self.key) {
            *refs -= 1;
            if *refs == 0 {
                map.remove(&self.key);
            }
        }
    }
}

/// Ends the run of the winning call: unless it published an output, the run is `Done(None)` on
/// every exit (error, panic, cancel), so a joiner never waits on a run that is gone.
struct Publish<'a>(&'a Slot);

impl Drop for Publish<'_> {
    fn drop(&mut self) {
        self.0.run.send_if_modified(|run| {
            let running = matches!(run, Run::Running);
            if running {
                *run = Run::Done(None);
            }
            running
        });
    }
}

/// Claims the decision of `req` through `store` and, when this call wins, runs `perform` with
/// the claim id: `perform` carries the action out and records its end, and its output answers
/// [`Outcome::Executed`]. A call that arrives while another call of this runtime is running the
/// same decision (same user and decision id) claims nothing and appends nothing: it waits for
/// that run and answers [`Outcome::Joined`] with its output, or `decision_used` when it failed,
/// panicked or was cancelled. Claims of one decision are serialized here, so a call never
/// misses a winner whose claim committed. Without a run here (another process, or one before a
/// restart, holds the claim) the store's verdict stands: `decision_used`.
pub async fn execute_once<F, Fut>(
    in_flight: &InFlight,
    store: &dyn ActionStore,
    req: &ActionRequest,
    held: bool,
    now: i64,
    perform: F,
) -> Result<Outcome, Status>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<AgentOutput, Status>>,
{
    let entry = in_flight.enter(req);
    let slot = &*entry.slot;
    let claimed = slot.claim.lock().await;
    if matches!(*slot.run.borrow(), Run::Running | Run::Done(Some(_))) {
        drop(claimed);
        return join(slot, req).await;
    }
    let claim_id = match store.claim(req, held, now).await? {
        Ok(Claim::Run(claim_id)) => claim_id,
        Ok(Claim::Executed(summary)) => return Ok(Outcome::Replayed(summary)),
        Err(reason) => return Err(reason.status()),
    };
    slot.run.send_replace(Run::Running);
    let publish = Publish(slot);
    drop(claimed);
    let output = perform(claim_id).await?;
    slot.run
        .send_replace(Run::Done(Some(Arc::new(output.clone()))));
    drop(publish);
    Ok(Outcome::Executed(output))
}

/// Waits for the run in `slot` to end and answers its output.
async fn join(slot: &Slot, req: &ActionRequest) -> Result<Outcome, Status> {
    tracing::debug!(decision_id = %req.decision_id, "joining an action in flight");
    let mut rx = slot.run.subscribe();
    let ended = rx
        .wait_for(|run| !matches!(run, Run::Running))
        .await
        .map(|run| run.clone());
    match ended {
        Ok(Run::Done(Some(output))) => Ok(Outcome::Joined((*output).clone())),
        _ => Err(Reason::DecisionUsed.status()),
    }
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

/// Whether `decision` (read by id, as visible to `req.user_id`) still authorizes `req`, whose
/// action token was verified on arrival: it must exist and not be superseded, and the token must
/// not have expired when the call arrived. Whether it was already used is the store's call: only
/// the insert can decide that atomically.
pub fn check(decision: Option<&Decision>, req: &ActionRequest) -> Result<(), Reason> {
    let d = decision.ok_or(Reason::DecisionNotFound)?;
    if d.superseded || req.token_expired {
        return Err(Reason::DecisionExpired);
    }
    Ok(())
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

/// Records which decisions were executed. Every call appends its own audit event in the same
/// transaction; events never carry the arguments.
#[async_trait]
pub trait ActionStore: Send + Sync {
    /// The recorded summary when the decision of `req` was already executed to completion, else
    /// `None`: the verified token binds `req` to that decision, whatever its expiry. Reads only
    /// (scoped to `req.user_id`) and appends nothing.
    async fn executed(&self, req: &ActionRequest) -> Result<Option<String>, StoreError>;

    /// The reason the Policy Guard wrote on the decision of `req`, read from the stored row
    /// (scoped to `req.user_id`), never from the request. `None` when the decision is missing or
    /// has no reason. Reads only and appends nothing.
    async fn decision_reason(&self, req: &ActionRequest) -> Result<Option<String>, StoreError>;

    /// Atomically re-checks the decision and claims it for execution: reads it (scoped to
    /// `req.user_id`), applies [`check`], refuses with `ControlHeldByUser` when `held_by_user`,
    /// and records the decision as used. `Ok(Err(reason))` appends `computer.action_refused`
    /// dated `now`; of any number of concurrent claims of one decision exactly one returns
    /// `Ok(Ok(Claim::Run(id)))`, with a fresh claim id that every later `finish` or `release` of
    /// this claim names. A decision that was already executed to completion returns
    /// `Claim::Executed` with the recorded summary whatever the token's expiry or the input
    /// lock, and appends nothing. Any other execution row of the decision refuses it as
    /// `DecisionUsed` whatever the token's expiry, except a `released` one: that decision is
    /// judged like a fresh one.
    async fn claim(
        &self,
        req: &ActionRequest,
        held_by_user: bool,
        now: i64,
    ) -> Result<Result<Claim, Reason>, StoreError>;

    /// Records the end of a claimed execution: `computer.action_executed` when `executed`,
    /// otherwise `computer.action_refused` with reason `execution_failed`. The event carries the
    /// byte size and content type of `output`, never its contents; `output` is never stored.
    /// When `executed`, a `tool.outcome` event (see [`tool_outcome_payload`]) built from
    /// `summary` and carrying the request's task id is appended in the same transaction. A call
    /// only ends its own claim: only a `started` row held by `claim_id` ends; on any other row (a retry after
    /// a lost reply, or a later claim of the same decision) nothing changes or is appended.
    async fn finish(
        &self,
        req: &ActionRequest,
        claim_id: &str,
        executed: bool,
        output: Option<&AgentOutput>,
        summary: &Value,
        now: i64,
    ) -> Result<(), StoreError>;

    /// Gives back the claim of an execution that failed temporarily before anything ran. A call
    /// only releases its own claim: only a `started` row held by `claim_id` is released,
    /// appending `computer.action_refused` with reason `execution_retryable` in the same
    /// transaction; any other row (a retry after a lost reply, or a later claim of the same
    /// decision) is left as it is and nothing is appended. A released decision can be claimed
    /// again by the same request (with the usual [`check`]), under a new claim id.
    async fn release(
        &self,
        req: &ActionRequest,
        claim_id: &str,
        now: i64,
    ) -> Result<(), StoreError>;
}

/// Records the end of the claim `claim_id`, retrying `finish` at once up to `FINISH_ATTEMPTS`
/// times; a retry never ends a later claim. When none lands, the failure is logged and the call answers `INTERNAL`
/// (`audit_not_recorded`): an execution whose audit is missing never reports success.
#[allow(clippy::result_large_err)]
pub async fn finish_durably(
    store: &dyn ActionStore,
    req: &ActionRequest,
    claim_id: &str,
    executed: bool,
    output: Option<&AgentOutput>,
    summary: &Value,
    now: i64,
) -> Result<(), Status> {
    let mut last = None;
    for _ in 0..FINISH_ATTEMPTS {
        match store
            .finish(req, claim_id, executed, output, summary, now)
            .await
        {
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

/// Releases the claim `claim_id` of `req` after a temporary failure, retrying `release` at once
/// up to `FINISH_ATTEMPTS` times; a retry never releases a later claim. When none lands, the failure is logged only: the caller still
/// answers the original failure, and the decision stays claimed.
pub async fn release_claim(store: &dyn ActionStore, req: &ActionRequest, claim_id: &str, now: i64) {
    let mut last = None;
    for _ in 0..FINISH_ATTEMPTS {
        match store.release(req, claim_id, now).await {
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

/// `payload` with the size and content type of `output`, never its contents.
#[must_use]
pub fn with_output(mut payload: Value, output: Option<&AgentOutput>) -> Value {
    if let Some(o) = output {
        payload["result_bytes"] = json!(o.result.len());
        payload["content_type"] = json!(o.content_type);
    }
    payload
}

/// The `tool.outcome` payload of an executed `req`, from its value-free outcome `summary`
/// (`OutcomeSummary::to_json`): identifiers, the call's shape (names only), the status and a
/// coarse error class, never a command, argument or reply value. Infallible: a field missing
/// from `summary` degrades to an empty shape or the `ok` class instead of failing.
#[must_use]
pub fn tool_outcome_payload(
    req: &ActionRequest,
    summary: &Value,
    output: Option<&AgentOutput>,
) -> Value {
    let action = req
        .tool_ref
        .rsplit_once(':')
        .map(|(_, a)| a)
        .filter(|a| !a.is_empty())
        .unwrap_or(&req.tool_ref);
    let shape = &summary["call_shape"];
    let mut call = json!({
        "tool": req.tool_ref,
        "program": shape["program"].as_str().unwrap_or(&req.tool_ref),
        "names": shape["names"].as_array().cloned().unwrap_or_default(),
    });
    if let Some(sub) = shape["subcommand"].as_str() {
        call["subcommand"] = json!(sub);
    }
    let status = if summary["status"].as_str() == Some("error") {
        "error"
    } else {
        "ok"
    };
    let error_class: String = summary["error_class"]
        .as_str()
        .filter(|c| !c.is_empty())
        .unwrap_or("ok")
        .chars()
        .take(MAX_ERROR_CLASS_CHARS)
        .collect();
    let mut p = json!({
        "taskId": req.task_id,
        "agentId": req.agent_id,
        "toolRef": req.tool_ref,
        "action": action,
        "requestId": req.request_id,
        "decisionId": req.decision_id,
        "callShape": call,
        "status": status,
        "errorClass": error_class,
        "taint": [],
    });
    if let Some(ms) = summary["duration_ms"].as_u64() {
        p["durationMs"] = json!(ms);
    }
    if let Some(o) = output {
        p["resultBytes"] = json!(o.result.len());
    }
    p
}

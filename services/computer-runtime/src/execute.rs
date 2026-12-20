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

pub const EVENT_EXECUTED: &str = "computer.action_executed";
pub const EVENT_REFUSED: &str = "computer.action_refused";
pub const STATUS_STARTED: &str = "started";
pub const STATUS_EXECUTED: &str = "executed";
pub const STATUS_FAILED: &str = "failed";
pub const STATUS_RELEASED: &str = "released";
pub const REASON_EXECUTION_FAILED: &str = "execution_failed";
pub const REASON_EXECUTION_RETRYABLE: &str = "execution_retryable";
pub const MAX_RESULT_BYTES: usize = 4 * 1024 * 1024;
pub const EVENT_TOOL_OUTCOME: &str = "tool.outcome";
const MAX_ERROR_CLASS_CHARS: usize = 64;
const FINISH_ATTEMPTS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    DecisionNotFound,
    DecisionExpired,
    DecisionUsed,
    ControlHeldByUser,
}

impl Reason {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DecisionNotFound => "decision_not_found",
            Self::DecisionExpired => "decision_expired",
            Self::DecisionUsed => "decision_used",
            Self::ControlHeldByUser => "control_held_by_user",
        }
    }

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

#[derive(Clone, PartialEq, Eq)]
pub struct ActionRequest {
    pub decision_id: String,
    pub request_id: String,
    pub task_id: String,
    pub user_id: String,
    pub agent_id: String,
    pub tool_ref: String,
    pub action_hash: [u8; 32],
    pub token_expired: bool,
    pub execution_token: String,
    pub arguments: Vec<u8>,
    pub destination: String,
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub superseded: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Claim {
    Run(String),
    Executed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Executed(AgentOutput),
    Replayed(String),
    Joined(AgentOutput),
}

#[derive(Default)]
pub struct InFlight(Mutex<HashMap<(String, String), Held>>);

type Held = (Arc<Slot>, usize);

struct Slot {
    claim: AsyncMutex<()>,
    run: watch::Sender<Run>,
}

#[derive(Clone)]
enum Run {
    Idle,
    Running,
    Done(Option<Arc<AgentOutput>>),
}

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

#[must_use]
pub fn result_summary(req: &ActionRequest) -> String {
    json!({
        "status": STATUS_EXECUTED,
        "decision_id": req.decision_id,
        "tool_ref": req.tool_ref,
    })
    .to_string()
}

pub fn check(decision: Option<&Decision>, req: &ActionRequest) -> Result<(), Reason> {
    let d = decision.ok_or(Reason::DecisionNotFound)?;
    if d.superseded || req.token_expired {
        return Err(Reason::DecisionExpired);
    }
    Ok(())
}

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

#[async_trait]
pub trait ActionStore: Send + Sync {
    async fn executed(&self, req: &ActionRequest) -> Result<Option<String>, StoreError>;

    async fn decision_reason(&self, req: &ActionRequest) -> Result<Option<String>, StoreError>;

    async fn claim(
        &self,
        req: &ActionRequest,
        held_by_user: bool,
        now: i64,
    ) -> Result<Result<Claim, Reason>, StoreError>;

    async fn finish(
        &self,
        req: &ActionRequest,
        claim_id: &str,
        executed: bool,
        output: Option<&AgentOutput>,
        summary: &Value,
        now: i64,
    ) -> Result<(), StoreError>;

    async fn release(
        &self,
        req: &ActionRequest,
        claim_id: &str,
        now: i64,
    ) -> Result<(), StoreError>;
}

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

#[must_use]
pub fn with_output(mut payload: Value, output: Option<&AgentOutput>) -> Value {
    if let Some(o) = output {
        payload["result_bytes"] = json!(o.result.len());
        payload["content_type"] = json!(o.content_type);
    }
    payload
}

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

//! `ExecuteComputerAction`: the Computer Runtime carries out a computer action only after it
//! re-checks the Policy Guard's ALLOW decision itself. This module holds the pure parts of that
//! check (decision validation, tool-to-input mapping), the store seam that records each executed
//! decision, and the in-memory store used by tests.

// Test double: its mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]

use std::collections::HashMap;
use std::fmt;
use std::sync::Mutex;

use action_hash::{action_hash_value, HashInput, KIND_TOOL_CALL};
use async_trait::async_trait;
use serde_json::{json, Value};
use tonic::Status;

use crate::store::StoreError;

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
/// Refusal reason recorded when the decision was valid but the desktop could not carry it out.
pub const REASON_EXECUTION_FAILED: &str = "execution_failed";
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
    /// and appends nothing.
    async fn claim(
        &self,
        req: &ActionRequest,
        held_by_user: bool,
        arrived: i64,
        now: i64,
        ttl: i64,
    ) -> Result<Result<Claim, Reason>, StoreError>;

    /// Records the end of a claimed execution: `computer.action_executed` when `executed`,
    /// otherwise `computer.action_refused` with reason `execution_failed`.
    async fn finish(&self, req: &ActionRequest, executed: bool, now: i64)
        -> Result<(), StoreError>;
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

/// A recorded audit event of the in-memory store.
#[derive(Debug, Clone, PartialEq)]
pub struct MemEvent {
    /// Owning user.
    pub user_id: String,
    /// Event type.
    pub event_type: &'static str,
    /// Event payload.
    pub payload: Value,
    /// Unix seconds the event occurred.
    pub at: i64,
}

#[derive(Default)]
struct Inner {
    decisions: HashMap<(String, String), Decision>,
    /// decision id -> (status, summary of an executed action)
    executions: HashMap<String, (String, Option<String>)>,
    events: Vec<MemEvent>,
}

impl Inner {
    fn decision(&self, req: &ActionRequest) -> Option<Decision> {
        self.decisions
            .get(&(req.user_id.clone(), req.decision_id.clone()))
            .cloned()
    }

    fn replay(&self, req: &ActionRequest) -> Option<String> {
        match self.executions.get(&req.decision_id) {
            Some((status, Some(summary)))
                if status == STATUS_EXECUTED && replayable(self.decision(req).as_ref(), req) =>
            {
                Some(summary.clone())
            }
            _ => None,
        }
    }
}

/// A process-local [`ActionStore`] with the same rules as the Postgres one.
#[derive(Default)]
pub struct MemActions(Mutex<Inner>);

impl MemActions {
    /// An empty store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds the decision `id` of `decision.user_id`.
    pub fn add_decision(&self, id: &str, decision: Decision) {
        self.0
            .lock()
            .unwrap()
            .decisions
            .insert((decision.user_id.clone(), id.to_string()), decision);
    }

    /// Every audit event so far, in order.
    #[must_use]
    pub fn events(&self) -> Vec<MemEvent> {
        self.0.lock().unwrap().events.clone()
    }

    /// The recorded status of an executed decision.
    #[must_use]
    pub fn status_of(&self, decision_id: &str) -> Option<String> {
        self.0
            .lock()
            .unwrap()
            .executions
            .get(decision_id)
            .map(|(s, _)| s.clone())
    }

    /// The summary recorded for an executed decision.
    #[must_use]
    pub fn summary_of(&self, decision_id: &str) -> Option<String> {
        self.0
            .lock()
            .unwrap()
            .executions
            .get(decision_id)
            .and_then(|(_, s)| s.clone())
    }
}

#[async_trait]
impl ActionStore for MemActions {
    async fn executed(&self, req: &ActionRequest) -> Result<Option<String>, StoreError> {
        Ok(self.0.lock().unwrap().replay(req))
    }

    async fn claim(
        &self,
        req: &ActionRequest,
        held_by_user: bool,
        arrived: i64,
        now: i64,
        ttl: i64,
    ) -> Result<Result<Claim, Reason>, StoreError> {
        let mut g = self.0.lock().unwrap();
        if let Some(summary) = g.replay(req) {
            return Ok(Ok(Claim::Executed(summary)));
        }
        let found = g.decision(req);
        // A decision that already has an execution row is used, whatever its age.
        let used = replayable(found.as_ref(), req) && g.executions.contains_key(&req.decision_id);
        let verdict = if used {
            Err(Reason::DecisionUsed)
        } else {
            check(found.as_ref(), req, arrived, ttl).and(if held_by_user {
                Err(Reason::ControlHeldByUser)
            } else {
                Ok(Claim::Run)
            })
        };
        match verdict {
            Ok(_) => {
                g.executions
                    .insert(req.decision_id.clone(), (STATUS_STARTED.to_string(), None));
            }
            Err(r) => g.events.push(MemEvent {
                user_id: req.user_id.clone(),
                event_type: EVENT_REFUSED,
                payload: event_payload(req, Some(r.as_str())),
                at: now,
            }),
        }
        Ok(verdict)
    }

    async fn finish(
        &self,
        req: &ActionRequest,
        executed: bool,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut g = self.0.lock().unwrap();
        let (status, event_type, reason) = if executed {
            (STATUS_EXECUTED, EVENT_EXECUTED, None)
        } else {
            (STATUS_FAILED, EVENT_REFUSED, Some(REASON_EXECUTION_FAILED))
        };
        let summary = executed.then(|| result_summary(req));
        g.executions
            .insert(req.decision_id.clone(), (status.to_string(), summary));
        g.events.push(MemEvent {
            user_id: req.user_id.clone(),
            event_type,
            payload: event_payload(req, reason),
            at: now,
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req() -> ActionRequest {
        ActionRequest {
            decision_id: "D".into(),
            request_id: "R".into(),
            task_id: "T".into(),
            user_id: "U".into(),
            agent_id: "A".into(),
            tool_ref: "computer@1:click".into(),
            action_hash: [7; 32],
        }
    }

    fn decision() -> Decision {
        Decision {
            user_id: "U".into(),
            agent_id: "A".into(),
            task_id: "T".into(),
            request_id: Some("R".into()),
            tool_ref: Some("computer@1:click".into()),
            action_hash: vec![7; 32],
            allowed: true,
            superseded: false,
            decided_at: 100,
        }
    }

    #[test]
    fn a_matching_fresh_allow_decision_is_accepted() {
        assert_eq!(check(Some(&decision()), &req(), 110, 60), Ok(()));
        assert_eq!(check(Some(&decision()), &req(), 160, 60), Ok(()));
    }

    #[test]
    fn every_defect_has_its_own_reason() {
        let r = req();
        assert_eq!(check(None, &r, 110, 60), Err(Reason::DecisionNotFound));
        let mut d = decision();
        d.allowed = false;
        assert_eq!(
            check(Some(&d), &r, 110, 60),
            Err(Reason::DecisionNotAllowed)
        );
        assert_eq!(
            check(Some(&decision()), &r, 161, 60),
            Err(Reason::DecisionExpired)
        );
        let mut d = decision();
        d.superseded = true;
        assert_eq!(check(Some(&d), &r, 110, 60), Err(Reason::DecisionExpired));
        let mutations: [fn(&mut Decision); 6] = [
            |d| d.agent_id = "X".into(),
            |d| d.task_id = "X".into(),
            |d| d.request_id = Some("X".into()),
            |d| d.request_id = None,
            |d| d.tool_ref = Some("computer@1:type".into()),
            |d| d.action_hash = vec![8; 32],
        ];
        for m in mutations {
            let mut d = decision();
            m(&mut d);
            assert_eq!(check(Some(&d), &r, 110, 60), Err(Reason::DecisionMismatch));
        }
        let mut d = decision();
        d.user_id = "V".into();
        assert_eq!(check(Some(&d), &r, 110, 60), Err(Reason::DecisionNotFound));
    }

    #[test]
    fn tools_map_to_desktop_inputs() {
        let v = |s: &str| serde_json::from_str::<Value>(s).unwrap();
        assert_eq!(
            input_of("computer@1:move", &v(r#"{"x":10,"y":20}"#)),
            Some(Input {
                kind: "move",
                args: vec!["10".into(), "20".into()]
            })
        );
        assert_eq!(
            input_of("computer@1:click", &v(r#"{"button":"1"}"#)).map(|i| i.kind),
            Some("click")
        );
        assert_eq!(
            input_of("computer@1:type", &v(r#"{"text":"hi"}"#)).map(|i| i.args),
            Some(vec!["hi".to_string()])
        );
        assert_eq!(
            input_of("computer@1:key", &v(r#"{"combo":"ctrl+l"}"#))
                .unwrap()
                .kind,
            "key"
        );
        assert_eq!(
            input_of("computer@1:scroll", &v(r#"{"direction":"up"}"#))
                .unwrap()
                .kind,
            "scroll"
        );
    }

    #[test]
    fn unsupported_or_malformed_inputs_map_to_nothing() {
        let v = |s: &str| serde_json::from_str::<Value>(s).unwrap();
        assert_eq!(input_of("computer@1:format", &v("{}")), None);
        assert_eq!(input_of("computer@2:click", &v(r#"{"button":"1"}"#)), None);
        assert_eq!(input_of("shell@1:click", &v(r#"{"button":"1"}"#)), None);
        assert_eq!(input_of("computer@1:click", &v("{}")), None);
        assert_eq!(
            input_of("computer@1:click", &v(r#"{"button":"1","extra":1}"#)),
            None
        );
        assert_eq!(input_of("computer@1:click", &v(r#"{"button":1.5}"#)), None);
        assert_eq!(input_of("computer@1:click", &v("[1]")), None);
    }

    #[test]
    fn audit_payloads_never_carry_arguments() {
        let p = event_payload(&req(), Some("decision_used"));
        assert!(p.get("arguments").is_none());
        assert_eq!(p["reason"], "decision_used");
    }
}

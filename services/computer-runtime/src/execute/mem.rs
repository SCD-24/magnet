#![allow(clippy::missing_panics_doc)]

use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::Value;

use super::{
    check, event_payload, result_summary, tool_outcome_payload, with_output, ActionRequest,
    ActionStore, Claim, Decision, Reason, EVENT_EXECUTED, EVENT_REFUSED, EVENT_TOOL_OUTCOME,
    REASON_EXECUTION_FAILED, REASON_EXECUTION_RETRYABLE, STATUS_EXECUTED, STATUS_FAILED,
    STATUS_RELEASED, STATUS_STARTED,
};
use crate::desktop::AgentOutput;
use crate::store::StoreError;

#[derive(Debug, Clone, PartialEq)]
pub struct MemEvent {
    pub user_id: String,
    pub event_type: &'static str,
    pub payload: Value,
    pub at: i64,
}

struct Execution {
    user_id: String,
    status: String,
    claim_id: String,
    summary: Option<String>,
}

#[derive(Default)]
struct Inner {
    decisions: HashMap<(String, String), Decision>,
    executions: HashMap<String, Execution>,
    events: Vec<MemEvent>,
    fail_finish: usize,
    fail_release: usize,
}

impl Inner {
    fn decision(&self, req: &ActionRequest) -> Option<Decision> {
        self.decisions
            .get(&(req.user_id.clone(), req.decision_id.clone()))
            .cloned()
    }

    fn execution(&self, req: &ActionRequest) -> Option<&Execution> {
        self.executions
            .get(&req.decision_id)
            .filter(|e| e.user_id == req.user_id)
    }

    fn replay(&self, req: &ActionRequest) -> Option<String> {
        self.execution(req)
            .filter(|e| e.status == STATUS_EXECUTED)
            .and_then(|e| e.summary.clone())
    }

    fn held(&self, req: &ActionRequest) -> bool {
        self.execution(req)
            .is_some_and(|e| e.status != STATUS_RELEASED)
    }

    fn started_by(&mut self, req: &ActionRequest, claim_id: &str) -> Option<&mut Execution> {
        self.executions.get_mut(&req.decision_id).filter(|e| {
            e.user_id == req.user_id && e.status == STATUS_STARTED && e.claim_id == claim_id
        })
    }
}

#[derive(Default)]
pub struct MemActions(Mutex<Inner>);

impl MemActions {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add_decision(&self, user_id: &str, id: &str, decision: Decision) {
        self.0
            .lock()
            .unwrap()
            .decisions
            .insert((user_id.to_string(), id.to_string()), decision);
    }

    #[must_use]
    pub fn events(&self) -> Vec<MemEvent> {
        self.0.lock().unwrap().events.clone()
    }

    #[must_use]
    pub fn status_of(&self, decision_id: &str) -> Option<String> {
        self.0
            .lock()
            .unwrap()
            .executions
            .get(decision_id)
            .map(|e| e.status.clone())
    }

    #[must_use]
    pub fn summary_of(&self, decision_id: &str) -> Option<String> {
        self.0
            .lock()
            .unwrap()
            .executions
            .get(decision_id)
            .and_then(|e| e.summary.clone())
    }

    pub fn fail_finish(&self, times: usize) {
        self.0.lock().unwrap().fail_finish = times;
    }

    pub fn fail_release(&self, times: usize) {
        self.0.lock().unwrap().fail_release = times;
    }
}

#[async_trait]
impl ActionStore for MemActions {
    async fn decision_reason(&self, req: &ActionRequest) -> Result<Option<String>, StoreError> {
        Ok(self.0.lock().unwrap().decision(req).and_then(|d| d.reason))
    }

    async fn executed(&self, req: &ActionRequest) -> Result<Option<String>, StoreError> {
        Ok(self.0.lock().unwrap().replay(req))
    }

    async fn claim(
        &self,
        req: &ActionRequest,
        held_by_user: bool,
        now: i64,
    ) -> Result<Result<Claim, Reason>, StoreError> {
        let mut g = self.0.lock().unwrap();
        if let Some(summary) = g.replay(req) {
            return Ok(Ok(Claim::Executed(summary)));
        }
        let found = g.decision(req);
        let used = found.is_some() && g.held(req);
        let verdict = if used {
            Err(Reason::DecisionUsed)
        } else {
            check(found.as_ref(), req).and(if held_by_user {
                Err(Reason::ControlHeldByUser)
            } else {
                Ok(Claim::Run(ulid::Ulid::generate().to_string()))
            })
        };
        match &verdict {
            Ok(Claim::Run(claim_id)) => {
                g.executions.insert(
                    req.decision_id.clone(),
                    Execution {
                        user_id: req.user_id.clone(),
                        status: STATUS_STARTED.to_string(),
                        claim_id: claim_id.clone(),
                        summary: None,
                    },
                );
            }
            Ok(Claim::Executed(_)) => {}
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
        claim_id: &str,
        executed: bool,
        output: Option<&AgentOutput>,
        summary: &Value,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut g = self.0.lock().unwrap();
        if g.fail_finish > 0 {
            g.fail_finish -= 1;
            return Err(StoreError::Backend("finish failed".into()));
        }
        let (status, event_type, reason) = if executed {
            (STATUS_EXECUTED, EVENT_EXECUTED, None)
        } else {
            (STATUS_FAILED, EVENT_REFUSED, Some(REASON_EXECUTION_FAILED))
        };
        let Some(row) = g.started_by(req, claim_id) else {
            return Ok(());
        };
        row.status = status.to_string();
        row.summary = executed.then(|| result_summary(req));
        g.events.push(MemEvent {
            user_id: req.user_id.clone(),
            event_type,
            payload: with_output(event_payload(req, reason), output.filter(|_| executed)),
            at: now,
        });
        if executed {
            g.events.push(MemEvent {
                user_id: req.user_id.clone(),
                event_type: EVENT_TOOL_OUTCOME,
                payload: tool_outcome_payload(req, summary, output),
                at: now,
            });
        }
        Ok(())
    }

    async fn release(
        &self,
        req: &ActionRequest,
        claim_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut g = self.0.lock().unwrap();
        if g.fail_release > 0 {
            g.fail_release -= 1;
            return Err(StoreError::Backend("release failed".into()));
        }
        let Some(row) = g.started_by(req, claim_id) else {
            return Ok(());
        };
        row.status = STATUS_RELEASED.to_string();
        g.events.push(MemEvent {
            user_id: req.user_id.clone(),
            event_type: EVENT_REFUSED,
            payload: event_payload(req, Some(REASON_EXECUTION_RETRYABLE)),
            at: now,
        });
        Ok(())
    }
}

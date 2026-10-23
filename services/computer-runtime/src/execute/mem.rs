//! The in-memory [`ActionStore`] used by tests.

// Test double: its mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]

use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::Value;

use super::{
    check, event_payload, replayable, result_summary, ActionRequest, ActionStore, Claim, Decision,
    Reason, EVENT_EXECUTED, EVENT_REFUSED, REASON_EXECUTION_FAILED, REASON_EXECUTION_RETRYABLE,
    STATUS_EXECUTED, STATUS_FAILED, STATUS_RELEASED, STATUS_STARTED,
};
use crate::store::StoreError;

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
    /// How many of the next `finish` calls fail.
    fail_finish: usize,
    /// How many of the next `release` calls fail.
    fail_release: usize,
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

    /// Whether the decision of `req` has an execution row that holds it: any but `released`.
    fn held(&self, req: &ActionRequest) -> bool {
        self.executions
            .get(&req.decision_id)
            .is_some_and(|(s, _)| s != STATUS_RELEASED)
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

    /// Makes the next `times` `finish` calls fail without recording anything.
    pub fn fail_finish(&self, times: usize) {
        self.0.lock().unwrap().fail_finish = times;
    }

    /// Makes the next `times` `release` calls fail without recording anything.
    pub fn fail_release(&self, times: usize) {
        self.0.lock().unwrap().fail_release = times;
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
        // A decision that already has an execution row is used, whatever its age; a released
        // row holds nothing, so that decision is judged like a fresh one.
        let used = replayable(found.as_ref(), req) && g.held(req);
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
        if g.fail_finish > 0 {
            g.fail_finish -= 1;
            return Err(StoreError::Backend("finish failed".into()));
        }
        let (status, event_type, reason) = if executed {
            (STATUS_EXECUTED, EVENT_EXECUTED, None)
        } else {
            (STATUS_FAILED, EVENT_REFUSED, Some(REASON_EXECUTION_FAILED))
        };
        let Some(row) = g.executions.get_mut(&req.decision_id) else {
            return Ok(());
        };
        if row.0 != STATUS_STARTED {
            return Ok(());
        }
        *row = (status.to_string(), executed.then(|| result_summary(req)));
        g.events.push(MemEvent {
            user_id: req.user_id.clone(),
            event_type,
            payload: event_payload(req, reason),
            at: now,
        });
        Ok(())
    }

    async fn release(&self, req: &ActionRequest, now: i64) -> Result<(), StoreError> {
        let mut g = self.0.lock().unwrap();
        if g.fail_release > 0 {
            g.fail_release -= 1;
            return Err(StoreError::Backend("release failed".into()));
        }
        let Some(row) = g.executions.get_mut(&req.decision_id) else {
            return Ok(());
        };
        if row.0 != STATUS_STARTED {
            return Ok(());
        }
        row.0 = STATUS_RELEASED.to_string();
        g.events.push(MemEvent {
            user_id: req.user_id.clone(),
            event_type: EVENT_REFUSED,
            payload: event_payload(req, Some(REASON_EXECUTION_RETRYABLE)),
            at: now,
        });
        Ok(())
    }
}

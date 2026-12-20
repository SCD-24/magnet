use async_trait::async_trait;
use serde_json::{json, Value};

use crate::config::WakeLimits;
use crate::store::{StoreError, VmRow};

pub const WAKE_FIRED_EVENT: &str = "computer.wake_fired";
pub const CANCELLED_REASON: &str = "cancelled";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeKind {
    Timer,
    Program,
}

impl WakeKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Timer => "timer",
            Self::Program => "program",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "timer" => Some(Self::Timer),
            "program" => Some(Self::Program),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FiredReason {
    Condition,
    Timeout,
    VmRestarted,
}

impl FiredReason {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Condition => "condition",
            Self::Timeout => "timeout",
            Self::VmRestarted => "vm_restarted",
        }
    }

    #[must_use]
    pub fn at_deadline(kind: WakeKind) -> Self {
        match kind {
            WakeKind::Timer => Self::Condition,
            WakeKind::Program => Self::Timeout,
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct WakeRow {
    pub id: String,
    pub vm_id: String,
    pub agent_id: String,
    pub user_id: String,
    pub task_id: String,
    pub kind: WakeKind,
    pub program_name: Option<String>,
    pub note: String,
    pub deadline_at: i64,
    pub created_at: i64,
    pub restarted_at: i64,
}

impl WakeRow {
    #[must_use]
    pub fn restarted(&self) -> bool {
        self.restarted_at > 0
    }

    #[must_use]
    pub fn due_reason(&self, now: i64) -> Option<FiredReason> {
        if self.restarted() {
            Some(FiredReason::VmRestarted)
        } else {
            (self.deadline_at <= now).then(|| FiredReason::at_deadline(self.kind))
        }
    }
}

impl WakeRow {
    #[must_use]
    pub fn due_since(&self) -> i64 {
        if self.restarted() {
            self.restarted_at.min(self.deadline_at)
        } else {
            self.deadline_at
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeHold {
    pub task_id: String,
    pub task_status: String,
    pub task_since: i64,
    pub held_secs: i64,
    pub stale: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeldWake {
    pub wake: WakeRow,
    pub hold: Option<WakeHold>,
}

impl std::fmt::Debug for WakeRow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WakeRow")
            .field("id", &self.id)
            .field("vm_id", &self.vm_id)
            .field("agent_id", &self.agent_id)
            .field("kind", &self.kind)
            .field("deadline_at", &self.deadline_at)
            .field("restarted_at", &self.restarted_at)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FiredWake {
    pub wake: WakeRow,
    pub reason: FiredReason,
    pub fired_at: i64,
}

impl FiredWake {
    #[must_use]
    pub fn payload(&self) -> Value {
        json!({
            "wakeId": self.wake.id,
            "vmId": self.wake.vm_id,
            "agentId": self.wake.agent_id,
            "taskId": self.wake.task_id,
            "kind": self.wake.kind.as_str(),
            "reason": self.reason.as_str(),
            "firedAt": self.fired_at,
            "note": self.wake.note,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingWake {
    pub id: String,
    pub user_id: String,
    pub vm_id: String,
    pub agent_id: String,
    pub kind: WakeKind,
    pub deadline_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Registered {
    Stored,
    AgentPendingFull,
    UserPendingFull,
}

#[async_trait]
pub trait WakeStore: Send + Sync {
    async fn register_wake(
        &self,
        row: &WakeRow,
        limits: &WakeLimits,
    ) -> Result<Registered, StoreError> {
        self.register_wake_releasing(row, limits, &[]).await
    }
    async fn register_wake_releasing(
        &self,
        row: &WakeRow,
        limits: &WakeLimits,
        released: &[String],
    ) -> Result<Registered, StoreError>;
    async fn pending_wakes(
        &self,
        user_id: &str,
        agent_id: Option<&str>,
    ) -> Result<Vec<WakeRow>, StoreError>;
    async fn vm_pending_wakes(&self, vm: &VmRow) -> Result<Vec<WakeRow>, StoreError>;
    async fn cancel_wake(
        &self,
        user_id: &str,
        wake_id: &str,
        agent_id: Option<&str>,
        now: i64,
    ) -> Result<bool, StoreError>;
    async fn cancel_agent_wakes(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
        now: i64,
    ) -> Result<u64, StoreError>;
    async fn cancel_stopped_task_wakes(&self, user_id: &str, now: i64) -> Result<u64, StoreError>;
    async fn fire_wake(
        &self,
        user_id: &str,
        wake_id: &str,
        reason: FiredReason,
        now: i64,
    ) -> Result<bool, StoreError>;
    async fn mark_restarted_wakes(&self, vm: &VmRow, now: i64) -> Result<u64, StoreError>;
    async fn list_pending(
        &self,
        after_deadline: i64,
        after_id: &str,
        limit: i64,
    ) -> Result<Vec<PendingWake>, StoreError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row() -> WakeRow {
        WakeRow {
            id: "w".into(),
            vm_id: "v".into(),
            agent_id: "a".into(),
            user_id: "u".into(),
            task_id: "t".into(),
            kind: WakeKind::Program,
            program_name: Some("web".into()),
            note: "secret plans".into(),
            deadline_at: 9,
            created_at: 1,
            restarted_at: 0,
        }
    }

    #[test]
    fn the_payload_has_exactly_the_contract_fields() {
        let fired = FiredWake {
            wake: row(),
            reason: FiredReason::VmRestarted,
            fired_at: 5,
        };
        let expected = json!({
            "wakeId": "w", "vmId": "v", "agentId": "a", "taskId": "t", "kind": "program",
            "reason": "vm_restarted", "firedAt": 5, "note": "secret plans",
        });
        assert_eq!(fired.payload(), expected);
    }

    #[test]
    fn debug_never_shows_the_note() {
        assert!(!format!("{:?}", row()).contains("secret"));
        let fired = FiredWake {
            wake: row(),
            reason: FiredReason::Condition,
            fired_at: 5,
        };
        assert!(!format!("{fired:?}").contains("secret"));
    }

    #[test]
    fn only_a_program_wake_times_out_at_its_deadline() {
        assert_eq!(
            FiredReason::at_deadline(WakeKind::Timer),
            FiredReason::Condition
        );
        assert_eq!(
            FiredReason::at_deadline(WakeKind::Program),
            FiredReason::Timeout
        );
        assert_eq!(WakeKind::parse("program"), Some(WakeKind::Program));
        assert_eq!(WakeKind::parse("Program"), None);
    }

    #[test]
    fn a_restarted_wake_is_due_as_vm_restarted_whatever_its_deadline() {
        let deadline = row().deadline_at;
        assert_eq!(row().due_reason(deadline - 1), None);
        assert_eq!(row().due_reason(deadline), Some(FiredReason::Timeout));
        let restarted = WakeRow {
            restarted_at: 1,
            ..row()
        };
        for now in [deadline - 1, deadline] {
            assert_eq!(restarted.due_reason(now), Some(FiredReason::VmRestarted));
        }
    }
}

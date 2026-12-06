//! `wake_when` wakes (migrations 0154, 0156): one row per wake an agent registered on its VM, a
//! plain timer or a wait on one of its background programs. A row is pending while `fired_at` is 0;
//! a cold boot of its VM marks a pending program wake (`restarted_at`), which the sweep then fires
//! as `vm_restarted` like any due wake. It ends once, either fired (with a `computer.wake_fired`
//! event appended in the same transaction) or cancelled (no event). The note is agent-written, untrusted text: it is stored, shown to the
//! agent and its user and put in the event, but never logged.

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::config::WakeLimits;
use crate::store::{StoreError, VmRow};

/// Type of the event appended when a wake fires; read by agent-runtime
/// (`packages/runtime-contracts/src/wake-when.ts`).
pub const WAKE_FIRED_EVENT: &str = "computer.wake_fired";
/// The stored `fired_reason` of a cancelled wake, which appends no event.
pub const CANCELLED_REASON: &str = "cancelled";

/// What a wake waits for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeKind {
    /// Its deadline.
    Timer,
    /// The exit of a named background program of its agent, or its deadline.
    Program,
}

impl WakeKind {
    /// The stored and published form.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Timer => "timer",
            Self::Program => "program",
        }
    }

    /// The kind stored as `s`.
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "timer" => Some(Self::Timer),
            "program" => Some(Self::Program),
            _ => None,
        }
    }
}

/// Why a wake fired (see `config::wake` for when each applies).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FiredReason {
    /// A timer reached its deadline, or a waited-on program exited.
    Condition,
    /// A program wake's deadline passed before its program exited.
    Timeout,
    /// The VM of a program wake cold-booted.
    VmRestarted,
}

impl FiredReason {
    /// The stored and published form.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Condition => "condition",
            Self::Timeout => "timeout",
            Self::VmRestarted => "vm_restarted",
        }
    }

    /// Why a wake of `kind` fires when its deadline passes.
    #[must_use]
    pub fn at_deadline(kind: WakeKind) -> Self {
        match kind {
            WakeKind::Timer => Self::Condition,
            WakeKind::Program => Self::Timeout,
        }
    }
}

/// One wake. Its `Debug` leaves the note out, so logging a row never logs it.
#[derive(Clone, PartialEq, Eq)]
pub struct WakeRow {
    /// The wake's ULID.
    pub id: String,
    /// The VM it was registered on.
    pub vm_id: String,
    /// The agent that registered it.
    pub agent_id: String,
    /// Owning user.
    pub user_id: String,
    /// The task that registered it.
    pub task_id: String,
    /// What it waits for.
    pub kind: WakeKind,
    /// The waited-on program; `Some` exactly for [`WakeKind::Program`].
    pub program_name: Option<String>,
    /// The agent's note: untrusted, never logged.
    pub note: String,
    /// When it fires at the latest, in epoch seconds.
    pub deadline_at: i64,
    /// When it was registered, in epoch seconds.
    pub created_at: i64,
    /// When a cold boot of its VM ended its program, in epoch seconds; 0 while it has not.
    pub restarted_at: i64,
}

impl WakeRow {
    /// Whether a cold boot ended its program, so its program no longer applies.
    #[must_use]
    pub fn restarted(&self) -> bool {
        self.restarted_at > 0
    }

    /// Why it fires at `now` with no program to ask: `vm_restarted` once a cold boot ended its
    /// program, else as [`FiredReason::at_deadline`] once its deadline passed; `None` while
    /// neither.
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
    /// When it became due, in epoch seconds: its deadline, or the cold boot that ended its program
    /// when that came first.
    #[must_use]
    pub fn due_since(&self) -> i64 {
        if self.restarted() {
            self.restarted_at.min(self.deadline_at)
        } else {
            self.deadline_at
        }
    }
}

/// The task that holds a due wake back: the wake sweep defers a wake while its agent has a queued
/// or running task. Facts only; nothing here fires, drops or changes a wake or a task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeHold {
    /// The queued or running task.
    pub task_id: String,
    /// Its status: `queued` or `running`.
    pub task_status: String,
    /// When the task was created, in epoch seconds; 0 when unknown.
    pub task_since: i64,
    /// Seconds since the wake became due.
    pub held_secs: i64,
    /// Whether `held_secs` reached the maximum hold age ([`WakeLimits::max_hold_secs`]): a flag
    /// only, the wake stays pending.
    pub stale: bool,
}

/// A pending wake of a listing, with the hold on it when it is due and a task holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeldWake {
    /// The pending wake.
    pub wake: WakeRow,
    /// `None` while the wake is not due, or no task holds it, or the holding task could not be
    /// read.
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

/// A wake that fired: the row, why and when.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FiredWake {
    /// The wake as registered.
    pub wake: WakeRow,
    /// Why it fired.
    pub reason: FiredReason,
    /// When it fired, in epoch seconds.
    pub fired_at: i64,
}

impl FiredWake {
    /// The `computer.wake_fired` payload, exactly the `wakeFiredSchema` of runtime-contracts.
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

/// The scheduling fields of a pending wake, as the cross-tenant sweep listing returns them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingWake {
    /// The wake's ULID.
    pub id: String,
    /// Owning user.
    pub user_id: String,
    /// The VM.
    pub vm_id: String,
    /// The agent.
    pub agent_id: String,
    /// What it waits for.
    pub kind: WakeKind,
    /// When it fires at the latest, in epoch seconds.
    pub deadline_at: i64,
}

/// How a registration went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Registered {
    /// Stored, pending.
    Stored,
    /// Refused: the agent has [`WakeLimits::agent_pending`] pending wakes.
    AgentPendingFull,
    /// Refused: the user has [`WakeLimits::user_pending`] pending wakes.
    UserPendingFull,
    /// Refused: the agent registered [`WakeLimits::agent_daily`] wakes in the window.
    AgentDailyFull,
}

/// Persistence of [`WakeRow`]s. Every call but [`WakeStore::list_pending`] is scoped to one user.
#[async_trait]
pub trait WakeStore: Send + Sync {
    /// Stores `row` as pending unless a cap of `limits` refuses it: pending wakes of its agent and
    /// of its user, and its agent's registrations since `row.created_at - limits.window_secs`.
    /// The counts and the insert are atomic per user.
    async fn register_wake(
        &self,
        row: &WakeRow,
        limits: &WakeLimits,
    ) -> Result<Registered, StoreError> {
        self.register_wake_releasing(row, limits, &[]).await
    }
    /// [`Self::register_wake`], where the pending wakes `released` names (by id) do not count
    /// toward the two pending caps: their program has exited, so they only wait for the sweep to
    /// fire them. They stay pending and still count in the agent's registrations of the window.
    /// An id that names no pending wake of the user changes nothing.
    async fn register_wake_releasing(
        &self,
        row: &WakeRow,
        limits: &WakeLimits,
        released: &[String],
    ) -> Result<Registered, StoreError>;
    /// The user's pending wakes, of `agent_id` only when given, by deadline then id.
    async fn pending_wakes(
        &self,
        user_id: &str,
        agent_id: Option<&str>,
    ) -> Result<Vec<WakeRow>, StoreError>;
    /// The pending wakes on `vm`, by deadline then id.
    async fn vm_pending_wakes(&self, vm: &VmRow) -> Result<Vec<WakeRow>, StoreError>;
    /// Cancels the user's pending wake `wake_id` (of `agent_id` only, when given) at `now`, with
    /// no event; whether it was pending.
    async fn cancel_wake(
        &self,
        user_id: &str,
        wake_id: &str,
        agent_id: Option<&str>,
        now: i64,
    ) -> Result<bool, StoreError>;
    /// Cancels every pending wake of `agent_id` on VM `vm_id`; how many.
    async fn cancel_agent_wakes(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
        now: i64,
    ) -> Result<u64, StoreError>;
    /// Cancels every pending wake of the user whose registering task was cancelled (a Stop);
    /// how many.
    async fn cancel_stopped_task_wakes(&self, user_id: &str, now: i64) -> Result<u64, StoreError>;
    /// In one transaction: ends the user's wake `wake_id` as fired for `reason` at `now` while it
    /// is pending, and then appends [`WAKE_FIRED_EVENT`]. Whether it fired; nothing changes on an
    /// error, and a wake fires at most once.
    async fn fire_wake(
        &self,
        user_id: &str,
        wake_id: &str,
        reason: FiredReason,
        now: i64,
    ) -> Result<bool, StoreError>;
    /// Marks every pending, unmarked program wake on `vm` as restarted at `now`, firing nothing;
    /// a no-op once the stored VM's version is no longer `vm.version`, as for
    /// [`crate::programs::ProgramStore::clear_vm`]. How many it marked.
    async fn mark_restarted_wakes(&self, vm: &VmRow, now: i64) -> Result<u64, StoreError>;
    /// One page of pending wakes across users, by deadline then id, after
    /// `(after_deadline, after_id)`.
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

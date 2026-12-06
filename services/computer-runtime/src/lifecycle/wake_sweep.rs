//! The wake part of the idle scan, and what the rest of the lifecycle asks of pending wakes.
//!
//! Each scan finds every VM with a pending wake through the cross-tenant listing, whatever the
//! VM's state, so a timer fires on a frozen VM by the host clock. First the wakes of every user
//! whose registering task was cancelled (a Stop) are dropped. Then, per VM, an agent that may no
//! longer be there (archived, deleted, placed elsewhere) loses its wakes, and the rest fire unless
//! the agent has a queued or running task, which defers them to a later scan (a task awaiting
//! approval, control or delegations defers none): a program wake a cold boot marked fires
//! `vm_restarted`, a wake whose deadline passed fires (`condition` for a timer, `timeout` for a
//! program wake), and a program wake whose program no longer runs fires `condition`. Each due wake
//! a task holds is logged once per scan. Programs are asked
//! only of a RUNNING, unclaimed VM, once per agent with program wakes there, within
//! `WAKE_PROGRAM_CHECK_SECS`, and VMs are swept concurrently, so a slow VM never holds up the
//! scan. Every fire is one guarded update plus its event, so a wake fires exactly once; a read or
//! fire that fails is retried by the next scan.

use std::collections::{BTreeMap, BTreeSet};

use futures_util::stream::{self, StreamExt};

use crate::machine::VmState;
use crate::programs::HoldingTask;
use crate::store::{StoreError, VmRow};
use crate::wake::{FiredReason, WakeKind, WakeRow};

use super::Lifecycle;

/// Pending wakes read per page of the listing.
const WAKE_PAGE: usize = 100;
/// VMs swept at once.
const WAKE_VM_CONCURRENCY: usize = 8;

/// Logs each of the `due` wakes that `task` holds at `now`, with the seconds past its deadline (0
/// for one due before it, after a cold boot). Never the note. A wake held for `max_hold_secs` or
/// more is logged at warn, as past the maximum hold age: it is still only held, never fired or
/// dropped for its age.
fn log_held_wakes(due: &[WakeRow], task: &HoldingTask, now: i64, max_hold_secs: i64) {
    for row in due {
        let overdue_secs = now.saturating_sub(row.deadline_at).max(0);
        if now.saturating_sub(row.due_since()) >= max_hold_secs {
            tracing::warn!(wake_id = %row.id, agent_id = %row.agent_id, overdue_secs,
                max_hold_secs, holding_task_id = %task.task_id,
                holding_task_status = %task.status, "due wake held past the maximum hold age");
            continue;
        }
        tracing::info!(wake_id = %row.id, agent_id = %row.agent_id, overdue_secs,
            holding_task_id = %task.task_id, holding_task_status = %task.status,
            "due wake held by a task");
    }
}

impl Lifecycle {
    /// One scan's worth of wakes: drops the wakes of stopped tasks, then sweeps every VM with a
    /// pending wake.
    pub(crate) async fn sweep_wakes(&self) {
        let Some(vms) = self.pending_wake_vms().await else {
            return;
        };
        let now = self.clock.now_secs();
        let users: BTreeSet<&str> = vms.iter().map(|(user, _)| user.as_str()).collect();
        for user in users {
            self.drop_stopped_task_wakes(user, now).await;
        }
        stream::iter(&vms)
            .for_each_concurrent(WAKE_VM_CONCURRENCY, |(user, vm)| {
                self.sweep_vm_wakes(user, vm)
            })
            .await;
    }

    /// The `(user, vm)` of every pending wake; `None` (logged) when the listing fails.
    async fn pending_wake_vms(&self) -> Option<BTreeSet<(String, String)>> {
        let (mut after_deadline, mut after_id) = (i64::MIN, String::new());
        let limit = i64::try_from(WAKE_PAGE).unwrap_or(i64::MAX);
        let mut vms = BTreeSet::new();
        loop {
            let page = self.wakes.list_pending(after_deadline, &after_id, limit);
            let page = match page.await {
                Ok(page) => page,
                Err(e) => {
                    tracing::error!(error = %e, "wake sweep failed; retried next scan");
                    return None;
                }
            };
            vms.extend(page.iter().map(|w| (w.user_id.clone(), w.vm_id.clone())));
            match page.last() {
                Some(last) if page.len() == WAKE_PAGE => {
                    (after_deadline, after_id) = (last.deadline_at, last.id.clone());
                }
                _ => return Some(vms),
            }
        }
    }

    /// Drops the pending wakes of `user_id` whose registering task was cancelled.
    async fn drop_stopped_task_wakes(&self, user_id: &str, now: i64) {
        match self.wakes.cancel_stopped_task_wakes(user_id, now).await {
            Ok(0) => {}
            Ok(dropped) => tracing::info!(user_id, dropped, "wakes of stopped tasks dropped"),
            Err(e) => tracing::warn!(error = %e, user_id, "wakes of stopped tasks not dropped"),
        }
    }

    /// Re-reads VM `vm_id` of `user_id` and sweeps its pending wakes, agent by agent.
    async fn sweep_vm_wakes(&self, user_id: &str, vm_id: &str) {
        let vm = match self.store.get_by_id(user_id, vm_id).await {
            Ok(Some(vm)) => vm,
            Ok(None) => return,
            Err(e) => {
                tracing::warn!(error = %e, vm_id, "wake sweep re-read failed");
                return;
            }
        };
        let rows = match self.wakes.vm_pending_wakes(&vm).await {
            Ok(rows) => rows,
            Err(e) => {
                tracing::warn!(error = %e, vm_id, "pending wakes unreadable");
                return;
            }
        };
        let agents: BTreeSet<&str> = rows.iter().map(|r| r.agent_id.as_str()).collect();
        for agent in agents {
            let theirs = rows.iter().filter(|r| r.agent_id == agent).cloned();
            self.sweep_agent_wakes(&vm, agent, theirs.collect()).await;
        }
    }

    /// Sweeps `agent_id`'s pending `rows` on `vm`: drops them when the agent must leave, else
    /// fires the due ones and those whose program ended, unless a task of the agent holds them.
    async fn sweep_agent_wakes(&self, vm: &VmRow, agent_id: &str, rows: Vec<WakeRow>) {
        if self.agent_leaves(vm, agent_id).await {
            self.cancel_agent_wakes(vm, agent_id).await;
            return;
        }
        let now = self.clock.now_secs();
        let (due, waiting): (Vec<_>, Vec<_>) =
            rows.into_iter().partition(|r| r.due_reason(now).is_some());
        let program_waiting = waiting.iter().any(|r| r.kind == WakeKind::Program);
        if (due.is_empty() && !program_waiting) || self.agent_busy(vm, agent_id, &due, now).await {
            return;
        }
        for (row, reason) in due.iter().filter_map(|r| Some((r, r.due_reason(now)?))) {
            self.fire(vm, row, reason, now).await;
        }
        for row in &self.ended_program_wakes(vm, agent_id, waiting).await {
            self.fire(vm, row, FiredReason::Condition, now).await;
        }
    }

    /// The program wakes among `waiting` whose program no longer runs. Only a RUNNING, unclaimed
    /// `vm` is asked (a frozen program cannot end); none when the daemon does not answer in time.
    pub(super) async fn ended_program_wakes(
        &self,
        vm: &VmRow,
        agent_id: &str,
        waiting: Vec<WakeRow>,
    ) -> Vec<WakeRow> {
        let programs = waiting.into_iter().filter(|r| r.kind == WakeKind::Program);
        let programs: Vec<WakeRow> = programs.collect();
        if programs.is_empty() || vm.state != VmState::Running || vm.pending.is_some() {
            return Vec::new();
        }
        let Some(names) = self.running_names_within(vm, agent_id).await else {
            return Vec::new();
        };
        let ended = |r: &WakeRow| r.program_name.as_ref().is_none_or(|n| !names.contains(n));
        programs.into_iter().filter(|r| ended(r)).collect()
    }

    /// The ids of `user_id`'s pending program wakes whose program no longer runs, for a
    /// registration the pending caps refused: those wakes only wait for the sweep to fire them
    /// (it defers while their agent has a queued or running task), so they must not hold a slot.
    /// The wakes are asked per VM and agent, concurrently, as [`Self::ended_program_wakes`] does;
    /// one not asked (the VM is not RUNNING or claimed, the daemon is silent, a read fails) is not
    /// released. Nothing is changed or fired here.
    pub(super) async fn exited_program_wakes(&self, user_id: &str) -> Vec<String> {
        let pending = match self.wakes.pending_wakes(user_id, None).await {
            Ok(pending) => pending,
            Err(e) => {
                tracing::warn!(error = %e, user_id, "pending wakes unreadable; none released");
                return Vec::new();
            }
        };
        let mut groups: BTreeMap<(String, String), Vec<WakeRow>> = BTreeMap::new();
        for row in pending.into_iter().filter(|r| r.kind == WakeKind::Program) {
            let key = (row.vm_id.clone(), row.agent_id.clone());
            groups.entry(key).or_default().push(row);
        }
        let asked = groups
            .into_iter()
            .map(|((vm_id, agent_id), rows)| async move {
                match self.store.get_by_id(user_id, &vm_id).await {
                    Ok(Some(vm)) => self.ended_program_wakes(&vm, &agent_id, rows).await,
                    Ok(None) => Vec::new(),
                    Err(e) => {
                        tracing::warn!(error = %e, vm_id, "wake vm unreadable; none released");
                        Vec::new()
                    }
                }
            });
        let ended = futures_util::future::join_all(asked).await;
        ended.into_iter().flatten().map(|r| r.id).collect()
    }

    /// Whether `agent_id` may no longer be on `vm`: archived, deleted or placed elsewhere.
    /// Unknown counts as no: its wakes stay for the next scan.
    async fn agent_leaves(&self, vm: &VmRow, agent_id: &str) -> bool {
        self.must_leave(vm, agent_id).await.unwrap_or_else(|e| {
            tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "wake agent not judged");
            false
        })
    }

    /// Whether a queued or running task of `agent_id` defers its wakes, logging each of the `due`
    /// ones it holds at `now`. Unknown counts as yes.
    async fn agent_busy(&self, vm: &VmRow, agent_id: &str, due: &[WakeRow], now: i64) -> bool {
        match self.programs.wake_holding_task(&vm.user_id, agent_id).await {
            Ok(None) => false,
            Ok(Some(task)) => {
                log_held_wakes(due, &task, now, self.wake_limits.max_hold_secs);
                true
            }
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id,
                    "wake holding task unreadable; wakes deferred");
                true
            }
        }
    }

    /// Fires `row` for `reason` at `now`, once.
    async fn fire(&self, vm: &VmRow, row: &WakeRow, reason: FiredReason, now: i64) {
        let fired = self.wakes.fire_wake(&vm.user_id, &row.id, reason, now);
        match fired.await {
            Ok(true) => tracing::info!(vm_id = %vm.id, agent_id = %row.agent_id, wake_id = %row.id,
                reason = reason.as_str(), "wake fired"),
            Ok(false) => {}
            Err(e) => tracing::warn!(error = %e, vm_id = %vm.id, wake_id = %row.id,
                "wake not fired; retried next scan"),
        }
    }

    /// Whether a pending program wake on the RUNNING `vm` holds it awake: one whose deadline has
    /// not passed and that no cold boot marked. A timer never holds. A read that fails holds for
    /// this scan.
    pub(super) async fn wake_holds(&self, vm: &VmRow) -> bool {
        let now = self.clock.now_secs();
        match self.wakes.vm_pending_wakes(vm).await {
            Ok(rows) => rows
                .iter()
                .any(|r| r.kind == WakeKind::Program && r.due_reason(now).is_none()),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "pending wakes unreadable; held");
                true
            }
        }
    }

    /// Whether `vm` has a pending program wake no cold boot marked yet, which a restart would end
    /// like a program.
    pub(super) async fn program_wakes_pending(&self, vm: &VmRow) -> Result<bool, StoreError> {
        let rows = self.wakes.vm_pending_wakes(vm).await?;
        Ok(rows
            .iter()
            .any(|r| r.kind == WakeKind::Program && !r.restarted()))
    }

    /// Marks the pending program wakes of `vm`, which just cold-booted, firing nothing: the sweep
    /// fires them (`vm_restarted`) under its own deferral and Stop checks. Timers stay as they
    /// are. As for the owner rows, nothing is marked when the row has moved on since `vm` was read.
    pub(super) async fn mark_restarted_wakes(&self, vm: &VmRow) {
        let now = self.clock.now_secs();
        match self.wakes.mark_restarted_wakes(vm, now).await {
            Ok(0) => {}
            Ok(marked) => tracing::info!(vm_id = %vm.id, marked, "program wakes marked restarted"),
            Err(e) => tracing::warn!(error = %e, vm_id = %vm.id,
                "program wakes not marked after a cold boot"),
        }
    }

    /// Drops `agent_id`'s pending wakes on `vm`, whose programs there stop for good.
    pub(super) async fn cancel_agent_wakes(&self, vm: &VmRow, agent_id: &str) {
        let now = self.clock.now_secs();
        let cancelled = (self.wakes).cancel_agent_wakes(&vm.user_id, &vm.id, agent_id, now);
        match cancelled.await {
            Ok(0) => {}
            Ok(dropped) => tracing::info!(vm_id = %vm.id, agent_id, dropped, "agent wakes dropped"),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id, "agent wakes not dropped");
            }
        }
    }
}

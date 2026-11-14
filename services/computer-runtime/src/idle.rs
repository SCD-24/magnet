//! The idle loop: pauses, hibernates and archives VMs as their last activity ages, and stops the
//! background programs that must end.

use std::sync::Arc;
use std::time::Duration;

use crate::config::IdleTimers;
use crate::lifecycle::{
    ImageMove, Lifecycle, IMAGE_MOVES_PER_TICK, IMAGE_MOVE_QUIET_SECS, REASON_TIMEOUT,
};
use crate::machine::{next, Transition, VmState};
use crate::store::{IdleVm, VmRow};

/// Most VMs handled per stage per scan.
const BATCH: i64 = 100;

impl Lifecycle {
    /// One idle scan. First fails VMs whose claim expired (reason `timeout`); then each VM
    /// moves at most one step per scan (stages run last-to-first), and every step appends
    /// exactly one `computer.state_changed` event. Rows holding a claim are left alone. A
    /// FAILED VM is retired `archive_after` its failure: retiring stops its VMM and archives
    /// its workspace volume (and any snapshot) to cold storage. Programs due to stop are stopped
    /// first, so a stopped owner holds nothing awake. A RUNNING VM stays awake only while the
    /// owner of a running program on it has an unfinished task, or while one of its running
    /// programs has a keep-awake check time that is not yet due, or is due and either not yet
    /// asked or asked less than the grace time ago, or while a pending program wake on it has not
    /// reached its deadline. The program sweep asks a due check once, with
    /// a `computer.keep_awake_check_due` event, when its owner has no unfinished task; a check
    /// with no answer inside the grace time holds no more. The wake sweep then fires due wakes
    /// with a `computer.wake_fired` event ([`Lifecycle::sweep_wakes`]). Last, a RUNNING VM off
    /// the target image and inactive for [`IMAGE_MOVE_QUIET_SECS`] is moved onto it when a
    /// restart would hurt no work on it and no live view is open on it
    /// ([`Lifecycle::move_onto_target`]), at most [`IMAGE_MOVES_PER_TICK`] per scan; a move is one
    /// step but appends two events (`reset`, `started`). Returns the steps taken.
    pub async fn idle_tick(&self, timers: &IdleTimers) -> usize {
        let failed = self.fail_stale_claims().await;
        self.sweep_programs().await;
        self.sweep_wakes().await;
        let mut steps = failed.len();
        let stages = [
            (VmState::Failed, timers.archive_after, Transition::Retire),
            (
                VmState::Hibernated,
                timers.archive_after,
                Transition::Archive,
            ),
            (
                VmState::Paused,
                timers.hibernate_after,
                Transition::Hibernate,
            ),
            (VmState::Running, timers.pause_after, Transition::Pause),
        ];
        for (state, after, t) in stages {
            let cutoff = self.clock.now_secs() - after;
            let idle = match self.store.list_idle(state, cutoff, BATCH).await {
                Ok(idle) => idle,
                Err(e) => {
                    tracing::error!(error = %e, state = %state, "idle scan failed");
                    continue;
                }
            };
            for vm in idle {
                if failed.contains(&vm.id) {
                    continue;
                }
                let Some(row) = self.reread_idle(&vm, state, cutoff).await else {
                    continue;
                };
                steps += usize::from(self.step_row(&row, state, t).await);
            }
        }
        steps + self.move_quiet_onto_target().await
    }

    /// Moves RUNNING VMs inactive for [`IMAGE_MOVE_QUIET_SECS`] onto the target image when they
    /// are off it and no work on them would be hurt, oldest first. Stops after
    /// [`IMAGE_MOVES_PER_TICK`] attempted cold boots; VMs skipped by their checks do not count.
    /// Returns how many moved.
    async fn move_quiet_onto_target(&self) -> usize {
        let cutoff = self.clock.now_secs() - IMAGE_MOVE_QUIET_SECS;
        let quiet = match self.store.list_idle(VmState::Running, cutoff, BATCH).await {
            Ok(quiet) => quiet,
            Err(e) => {
                tracing::error!(error = %e, "quiet vm scan failed");
                return 0;
            }
        };
        let (mut moved, mut attempted) = (0, 0);
        for vm in quiet {
            if attempted == IMAGE_MOVES_PER_TICK {
                break;
            }
            let Some(row) = self.reread_idle(&vm, VmState::Running, cutoff).await else {
                continue;
            };
            match self.move_onto_target(&row).await {
                Ok(ImageMove::Skipped) => {}
                Ok(ImageMove::Moved) => (moved, attempted) = (moved + 1, attempted + 1),
                Ok(ImageMove::Failed) => attempted += 1,
                Err(e) => tracing::warn!(error = %e, vm_id = %row.id, "image move skipped"),
            }
        }
        moved
    }

    /// Re-reads `vm` under its tenant: it may have been woken or claimed since the scan.
    /// `None` when it is no longer idle in `state` and unclaimed.
    async fn reread_idle(&self, vm: &IdleVm, state: VmState, cutoff: i64) -> Option<VmRow> {
        match self.store.get_by_id(&vm.user_id, &vm.id).await {
            Ok(Some(row))
                if row.state == state && row.idle_since() <= cutoff && row.pending.is_none() =>
            {
                Some(row)
            }
            Ok(_) => None,
            Err(e) => {
                tracing::error!(error = %e, vm_id = %vm.id, "idle re-read failed");
                None
            }
        }
    }

    /// Moves `row` one step with `t`. A RUNNING row with no VMM and no local snapshot is failed
    /// (`vmm_lost`) instead of paused: a pause cannot succeed. A PAUSED row is hibernated first;
    /// it is failed only when that hibernate fails and the driver then holds neither a VMM nor a
    /// snapshot. A local snapshot is never discarded: a reset deletes it. A RUNNING row
    /// [`Self::held_awake`] is left as it is. Returns whether the row changed state.
    async fn step_row(&self, row: &VmRow, state: VmState, t: Transition) -> bool {
        if state == VmState::Running {
            match self.fail_lost(row).await {
                Ok(true) => return true,
                Ok(false) => {}
                Err(()) => return false,
            }
            if self.held_awake(row).await {
                return false;
            }
        }
        match self.advance(row, t).await {
            Ok(_) => true,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %row.id, step = t.as_str(), "idle step skipped");
                state == VmState::Paused && self.fail_paused_if_vmm_lost(row).await
            }
        }
    }

    /// After a failed hibernate of PAUSED `row`: re-reads the row (the failed step claimed and
    /// released it), then fails it (`vmm_lost`) when it is still PAUSED and unclaimed and the
    /// driver holds neither a VMM nor a snapshot.
    async fn fail_paused_if_vmm_lost(&self, row: &VmRow) -> bool {
        match self.store.get_by_id(&row.user_id, &row.id).await {
            Ok(Some(cur)) if cur.state == VmState::Paused && cur.pending.is_none() => {
                self.fail_lost(&cur).await.unwrap_or(false)
            }
            Ok(_) => false,
            Err(e) => {
                tracing::error!(error = %e, vm_id = %row.id, "idle re-read failed");
                false
            }
        }
    }

    /// [`Self::fail_vmm_lost`] with the outcome logged. `Err(())` when the driver check or the
    /// write failed (logged, the row is skipped).
    async fn fail_lost(&self, row: &VmRow) -> Result<bool, ()> {
        match self.fail_vmm_lost(row, self.clock.now_secs()).await {
            Ok(Some(_)) => {
                tracing::info!(vm_id = %row.id, state = %row.state, "vmm lost; vm failed");
                Ok(true)
            }
            Ok(None) => Ok(false),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %row.id, "idle vmm fail skipped");
                Err(())
            }
        }
    }

    /// Fails every VM whose claim expired, or that has been STARTING without a claim (started
    /// by an instance from before claims existed) for `claim_timeout`: its driver call is lost.
    /// An expired claim on a VM that cannot fail (FAILED or ARCHIVED) is released. Returns the
    /// ids of the VMs failed.
    async fn fail_stale_claims(&self) -> Vec<String> {
        let now = self.clock.now_secs();
        let start_before = now - self.claim_timeout;
        let stale = match self.store.list_stale(now, start_before, BATCH).await {
            Ok(stale) => stale,
            Err(e) => {
                tracing::error!(error = %e, "stale claim scan failed");
                return Vec::new();
            }
        };
        let mut failed = Vec::new();
        for vm in stale {
            // Re-read under the VM's tenant: the claim may have been settled or renewed.
            let row = match self.store.get_by_id(&vm.user_id, &vm.id).await {
                Ok(Some(row)) => row,
                Ok(None) => continue,
                Err(e) => {
                    tracing::error!(error = %e, vm_id = %vm.id, "idle re-read failed");
                    continue;
                }
            };
            let expired = match row.pending {
                Some(p) => !p.live(now),
                None => row.state == VmState::Starting && row.last_active_at <= start_before,
            };
            if !expired {
                continue;
            }
            let Ok(to) = next(Some(row.state), Transition::Fail) else {
                if row.pending.is_some() {
                    if let Err(e) = self.store.claim(&row, None).await {
                        tracing::warn!(error = %e, vm_id = %vm.id, "stale claim not released");
                    }
                }
                continue;
            };
            match self
                .store
                .transition(&row, to, REASON_TIMEOUT, now, false, None)
                .await
            {
                Ok(Some(_)) => failed.push(vm.id.clone()),
                Ok(None) => {}
                Err(e) => {
                    tracing::warn!(error = %e, vm_id = %vm.id, "stale claim not failed");
                }
            }
        }
        failed
    }
}

/// Runs `idle_tick` every `interval` until the task is dropped.
pub async fn run_idle_loop(lifecycle: Arc<Lifecycle>, timers: IdleTimers, interval: Duration) {
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        let steps = lifecycle.idle_tick(&timers).await;
        if steps > 0 {
            tracing::info!(steps, "idle scan advanced vms");
        }
    }
}

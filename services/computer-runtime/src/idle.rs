use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::stream::{self, StreamExt};

use crate::config::IdleTimers;
use crate::lifecycle::{
    ImageMove, Lifecycle, IMAGE_MOVES_PER_TICK, IMAGE_MOVE_QUIET_SECS, REASON_TIMEOUT,
    SHUTDOWN_HIBERNATE_CONCURRENCY,
};
use crate::machine::{next, Transition, VmState};
use crate::store::{IdleVm, VmRow};

const BATCH: i64 = 100;
pub const IDLE_STEP_CONCURRENCY: usize = SHUTDOWN_HIBERNATE_CONCURRENCY;

impl Lifecycle {
    pub async fn sweep_tick(&self) {
        self.sweep_programs().await;
        self.sweep_wakes().await;
    }

    pub async fn idle_tick(&self, timers: &IdleTimers) -> usize {
        self.sweep_tick().await;
        self.idle_stages_tick(timers).await
    }

    pub async fn idle_stages_tick(&self, timers: &IdleTimers) -> usize {
        let failed = self.fail_stale_claims().await;
        let steps = AtomicUsize::new(failed.len());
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
            stream::iter(idle)
                .filter(|vm| std::future::ready(!failed.contains(&vm.id)))
                .for_each_concurrent(IDLE_STEP_CONCURRENCY, |vm| {
                    let steps = &steps;
                    async move {
                        let Some(row) = self.reread_idle(&vm, state, cutoff).await else {
                            return;
                        };
                        if self.step_row(&row, state, t).await {
                            steps.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                })
                .await;
        }
        steps.into_inner() + self.move_quiet_onto_target().await
    }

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

pub async fn run_idle_loop(lifecycle: Arc<Lifecycle>, timers: IdleTimers, interval: Duration) {
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        let steps = lifecycle.idle_stages_tick(&timers).await;
        if steps > 0 {
            tracing::info!(steps, "idle scan advanced vms");
        }
    }
}

pub async fn run_sweep_loop(lifecycle: Arc<Lifecycle>, interval: Duration) {
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        lifecycle.sweep_tick().await;
    }
}

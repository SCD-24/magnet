//! The idle loop: pauses, hibernates and archives VMs as their last activity ages.

use std::sync::Arc;
use std::time::Duration;

use crate::config::IdleTimers;
use crate::lifecycle::Lifecycle;
use crate::machine::{Transition, VmState};

/// Most VMs handled per stage per scan.
const BATCH: i64 = 100;

impl Lifecycle {
    /// One idle scan. Each VM moves at most one step per scan (stages run last-to-first), and
    /// every step appends exactly one `computer.state_changed` event. Returns the steps taken.
    pub async fn idle_tick(&self, timers: &IdleTimers) -> usize {
        let stages = [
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
        let mut steps = 0;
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
                // Re-read under the VM's tenant: it may have been woken since the scan.
                let row = match self.store.get_by_id(&vm.user_id, &vm.id).await {
                    Ok(Some(row)) if row.state == state && row.last_active_at <= cutoff => row,
                    Ok(_) => continue,
                    Err(e) => {
                        tracing::error!(error = %e, vm_id = %vm.id, "idle re-read failed");
                        continue;
                    }
                };
                match self.advance(&row, t).await {
                    Ok(_) => steps += 1,
                    Err(e) => {
                        tracing::warn!(error = %e, vm_id = %vm.id, step = t.as_str(), "idle step skipped");
                    }
                }
            }
        }
        steps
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

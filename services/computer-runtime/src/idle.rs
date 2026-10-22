//! The idle loop: pauses, hibernates and archives VMs as their last activity ages.

use std::sync::Arc;
use std::time::Duration;

use crate::config::IdleTimers;
use crate::lifecycle::{Lifecycle, REASON_TIMEOUT};
use crate::machine::{next, Transition, VmState};

/// Most VMs handled per stage per scan.
const BATCH: i64 = 100;

impl Lifecycle {
    /// One idle scan. First fails VMs whose claim expired (reason `timeout`); then each VM
    /// moves at most one step per scan (stages run last-to-first), and every step appends
    /// exactly one `computer.state_changed` event. Rows holding a claim are left alone. A
    /// FAILED VM is retired `archive_after` its failure. Retiring has no driver operation: a
    /// failed VM's machine stays as it was until a stop operation arrives with the real driver
    /// (#184). Returns the steps taken.
    pub async fn idle_tick(&self, timers: &IdleTimers) -> usize {
        let failed = self.fail_stale_claims().await;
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
                // Re-read under the VM's tenant: it may have been woken since the scan.
                let row = match self.store.get_by_id(&vm.user_id, &vm.id).await {
                    Ok(Some(row))
                        if row.state == state
                            && row.idle_since() <= cutoff
                            && row.pending.is_none() =>
                    {
                        row
                    }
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

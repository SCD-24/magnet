//! After a runtime crash: the VMs the startup reconcile failed (`vmm_lost`) that had recorded
//! programs are booted again at once, through the recovery a use would run
//! ([`Lifecycle::ensure_running`]: a reset, then the replay of their programs), instead of waiting
//! for someone to use them. A VM without recorded programs is left FAILED until its next use.

use futures_util::stream::{self, StreamExt};

use crate::store::{VmKey, VmRow};

use super::{Lifecycle, SHUTDOWN_HIBERNATE_CONCURRENCY};

/// Most lost VMs booted again at once: as many as the shutdown hibernate drives.
pub const LOST_VM_RECOVERY_CONCURRENCY: usize = SHUTDOWN_HIBERNATE_CONCURRENCY;

impl Lifecycle {
    /// Boots again each of `lost` (as [`Self::reconcile_lost_vmms`] failed them) that has recorded
    /// programs, at most [`LOST_VM_RECOVERY_CONCURRENCY`] at once, so its programs are replayed.
    /// Best effort: every failure is logged, and the VM's next use recovers it as before.
    pub async fn recover_lost_programs(&self, lost: Vec<VmRow>) {
        stream::iter(&lost)
            .for_each_concurrent(LOST_VM_RECOVERY_CONCURRENCY, |vm| self.recover_lost(vm))
            .await;
    }

    async fn recover_lost(&self, vm: &VmRow) {
        match self.vm_programs.list_programs(vm).await {
            Ok(rows) if rows.is_empty() => return,
            Ok(_) => {}
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "lost vm not recovered: programs unreadable");
                return;
            }
        }
        let key = VmKey {
            user_id: vm.user_id.clone(),
            kind: vm.kind,
            agent_id: vm.agent_id.clone(),
        };
        match self.ensure_running(&key).await {
            Ok(row) => {
                tracing::info!(vm_id = %vm.id, state = %row.state, "lost vm recovered for its programs");
            }
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "lost vm not recovered; its next use retries");
            }
        }
    }
}

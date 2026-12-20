use futures_util::stream::{self, StreamExt};

use crate::store::{VmKey, VmRow};

use super::{Lifecycle, SHUTDOWN_HIBERNATE_CONCURRENCY};

pub const LOST_VM_RECOVERY_CONCURRENCY: usize = SHUTDOWN_HIBERNATE_CONCURRENCY;

impl Lifecycle {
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

//! Startup reconcile: fails the RUNNING VMs the driver holds no VMM for.

use tonic::Status;

use crate::machine::{next, Transition, VmState};
use crate::store::VmRow;

use super::{driver_status, Lifecycle, REASON_VMM_LOST};

/// Rows listed per state by `reconcile_vmms`: every row in one page (`list_idle` has no offset).
const RECONCILE_LIMIT: i64 = i32::MAX as i64;

impl Lifecycle {
    /// Startup reconcile: fails (reason `vmm_lost`, one `computer.state_changed` event each)
    /// every RUNNING VM the driver holds no VMM for, e.g. one `adopt` declined after a restart.
    /// PAUSED rows are left to the idle sweep: one with a complete snapshot can still hibernate.
    /// Rows holding a claim are left to their holder. Errors are logged and the row skipped.
    /// Returns the number of VMs failed.
    pub async fn reconcile_vmms(&self) -> usize {
        let now = self.clock.now_secs();
        let rows = match self
            .store
            .list_idle(VmState::Running, now, RECONCILE_LIMIT)
            .await
        {
            Ok(rows) => rows,
            Err(e) => {
                tracing::error!(error = %e, "vmm reconcile scan failed");
                return 0;
            }
        };
        let mut failed = 0;
        for vm in rows {
            failed += usize::from(self.fail_if_vmm_lost(&vm.user_id, &vm.id).await);
        }
        failed
    }

    /// Fails VM `id` of `user_id` when it is still RUNNING, unclaimed and without a VMM.
    async fn fail_if_vmm_lost(&self, user_id: &str, id: &str) -> bool {
        let row = match self.store.get_by_id(user_id, id).await {
            Ok(Some(row)) if row.state == VmState::Running && row.pending.is_none() => row,
            Ok(_) => return false,
            Err(e) => {
                tracing::error!(error = %e, vm_id = %id, "vmm reconcile re-read failed");
                return false;
            }
        };
        match self.fail_vmm_lost(&row, self.clock.now_secs()).await {
            Ok(moved) => moved.is_some(),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %id, "vmm reconcile fail skipped");
                false
            }
        }
    }

    /// Fails `row` (`vmm_lost`) when the driver holds neither a VMM nor a local snapshot for it,
    /// so the next use resets it. A VM with a snapshot is never failed here: a reset would
    /// delete the snapshot. `Ok(None)` when it was not failed (it has a VMM or a snapshot, or
    /// the row moved since it was read).
    pub(crate) async fn fail_vmm_lost(
        &self,
        row: &VmRow,
        now: i64,
    ) -> Result<Option<VmRow>, Status> {
        let spec = row.spec();
        if self
            .driver
            .has_vmm(&spec)
            .await
            .map_err(|e| driver_status(&e))?
        {
            return Ok(None);
        }
        if self
            .driver
            .has_snapshot(&spec)
            .await
            .map_err(|e| driver_status(&e))?
        {
            return Ok(None);
        }
        let to = next(Some(row.state), Transition::Fail)?;
        Ok(self
            .store
            .transition(row, to, REASON_VMM_LOST, now, false, None)
            .await?)
    }
}

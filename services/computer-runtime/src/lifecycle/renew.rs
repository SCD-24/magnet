//! Renewing a live guest's identity: a running or paused guest keeps the identity it booted
//! with, so when its driver says that identity is due ([`crate::driver::VmDriver::renewal_due`])
//! the VM is reset (a cold boot keeping its workspace) the next time it is ensured, before it is
//! used. A restore of a guest whose identity is due is the driver's to refuse.

use tonic::Status;

use crate::machine::VmState;
use crate::store::{VmKey, VmRow};

use super::{driver_status, Lifecycle};

impl Lifecycle {
    /// Resets the VM for `key` when `row` is RUNNING or PAUSED with no claim and its guest's
    /// identity is due for renewal; returns the reset row, or `None` when nothing is due.
    pub(super) async fn renew_if_due(
        &self,
        key: &VmKey,
        row: &VmRow,
    ) -> Result<Option<VmRow>, Status> {
        let live = matches!(row.state, VmState::Running | VmState::Paused);
        if !live || row.pending.is_some() {
            return Ok(None);
        }
        let due = self.driver.renewal_due(&row.spec()).await;
        let Some(reason) = due.map_err(|e| driver_status(&e))? else {
            return Ok(None);
        };
        tracing::info!(vm_id = %row.id, reason, "resetting the vm to renew its identity");
        self.reset_unless_moved(key, Some(row.version))
            .await
            .map(Some)
    }
}

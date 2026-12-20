use tonic::Status;

use crate::machine::VmState;
use crate::store::{VmKey, VmRow};

use super::{driver_status, Lifecycle};

impl Lifecycle {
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

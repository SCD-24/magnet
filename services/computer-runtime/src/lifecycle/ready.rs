//! Waking a VM so that no caller can drop the driver call, and waiting until it is RUNNING.

use std::sync::Arc;
use std::time::Duration;

use tokio::time::{sleep_until, timeout_at, Instant};
use tonic::{Code, Status};

use super::{vm_not_ready, Lifecycle};
use crate::machine::VmState;
use crate::store::{VmKey, VmRow};

/// How long `wait_running` waits between looks at a VM that is not RUNNING yet.
const READY_POLL: Duration = Duration::from_secs(1);

/// Whether `e` only means another call holds or just changed the row, so a later look may
/// find the VM RUNNING.
fn transient(e: &Status) -> bool {
    matches!(
        (e.code(), e.message()),
        (Code::Unavailable, "vm_busy") | (Code::Aborted, "concurrent_update")
    )
}

impl Lifecycle {
    /// `ensure_running` on its own task: dropping the caller (a client cancel or deadline)
    /// never drops a driver call that holds the VM's claim.
    pub async fn wake_detached(self: &Arc<Self>, key: VmKey) -> Result<VmRow, Status> {
        let this = Arc::clone(self);
        tokio::spawn(async move { this.ensure_running(&key).await })
            .await
            .map_err(|e| {
                tracing::error!(error = %e, "wake task failed");
                Status::internal("wake_failed")
            })?
    }

    /// Wakes the VM of `key` and waits up to `claim_timeout` for it to be RUNNING, looking
    /// again every `READY_POLL` while a wake is in flight or the VM is busy. `UNAVAILABLE`
    /// (`vm_not_ready`) when the time runs out; other errors are returned at once.
    pub(crate) async fn wait_running(self: &Arc<Self>, key: &VmKey) -> Result<VmRow, Status> {
        let budget = Duration::from_secs(u64::try_from(self.claim_timeout).unwrap_or(0));
        let deadline = Instant::now() + budget;
        loop {
            match timeout_at(deadline, self.wake_detached(key.clone())).await {
                Err(_) => return Err(vm_not_ready()),
                Ok(Ok(row)) if row.state == VmState::Running => return Ok(row),
                Ok(Ok(_)) => {}
                Ok(Err(e)) if transient(&e) => {}
                Ok(Err(e)) => return Err(e),
            }
            if Instant::now() >= deadline {
                return Err(vm_not_ready());
            }
            sleep_until((Instant::now() + READY_POLL).min(deadline)).await;
        }
    }
}

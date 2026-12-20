use std::time::SystemTime;

use tokio::time::timeout_at;

use super::BringUp;
use crate::desktop::PostRestoreOutcome;
use crate::driver::{Restored, VmSpec};
use crate::lifecycle::Lifecycle;
use crate::store::VmRow;

pub(super) fn restored_guest(how: BringUp, restored: Restored) -> bool {
    matches!(how, BringUp::Restore | BringUp::RestoreArchived) && restored == Restored::Guest
}

impl Lifecycle {
    pub(super) async fn after_bring_up(
        &self,
        spec: &VmSpec,
        held: &VmRow,
        how: BringUp,
        restored: Restored,
    ) {
        if !restored_guest(how, restored) || !self.post_restore_guest(spec, held).await {
            self.set_guest_clock(spec, held).await;
        }
    }

    async fn post_restore_guest(&self, spec: &VmSpec, held: &VmRow) -> bool {
        let held_until = held.pending.map_or(i64::MAX, |p| p.until);
        let hook = self.desktops.post_restore(spec, SystemTime::now());
        match timeout_at(self.stop_at(held_until), hook).await {
            Ok(Ok(PostRestoreOutcome::Answered {
                clock_applied,
                identity,
                relay_connections_reset,
            })) => {
                if identity.due() {
                    tracing::warn!(vm_id = %spec.id, ?identity, error_kind = "identity_due", "restored guest's identity is due: it needs a cold boot");
                } else {
                    tracing::info!(vm_id = %spec.id, clock_applied, ?identity, relay_connections_reset, "post-restore hook ran");
                }
                true
            }
            Ok(Ok(PostRestoreOutcome::Unsupported)) => false,
            Ok(Err(e)) => {
                let kind = e.kind();
                tracing::warn!(vm_id = %spec.id, error_kind = ?kind, error = %e, "post-restore hook failed: setting the clock alone");
                false
            }
            Err(_) => {
                tracing::warn!(vm_id = %spec.id, held_until, error_kind = "lease_stop", "post-restore hook not run before the lease stop");
                true
            }
        }
    }
}

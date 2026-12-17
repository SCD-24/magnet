//! The post-restore hook of a bring-up: a guest restored from its snapshot (not cold-booted) may
//! have slept for up to 30 days, so once its daemon answers it runs `PostRestore` (clock resync,
//! its leaf certificate checked, relayed egress connections closed, `/shared` sync woken) instead
//! of a plain `SetClock`. A daemon without the hook, or a hook that fails, falls back to
//! `SetClock`. Best effort like the clock set: nothing here fails the bring-up.

use std::time::SystemTime;

use tokio::time::timeout_at;

use super::BringUp;
use crate::desktop::PostRestoreOutcome;
use crate::driver::{Restored, VmSpec};
use crate::lifecycle::Lifecycle;
use crate::store::VmRow;

/// Whether a bring-up `how` that ended in `restored` brought back the snapshot's guest, which
/// needs the post-restore hook; a start, reset, resume or a restore that cold-booted does not.
pub(super) fn restored_guest(how: BringUp, restored: Restored) -> bool {
    matches!(how, BringUp::Restore | BringUp::RestoreArchived) && restored == Restored::Guest
}

impl Lifecycle {
    /// Sets the clock of `spec`'s guest, just brought up by `how` (ending in `restored`) under the
    /// claim `held` holds: through the post-restore hook for a restored guest, else `SetClock`.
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

    /// Runs the daemon's post-restore hook on the guest of `spec`, within the same envelope as
    /// [`Self::set_guest_clock`]: after the leased call, never past the lease stop. Returns whether
    /// the daemon ran it; `false` (a failure or an older daemon) leaves the clock to `SetClock`,
    /// unless the lease stop was reached, which leaves nothing more to do.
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
                    // The host refuses to restore a snapshot whose leaf is due (renewal margin) and
                    // cold-boots it instead, so this means host and guest disagree on the leaf; the
                    // next ensure resets the guest when the driver finds it due.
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

//! Resetting a VM: claiming the reset, then rebuilding it from its image. The two halves are
//! apart so a caller can answer once the reset is claimed and leave the boot to its own task.

use std::time::Duration;

use tonic::Status;

use crate::machine::{next, Transition};
use crate::store::{VmKey, VmRow};

use super::ready::BringUp;
use super::{conflict, vm_busy, Lifecycle, MAX_ATTEMPTS};

/// How long `reset` waits before re-reading a VM that was busy or moved on.
const RESET_BACKOFF: Duration = Duration::from_millis(200);

/// How claiming a reset ended.
pub(super) enum ResetClaim {
    /// The row, now STARTING under a reset claim: [`Lifecycle::boot_reset`] boots it.
    Claimed(VmRow),
    /// Skipped, as it is: the row is no longer at the version the caller judged.
    Moved(VmRow),
}

impl Lifecycle {
    /// Rebuilds the VM from its image (any state to STARTING); the /shared volume is kept.
    /// A live claim excludes the reset like any other driver call: it re-reads up to
    /// `MAX_ATTEMPTS` times, `RESET_BACKOFF` apart, then answers `UNAVAILABLE` (`vm_busy`). An
    /// expired claim is taken over (its holder is dead or hung); the call that held it is fenced
    /// when it returns (see the module doc). Unlike any other reset, the VM boots on a fresh
    /// system disk: the flag is recorded under the reset's claim, so a boot that fails leaves it
    /// set for the next one.
    pub async fn reset(&self, key: &VmKey) -> Result<VmRow, Status> {
        match self.claim_reset_unless_moved(key, None).await? {
            ResetClaim::Claimed(starting) => {
                let fresh = self.distrust_root(starting).await;
                self.boot_reset(fresh).await
            }
            ResetClaim::Moved(row) => Ok(row),
        }
    }

    /// Records on the reset-claimed `starting` that its next cold boot must use a fresh system
    /// disk. A flag that cannot be recorded is logged and this boot is fresh all the same.
    pub(super) async fn distrust_root(&self, starting: VmRow) -> VmRow {
        match self.store.set_fresh_root_next(&starting, true).await {
            Ok(Some(marked)) => return marked,
            Ok(None) => {
                tracing::warn!(vm_id = %starting.id, "fresh root not recorded: row moved on");
            }
            Err(e) => {
                tracing::error!(vm_id = %starting.id, error = %e, "fresh root not recorded");
            }
        }
        VmRow {
            fresh_root_next: true,
            ..starting
        }
    }

    /// [`Self::reset`], except that with `Some(version)` the reset is skipped, returning the row
    /// as it is, once the row's version is no longer `version`: another call already moved the
    /// VM (a renewal reset another ensure ran while this one backed off), so the judgement that
    /// made this reset necessary is stale.
    pub async fn reset_unless_moved(
        &self,
        key: &VmKey,
        version: Option<i32>,
    ) -> Result<VmRow, Status> {
        match self.claim_reset_unless_moved(key, version).await? {
            ResetClaim::Claimed(starting) => self.boot_reset(starting).await,
            ResetClaim::Moved(row) => Ok(row),
        }
    }

    /// The claim half of [`Self::reset_unless_moved`]: no driver call is made.
    pub(super) async fn claim_reset_unless_moved(
        &self,
        key: &VmKey,
        version: Option<i32>,
    ) -> Result<ResetClaim, Status> {
        let wants_shared = self.wants_shared(key).await?;
        let mut busy = false;
        for attempt in 0..MAX_ATTEMPTS {
            if attempt > 0 {
                tokio::time::sleep(RESET_BACKOFF).await;
            }
            let row = self.status(key).await?;
            let to = next(Some(row.state), Transition::Reset)?;
            if row.pending.is_some_and(|p| p.live(self.clock.now_secs())) {
                busy = true;
                continue;
            }
            busy = false;
            if version.is_some_and(|v| v != row.version) {
                return Ok(ResetClaim::Moved(row));
            }
            if let Some(starting) = self.claim_reset(row, to, wants_shared).await? {
                return Ok(ResetClaim::Claimed(starting));
            }
        }
        Err(if busy { vm_busy() } else { conflict() })
    }

    /// The boot half of [`Self::reset_unless_moved`]: rebuilds the reset-claimed `starting` and
    /// settles it RUNNING, or FAILED on a driver error.
    pub(super) async fn boot_reset(&self, starting: VmRow) -> Result<VmRow, Status> {
        let rebuilt = self.cold_boot(starting, BringUp::Reset).await;
        self.complete_start(rebuilt).await
    }
}

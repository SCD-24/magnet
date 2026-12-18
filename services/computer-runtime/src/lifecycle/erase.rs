//! Account erasure of a user's computers: destroy every VM of the user, the isolated ones and
//! the shared one, with all the host files each owns, and delete their rows.

use tonic::{Code, Status};

use crate::machine::DeleteReason;
use crate::store::VmRow;

use super::delete::COLD_TIER_UNAVAILABLE;
use super::lease::Leased;
use super::Lifecycle;

/// The message of the `FAILED_PRECONDITION` answer when the user has no running erasure request.
pub const ERASURE_NOT_RUNNING: &str = "erasure_not_running";

/// The message of the `FAILED_PRECONDITION` answer to a VM create while the user's erasure runs.
pub const ERASURE_RUNNING: &str = "erasure_running";

/// What [`Lifecycle::erase_user_computers`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ErasedComputers {
    /// VMs destroyed and deleted by this call.
    pub destroyed: usize,
    /// The user's VM rows left after the call. Only `0` means every VM and its files are gone.
    pub remaining: usize,
}

/// Whether `status` is the `UNAVAILABLE` answer of a destroy that found the cold tier down.
fn is_cold_tier_down(status: &Status) -> bool {
    status.code() == Code::Unavailable && status.message() == COLD_TIER_UNAVAILABLE
}

/// Whether `status` is the `UNAVAILABLE` answer to a VM held by a live claim, or whose row moved
/// on: the VM stays, is counted as left, and a later call takes it.
fn is_busy(status: &Status) -> bool {
    status.code() == Code::Unavailable && status.message() == "vm_busy"
}

/// The refusal to create a VM for a user whose erasure request is running.
pub(super) fn erasure_running() -> Status {
    Status::failed_precondition(ERASURE_RUNNING)
}

/// The refusal to erase a user who has no running erasure request.
fn erasure_not_running() -> Status {
    Status::failed_precondition(ERASURE_NOT_RUNNING)
}

impl Lifecycle {
    /// Destroys every VM of `user_id`, isolated and shared, and deletes the rows (one
    /// `computer.deleted` event each, reason `account_erased`). Each VM goes through the same
    /// claim, lease and driver destroy as [`Self::delete_own_computer`]: the destroy removes the
    /// VM's directory (volume, snapshot, rootfs, config drive) and its cold-tier archive.
    ///
    /// Proof of an erasure: before anything is read or destroyed, the store must answer that
    /// `user_id` has an erasure request in state `running` whose grace period is over
    /// (`computer.erasure_running`, a narrow read). Otherwise `FAILED_PRECONDITION`
    /// (`erasure_not_running`) and nothing changes, so a caller with the wrong user id, or a
    /// request still in its grace period, destroys no VM.
    ///
    /// Tenant bound: the VMs come from [`crate::store::VmStore::list_user_vms`], which filters on
    /// `user_id`, and a row of any other user (a store that misbehaves) is never touched. Every
    /// later statement is scoped to the row's own `user_id` and id.
    ///
    /// The cold tier down (`UNAVAILABLE`, `cold_tier_unavailable`) stops the call at once: the
    /// destroy checks the tier before it removes anything, so the VM it failed on is untouched
    /// and no later VM is tried. VMs destroyed before that stay destroyed; a retry finishes. A VM
    /// held by a live claim, one whose destroy fails for another reason and one whose row moved
    /// on stay, do not stop the others, and show in `remaining`. A store failure fails the call.
    /// Idempotent: a user with no VM answers `0` destroyed and `0` remaining, and a retry only
    /// finds what is left. The caller treats `remaining > 0` as not done and calls again.
    pub async fn erase_user_computers(&self, user_id: &str) -> Result<ErasedComputers, Status> {
        if !self.store.erasure_running(user_id).await? {
            tracing::warn!("erase: refused, the user has no running erasure request");
            return Err(erasure_not_running());
        }
        let mut destroyed = 0;
        for row in self.store.list_user_vms(user_id).await? {
            if row.user_id != user_id {
                tracing::error!(vm_id = %row.id, "erase: store returned a row of another user");
                continue;
            }
            if self.erase_vm(&row).await? {
                destroyed += 1;
            }
        }
        let remaining = self.store.list_user_vms(user_id).await?.len();
        if destroyed > 0 || remaining > 0 {
            tracing::info!(destroyed, remaining, "user's computers erased");
        }
        Ok(ErasedComputers {
            destroyed,
            remaining,
        })
    }

    /// Destroys one VM of an erased account and deletes its row: `true` when it is gone, `false`
    /// when it stays (busy, or a destroy that failed and left it claimable). Cold tier down and
    /// store failures are errors.
    async fn erase_vm(&self, row: &VmRow) -> Result<bool, Status> {
        let claimed = match self.claim_for_delete(row).await {
            Ok(claimed) => claimed,
            Err(e) if is_busy(&e) => return Ok(false),
            Err(e) => return Err(e),
        };
        let spec = claimed.spec();
        let destroyed: Leased = self.leased(claimed, self.driver.destroy(&spec)).await;
        match self
            .finish_delete(destroyed, DeleteReason::AccountErased)
            .await
        {
            Ok(()) => Ok(true),
            Err(e) if is_cold_tier_down(&e) => Err(e),
            Err(e) => {
                tracing::warn!(vm_id = %row.id, code = ?e.code(), "erase: vm stays");
                Ok(false)
            }
        }
    }
}

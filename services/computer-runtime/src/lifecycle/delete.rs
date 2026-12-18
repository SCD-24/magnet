//! Deleting an agent's own (isolated) VM: claim it, destroy it under the lease, then delete the
//! row, record the deletion and (for a deleted agent) drop its settings in one write.

use tonic::Status;

use crate::driver::DriverErrorKind;
use crate::machine::{DeleteReason, VmKind};
use crate::store::{FolderBatch, Pending, VmKey, VmOp, VmRow};

use super::lease::{Fault, Leased};
use super::{driver_status, vm_busy, Lifecycle, MAX_ATTEMPTS};

/// Files of an agent's folder released per transaction.
pub const FOLDER_BATCH: i64 = 500;

fn own_computer_in_use() -> Status {
    Status::failed_precondition("own_computer_in_use")
}

/// The message of the `UNAVAILABLE` answer to a destroy that found the cold tier down.
pub(super) const COLD_TIER_UNAVAILABLE: &str = "cold_tier_unavailable";

fn cold_tier_unavailable() -> Status {
    Status::unavailable(COLD_TIER_UNAVAILABLE)
}

/// The key of `agent_id`'s own VM.
fn own_key(user_id: &str, agent_id: &str) -> VmKey {
    VmKey {
        user_id: user_id.to_string(),
        kind: VmKind::Isolated,
        agent_id: Some(agent_id.to_string()),
    }
}

impl Lifecycle {
    /// Deletes `agent_id`'s own (isolated) VM; the user's shared VM is never looked at. Returns
    /// the deleted VM's id, or `None` when there was none (success: a retry finds nothing).
    /// `Unused` is refused (`FAILED_PRECONDITION`, `own_computer_in_use`) while the agent's
    /// settings say isolated, checked again under the claim before the destroy; `AgentDeleted`
    /// also deletes the agent's settings, with or without a VM, and first marks the agent's
    /// programs on any VM for stopping, so they stop at the next idle scan or wake without a token;
    /// a mark that cannot be written fails the call, which the platform retries. A live claim answers `UNAVAILABLE` (`vm_busy`). Otherwise the VM is claimed
    /// (`delete`), destroyed under the lease, and its row deleted with one `computer.deleted`
    /// event. A destroy that fails leaves the row with its claim released, so a retry may
    /// delete it: `UNAVAILABLE` (`cold_tier_unavailable`) when the cold tier is down.
    /// Once the own VM is gone (or there was none), `AgentDeleted` first releases the agent's own
    /// shared folder ([`Self::release_agent_folder`]; a failure fails the call, `UNAVAILABLE`),
    /// then its desktop on the shared VM and its control lock ([`Self::release_agent`]). That release is
    /// best effort and never fails the call: what it leaves, the orphan reconcile releases once
    /// the agent is purged.
    pub async fn delete_own_computer(
        &self,
        user_id: &str,
        agent_id: &str,
        reason: DeleteReason,
    ) -> Result<Option<String>, Status> {
        let deleted = self.remove_own_vm(user_id, agent_id, reason).await?;
        if reason == DeleteReason::AgentDeleted {
            // After the VM is gone (no sync can race), before anything irreversible: a failure
            // fails the call, so the platform answers 503 and retries the whole delete.
            self.release_agent_folder(user_id, agent_id).await?;
            self.release_agent(user_id, agent_id).await;
        }
        Ok(deleted)
    }

    /// Releases `agent_id`'s own shared folder (`agents/<agent_id>/`) through the normal release
    /// path (#1430 D1): in batches of [`FOLDER_BATCH`] files, each its own transaction, until a
    /// batch finds nothing. The rows are deleted and each of their object keys gets a release
    /// row with the 7-day window; no object is deleted here (the sweep does that, and keeps a
    /// key some other row still references). Files the agent wrote elsewhere stay. Idempotent:
    /// a retry finds what is left. `UNAVAILABLE` (`agent_folder_release_failed`) on a database
    /// error; the log carries counts only, never a path, key or URL. Returns the totals.
    pub async fn release_agent_folder(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<FolderBatch, Status> {
        let mut total = FolderBatch::default();
        loop {
            let done = self
                .store
                .release_folder_batch(user_id, agent_id, FOLDER_BATCH)
                .await;
            let batch = done.map_err(|e| {
                tracing::warn!(error = %e, files_released = total.files,
                    "agent folder not fully released");
                Status::unavailable("agent_folder_release_failed")
            })?;
            if batch.files == 0 {
                break;
            }
            total = total.plus(batch);
        }
        if total.files > 0 {
            tracing::info!(
                files = total.files,
                keys = total.keys,
                skipped = total.skipped,
                "deleted agent's folder released"
            );
        }
        Ok(total)
    }

    /// [`Self::delete_own_computer`] without the release of the agent's shared-VM rows.
    async fn remove_own_vm(
        &self,
        user_id: &str,
        agent_id: &str,
        reason: DeleteReason,
    ) -> Result<Option<String>, Status> {
        if reason == DeleteReason::Unused && self.settings(user_id, agent_id).await?.isolated {
            return Err(own_computer_in_use());
        }
        if reason == DeleteReason::AgentDeleted {
            self.mark_agent_programs(user_id, agent_id).await?;
        }
        let Some(row) = self.store.get(&own_key(user_id, agent_id)).await? else {
            if reason == DeleteReason::AgentDeleted {
                self.store.delete_settings(user_id, agent_id).await?;
            }
            return Ok(None);
        };
        let claimed = self.claim_for_delete(&row).await?;
        self.recheck_unused(&claimed, user_id, agent_id, reason)
            .await?;
        let spec = claimed.spec();
        let destroyed = self.leased(claimed, self.driver.destroy(&spec)).await;
        self.finish_delete(destroyed, reason).await?;
        Ok(Some(row.id))
    }

    /// Claims `row` for a delete (`UNAVAILABLE`, `vm_busy`, while another claim is live or the
    /// row moved on) and drops what is kept about its guest ([`Self::forget_guest`]): the guest
    /// is about to be destroyed.
    pub(super) async fn claim_for_delete(&self, row: &VmRow) -> Result<VmRow, Status> {
        let now = self.clock.now_secs();
        if row.pending.is_some_and(|p| p.live(now)) {
            return Err(vm_busy());
        }
        let claim = Some(self.claim_until(VmOp::Delete, now));
        let claimed = self.store.claim(row, claim).await?.ok_or_else(vm_busy)?;
        self.forget_guest(&claimed.id);
        Ok(claimed)
    }

    /// Re-reads the settings of an `Unused` delete under its claim, so an agent switched back to
    /// its own computer since the first check keeps it: the claim is released (the row stays
    /// claimable) and `FAILED_PRECONDITION` (`own_computer_in_use`) returned. A failed read
    /// releases the claim too.
    async fn recheck_unused(
        &self,
        claimed: &VmRow,
        user_id: &str,
        agent_id: &str,
        reason: DeleteReason,
    ) -> Result<(), Status> {
        if reason != DeleteReason::Unused {
            return Ok(());
        }
        let refused = match self.settings(user_id, agent_id).await {
            Ok(settings) => settings.isolated.then(own_computer_in_use),
            Err(e) => Some(e),
        };
        let Some(status) = refused else {
            return Ok(());
        };
        self.release_logged(claimed, &[]).await;
        Err(status)
    }

    /// Ends a delete after its destroy: deletes the row on success; on a driver error releases
    /// the claim so the delete may be retried; past the deadline or with the lease lost, fails
    /// the VM as every other driver call does.
    pub(super) async fn finish_delete(
        &self,
        destroyed: Leased,
        reason: DeleteReason,
    ) -> Result<(), Status> {
        let Leased { row, unseen, done } = destroyed;
        let e = match done {
            Ok(()) => return self.remove_row(row, reason, &unseen).await,
            Err(Fault::Driver(e)) => e,
            Err(Fault::Timeout) => return Err(self.abandon(&row, VmOp::Delete, &unseen).await),
            Err(Fault::LeaseLost) => {
                return Err(self.lease_lost(&row, VmOp::Delete, &unseen).await);
            }
        };
        self.release_logged(&row, &unseen).await;
        if e.kind() == DriverErrorKind::ColdTierUnavailable {
            tracing::warn!(error = %e, vm_id = %row.id, "vm not deleted: cold tier unavailable");
            return Err(cold_tier_unavailable());
        }
        Err(driver_status(&e))
    }

    /// Deletes the destroyed VM's row (CAS on `ours`), on a later version when that one carries
    /// a renewal this holder `sent` but never saw land. `UNAVAILABLE` (`vm_busy`) when the row
    /// moved on.
    async fn remove_row(
        &self,
        mut ours: VmRow,
        reason: DeleteReason,
        sent: &[Pending],
    ) -> Result<(), Status> {
        for _ in 0..MAX_ATTEMPTS {
            let now = self.clock.now_secs();
            if self.store.delete_vm(&ours, reason, now).await? {
                tracing::info!(vm_id = %ours.id, reason = reason.as_str(), "vm deleted");
                return Ok(());
            }
            match self.adopt(&ours, sent).await? {
                Some(current) => ours = current,
                None => break,
            }
        }
        tracing::warn!(vm_id = %ours.id, "vm destroyed but its row moved on: row not deleted");
        Err(vm_busy())
    }
}

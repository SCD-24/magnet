use tonic::Status;

use crate::driver::DriverErrorKind;
use crate::machine::{DeleteReason, VmKind};
use crate::store::{FolderBatch, Pending, VmKey, VmOp, VmRow};

use super::lease::{Fault, Leased};
use super::{driver_status, vm_busy, Lifecycle, MAX_ATTEMPTS};

pub const FOLDER_BATCH: i64 = 500;

fn own_computer_in_use() -> Status {
    Status::failed_precondition("own_computer_in_use")
}

pub(super) const COLD_TIER_UNAVAILABLE: &str = "cold_tier_unavailable";

fn cold_tier_unavailable() -> Status {
    Status::unavailable(COLD_TIER_UNAVAILABLE)
}

fn own_key(user_id: &str, agent_id: &str) -> VmKey {
    VmKey {
        user_id: user_id.to_string(),
        kind: VmKind::Isolated,
        agent_id: Some(agent_id.to_string()),
    }
}

impl Lifecycle {
    pub async fn delete_own_computer(
        &self,
        user_id: &str,
        agent_id: &str,
        reason: DeleteReason,
    ) -> Result<Option<String>, Status> {
        let deleted = self.remove_own_vm(user_id, agent_id, reason).await?;
        if reason == DeleteReason::AgentDeleted {
            self.release_agent_folder(user_id, agent_id).await?;
            self.release_agent(user_id, agent_id).await;
        }
        Ok(deleted)
    }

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

    pub async fn release_room_folder(
        &self,
        user_id: &str,
        room_id: &str,
    ) -> Result<FolderBatch, Status> {
        let mut total = FolderBatch::default();
        loop {
            let done = self
                .store
                .release_room_folder_batch(user_id, room_id, FOLDER_BATCH)
                .await;
            let batch = done.map_err(|e| {
                tracing::warn!(error = %e, files_released = total.files,
                    "room folder not fully released");
                Status::unavailable("room_folder_release_failed")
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
                "deleted room's folder released"
            );
        }
        Ok(total)
    }

    pub async fn expire_user_tmp(
        &self,
        user_id: &str,
        cutoff_secs: i64,
    ) -> Result<FolderBatch, Status> {
        let mut total = FolderBatch::default();
        loop {
            let done = self
                .store
                .expire_tmp_batch(user_id, cutoff_secs, FOLDER_BATCH)
                .await;
            let batch = done.map_err(|e| {
                tracing::warn!(error = %e, files_expired = total.files,
                    "expired tmp files not fully cleaned");
                Status::unavailable("tmp_expiry_failed")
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
                "expired shared tmp files removed"
            );
        }
        Ok(total)
    }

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

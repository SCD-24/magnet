use std::time::Duration;

use tonic::Status;

use crate::machine::{next, Transition, VmState};
use crate::store::{VmKey, VmRow};

use super::ready::BringUp;
use super::{conflict, shutting_down, vm_busy, Lifecycle, MAX_ATTEMPTS};

const RESET_BACKOFF: Duration = Duration::from_millis(200);

pub(super) enum ResetClaim {
    Claimed(VmRow),
    Moved(VmRow),
}

impl Lifecycle {
    pub async fn reset(&self, key: &VmKey) -> Result<VmRow, Status> {
        match self.claim_reset_noting_running(key, None).await? {
            (ResetClaim::Claimed(starting), was_running) => {
                let fresh = self.distrust_root(starting).await;
                self.boot_reset_syncing(fresh, was_running).await
            }
            (ResetClaim::Moved(row), _) => Ok(row),
        }
    }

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

    pub async fn reset_unless_moved(
        &self,
        key: &VmKey,
        version: Option<i32>,
    ) -> Result<VmRow, Status> {
        match self.claim_reset_noting_running(key, version).await? {
            (ResetClaim::Claimed(starting), was_running) => {
                self.boot_reset_syncing(starting, was_running).await
            }
            (ResetClaim::Moved(row), _) => Ok(row),
        }
    }

    pub(super) async fn claim_reset_noting_running(
        &self,
        key: &VmKey,
        version: Option<i32>,
    ) -> Result<(ResetClaim, bool), Status> {
        if self.is_shutting_down() {
            return Err(shutting_down());
        }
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
                return Ok((ResetClaim::Moved(row), false));
            }
            let was_running = row.state == VmState::Running;
            if let Some(starting) = self.claim_reset(row, to, wants_shared).await? {
                return Ok((ResetClaim::Claimed(starting), was_running));
            }
        }
        Err(if busy { vm_busy() } else { conflict() })
    }

    pub(super) async fn boot_reset_syncing(
        &self,
        starting: VmRow,
        sync_first: bool,
    ) -> Result<VmRow, Status> {
        let rebuilt = self
            .cold_boot(starting, BringUp::Reset { sync_first })
            .await;
        self.complete_start(rebuilt).await
    }
}

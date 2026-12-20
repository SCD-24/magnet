use tonic::{Code, Status};

use crate::machine::DeleteReason;
use crate::store::VmRow;

use super::delete::COLD_TIER_UNAVAILABLE;
use super::lease::Leased;
use super::Lifecycle;

pub const ERASURE_NOT_RUNNING: &str = "erasure_not_running";

pub const ERASURE_RUNNING: &str = "erasure_running";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ErasedComputers {
    pub destroyed: usize,
    pub remaining: usize,
}

fn is_cold_tier_down(status: &Status) -> bool {
    status.code() == Code::Unavailable && status.message() == COLD_TIER_UNAVAILABLE
}

fn is_busy(status: &Status) -> bool {
    status.code() == Code::Unavailable && status.message() == "vm_busy"
}

pub(super) fn erasure_running() -> Status {
    Status::failed_precondition(ERASURE_RUNNING)
}

fn erasure_not_running() -> Status {
    Status::failed_precondition(ERASURE_NOT_RUNNING)
}

impl Lifecycle {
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

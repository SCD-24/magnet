use std::sync::{Arc, Mutex};

use tokio::task::JoinHandle;
use tonic::Status;

use crate::desktop::ScratchAnswer;
use crate::machine::VmState;
use crate::memory::MemScratchClears;
use crate::store::{ScratchClear, ScratchClearStore, StoreError, VmRow};

use super::Lifecycle;

const DELIVERIES_PER_BRING_UP: i64 = 100;
const SCRATCH_REFUSED: &str = "scratch_refused";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScratchOutcome {
    Cleared,
    Queued,
    NoVm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Delivery {
    Cleared,
    Refused,
    Failed,
}

#[derive(Clone)]
pub(super) struct ScratchClears {
    store: Arc<dyn ScratchClearStore>,
    deliveries: Arc<Mutex<Vec<JoinHandle<()>>>>,
}

impl Default for ScratchClears {
    fn default() -> Self {
        Self {
            store: Arc::new(MemScratchClears::new()),
            deliveries: Arc::default(),
        }
    }
}

impl Lifecycle {
    #[must_use]
    pub fn with_scratch_clears(mut self, store: Arc<dyn ScratchClearStore>) -> Self {
        self.scratch.store = store;
        self
    }

    pub async fn clear_task_scratch(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
    ) -> Result<ScratchOutcome, Status> {
        if !self.store.agent_exists(user_id, agent_id).await? {
            return Err(Status::from(StoreError::AgentNotOwned));
        }
        let key = self.place(user_id, agent_id).await?.key;
        let Some(vm) = self.store.get(&key).await? else {
            return Ok(ScratchOutcome::NoVm);
        };
        let clear = ScratchClear {
            user_id: user_id.to_owned(),
            vm_id: vm.id,
            agent_id: agent_id.to_owned(),
            task_id: task_id.to_owned(),
        };
        self.scratch.store.queue_scratch_clear(&clear).await?;
        self.clear_if_running(&clear).await
    }

    async fn clear_if_running(&self, clear: &ScratchClear) -> Result<ScratchOutcome, Status> {
        let Some(vm) = self.store.get_by_id(&clear.user_id, &clear.vm_id).await? else {
            return Ok(ScratchOutcome::NoVm);
        };
        if vm.state != VmState::Running || vm.pending.is_some() {
            return Ok(ScratchOutcome::Queued);
        }
        match self.deliver_clear(&vm, clear).await {
            Delivery::Cleared => Ok(ScratchOutcome::Cleared),
            Delivery::Refused => Err(Status::failed_precondition(SCRATCH_REFUSED)),
            Delivery::Failed => Ok(ScratchOutcome::Queued),
        }
    }

    pub(super) fn deliver_scratch_clears(&self, vm: &VmRow) {
        let (this, vm) = (self.clone(), vm.clone());
        let delivery = tokio::spawn(async move { this.deliver_pending(&vm).await });
        if let Ok(mut deliveries) = self.scratch.deliveries.lock() {
            deliveries.retain(|d| !d.is_finished());
            deliveries.push(delivery);
        }
    }

    pub async fn scratch_clears_delivered(&self) {
        let started = match self.scratch.deliveries.lock() {
            Ok(mut deliveries) => std::mem::take(&mut *deliveries),
            Err(_) => Vec::new(),
        };
        for delivery in started {
            let _ = delivery.await;
        }
    }

    async fn deliver_pending(&self, vm: &VmRow) {
        let store = &self.scratch.store;
        let pending = store.pending_scratch_clears(&vm.user_id, &vm.id, DELIVERIES_PER_BRING_UP);
        let pending = match pending.await {
            Ok(pending) => pending,
            Err(e) => {
                tracing::warn!(vm_id = %vm.id, error = %e, "queued scratch clears not read");
                return;
            }
        };
        for clear in pending {
            if self.deliver_clear(vm, &clear).await == Delivery::Failed {
                return;
            }
        }
    }

    async fn deliver_clear(&self, vm: &VmRow, clear: &ScratchClear) -> Delivery {
        let (agent_id, task_id) = (clear.agent_id.as_str(), clear.task_id.as_str());
        let spec = vm.spec();
        let answer = self.desktops.clear_task_scratch(&spec, agent_id, task_id);
        let delivery = match answer.await {
            Ok(ScratchAnswer::Cleared) => Delivery::Cleared,
            Ok(ScratchAnswer::Refused) => {
                tracing::warn!(vm_id = %vm.id, agent_id, task_id, "task scratch refused by the daemon");
                Delivery::Refused
            }
            Err(e) => {
                tracing::warn!(vm_id = %vm.id, agent_id, task_id, error = %e, "task scratch not cleared: kept for the next wake");
                return Delivery::Failed;
            }
        };
        let forget = self
            .scratch
            .store
            .remove_scratch_clear(&clear.user_id, agent_id, task_id);
        if let Err(e) = forget.await {
            tracing::warn!(vm_id = %vm.id, agent_id, task_id, error = %e, "cleared task scratch not forgotten");
        }
        delivery
    }
}

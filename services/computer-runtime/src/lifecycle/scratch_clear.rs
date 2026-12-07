//! Task scratch folders: `~/scratch/<task_id>` in the agent's home, removed once the task ended.
//! A RUNNING VM's daemon removes the folder at once. Any other VM (sleeping, starting, failed, or
//! held by a driver call), and a daemon that does not answer, gets the clear queued
//! ([`ScratchClearStore`]); it is never woken for it. Once the VM settles RUNNING (a wake, a start
//! or a reset), its queued clears are delivered on their own task, so a delivery never fails or
//! delays the VM becoming ready. A clear is forgotten only once the daemon confirmed the folder is
//! gone, or refused it (`scratch_refused`: asking again would change nothing).

use std::sync::{Arc, Mutex};

use tokio::task::JoinHandle;
use tonic::Status;

use crate::desktop::ScratchAnswer;
use crate::machine::VmState;
use crate::memory::MemScratchClears;
use crate::store::{ScratchClear, ScratchClearStore, StoreError, VmRow};

use super::Lifecycle;

/// Most queued clears one bring-up delivers; the rest wait for the VM's next one.
const DELIVERIES_PER_BRING_UP: i64 = 100;
/// Error of a clear the daemon refused.
const SCRATCH_REFUSED: &str = "scratch_refused";

/// What [`Lifecycle::clear_task_scratch`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScratchOutcome {
    /// The VM's daemon removed the folder, or found none.
    Cleared,
    /// The clear is kept and delivered once the VM is next RUNNING.
    Queued,
    /// The agent has no VM, so there is no folder to clear.
    NoVm,
}

/// How one delivery to the daemon went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Delivery {
    Cleared,
    Refused,
    Failed,
}

/// Where queued clears are kept, and the deliveries running on their own tasks.
#[derive(Clone)]
pub(super) struct ScratchClears {
    store: Arc<dyn ScratchClearStore>,
    deliveries: Arc<Mutex<Vec<JoinHandle<()>>>>,
}

impl Default for ScratchClears {
    /// In memory, until [`Lifecycle::with_scratch_clears`] supplies a store.
    fn default() -> Self {
        Self {
            store: Arc::new(MemScratchClears::new()),
            deliveries: Arc::default(),
        }
    }
}

impl Lifecycle {
    /// Keeps the scratch clears owed to VMs that were not RUNNING in `store`.
    #[must_use]
    pub fn with_scratch_clears(mut self, store: Arc<dyn ScratchClearStore>) -> Self {
        self.scratch.store = store;
        self
    }

    /// Removes `agent_id`'s scratch folder of the task `task_id` from the VM its settings place it
    /// on, as the module doc says. `PERMISSION_DENIED` (`agent_not_owned`) unless `user_id` owns
    /// the agent; `FAILED_PRECONDITION` (`scratch_refused`) when the daemon refused the folder.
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

    /// Delivers the queued `clear` at once when its VM is RUNNING with no driver call on it. The
    /// VM is read after the clear was queued: one that settled RUNNING before then is found
    /// RUNNING here, one that settles after finds the clear queued.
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

    /// Delivers the clears queued for `vm`, just settled RUNNING, on their own task.
    pub(super) fn deliver_scratch_clears(&self, vm: &VmRow) {
        let (this, vm) = (self.clone(), vm.clone());
        let delivery = tokio::spawn(async move { this.deliver_pending(&vm).await });
        if let Ok(mut deliveries) = self.scratch.deliveries.lock() {
            deliveries.retain(|d| !d.is_finished());
            deliveries.push(delivery);
        }
    }

    /// Waits for every delivery of queued scratch clears started so far.
    pub async fn scratch_clears_delivered(&self) {
        let started = match self.scratch.deliveries.lock() {
            Ok(mut deliveries) => std::mem::take(&mut *deliveries),
            Err(_) => Vec::new(),
        };
        for delivery in started {
            let _ = delivery.await;
        }
    }

    /// Delivers up to [`DELIVERIES_PER_BRING_UP`] clears queued for `vm`, oldest first, and stops
    /// at the first the daemon does not answer: the rest would wait out the same daemon.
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

    /// Asks `vm`'s daemon to remove the folder of `clear`, and forgets the clear once the daemon
    /// confirmed or refused it. Every failure is logged, never returned.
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

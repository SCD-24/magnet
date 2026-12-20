use crate::desktop::{AgentInput, AgentOutput, InputError, ProgramDriver};
use crate::driver::DriverError;
use crate::execute::ActionRequest;
use crate::machine::VmState;
use crate::programs::{ProgramOwner, PROGRAM_START_TRACK_S};
use crate::settings::Placement;
use crate::store::{IdleVm, StoreError, VmKey, VmRow};
use tonic::Status;

use super::Lifecycle;

const SWEEP_PAGE: usize = 100;
pub(super) const START_PROGRAM_KIND: &str = "start_program";
pub(super) const RUN_JOB_KIND: &str = "run_job";
pub(super) const STOP_PROGRAM_KIND: &str = "stop_program";
const PROGRAMS_STOP_DUE: &str = "programs_stop_due";
const PROGRAMS_STOP_PENDING: &str = "programs_stop_pending";

fn placed_on(vm: &VmRow, key: &VmKey) -> bool {
    vm.kind == key.kind && vm.agent_id == key.agent_id
}

impl Lifecycle {
    pub(crate) async fn sweep_programs(&self) {
        let mut after = String::new();
        loop {
            let limit = i64::try_from(SWEEP_PAGE).unwrap_or(i64::MAX);
            let page = match self.programs.list_vms(&after, limit).await {
                Ok(page) => page,
                Err(e) => {
                    tracing::error!(error = %e, "program sweep failed; retried next scan");
                    return;
                }
            };
            for vm in &page {
                self.sweep_listed(vm).await;
            }
            match page.last() {
                Some(last) if page.len() == SWEEP_PAGE => after.clone_from(&last.id),
                _ => return,
            }
        }
    }

    async fn sweep_listed(&self, vm: &IdleVm) {
        match self.store.get_by_id(&vm.user_id, &vm.id).await {
            Ok(Some(row)) if row.state == VmState::Running && row.pending.is_none() => {
                self.stop_due_programs(&row).await;
                self.sweep_keep_awake(&row).await;
                self.forget_exited_programs(&row).await;
            }
            Ok(_) => {}
            Err(e) => tracing::warn!(error = %e, vm_id = %vm.id, "program sweep re-read failed"),
        }
    }

    pub(super) async fn stop_due_programs(&self, vm: &VmRow) {
        let owners = match self.programs.owners(vm).await {
            Ok(owners) => owners,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "program owners unreadable");
                return;
            }
        };
        let now = self.clock.now_secs();
        for owner in owners.iter().filter(|o| !o.start_in_flight(now)) {
            let due = self.stop_due(vm, owner).await;
            let stopped = match due {
                Ok(true) => self.stop_owner(vm, owner).await,
                Ok(false) => continue,
                Err(e) => {
                    tracing::warn!(error = %e, vm_id = %vm.id, "program stop not judged");
                    continue;
                }
            };
            if let Err(e) = stopped {
                tracing::warn!(error = %e, vm_id = %vm.id, agent_id = %owner.agent_id,
                    "programs not stopped; retried next scan");
            }
        }
    }

    pub(super) async fn stop_due(
        &self,
        vm: &VmRow,
        owner: &ProgramOwner,
    ) -> Result<bool, StoreError> {
        Ok(owner.stop_pending || self.must_leave(vm, &owner.agent_id).await?)
    }

    pub(super) async fn must_leave(&self, vm: &VmRow, agent_id: &str) -> Result<bool, StoreError> {
        let settings = self.settings.get(&vm.user_id, agent_id).await?;
        let place = Placement::resolve(&vm.user_id, agent_id, settings);
        if !placed_on(vm, &place.key) {
            return Ok(true);
        }
        self.programs.should_stop(&vm.user_id, agent_id).await
    }

    async fn stop_owner(&self, vm: &VmRow, owner: &ProgramOwner) -> Result<(), DriverError> {
        ProgramDriver::stop_programs(self.desktops.as_ref(), &vm.spec(), &owner.agent_id).await?;
        tracing::info!(vm_id = %vm.id, agent_id = %owner.agent_id, "programs stopped");
        self.forget_agent_keep_awake(vm, &owner.agent_id).await;
        self.cancel_agent_wakes(vm, &owner.agent_id).await;
        self.forget_agent_programs(vm, &owner.agent_id).await;
        match self.programs.forget_owner(owner).await {
            Ok(()) => tracing::info!(table = "vm_program_owner", vm_id = %vm.id,
                agent_id = %owner.agent_id, reason = "owner_stopped", "program record deleted"),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "stopped program owner not forgotten");
            }
        }
        Ok(())
    }

    pub(crate) async fn held_awake(&self, vm: &VmRow) -> bool {
        let owners = match self.programs.owners(vm).await {
            Ok(owners) => owners,
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "program owners unreadable");
                return true;
            }
        };
        for owner in owners {
            let unfinished = self.owner_keeps_vm_awake(vm, &owner).await;
            if unfinished.unwrap_or_else(|e| {
                tracing::warn!(error = %e, vm_id = %vm.id, "program owner unreadable");
                true
            }) {
                return true;
            }
        }
        self.wake_holds(vm).await
    }

    async fn owner_keeps_vm_awake(
        &self,
        vm: &VmRow,
        owner: &ProgramOwner,
    ) -> Result<bool, StoreError> {
        if self.stop_due(vm, owner).await? {
            return Ok(false);
        }
        let unfinished = self
            .programs
            .has_unfinished_task(&vm.user_id, &owner.agent_id);
        if unfinished.await? && self.still_has_programs(vm, owner).await {
            return Ok(true);
        }
        Ok(self.keep_awake_holds(vm, owner).await)
    }

    pub(super) async fn still_has_programs(&self, vm: &VmRow, owner: &ProgramOwner) -> bool {
        if owner.start_in_flight(self.clock.now_secs()) {
            return true;
        }
        let spec = vm.spec();
        let running = self.desktops.has_running_programs(&spec, &owner.agent_id);
        match running.await {
            Ok(true) => true,
            Ok(false) => {
                match self.programs.forget_owner(owner).await {
                    Ok(()) => tracing::info!(table = "vm_program_owner", vm_id = %vm.id,
                        agent_id = %owner.agent_id, reason = "no_running_programs",
                        "program record deleted"),
                    Err(e) => {
                        tracing::warn!(error = %e, vm_id = %vm.id, "idle program owner not forgotten");
                    }
                }
                self.forget_agent_keep_awake(vm, &owner.agent_id).await;
                false
            }
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "running programs unknown");
                true
            }
        }
    }

    pub(super) async fn settle_program_input(
        &self,
        vm: &VmRow,
        req: &ActionRequest,
        input: &AgentInput,
        sent: &Result<AgentOutput, InputError>,
    ) {
        self.settle_vm_program(vm, req, input, sent).await;
        let (agent_id, kind) = (req.agent_id.as_str(), input.kind.as_str());
        let start = matches!(kind, START_PROGRAM_KIND | RUN_JOB_KIND);
        if start && !matches!(sent, Err(InputError::Driver(_))) {
            if let Err(e) = self.programs.end_start(vm, agent_id).await {
                tracing::warn!(error = %e, vm_id = %vm.id, "program start not ended; it expires");
            }
        }
        let start_refused = start && matches!(sent, Err(e) if !matches!(e, InputError::Driver(_)));
        if start_refused || (kind == STOP_PROGRAM_KIND && sent.is_ok()) {
            self.drop_owner_without_programs(vm, agent_id).await;
        }
    }

    pub(super) async fn drop_owner_without_programs(&self, vm: &VmRow, agent_id: &str) {
        match self.programs.owners(vm).await {
            Ok(owners) => {
                if let Some(owner) = owners.iter().find(|o| o.agent_id == agent_id) {
                    self.still_has_programs(vm, owner).await;
                }
            }
            Err(e) => tracing::warn!(error = %e, vm_id = %vm.id, "program owners unreadable"),
        }
    }

    pub(super) async fn track_program_start(
        &self,
        vm: &VmRow,
        agent_id: &str,
    ) -> Result<(), Status> {
        if self.must_leave(vm, agent_id).await? {
            return Err(Status::failed_precondition(PROGRAMS_STOP_DUE));
        }
        self.run_pending_stop(vm, agent_id).await?;
        let now = self.clock.now_secs();
        let until = now + PROGRAM_START_TRACK_S;
        Ok(self.programs.record_owner(vm, agent_id, now, until).await?)
    }

    async fn run_pending_stop(&self, vm: &VmRow, agent_id: &str) -> Result<(), Status> {
        let owners = self.programs.owners(vm).await?;
        let pending = owners
            .iter()
            .find(|o| o.agent_id == agent_id && o.stop_pending);
        let Some(owner) = pending else {
            return Ok(());
        };
        if owner.start_in_flight(self.clock.now_secs()) {
            return Err(Status::unavailable(PROGRAMS_STOP_PENDING));
        }
        self.stop_owner(vm, owner).await.map_err(|e| {
            tracing::warn!(error = %e, vm_id = %vm.id, "pending program stop failed");
            Status::unavailable(PROGRAMS_STOP_PENDING)
        })
    }

    pub(super) async fn mark_agent_programs(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<(), StoreError> {
        for owner in self.programs.owned_by(user_id, agent_id).await? {
            self.programs.mark_stop(&owner).await?;
        }
        Ok(())
    }

    pub(super) async fn mark_moved_programs(
        &self,
        user_id: &str,
        agent_id: &str,
        place: &Placement,
    ) {
        if let Err(e) = self.try_mark_moved(user_id, agent_id, place).await {
            tracing::warn!(error = %e, agent_id, "moved programs not marked; the scan finds them");
        }
    }

    async fn try_mark_moved(
        &self,
        user_id: &str,
        agent_id: &str,
        place: &Placement,
    ) -> Result<(), StoreError> {
        for owner in self.programs.owned_by(user_id, agent_id).await? {
            let vm = self.store.get_by_id(user_id, &owner.vm_id).await?;
            if vm.is_some_and(|vm| !placed_on(&vm, &place.key)) {
                self.programs.mark_stop(&owner).await?;
            }
        }
        Ok(())
    }

    pub(super) async fn forget_programs(&self, vm: &VmRow) {
        let now = self.clock.now_secs();
        match self.programs.clear_vm(vm, now).await {
            Ok(()) => tracing::info!(table = "vm_program_owner", vm_id = %vm.id,
                reason = "cold_boot", "program record deleted"),
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "program owners not cleared after a cold boot");
            }
        }
        self.clear_keep_awake(vm).await;
        self.mark_restarted_wakes(vm).await;
        self.mark_replay_due(vm);
    }
}

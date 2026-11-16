//! Background programs from the runtime's side: what keeps their VM awake, and the stops the
//! runtime starts itself, for which no action token can be minted (agent deleted or archived,
//! placement changed). A stop is durable until the daemon confirms it: the idle scan retries one
//! that failed, and a sleeping VM runs its stops when it next wakes. An owner row may outlive its
//! programs (an exit, a crash, an agent's own stop); the daemon is asked before such a row can keep
//! a VM awake, and the row goes when no program runs.

use crate::desktop::{AgentInput, AgentOutput, InputError, ProgramDriver};
use crate::driver::DriverError;
use crate::execute::ActionRequest;
use crate::machine::VmState;
use crate::programs::{ProgramOwner, PROGRAM_START_TRACK_S};
use crate::settings::Placement;
use crate::store::{IdleVm, StoreError, VmKey, VmRow};
use tonic::Status;

use super::Lifecycle;

/// VMs read per page of the program sweep.
const SWEEP_PAGE: usize = 100;
/// The input kind that starts a background program.
pub(super) const START_PROGRAM_KIND: &str = "start_program";
/// The input kind that starts a job: a program bounded by its minutes, tracked like a start but
/// never recorded for a replay.
pub(super) const RUN_JOB_KIND: &str = "run_job";
/// The input kind with which an agent stops one of its programs.
pub(super) const STOP_PROGRAM_KIND: &str = "stop_program";
/// A start refused because the agent's programs here must stop.
const PROGRAMS_STOP_DUE: &str = "programs_stop_due";
/// A start refused for now because a pending stop of the agent's programs has not run.
const PROGRAMS_STOP_PENDING: &str = "programs_stop_pending";

/// Whether `vm` is the VM `key` places an agent on.
fn placed_on(vm: &VmRow, key: &VmKey) -> bool {
    vm.kind == key.kind && vm.agent_id == key.agent_id
}

impl Lifecycle {
    /// Stops the due programs of every RUNNING VM, one idle scan's worth: the bound on how long
    /// an archive, delete or placement change can leave a program of a RUNNING VM running.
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

    /// Re-reads the listed `vm` under its tenant and sweeps it when it is RUNNING and unclaimed:
    /// its due stops, its keep-awake checks, then the records of programs that exited cleanly.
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

    /// Stops the programs of every owner on the RUNNING `vm` that must stop. A failure of any
    /// kind is logged and stops nothing more: the next scan or wake tries again. An owner with a
    /// start in flight waits for a later scan, as a stop now could miss that program and forget
    /// the row that tracks it.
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

    /// Whether `owner`'s programs on `vm` must stop: a stop is pending, the agent's settings
    /// place it elsewhere, or it was archived or no longer exists. The placement is read here too
    /// because a settings write and its stop mark are two writes: a lost mark must not lose the
    /// stop.
    pub(super) async fn stop_due(
        &self,
        vm: &VmRow,
        owner: &ProgramOwner,
    ) -> Result<bool, StoreError> {
        Ok(owner.stop_pending || self.must_leave(vm, &owner.agent_id).await?)
    }

    /// Whether `agent_id` may have no programs on `vm`: its settings place it elsewhere, or it was
    /// archived or no longer exists.
    pub(super) async fn must_leave(&self, vm: &VmRow, agent_id: &str) -> Result<bool, StoreError> {
        let settings = self.settings.get(&vm.user_id, agent_id).await?;
        let place = Placement::resolve(&vm.user_id, agent_id, settings);
        if !placed_on(vm, &place.key) {
            return Ok(true);
        }
        self.programs.should_stop(&vm.user_id, agent_id).await
    }

    /// Has the daemon stop `owner`'s programs on `vm`, then forgets `owner` and the record of its
    /// programs there, so no cold boot starts them again. `owner` was read with
    /// no start in flight, so this stop began after every recorded start ended; a start recorded
    /// since has another epoch, even on a row inserted after this one went, and its row stays.
    async fn stop_owner(&self, vm: &VmRow, owner: &ProgramOwner) -> Result<(), DriverError> {
        ProgramDriver::stop_programs(self.desktops.as_ref(), &vm.spec(), &owner.agent_id).await?;
        tracing::info!(vm_id = %vm.id, agent_id = %owner.agent_id, "programs stopped");
        self.forget_agent_keep_awake(vm, &owner.agent_id).await;
        self.cancel_agent_wakes(vm, &owner.agent_id).await;
        self.forget_agent_programs(vm, &owner.agent_id).await;
        match self.programs.forget_owner(owner).await {
            Ok(()) => tracing::info!(table = "vm_program_owner", vm_id = %vm.id,
                agent_id = %owner.agent_id, reason = "owner_stopped", "program record deleted"),
            // The row stays; the next stop of it is a no-op on the daemon.
            Err(e) => {
                tracing::warn!(error = %e, vm_id = %vm.id, "stopped program owner not forgotten");
            }
        }
        Ok(())
    }

    /// Whether the RUNNING `vm` stays awake: an owner of programs on it that keeps them has an
    /// unfinished task and a running program, or a running program whose keep-awake check time
    /// still holds ([`Self::keep_awake_holds`]), or a pending program wake holds it
    /// ([`Self::wake_holds`]). An owner whose programs must stop never counts. A
    /// read that fails keeps the VM awake for this scan, so a database hiccup never freezes a
    /// program mid-task. Called only for a VM whose idle timer ran out.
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

    /// Whether `owner` may still have programs on `vm`. Asks the daemon, and forgets `owner` when
    /// none runs, unless a start in flight may yet add one. A daemon that does not answer counts
    /// as yes and the row stays for the next scan; the hold it causes ends with the owner's
    /// unfinished task, because that is read first. Epoch-guarded: a start recorded since keeps
    /// the row.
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

    /// What an answered program input means for the record of `agent_id` on `vm`. A start is a
    /// `start_program` or a `run_job`. A start the
    /// daemon answered, even with an error, can land no more, so it ends; one with no answer (a
    /// dropped connection, a deadline: [`InputError::Driver`]) may have run, so it stays in flight
    /// until its mark expires. A start the daemon refused or failed, or a stop it carried out, may
    /// have ended the agent's last program, but the row is per agent and others may run, so it goes
    /// only when the daemon lists none; if it cannot tell, the idle scan decides later. The
    /// program's durable record follows the same answer ([`Self::settle_vm_program`]); a job has
    /// none.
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

    /// Forgets the owner row of `agent_id` on `vm` when the daemon lists no program of it.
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

    /// Records a `start_program` or `run_job` of `agent_id` on `vm` before it reaches the daemon,
    /// so no program runs untracked. An agent that may have no programs here is refused (`programs_stop_due`):
    /// its program would only be stopped again. A stop still pending for the agent here runs
    /// first, or the new program would fall to it; when it fails, or another start holds it back,
    /// the start answers `UNAVAILABLE`, which leaves the decision free to retry. The mark is timed
    /// from after that stop, which may take a minute: it must outlast the send that follows it.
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

    /// Runs a stop still pending for `agent_id` on `vm`, if any, for [`Self::track_program_start`].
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

    /// Marks every program of the deleted `agent_id` for stopping, on any VM and in any state, so
    /// the stops outlive the agent. The next scan or wake carries them out.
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

    /// Marks `agent_id`'s programs on every VM `place` no longer names. The settings are already
    /// saved, so a failure is only logged: [`Self::stop_due`] finds the moved agent anyway.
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

    /// Forgets the owners of `vm`, which just cold-booted: its programs are gone, so a pending stop
    /// has nothing left to do, and marks its recorded programs due to start again once it is
    /// RUNNING ([`Self::replay_programs`]), which tracks them anew. `vm` is the row this caller last
    /// held: when the row has moved on nothing is forgotten, as the owners may be of another
    /// holder's guest. Failing to, or leaving the owners for that reason, costs a no-op stop at
    /// worst. Its pending program wakes are marked restarted, for the sweep to fire
    /// (`vm_restarted`): their programs ended.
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

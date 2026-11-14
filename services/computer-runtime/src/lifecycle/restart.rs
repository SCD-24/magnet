//! `RestartToApply`: a cold boot the user asks for, so that the agent's stored size applies, and
//! the view of the agent's VM that tells them whether it would hurt anything. The checks cover
//! every agent on the VM: the agents with a `computer.desktop` row, those with a
//! `computer.vm_program_owner` row, and the owner of an isolated VM. Work that starts between the
//! last check and the reset's claim is not seen.

use std::collections::BTreeSet;
use std::sync::Arc;

use tonic::Status;

use crate::control::ControlState;
use crate::machine::{VmKind, VmState};
use crate::settings::Settings;
use crate::size::{SizeLimits, VmSize};
use crate::store::{StoreError, VmKey, VmRow};

use super::reset::ResetClaim;
use super::{conflict, Lifecycle, MAX_ATTEMPTS};

/// Refused: the user holds the input of an agent on the VM, or a handoff or request is pending.
const RESTART_INPUT_HELD: &str = "restart_input_held";
/// Refused: an agent on the VM has an unfinished task.
const RESTART_TASKS_UNFINISHED: &str = "restart_tasks_unfinished";
/// Refused: programs run on the VM, or the daemon cannot say, and the caller did not confirm.
const RESTART_PROGRAMS_RUNNING: &str = "restart_programs_running";
/// Refused: the VM is already starting (a restart, reset or start is booting it).
const RESTART_IN_PROGRESS: &str = "restart_in_progress";

/// What a restart was asked for.
#[derive(Debug, Clone, Copy)]
struct Ask {
    /// Restart even though programs run on the VM.
    confirm_stop_programs: bool,
    /// Cold-boot on a fresh system disk.
    fresh_system_disk: bool,
}

/// The settings of an agent with what its VM and deployment add to them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingsView {
    /// The stored settings.
    pub settings: Settings,
    /// The deployment's default and largest size.
    pub limits: SizeLimits,
    /// What the agent's VM last cold-booted at, when known.
    pub booted: Option<VmSize>,
    /// Whether programs run on the agent's VM, for any agent; true when the daemon cannot say.
    /// Always false when the view was built without asking the daemon.
    pub programs_running: bool,
    /// How many agents are on the agent's VM; 0 when it does not exist.
    pub agents_on_vm: u32,
}

impl Lifecycle {
    /// `settings` of `agent_id` with the facts of the VM they place it on. Only with `ask_daemon`
    /// does it check the programs, which dials the daemon and may drop an idle owner row; without
    /// it the view reads the store alone and `programs_running` is false.
    pub async fn settings_view(
        &self,
        user_id: &str,
        agent_id: &str,
        settings: Settings,
        ask_daemon: bool,
    ) -> Result<SettingsView, Status> {
        let place = crate::settings::Placement::resolve(user_id, agent_id, settings);
        let mut view = self.bare_view(settings);
        if let Some(row) = self.store.get(&place.key).await? {
            let agents = self.agents_on_vm(&row).await?;
            view.agents_on_vm = u32::try_from(agents.len()).unwrap_or(u32::MAX);
            if ask_daemon {
                view.programs_running = self.programs_running(&row).await?;
            }
            view.booted = row.booted;
        }
        Ok(view)
    }

    /// The view a committed save answers with: [`Self::settings_view`] without asking the daemon,
    /// or, when that cannot be read, `settings` with the deployment's limits alone (and a
    /// warning). The save stands either way, so the view never turns it into an error.
    pub async fn saved_settings_view(
        &self,
        user_id: &str,
        agent_id: &str,
        settings: Settings,
    ) -> SettingsView {
        match self.settings_view(user_id, agent_id, settings, false).await {
            Ok(view) => view,
            Err(e) => {
                tracing::warn!(error = %e, agent_id, "settings saved; their vm facts are unreadable");
                self.bare_view(settings)
            }
        }
    }

    /// `settings` with the deployment's limits and no VM facts.
    fn bare_view(&self, settings: Settings) -> SettingsView {
        SettingsView {
            settings,
            limits: self.driver.size_limits(),
            booted: None,
            programs_running: false,
            agents_on_vm: 0,
        }
    }

    /// [`Self::restart_agent_detached`] on the system disk the VM has.
    pub async fn restart_detached(
        self: &Arc<Self>,
        user_id: String,
        agent_id: String,
        confirm_stop_programs: bool,
    ) -> Result<VmRow, Status> {
        self.restart_agent_detached(user_id, agent_id, confirm_stop_programs, false)
            .await
    }

    /// [`Self::restart_to_apply`] for the RPC: answers the claimed, STARTING row once the checks
    /// passed and the reset is claimed, and leaves the boot to its own task. The checks and the
    /// claim run on their own task too: dropping the caller never drops a driver call that holds
    /// the VM's claim, least of all one growing its volume. With `fresh_system_disk` the boot
    /// uses a fresh system disk ([`Self::claim_restart_of`]).
    pub async fn restart_agent_detached(
        self: &Arc<Self>,
        user_id: String,
        agent_id: String,
        confirm_stop_programs: bool,
        fresh_system_disk: bool,
    ) -> Result<VmRow, Status> {
        let ask = Ask {
            confirm_stop_programs,
            fresh_system_disk,
        };
        self.detach_restart(user_id, Some(agent_id), ask).await
    }

    /// `RestartSharedComputer`: [`Self::restart_agent_detached`] of the user's shared VM, named by
    /// the user alone. No agent need be on it and no agent's size failure is cleared. `NOT_FOUND`
    /// (`vm_not_found`) when the user has no shared VM.
    pub async fn restart_shared_detached(
        self: &Arc<Self>,
        user_id: String,
        confirm_stop_programs: bool,
        fresh_system_disk: bool,
    ) -> Result<VmRow, Status> {
        let ask = Ask {
            confirm_stop_programs,
            fresh_system_disk,
        };
        self.detach_restart(user_id, None, ask).await
    }

    /// Claims the restart of `agent_id`'s VM, or of the user's shared VM without one, on a task
    /// of its own, answers the STARTING row and boots it on a second task.
    async fn detach_restart(
        self: &Arc<Self>,
        user_id: String,
        agent_id: Option<String>,
        ask: Ask,
    ) -> Result<VmRow, Status> {
        let this = Arc::clone(self);
        tokio::spawn(async move {
            let agent = agent_id.as_deref();
            let (starting, was_running) = this.claim_restart(&user_id, agent, ask).await?;
            let claimed = starting.clone();
            tokio::spawn(async move {
                let agent = agent_id.as_deref();
                this.boot_restart(claimed, was_running, agent).await
            });
            Ok(starting)
        })
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "restart task failed");
            Status::internal("restart_failed")
        })?
    }

    /// Cold-boots the VM the agent's settings place it on, after every check passed, and clears
    /// any recorded size failure so the stored size is tried again ([`Self::claim_restart_of`]).
    pub async fn restart_to_apply(
        &self,
        user_id: &str,
        agent_id: &str,
        confirm_stop_programs: bool,
    ) -> Result<VmRow, Status> {
        let ask = Ask {
            confirm_stop_programs,
            fresh_system_disk: false,
        };
        let (starting, was_running) = self.claim_restart(user_id, Some(agent_id), ask).await?;
        self.boot_restart(starting, was_running, Some(agent_id))
            .await
    }

    /// Boots the reset-claimed `starting` and logs how it went; `was_running` (the VM was RUNNING
    /// before the claim) syncs its guest's filesystems first.
    async fn boot_restart(
        &self,
        starting: VmRow,
        was_running: bool,
        agent_id: Option<&str>,
    ) -> Result<VmRow, Status> {
        let restarted = self.boot_reset_syncing(starting, was_running).await;
        match &restarted {
            Ok(row) => tracing::info!(vm_id = %row.id, agent_id, "restarted to apply the size"),
            Err(e) => tracing::warn!(error = %e, agent_id, "restart to apply failed"),
        }
        restarted
    }

    /// [`Self::claim_restart_of`] the VM `agent_id`'s settings place it on, or, without an agent,
    /// the user's shared VM.
    async fn claim_restart(
        &self,
        user_id: &str,
        agent_id: Option<&str>,
        ask: Ask,
    ) -> Result<(VmRow, bool), Status> {
        let key = match agent_id {
            Some(agent) => self.place(user_id, agent).await?.key,
            None => VmKey {
                user_id: user_id.to_owned(),
                kind: VmKind::Shared,
                agent_id: None,
            },
        };
        self.claim_restart_of(&key, agent_id, ask).await
    }

    /// Checks a restart of the VM `key` and claims its reset; no driver call is made. With an
    /// agent, that agent must be on the VM and its recorded size failure is cleared. A row that
    /// moves during the checks is judged again, up to `MAX_ATTEMPTS` times, then answers
    /// `ABORTED`. `NOT_FOUND` (`vm_not_found`) when the VM does not exist or the agent is not on
    /// it, as with an agent of another user: nothing boots. `FAILED_PRECONDITION`
    /// (`restart_in_progress`) while the VM is STARTING under a live claim, so a second click
    /// never boots it again. With `fresh_system_disk` the claimed row asks for a fresh system
    /// disk before its boot starts, as a reset does, so a boot that fails leaves the ask set.
    /// Also tells whether the VM was RUNNING before the claim, so its boot syncs the guest first.
    async fn claim_restart_of(
        &self,
        key: &VmKey,
        agent_id: Option<&str>,
        ask: Ask,
    ) -> Result<(VmRow, bool), Status> {
        for _ in 0..MAX_ATTEMPTS {
            let row = self.status(key).await?;
            let agents = self.agents_on_vm(&row).await?;
            if agent_id.is_some_and(|agent| !agents.contains(agent)) {
                return Err(Status::not_found("vm_not_found"));
            }
            if self.booting(&row) {
                return Err(Status::failed_precondition(RESTART_IN_PROGRESS));
            }
            self.check_restart(&row, &agents, ask.confirm_stop_programs)
                .await?;
            if let Some(agent) = agent_id {
                self.settings
                    .set_size_failure(&key.user_id, agent, None)
                    .await?;
            }
            let claim = self.claim_reset_noting_running(key, Some(row.version));
            if let (ResetClaim::Claimed(starting), was_running) = claim.await? {
                return Ok((self.fresh_if_asked(starting, ask).await, was_running));
            }
        }
        Err(conflict())
    }

    /// The reset-claimed `starting`, asking for a fresh system disk when `ask` does.
    async fn fresh_if_asked(&self, starting: VmRow, ask: Ask) -> VmRow {
        if ask.fresh_system_disk {
            self.distrust_root(starting).await
        } else {
            starting
        }
    }

    /// Whether `vm` is STARTING under a live claim: a restart, reset or start is booting it.
    fn booting(&self, vm: &VmRow) -> bool {
        let now = self.clock.now_secs();
        vm.state == VmState::Starting && vm.pending.is_some_and(|p| p.live(now))
    }

    /// `FAILED_PRECONDITION` when a cold boot of `vm` would hurt the work of one of `agents`. A
    /// pending program wake counts as a running program: the boot would end its program.
    pub(super) async fn check_restart(
        &self,
        vm: &VmRow,
        agents: &BTreeSet<String>,
        confirm_stop_programs: bool,
    ) -> Result<(), Status> {
        for agent in agents {
            let lock = self.control.get(&vm.user_id, agent).await?;
            if lock.state != ControlState::Agent {
                return Err(Status::failed_precondition(RESTART_INPUT_HELD));
            }
        }
        for agent in agents {
            if self
                .programs
                .has_unfinished_task(&vm.user_id, agent)
                .await?
            {
                return Err(Status::failed_precondition(RESTART_TASKS_UNFINISHED));
            }
        }
        if !confirm_stop_programs
            && (self.programs_running(vm).await? || self.program_wakes_pending(vm).await?)
        {
            return Err(Status::failed_precondition(RESTART_PROGRAMS_RUNNING));
        }
        Ok(())
    }

    /// Every agent on `vm`: its desktops, its program owners and the owner of an isolated VM.
    pub(super) async fn agents_on_vm(&self, vm: &VmRow) -> Result<BTreeSet<String>, StoreError> {
        let mut agents: BTreeSet<String> =
            self.store.desktop_agents(vm).await?.into_iter().collect();
        let owners = self.programs.owners(vm).await?;
        agents.extend(owners.into_iter().map(|o| o.agent_id));
        agents.extend(vm.agent_id.clone());
        Ok(agents)
    }

    /// Whether programs run on `vm`, asking the daemon as the idle scan does. A VM that is not
    /// RUNNING cannot be asked, so its recorded owners count as running.
    pub(super) async fn programs_running(&self, vm: &VmRow) -> Result<bool, StoreError> {
        let owners = self.programs.owners(vm).await?;
        if owners.is_empty() {
            return Ok(false);
        }
        if vm.state != VmState::Running {
            return Ok(true);
        }
        for owner in &owners {
            if self.still_has_programs(vm, owner).await {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

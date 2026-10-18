//! The lifecycle orchestrator: state machine + driver + store + clock.
//!
//! Concurrency model: every state change is a compare-and-set on the row's `version`. A
//! caller that loses the race re-reads and acts on the winner's state, so concurrent callers
//! never both start (or both wake) one VM.

// `tonic::Status` is the error type of every gRPC-facing call.
#![allow(clippy::result_large_err)]

use std::sync::Arc;

use tonic::Status;

use crate::clock::Clock;
use crate::config::DEFAULT_DECISION_TTL_SECS;
use crate::control::{Control, ControlSink, ControlState, LockStore, MemLockStore};
use crate::desktop::{
    DesktopDriver, DesktopHandle, DesktopSpec, DesktopStream, FakeDesktopDriver, InputError,
};
use crate::driver::{DriverError, VmDriver};
use crate::execute::{ActionRequest, ActionStore, Claim, Input, Outcome};
use crate::machine::{next, Transition, VmKind, VmState};
use crate::settings::{version_conflict, Change, MemSettings, Placement, Settings, SettingsStore};
use crate::store::{shared_access, DesktopRow, DesktopState, NewVm, VmKey, VmRow, VmStore};

/// How many times a call re-reads after losing a race before giving up.
const MAX_ATTEMPTS: usize = 5;

/// Drives VM lifecycle transitions.
pub struct Lifecycle {
    pub(crate) store: Arc<dyn VmStore>,
    pub(crate) driver: Arc<dyn VmDriver>,
    pub(crate) clock: Arc<dyn Clock>,
    settings: Arc<dyn SettingsStore>,
    desktops: Arc<dyn DesktopDriver>,
    image_version: String,
    locks: Arc<dyn LockStore>,
    /// The control lock service; in memory until [`Lifecycle::with_locks`] supplies a store.
    pub control: Arc<Control>,
    /// Where executed decisions are recorded; `ExecuteComputerAction` needs it.
    actions: Option<Arc<dyn ActionStore>>,
    /// How many seconds an ALLOW decision may be executed after it was made.
    decision_ttl: i64,
}

/// Pushes lock changes to the VM daemon that hosts the agent's desktop.
struct DaemonGate {
    store: Arc<dyn VmStore>,
    desktops: Arc<dyn DesktopDriver>,
}

#[async_trait::async_trait]
impl ControlSink for DaemonGate {
    async fn changed(&self, user_id: &str, agent_id: &str, state: ControlState) {
        let keys = [
            VmKey {
                user_id: user_id.to_string(),
                kind: VmKind::Isolated,
                agent_id: Some(agent_id.to_string()),
            },
            VmKey {
                user_id: user_id.to_string(),
                kind: VmKind::Shared,
                agent_id: None,
            },
        ];
        for key in keys {
            let vm = match self.store.get(&key).await {
                Ok(Some(vm)) if vm.state == VmState::Running => vm,
                Ok(_) => continue,
                Err(e) => {
                    tracing::warn!(error = %e, "lock not pushed to the vm daemon");
                    return;
                }
            };
            // A VM without this agent's desktop has nothing to gate; the lock is pushed again
            // when the desktop starts.
            if !matches!(self.store.desktop(&vm, agent_id).await, Ok(Some(_))) {
                continue;
            }
            if let Err(e) = self
                .desktops
                .set_control(&vm.spec(), agent_id, state.blocks_agent())
                .await
            {
                tracing::warn!(error = %e, vm_id = %vm.id, "lock not pushed to the vm daemon");
            }
        }
    }
}

fn driver_status(e: &DriverError) -> Status {
    tracing::error!(error = %e, "driver failure");
    Status::unavailable("driver_failed")
}

fn conflict() -> Status {
    Status::aborted("concurrent_update")
}

impl Lifecycle {
    /// Creates the orchestrator; new and reset VMs boot from `image_version`.
    #[must_use]
    pub fn new(
        store: Arc<dyn VmStore>,
        driver: Arc<dyn VmDriver>,
        clock: Arc<dyn Clock>,
        image_version: String,
    ) -> Self {
        let locks: Arc<dyn LockStore> = Arc::new(MemLockStore::new());
        let desktops: Arc<dyn DesktopDriver> = Arc::new(FakeDesktopDriver::new());
        let control = Self::wire(&locks, &clock, &store, &desktops);
        Self {
            store,
            driver,
            clock,
            settings: Arc::new(MemSettings::default()),
            desktops,
            image_version,
            locks,
            control,
            actions: None,
            decision_ttl: DEFAULT_DECISION_TTL_SECS,
        }
    }

    /// Enables `ExecuteComputerAction`, re-checking decisions through `actions`.
    #[must_use]
    pub fn with_actions(mut self, actions: Arc<dyn ActionStore>) -> Self {
        self.actions = Some(actions);
        self
    }

    /// Sets how long an ALLOW decision stays executable.
    #[must_use]
    pub fn with_decision_ttl(mut self, secs: i64) -> Self {
        self.decision_ttl = secs;
        self
    }

    fn wire(
        locks: &Arc<dyn LockStore>,
        clock: &Arc<dyn Clock>,
        store: &Arc<dyn VmStore>,
        desktops: &Arc<dyn DesktopDriver>,
    ) -> Arc<Control> {
        Arc::new(
            Control::new(locks.clone(), clock.clone()).with_sink(Arc::new(DaemonGate {
                store: store.clone(),
                desktops: desktops.clone(),
            })),
        )
    }

    /// Reads and saves agent computer settings in `settings` (the default is process-local
    /// memory that treats every agent as owned).
    #[must_use]
    pub fn with_settings(mut self, settings: Arc<dyn SettingsStore>) -> Self {
        self.settings = settings;
        self
    }

    /// Persists control locks in `locks` (the default is process-local memory).
    #[must_use]
    pub fn with_locks(mut self, locks: Arc<dyn LockStore>) -> Self {
        self.locks = locks;
        self.control = Self::wire(&self.locks, &self.clock, &self.store, &self.desktops);
        self
    }

    /// Replaces the control service (tests that need other timers).
    #[must_use]
    pub fn with_control(mut self, control: Arc<Control>) -> Self {
        self.control = control;
        self
    }

    /// Uses `desktops` to start and stop agent desktops (the default is the in-memory fake).
    #[must_use]
    pub fn with_desktops(mut self, desktops: Arc<dyn DesktopDriver>) -> Self {
        self.desktops = desktops;
        self.control = Self::wire(&self.locks, &self.clock, &self.store, &self.desktops);
        self
    }

    /// The settings of `agent_id`; the defaults (shared VM, version 0) when none were saved.
    pub async fn settings(&self, user_id: &str, agent_id: &str) -> Result<Settings, Status> {
        Ok(self.settings.get(user_id, agent_id).await?)
    }

    /// Saves the settings of `agent_id` and appends one `computer.settings_changed` event.
    /// `ABORTED` (`version_conflict`) when `change.expected_version` is stale;
    /// `PERMISSION_DENIED` when `user_id` does not own the agent. `shared_enabled` is honoured
    /// at once by shared-folder calls and `GetStatus`; the VM row and the desktop mount follow
    /// at the next wake or `ensure_desktop`.
    pub async fn update_settings(
        &self,
        user_id: &str,
        agent_id: &str,
        change: &Change,
    ) -> Result<Settings, Status> {
        let now = self.clock.now_secs();
        self.settings
            .save(user_id, agent_id, change, now)
            .await?
            .ok_or_else(version_conflict)
    }

    /// Where `agent_id`'s desktop lives, from its settings: the user's shared VM unless the
    /// agent is isolated. A settings read failure fails the call (never a guessed VM).
    pub async fn place(&self, user_id: &str, agent_id: &str) -> Result<Placement, Status> {
        let settings = self.settings(user_id, agent_id).await?;
        Ok(Placement::resolve(user_id, agent_id, settings))
    }

    /// Whether an isolated VM for `key` mounts /shared, per its agent's settings. Shared VMs
    /// keep `shared_enabled` false: they always have the folder.
    async fn wants_shared(&self, key: &VmKey) -> Result<bool, Status> {
        match (&key.kind, &key.agent_id) {
            (VmKind::Isolated, Some(agent)) => {
                Ok(self.settings(&key.user_id, agent).await?.shared_enabled)
            }
            _ => Ok(false),
        }
    }

    /// Whether `agent_id` has /shared on `vm` right now: always on a shared VM, else per its
    /// live `shared_enabled` setting.
    pub async fn shared_access(&self, vm: &VmRow, agent_id: &str) -> Result<bool, Status> {
        Ok(shared_access(self.store.as_ref(), vm, agent_id).await?)
    }

    /// Brings up `agent_id`'s desktop on the VM for `key` and records it in `computer.desktop`
    /// as `active`. The VM must be RUNNING; an isolated VM only hosts its own agent. The
    /// display number is allocated once per agent and VM and stays stable across restarts.
    pub async fn ensure_desktop(
        &self,
        key: &VmKey,
        agent_id: &str,
    ) -> Result<(DesktopRow, DesktopHandle), Status> {
        let mut vm = self.running_vm(key, agent_id).await?;
        // The live setting decides the mount, not the value cached on the VM row at its last wake.
        let shared = shared_access(self.store.as_ref(), &vm, agent_id).await?;
        self.apply_shared(&mut vm, shared).await?;
        let desktop = self.store.open_desktop(&vm, agent_id).await?;
        let spec = DesktopSpec {
            agent_id: agent_id.to_string(),
            display: desktop.display,
            shared_enabled: shared,
        };
        match self.desktops.ensure(&vm.spec(), &spec).await {
            Ok(handle) => {
                // A restarted daemon forgot who holds the lock.
                self.control.resync(&vm.user_id, agent_id).await;
                Ok((desktop, handle))
            }
            Err(e) => {
                self.close_desktop_best_effort(&vm, agent_id).await;
                Err(driver_status(&e))
            }
        }
    }

    /// Carries out `input` on the agent's desktop, but only after re-checking the Policy Guard's
    /// decision: it must be an unexpired ALLOW for exactly this action, not executed before, and
    /// the user must not hold the input lock. The VM is placed from the agent's settings and
    /// woken if needed. A refusal executes nothing and is audited; a decision is consumed once
    /// claimed, even if the desktop then fails. A decision that already executed is not run
    /// again: the call answers `Outcome::Replayed` with the recorded summary.
    pub async fn execute_action(
        &self,
        req: &ActionRequest,
        input: &Input,
    ) -> Result<Outcome, Status> {
        let actions = self
            .actions
            .as_ref()
            .ok_or_else(|| Status::unavailable("actions_unavailable"))?;
        let held = self
            .control
            .get(&req.user_id, &req.agent_id)
            .await?
            .state
            .blocks_agent();
        let now = self.clock.now_secs();
        match actions.claim(req, held, now, self.decision_ttl).await? {
            Ok(Claim::Run) => {}
            Ok(Claim::Executed(summary)) => return Ok(Outcome::Replayed(summary)),
            Err(reason) => return Err(reason.status()),
        }
        let done = self.perform(req, input).await;
        let at = self.clock.now_secs();
        if let Err(e) = actions.finish(req, done.is_ok(), at).await {
            tracing::error!(error = %e, decision_id = %req.decision_id, "action audit not recorded");
        }
        done.map(|()| Outcome::Executed)
    }

    /// Wakes the agent's VM and desktop, then forwards `input` to the daemon.
    async fn perform(&self, req: &ActionRequest, input: &Input) -> Result<(), Status> {
        let place = self.place(&req.user_id, &req.agent_id).await?;
        let vm = self.ensure_running(&place.key).await?;
        if vm.state != VmState::Running {
            return Err(Status::failed_precondition("vm_not_running"));
        }
        let (desktop, _) = self.ensure_desktop(&place.key, &req.agent_id).await?;
        self.store.touch(&vm, self.clock.now_secs()).await?;
        self.desktops
            .agent_input(
                &vm.spec(),
                &req.agent_id,
                desktop.display,
                input.kind,
                &input.args,
            )
            .await
            .map_err(|e| match e {
                InputError::HeldByUser => Status::failed_precondition("control_held_by_user"),
                InputError::Rejected => Status::invalid_argument("input_rejected"),
                InputError::Driver(e) => driver_status(&e),
            })
    }

    /// Opens a byte relay to `agent_id`'s desktop on the VM for `key`, starting the desktop if
    /// needed. The VM must be RUNNING (`FAILED_PRECONDITION` otherwise); opening counts as VM
    /// activity so the idle loop does not pause a VM someone just opened.
    pub async fn open_stream(&self, key: &VmKey, agent_id: &str) -> Result<DesktopStream, Status> {
        self.ensure_desktop(key, agent_id).await?;
        let vm = self.running_vm(key, agent_id).await?;
        self.store.touch(&vm, self.clock.now_secs()).await?;
        self.desktops
            .open_stream(&vm.spec(), agent_id)
            .await
            .map_err(|e| driver_status(&e))
    }

    /// Stops `agent_id`'s desktop and records it as `closed`. Idempotent; `NOT_FOUND` when the
    /// agent never had a desktop on that VM.
    pub async fn stop_desktop(&self, key: &VmKey, agent_id: &str) -> Result<DesktopRow, Status> {
        let vm = self.running_vm(key, agent_id).await?;
        let Some(desktop) = self.store.desktop(&vm, agent_id).await? else {
            return Err(Status::not_found("desktop_not_found"));
        };
        self.desktops
            .stop(&vm.spec(), agent_id)
            .await
            .map_err(|e| driver_status(&e))?;
        self.store
            .set_desktop_state(&vm, agent_id, DesktopState::Closed)
            .await?;
        Ok(DesktopRow {
            state: DesktopState::Closed,
            ..desktop
        })
    }

    /// The RUNNING VM a desktop of `agent_id` may live in.
    async fn running_vm(&self, key: &VmKey, agent_id: &str) -> Result<VmRow, Status> {
        if key.kind == VmKind::Isolated && key.agent_id.as_deref() != Some(agent_id) {
            return Err(Status::invalid_argument(
                "agent_id must own the isolated vm",
            ));
        }
        let vm = self.status(key).await?;
        if vm.state != VmState::Running {
            return Err(Status::failed_precondition("vm_not_running"));
        }
        Ok(vm)
    }

    /// A failed start must not leave the row claiming an active desktop.
    async fn close_desktop_best_effort(&self, vm: &VmRow, agent_id: &str) {
        if let Err(e) = self
            .store
            .set_desktop_state(vm, agent_id, DesktopState::Closed)
            .await
        {
            tracing::error!(error = %e, vm_id = %vm.id, "could not record desktop failure");
        }
    }

    /// Creates the VM if there is none, or wakes it from PAUSED or HIBERNATED. Idempotent
    /// while STARTING or RUNNING; FAILED and ARCHIVED VMs must be reset.
    pub async fn ensure_running(&self, key: &VmKey) -> Result<VmRow, Status> {
        let wants_shared = self.wants_shared(key).await?;
        for _ in 0..MAX_ATTEMPTS {
            let now = self.clock.now_secs();
            let Some(row) = self.store.get(key).await? else {
                next(None, Transition::Create)?;
                let new = NewVm {
                    id: ulid::Ulid::new().to_string(),
                    key: key.clone(),
                    image_version: self.image_version.clone(),
                };
                // `None`: a concurrent caller created it first; act on theirs.
                let Some(mut created) = self.store.create(&new, now).await? else {
                    continue;
                };
                self.apply_shared(&mut created, wants_shared).await?;
                let started = self.driver.start(&created.spec()).await;
                return self.complete_start(created, started).await;
            };
            if matches!(row.state, VmState::Starting | VmState::Running) {
                self.store.touch(&row, now).await?;
                return Ok(row);
            }
            let to = next(Some(row.state), Transition::Wake)?;
            // Settings changed since the last wake take effect now.
            let mut row = row;
            self.apply_shared(&mut row, wants_shared).await?;
            // Claim the wake first so only one caller drives the machine.
            let Some(woke) = self
                .store
                .transition(&row, to, Transition::Wake.as_str(), now, true)
                .await?
            else {
                continue;
            };
            let spec = woke.spec();
            let res = if row.state == VmState::Paused {
                self.driver.resume(&spec).await
            } else {
                self.driver.restore(&spec).await
            };
            return match res {
                Ok(()) => Ok(woke),
                Err(e) => Err(self.mark_failed(&woke, &e).await),
            };
        }
        Err(conflict())
    }

    /// Makes `row` mount /shared or not, as its agent's settings say.
    /// Only isolated VMs carry the flag; a lost version race re-reads the row and retries.
    async fn apply_shared(&self, row: &mut VmRow, wants_shared: bool) -> Result<(), Status> {
        if row.kind != VmKind::Isolated {
            return Ok(());
        }
        for _ in 0..MAX_ATTEMPTS {
            if row.shared_enabled == wants_shared {
                return Ok(());
            }
            let now = self.clock.now_secs();
            if let Some(updated) = self
                .store
                .set_shared_enabled(row, wants_shared, now)
                .await?
            {
                *row = updated;
                return Ok(());
            }
            *row = self
                .store
                .get_by_id(&row.user_id, &row.id)
                .await?
                .ok_or_else(|| Status::not_found("vm_not_found"))?;
        }
        Err(conflict())
    }

    /// The VM for `key`; `NOT_FOUND` when it was never started.
    pub async fn status(&self, key: &VmKey) -> Result<VmRow, Status> {
        self.store
            .get(key)
            .await?
            .ok_or_else(|| Status::not_found("vm_not_found"))
    }

    /// Puts the VM to sleep one step: RUNNING to PAUSED, or PAUSED to HIBERNATED.
    pub async fn sleep(&self, key: &VmKey) -> Result<VmRow, Status> {
        let row = self.status(key).await?;
        let t = if row.state == VmState::Paused {
            Transition::Hibernate
        } else {
            Transition::Pause
        };
        self.advance(&row, t).await
    }

    /// Rebuilds the VM from its image (any state to STARTING); the /shared volume is kept.
    pub async fn reset(&self, key: &VmKey) -> Result<VmRow, Status> {
        let mut row = self.status(key).await?;
        let to = next(Some(row.state), Transition::Reset)?;
        let wants_shared = self.wants_shared(key).await?;
        self.apply_shared(&mut row, wants_shared).await?;
        let now = self.clock.now_secs();
        let Some(starting) = self
            .store
            .transition(&row, to, Transition::Reset.as_str(), now, true)
            .await?
        else {
            return Err(conflict());
        };
        let rebuilt = self.driver.reset(&starting.spec()).await;
        self.complete_start(starting, rebuilt).await
    }

    /// Applies a sleep-direction edge (`Pause`, `Hibernate` or `Archive`): runs the driver
    /// operation, then records the new state. A driver failure leaves the state unchanged.
    pub async fn advance(&self, row: &VmRow, t: Transition) -> Result<VmRow, Status> {
        let to = next(Some(row.state), t)?;
        let spec = row.spec();
        let done = match t {
            Transition::Pause => self.driver.pause(&spec).await,
            Transition::Hibernate => self.driver.hibernate(&spec).await,
            _ => Ok(()),
        };
        done.map_err(|e| driver_status(&e))?;
        let now = self.clock.now_secs();
        self.store
            .transition(row, to, t.as_str(), now, false)
            .await?
            .ok_or_else(conflict)
    }

    /// Finishes a start or reset: STARTING to RUNNING, or STARTING to FAILED on a driver error.
    async fn complete_start(
        &self,
        starting: VmRow,
        driven: Result<(), DriverError>,
    ) -> Result<VmRow, Status> {
        if let Err(e) = driven {
            return Err(self.mark_failed(&starting, &e).await);
        }
        let to = next(Some(starting.state), Transition::Started)?;
        let now = self.clock.now_secs();
        match self
            .store
            .transition(&starting, to, Transition::Started.as_str(), now, true)
            .await?
        {
            Some(running) => Ok(running),
            // A concurrent reset or failure moved it on; report where it is now.
            None => self
                .store
                .get_by_id(&starting.user_id, &starting.id)
                .await?
                .ok_or_else(|| Status::not_found("vm_not_found")),
        }
    }

    /// Records a driver failure as FAILED (best effort) and returns the status to report.
    async fn mark_failed(&self, row: &VmRow, cause: &DriverError) -> Status {
        let status = driver_status(cause);
        let Ok(to) = next(Some(row.state), Transition::Fail) else {
            return status;
        };
        let now = self.clock.now_secs();
        if let Err(e) = self
            .store
            .transition(row, to, Transition::Fail.as_str(), now, false)
            .await
        {
            tracing::error!(error = %e, vm_id = %row.id, "could not record vm failure");
        }
        status
    }
}

//! The lifecycle orchestrator: state machine + driver + store + clock.
//!
//! Concurrency model: every state change is a compare-and-set on the row's `version`. A
//! caller that loses the race re-reads and acts on the winner's state, so concurrent callers
//! never both start (or both wake) one VM.
//!
//! Every driver call is bracketed by a claim (`VmRow::pending`): the caller first wins a CAS
//! that records the operation and a deadline (`claim_timeout`), then calls the driver, then
//! settles the row (state change and claim release in one CAS). The row keeps its settled
//! state while the driver runs, so a paused VM being woken still reports paused.
//!
//! A live claim excludes other drivers and other writers of the row: `ensure_running` (unless
//! a start, reset or wake of a VM that is not yet RUNNING is in flight), `sleep`, `reset`,
//! `ensure_desktop`, `open_stream` and the /shared flag answer `UNAVAILABLE` (`vm_busy`),
//! activity is not recorded, and the idle loop skips the VM. `reset` re-reads up to
//! `MAX_ATTEMPTS` times, with a short backoff, first.
//!
//! Lease: the claim is a lease. While its driver call runs, the holder renews it every third
//! of `claim_timeout` (CAS on the version it last wrote). The holder stops at its own
//! `held_until` (the deadline of the last renewal that landed) less a margin, and at once when
//! a renewal finds the row moved on: the driver call is dropped, and while the row is still
//! its own (the version it last wrote, or one carrying a renewal it sent but never saw land)
//! the VM is failed (`diverged`) and the claim released in one write. So a claim
//! expires only when its holder is dead, hung, or has itself stopped. Deadline: a driver call
//! is abandoned after `DEADLINE_LEASES` claim timeouts; the VM is failed (`driver_timeout`)
//! and the claim released in one write. On every exit of a driver call (success, driver
//! error, deadline, lease lost) a row one or more versions on that carries a renewal the
//! holder sent but never saw land is still the holder's: its final write lands on that row.
//!
//! An expired claim therefore means its holder is gone or no longer acting. A STARTING VM's start or reset is
//! taken over (both are idempotent); `reset` may take over any expired claim; `sleep` takes over
//! an expired claim of its own operation. Everything else (`ensure_running`, `sleep` on another
//! operation's claim, the idle sweep) fails the VM with reason `timeout`. A STARTING VM without a
//! claim (an instance from before claims existed) counts as claimed until `claim_timeout` after
//! it started.
//!
//! Diverged: a driver call that succeeded after its lease lapsed finds the row moved on, and
//! its final write loses. The caller re-reads the row, logs a warning (vm id, op, row state,
//! pending op), answers `ABORTED`, and, unless the VM is already FAILED or another claim is
//! live, fails it with reason `diverged`: the machine may not be where the row says, and only
//! a reset (which rebuilds it from its image from any state) recovers it. No further driver call
//! is made. A final write that failed while the claim was still ours is retried, so a call
//! never leaves its claim behind.
//!
//! Actions: `execute_action` answers a replay of an executed decision from the record without
//! touching the VM. Otherwise it wakes the VM through `wake_detached` (on its own task, so a
//! dropped caller never drops a leased driver call) and waits up to `claim_timeout` for it to
//! be RUNNING before it reads the input lock and claims the decision. A VM still not RUNNING
//! then answers `UNAVAILABLE` (`vm_not_ready`) and the decision stays unused and unaudited.
//! The claim, the action and its audit run on their own task too, so a dropped caller never
//! leaves a claimed decision without its audit: a failure before the input is sent releases
//! the claim, anything after it is recorded durably. The three control-free kinds
//! ([`token_verify::input::CONTROL_FREE_KINDS`]) skip the input lock and never start a desktop.

// `tonic::Status` is the error type of every gRPC-facing call.
#![allow(clippy::result_large_err)]

use std::sync::Arc;

use tonic::Status;

use crate::clock::Clock;
use crate::config::{
    KeepAwakeLimits, WakeLimits, DEFAULT_PAUSE_AFTER_SECS, DEFAULT_VM_CLAIM_TIMEOUT_SECS,
};
use crate::control::{Control, LockStore, MemLockStore};
use crate::desktop::{DesktopDriver, FakeDesktopDriver};
use crate::driver::{DriverError, VmDriver};
use crate::execute::{ActionStore, InFlight};
use crate::keep_awake::{KeepAwakeStore, MemKeepAwake};
use crate::machine::VmKind;
use crate::memory::MemWakes;
use crate::metrics::Metrics;
use crate::packages::PackageStore;
use crate::programs::{MemPrograms, ProgramStore};
use crate::settings::{version_conflict, Change, MemSettings, Placement, Settings, SettingsStore};
use crate::store::{shared_access, Pending, VmKey, VmOp, VmRow, VmStore};
use crate::vm_programs::{MemVmPrograms, VmProgramStore};
use crate::wake::WakeStore;

mod action;
mod action_gate;
mod delete;
mod desktop;
mod erase;
mod fence;
mod guest_cache;
mod keep_awake;
mod keep_awake_hold;
mod lease;
mod program_record;
mod programs;
mod ready;
mod reconcile;
mod recover_lost;
mod renew;
mod replay;
mod replay_gate;
mod replay_settle;
mod reset;
mod restart;
mod rollout;
mod scratch_clear;
mod shared_computer;
mod shutdown;
mod size;
mod startup_wake;
mod state;
mod summary;
mod wake;
mod wake_hold;
mod wake_sweep;
mod wake_timing;

use desktop::DaemonGate;

pub(crate) use lease::DEADLINE_LEASES;

pub use erase::{ErasedComputers, ERASURE_NOT_RUNNING, ERASURE_RUNNING};
pub use recover_lost::LOST_VM_RECOVERY_CONCURRENCY;
pub use restart::SettingsView;
pub use rollout::{
    classify_image_versions, log_image_versions, ImageMove, ImageVersionReport,
    IMAGE_MOVES_PER_TICK, IMAGE_MOVE_QUIET_SECS,
};
pub use scratch_clear::ScratchOutcome;
pub use shared_computer::SharedComputer;
pub use shutdown::{ShutdownReport, SHUTDOWN_HIBERNATE_CONCURRENCY};
pub use startup_wake::{REASON_STARTUP_RECORDED_PROGRAMS, STARTUP_WAKE_CONCURRENCY};
pub use wake_timing::WAKE_FINISHED;

/// How many times a call re-reads after losing a race before giving up.
const MAX_ATTEMPTS: usize = 5;
/// Event reason of a VM failed because its claim expired.
pub(crate) const REASON_TIMEOUT: &str = "timeout";
/// Event reason of a RUNNING or PAUSED VM failed because the driver holds no VMM for it.
pub(crate) const REASON_VMM_LOST: &str = "vmm_lost";

/// Drives VM lifecycle transitions. A clone is another handle on the same stores, drivers and
/// in-process state, for work that runs on its own task.
#[derive(Clone)]
pub struct Lifecycle {
    pub(crate) store: Arc<dyn VmStore>,
    pub(crate) driver: Arc<dyn VmDriver>,
    pub(crate) clock: Arc<dyn Clock>,
    settings: Arc<dyn SettingsStore>,
    pub(crate) desktops: Arc<dyn DesktopDriver>,
    image_version: String,
    locks: Arc<dyn LockStore>,
    /// The control lock service; in memory until [`Lifecycle::with_locks`] supplies a store.
    pub control: Arc<Control>,
    /// Where executed decisions are recorded; `ExecuteComputerAction` needs it.
    actions: Option<Arc<dyn ActionStore>>,
    /// The decisions this instance is carrying out, which a retried execute joins.
    in_flight: Arc<InFlight>,
    /// Where a successful `install_packages` records its approved packages; optional.
    pub(crate) packages: Option<Arc<dyn PackageStore>>,
    /// The VMs with a package offer check in flight.
    pub(crate) offering: crate::packages::OfferGate,
    /// Who may have background programs where; in memory until [`Lifecycle::with_programs`].
    programs: Arc<dyn ProgramStore>,
    /// Keep-awake check times of background programs; in memory until
    /// [`Lifecycle::with_keep_awake`].
    pub(crate) keep_awake: Arc<dyn KeepAwakeStore>,
    /// The programs agents started, kept across a cold boot; in memory until
    /// [`Lifecycle::with_vm_programs`].
    vm_programs: Arc<dyn VmProgramStore>,
    /// Bounds of a keep-awake time and the grace of an unanswered check.
    pub(crate) keep_awake_limits: KeepAwakeLimits,
    /// `wake_when` wakes; in memory until [`Lifecycle::with_wakes`].
    pub(crate) wakes: Arc<dyn WakeStore>,
    /// Bounds of `wake_when`: its timeout and the caps on wakes.
    pub(crate) wake_limits: WakeLimits,
    /// How many seconds a VM claim lives without renewal (see the lease in the module doc).
    pub(crate) claim_timeout: i64,
    /// Seconds of inactivity after which the idle loop pauses a RUNNING VM; an automatic
    /// package reinstall paces its activity to it.
    pub(crate) pause_after: i64,
    /// The target image digests read for `off_target`, per VM ([`guest_cache`]).
    digests: Arc<guest_cache::Digests>,
    /// The VMs whose programs are due to start again after a cold boot ([`replay`]).
    replays: replay_gate::ReplayGate,
    /// Scratch clears owed to VMs that were not RUNNING ([`scratch_clear`]).
    scratch: scratch_clear::ScratchClears,
    /// Where bring-up and desktop phase times go; the process registry
    /// ([`crate::metrics::global`]) until [`Lifecycle::with_metrics`].
    pub(crate) metrics: Arc<Metrics>,
}

fn driver_status(e: &DriverError) -> Status {
    tracing::error!(error = %e, "driver failure");
    Status::unavailable("driver_failed")
}

fn conflict() -> Status {
    Status::aborted("concurrent_update")
}

fn vm_busy() -> Status {
    Status::unavailable("vm_busy")
}

fn vm_not_ready() -> Status {
    Status::unavailable("vm_not_ready")
}

impl Lifecycle {
    /// Creates the orchestrator; `image_version` is the target image. Every cold boot (a new VM,
    /// a reset, a restart) boots it, and VMs on another image move onto it only at a safe point
    /// (see the `rollout` module): a sleeping VM at its next wake, a RUNNING one once quiet with
    /// no work on it that a restart would hurt.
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
        let programs = Arc::new(MemPrograms::new(store.clone()));
        let keep_awake = Arc::new(MemKeepAwake::new(store.clone()));
        let wakes = Arc::new(MemWakes::new(store.clone()));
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
            in_flight: Arc::default(),
            packages: None,
            offering: crate::packages::OfferGate::default(),
            programs,
            keep_awake,
            vm_programs: Arc::new(MemVmPrograms::new()),
            keep_awake_limits: KeepAwakeLimits::default(),
            wakes,
            wake_limits: WakeLimits::default(),
            claim_timeout: DEFAULT_VM_CLAIM_TIMEOUT_SECS,
            pause_after: DEFAULT_PAUSE_AFTER_SECS,
            digests: Arc::default(),
            replays: replay_gate::ReplayGate::default(),
            scratch: scratch_clear::ScratchClears::default(),
            metrics: crate::metrics::global().clone(),
        }
    }

    /// Records bring-up and desktop phase times in `metrics` instead of the process registry.
    #[must_use]
    pub fn with_metrics(mut self, metrics: Arc<Metrics>) -> Self {
        self.metrics = metrics;
        self
    }

    /// Sets how long a VM claim lives without renewal.
    #[must_use]
    pub fn with_claim_timeout(mut self, secs: i64) -> Self {
        self.claim_timeout = secs;
        self
    }

    /// Sets the idle pause timeout the automatic package reinstall keeps the VM awake against.
    #[must_use]
    pub fn with_pause_after(mut self, secs: i64) -> Self {
        self.pause_after = secs;
        self
    }

    fn claim_until(&self, op: VmOp, now: i64) -> Pending {
        Pending {
            op,
            until: now + self.claim_timeout,
        }
    }

    /// Enables `ExecuteComputerAction`, re-checking decisions through `actions`.
    #[must_use]
    pub fn with_actions(mut self, actions: Arc<dyn ActionStore>) -> Self {
        self.actions = Some(actions);
        self
    }

    /// Records who may have background programs where in `programs`.
    #[must_use]
    pub fn with_programs(mut self, programs: Arc<dyn ProgramStore>) -> Self {
        self.programs = programs;
        self
    }

    /// Records the programs agents started in `vm_programs`, so they outlive a cold boot.
    #[must_use]
    pub fn with_vm_programs(mut self, vm_programs: Arc<dyn VmProgramStore>) -> Self {
        self.vm_programs = vm_programs;
        self
    }

    /// Records keep-awake check times of background programs in `keep_awake`.
    #[must_use]
    pub fn with_keep_awake(mut self, keep_awake: Arc<dyn KeepAwakeStore>) -> Self {
        self.keep_awake = keep_awake;
        self
    }

    /// Sets the bounds of a keep-awake time and the grace of an unanswered check.
    #[must_use]
    pub fn with_keep_awake_limits(mut self, limits: KeepAwakeLimits) -> Self {
        self.keep_awake_limits = limits;
        self
    }

    /// Records `wake_when` wakes in `wakes`.
    #[must_use]
    pub fn with_wakes(mut self, wakes: Arc<dyn WakeStore>) -> Self {
        self.wakes = wakes;
        self
    }

    /// Sets the bounds of `wake_when`.
    #[must_use]
    pub fn with_wake_limits(mut self, limits: WakeLimits) -> Self {
        self.wake_limits = limits;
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
    /// at the next wake or `ensure_desktop`. A placement change marks the agent's programs on the
    /// VM it left for stopping: the next idle scan or wake stops them. A size outside the
    /// deployment's limits answers `INVALID_ARGUMENT` ([`crate::size::validate`]). A saved size
    /// resets nothing: CPU and memory apply at the next cold boot only.
    pub async fn update_settings(
        &self,
        user_id: &str,
        agent_id: &str,
        change: &Change,
    ) -> Result<Settings, Status> {
        if change.size.is_set() {
            let held = self.settings.get(user_id, agent_id).await?;
            if held.version != change.expected_version {
                return Err(version_conflict());
            }
            let limits = self.driver.size_limits();
            crate::size::validate(&change.size, &held.size, &limits)?;
        }
        let now = self.clock.now_secs();
        let saved = self
            .settings
            .save(user_id, agent_id, change, now)
            .await?
            .ok_or_else(version_conflict)?;
        let place = Placement::resolve(user_id, agent_id, saved);
        self.mark_moved_programs(user_id, agent_id, &place).await;
        Ok(saved)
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
}

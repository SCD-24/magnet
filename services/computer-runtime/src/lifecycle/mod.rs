#![allow(clippy::result_large_err)]

use std::sync::atomic::{AtomicBool, Ordering};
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

const MAX_ATTEMPTS: usize = 5;
pub(crate) const REASON_TIMEOUT: &str = "timeout";
pub(crate) const REASON_VMM_LOST: &str = "vmm_lost";

#[derive(Clone)]
pub struct Lifecycle {
    pub(crate) store: Arc<dyn VmStore>,
    pub(crate) driver: Arc<dyn VmDriver>,
    pub(crate) clock: Arc<dyn Clock>,
    settings: Arc<dyn SettingsStore>,
    pub(crate) desktops: Arc<dyn DesktopDriver>,
    image_version: String,
    locks: Arc<dyn LockStore>,
    pub control: Arc<Control>,
    actions: Option<Arc<dyn ActionStore>>,
    in_flight: Arc<InFlight>,
    pub(crate) packages: Option<Arc<dyn PackageStore>>,
    pub(crate) offering: crate::packages::OfferGate,
    programs: Arc<dyn ProgramStore>,
    pub(crate) keep_awake: Arc<dyn KeepAwakeStore>,
    vm_programs: Arc<dyn VmProgramStore>,
    pub(crate) keep_awake_limits: KeepAwakeLimits,
    pub(crate) wakes: Arc<dyn WakeStore>,
    pub(crate) wake_limits: WakeLimits,
    pub(crate) claim_timeout: i64,
    pub(crate) pause_after: i64,
    digests: Arc<guest_cache::Digests>,
    replays: replay_gate::ReplayGate,
    scratch: scratch_clear::ScratchClears,
    pub(crate) metrics: Arc<Metrics>,
    shutting_down: Arc<AtomicBool>,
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

fn shutting_down() -> Status {
    Status::unavailable("shutting_down")
}

impl Lifecycle {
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
            shutting_down: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn begin_shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
    }

    #[must_use]
    pub fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    #[must_use]
    pub fn with_metrics(mut self, metrics: Arc<Metrics>) -> Self {
        self.metrics = metrics;
        self
    }

    #[must_use]
    pub fn with_claim_timeout(mut self, secs: i64) -> Self {
        self.claim_timeout = secs;
        self
    }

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

    #[must_use]
    pub fn with_actions(mut self, actions: Arc<dyn ActionStore>) -> Self {
        self.actions = Some(actions);
        self
    }

    #[must_use]
    pub fn with_programs(mut self, programs: Arc<dyn ProgramStore>) -> Self {
        self.programs = programs;
        self
    }

    #[must_use]
    pub fn with_vm_programs(mut self, vm_programs: Arc<dyn VmProgramStore>) -> Self {
        self.vm_programs = vm_programs;
        self
    }

    #[must_use]
    pub fn with_keep_awake(mut self, keep_awake: Arc<dyn KeepAwakeStore>) -> Self {
        self.keep_awake = keep_awake;
        self
    }

    #[must_use]
    pub fn with_keep_awake_limits(mut self, limits: KeepAwakeLimits) -> Self {
        self.keep_awake_limits = limits;
        self
    }

    #[must_use]
    pub fn with_wakes(mut self, wakes: Arc<dyn WakeStore>) -> Self {
        self.wakes = wakes;
        self
    }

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

    #[must_use]
    pub fn with_settings(mut self, settings: Arc<dyn SettingsStore>) -> Self {
        self.settings = settings;
        self
    }

    #[must_use]
    pub fn with_locks(mut self, locks: Arc<dyn LockStore>) -> Self {
        self.locks = locks;
        self.control = Self::wire(&self.locks, &self.clock, &self.store, &self.desktops);
        self
    }

    #[must_use]
    pub fn with_desktops(mut self, desktops: Arc<dyn DesktopDriver>) -> Self {
        self.desktops = desktops;
        self.control = Self::wire(&self.locks, &self.clock, &self.store, &self.desktops);
        self
    }

    pub async fn settings(&self, user_id: &str, agent_id: &str) -> Result<Settings, Status> {
        Ok(self.settings.get(user_id, agent_id).await?)
    }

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

    pub async fn place(&self, user_id: &str, agent_id: &str) -> Result<Placement, Status> {
        let settings = self.settings(user_id, agent_id).await?;
        Ok(Placement::resolve(user_id, agent_id, settings))
    }

    async fn wants_shared(&self, key: &VmKey) -> Result<bool, Status> {
        match (&key.kind, &key.agent_id) {
            (VmKind::Isolated, Some(agent)) => {
                Ok(self.settings(&key.user_id, agent).await?.shared_enabled)
            }
            _ => Ok(false),
        }
    }

    pub async fn shared_access(&self, vm: &VmRow, agent_id: &str) -> Result<bool, Status> {
        Ok(shared_access(self.store.as_ref(), vm, agent_id).await?)
    }
}

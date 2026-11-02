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
//! the claim, anything after it is recorded durably.

// `tonic::Status` is the error type of every gRPC-facing call.
#![allow(clippy::result_large_err)]

use std::sync::Arc;

use tonic::Status;

use crate::clock::Clock;
use crate::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS;
use crate::control::{Control, LockStore, MemLockStore};
use crate::desktop::{AgentInput, AgentOutput, DesktopDriver, FakeDesktopDriver, InputError};
use crate::driver::{DriverError, VmDriver, VmSpec};
use crate::execute::{
    finish_durably, release_claim, ActionRequest, ActionStore, Claim, Input, Outcome,
    MAX_RESULT_BYTES,
};
use crate::machine::{VmKind, VmState};
use crate::packages::PackageStore;
use crate::settings::{version_conflict, Change, MemSettings, Placement, Settings, SettingsStore};
use crate::store::{shared_access, Pending, VmKey, VmOp, VmRow, VmStore};

mod delete;
mod desktop;
mod fence;
mod lease;
mod ready;
mod reconcile;
mod renew;
mod state;

use desktop::DaemonGate;

/// How many times a call re-reads after losing a race before giving up.
const MAX_ATTEMPTS: usize = 5;
/// Event reason of a VM failed because its claim expired.
pub(crate) const REASON_TIMEOUT: &str = "timeout";
/// Event reason of a RUNNING or PAUSED VM failed because the driver holds no VMM for it.
pub(crate) const REASON_VMM_LOST: &str = "vmm_lost";
/// Error of an action whose VM is not running after preparation; it consumes the decision.
const VM_NOT_RUNNING: &str = "vm_not_running";

/// Drives VM lifecycle transitions.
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
    /// Where a successful `install_packages` records its approved packages; optional.
    pub(crate) packages: Option<Arc<dyn PackageStore>>,
    /// The VMs with a package offer check in flight.
    pub(crate) offering: crate::packages::OfferGate,
    /// How many seconds a VM claim lives without renewal (see the lease in the module doc).
    pub(crate) claim_timeout: i64,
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
            packages: None,
            offering: crate::packages::OfferGate::default(),
            claim_timeout: DEFAULT_VM_CLAIM_TIMEOUT_SECS,
        }
    }

    /// Sets how long a VM claim lives without renewal.
    #[must_use]
    pub fn with_claim_timeout(mut self, secs: i64) -> Self {
        self.claim_timeout = secs;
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

    /// Carries out `input` on the agent's desktop, but only after re-checking the Policy Guard's
    /// decision: it must be an unexpired ALLOW for exactly this action, not executed before, and
    /// the user must not hold the input lock. A decision that already executed is not run again:
    /// the call answers `Outcome::Replayed` with the recorded summary and touches no VM.
    /// Otherwise the VM is placed from the agent's settings and woken if needed, before the
    /// input lock is read and the decision claimed: a VM not RUNNING within `claim_timeout`
    /// answers `UNAVAILABLE` (`vm_not_ready`) and leaves the decision unused and unaudited. The
    /// decision's age is judged when the call arrives, so a slow wake never expires it. A
    /// refusal executes nothing and is audited. A failure while preparing the desktop, before
    /// the input is sent, releases the claim, so the same request may retry; a VM that is not
    /// running (`vm_not_running`), and every failure of sending the input, consumes the
    /// decision. The end of an execution is recorded durably: when it cannot be, the call
    /// answers `INTERNAL` (`audit_not_recorded`) instead of success.
    pub async fn execute_action(
        self: &Arc<Self>,
        req: &ActionRequest,
        input: &Input,
    ) -> Result<Outcome, Status> {
        let actions = self
            .actions
            .clone()
            .ok_or_else(|| Status::unavailable("actions_unavailable"))?;
        if let Some(summary) = actions.executed(req).await? {
            return Ok(Outcome::Replayed(summary));
        }
        let place = self.place(&req.user_id, &req.agent_id).await?;
        self.wait_running(&place.key).await?;
        let held = self
            .control
            .get(&req.user_id, &req.agent_id)
            .await?
            .state
            .blocks_agent();
        let this = Arc::clone(self);
        let (req, input) = (req.clone(), input.clone());
        tokio::spawn(async move {
            this.claim_and_perform(actions.as_ref(), &req, held, &place.key, &input)
                .await
        })
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "action task failed");
            Status::internal("action_failed")
        })?
    }

    /// Claims the decision of `req`, then carries `input` out and records
    /// how that ended: a preparation failure other than `vm_not_running` releases the claim,
    /// any other end is finished durably. Runs on its own task: once claimed, a decision always
    /// gets its audit.
    async fn claim_and_perform(
        &self,
        actions: &dyn ActionStore,
        req: &ActionRequest,
        held: bool,
        key: &VmKey,
        input: &Input,
    ) -> Result<Outcome, Status> {
        let now = self.clock.now_secs();
        let claim_id = match actions.claim(req, held, now).await? {
            Ok(Claim::Run(claim_id)) => claim_id,
            Ok(Claim::Executed(summary)) => return Ok(Outcome::Replayed(summary)),
            Err(reason) => return Err(reason.status()),
        };
        let done = match self.prepare(req, key).await {
            Ok((vm, display)) => self.send(&vm, display, req, input).await,
            Err(e) if e.message() != VM_NOT_RUNNING => {
                release_claim(actions, req, &claim_id, self.clock.now_secs()).await;
                return Err(e);
            }
            Err(e) => Err(e),
        };
        let audit = finish_durably(
            actions,
            req,
            &claim_id,
            done.is_ok(),
            done.as_ref().ok(),
            self.clock.now_secs(),
        )
        .await;
        let output = done?;
        audit?;
        self.record_packages(req, input, &output).await;
        if output.result.len() > MAX_RESULT_BYTES {
            return Err(Status::resource_exhausted("result_too_large"));
        }
        Ok(Outcome::Executed(output))
    }

    /// Confirms the VM at `key` is running (the claim came after `wait_running`) and brings up
    /// the agent's desktop; returns the VM and the desktop's display.
    async fn prepare(&self, req: &ActionRequest, key: &VmKey) -> Result<(VmSpec, i32), Status> {
        let vm = self.ensure_running(key).await?;
        if vm.state != VmState::Running {
            return Err(Status::failed_precondition(VM_NOT_RUNNING));
        }
        let (desktop, _) = self.ensure_desktop(key, &req.agent_id).await?;
        self.store.touch(&vm, self.clock.now_secs()).await?;
        Ok((vm.spec(), desktop.display))
    }

    /// Forwards `input` to the daemon of a prepared desktop, with `req`'s action token and the
    /// Action Hash inputs the daemon checks it against.
    async fn send(
        &self,
        vm: &VmSpec,
        display: i32,
        req: &ActionRequest,
        input: &Input,
    ) -> Result<AgentOutput, Status> {
        let input = AgentInput {
            agent_id: req.agent_id.clone(),
            display,
            kind: input.kind.to_string(),
            args: input.args.clone(),
            execution_token: req.execution_token.clone(),
            tool_ref: req.tool_ref.clone(),
            arguments: req.arguments.clone(),
            destination: req.destination.clone(),
            credential_handle: req.credential_handle.clone(),
        };
        self.desktops
            .agent_input(vm, &input)
            .await
            .map_err(|e| match e {
                InputError::HeldByUser => Status::failed_precondition("control_held_by_user"),
                InputError::Rejected => Status::invalid_argument("input_rejected"),
                InputError::TokenRefused => Status::failed_precondition("vm_token_refused"),
                InputError::DisplayMismatch => Status::failed_precondition("vm_display_mismatch"),
                InputError::Driver(e) => driver_status(&e),
            })
    }
}

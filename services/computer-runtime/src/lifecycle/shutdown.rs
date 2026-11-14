//! Shutdown hibernate: before the process stops (and its VMMs with it), every VM it holds is
//! paused and hibernated through the lifecycle, so the next use restores the snapshot instead
//! of cold booting.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tonic::Status;

use crate::machine::{Transition, VmState};
use crate::store::{IdleVm, VmOp, VmRow};

use super::{driver_status, Lifecycle};

/// Most VMs the shutdown hibernate drives at once.
pub const SHUTDOWN_HIBERNATE_CONCURRENCY: usize = 4;
/// Rows listed per state: every row in one page (`list_idle` has no offset).
const SHUTDOWN_LIST_LIMIT: i64 = i32::MAX as i64;
/// Most time spent releasing the claims of steps cut at the deadline.
const SHUTDOWN_RELEASE_GRACE: Duration = Duration::from_secs(5);

/// Most time spent syncing one guest's filesystems before its shutdown pause.
const SHUTDOWN_SYNC_TIMEOUT: Duration = Duration::from_secs(2);

/// The step each VM is in, by vm id: the row the step started from and the op it claims.
type InFlight = Mutex<HashMap<String, (VmRow, VmOp)>>;

/// What a shutdown hibernate did. RUNNING and PAUSED rows without a VMM are not counted:
/// the process does not hold them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ShutdownReport {
    /// VMs that ended HIBERNATED.
    pub hibernated: usize,
    /// VMs skipped because another caller holds a live claim on them.
    pub skipped: usize,
    /// VMs whose read, driver check, pause or hibernate failed; each keeps its state.
    pub failed: usize,
    /// Listed VMs not finished by the deadline (waiting, or mid-step when it fired; such a
    /// step's claim is released).
    pub not_reached: usize,
}

/// The outcome for one listed VM.
enum Outcome {
    Hibernated,
    Skipped,
    NotHeld,
    Failed(&'static str, Status),
}

impl Outcome {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Hibernated => "hibernated",
            Self::Skipped => "skipped_claimed",
            Self::NotHeld => "skipped_no_vmm",
            Self::Failed(..) => "failed",
        }
    }
}

impl ShutdownReport {
    fn add(&mut self, outcome: &Outcome) {
        match outcome {
            Outcome::Hibernated => self.hibernated += 1,
            Outcome::Skipped => self.skipped += 1,
            Outcome::NotHeld => {}
            Outcome::Failed(..) => self.failed += 1,
        }
    }

    fn log(&self) {
        let Self {
            hibernated,
            skipped,
            failed,
            not_reached,
        } = *self;
        tracing::info!(
            hibernated,
            skipped,
            failed,
            not_reached,
            "shutdown hibernate finished"
        );
    }
}

impl Lifecycle {
    /// Hibernates every RUNNING or PAUSED VM the driver holds a VMM for, through
    /// [`Lifecycle::advance`] (a pause first when RUNNING), so each success leaves the row
    /// HIBERNATED with its events. Rows holding a live claim are skipped. At most
    /// [`SHUTDOWN_HIBERNATE_CONCURRENCY`] VMs run at once; one failing never stops the others.
    /// At `deadline` the VMs not finished are counted not reached and dropped where they are:
    /// a step cut mid-way has its claim released (within `SHUTDOWN_RELEASE_GRACE`), so its row
    /// stays settled RUNNING or PAUSED with no claim. A zero `deadline` does nothing. Logs one
    /// line per VM and a summary.
    pub async fn hibernate_held(self: &Arc<Self>, deadline: Duration) -> ShutdownReport {
        let mut report = ShutdownReport::default();
        if deadline.is_zero() {
            return report;
        }
        let until = tokio::time::Instant::now() + deadline;
        let permits = Arc::new(Semaphore::new(SHUTDOWN_HIBERNATE_CONCURRENCY));
        let steps: Arc<InFlight> = Arc::default();
        let mut tasks = JoinSet::new();
        for vm in self.list_awake().await {
            let (lc, permits, steps) = (self.clone(), permits.clone(), steps.clone());
            tasks.spawn(async move { lc.hibernate_listed(&vm, &permits, &steps).await });
        }
        while let Ok(Some(done)) = tokio::time::timeout_at(until, tasks.join_next()).await {
            let failed = Outcome::Failed("join", Status::internal("task_failed"));
            report.add(&done.unwrap_or(failed));
        }
        report.not_reached = tasks.len();
        tasks.shutdown().await;
        self.release_cut(&steps).await;
        report.log();
        report
    }

    /// Releases the claim of every step cut at the deadline (see [`Self::release_cut_step`]),
    /// giving up after `SHUTDOWN_RELEASE_GRACE`.
    async fn release_cut(&self, steps: &InFlight) {
        let cut: Vec<(VmRow, VmOp)> = steps.lock().unwrap().drain().map(|(_, v)| v).collect();
        let release = async {
            for (before, op) in cut {
                self.release_cut_step(&before, op).await;
            }
        };
        if tokio::time::timeout(SHUTDOWN_RELEASE_GRACE, release)
            .await
            .is_err()
        {
            tracing::warn!("shutdown hibernate: claim release cut short");
        }
    }

    /// Releases the claim of the `op` step cut on the VM of `before` (the row the step started
    /// from), so the row is left settled in its state with no claim, as a VM whose VMM died with
    /// the process: the next start's reconcile fails it `vmm_lost`. Only a claim still this
    /// step's is released: same state, a later version, a claim of `op`.
    async fn release_cut_step(&self, before: &VmRow, op: VmOp) {
        let current = match self.store.get_by_id(&before.user_id, &before.id).await {
            Ok(Some(current)) => current,
            Ok(None) => return,
            Err(e) => {
                tracing::error!(error = %e, vm_id = %before.id, "shutdown cut re-read failed");
                return;
            }
        };
        let ours = current.state == before.state
            && current.version > before.version
            && current.pending.is_some_and(|p| p.op == op);
        if ours {
            self.release_logged(&current, &[]).await;
            tracing::info!(vm_id = %before.id, op = op.as_str(), "shutdown hibernate cut");
        }
    }

    /// [`Lifecycle::advance`] with `t` (claim `op`), recorded in `steps` while it runs. A pause
    /// skips the guest sync: the hibernate that follows snapshots memory, so nothing is lost.
    async fn step(
        &self,
        row: &VmRow,
        t: Transition,
        op: VmOp,
        steps: &InFlight,
    ) -> Result<VmRow, Status> {
        steps
            .lock()
            .unwrap()
            .insert(row.id.clone(), (row.clone(), op));
        let out = self.advance_syncing(row, t, false).await;
        steps.lock().unwrap().remove(&row.id);
        out
    }

    /// Every RUNNING and PAUSED row; a failed scan of one state is logged and yields none.
    async fn list_awake(&self) -> Vec<IdleVm> {
        let now = self.clock.now_secs();
        let mut rows = Vec::new();
        for state in [VmState::Running, VmState::Paused] {
            match self.store.list_idle(state, now, SHUTDOWN_LIST_LIMIT).await {
                Ok(listed) => rows.extend(listed),
                Err(e) => tracing::error!(error = %e, state = %state, "shutdown scan failed"),
            }
        }
        rows
    }

    /// Hibernates listed `vm` once a permit is free, and logs its outcome.
    async fn hibernate_listed(
        &self,
        vm: &IdleVm,
        permits: &Semaphore,
        steps: &InFlight,
    ) -> Outcome {
        let outcome = match permits.acquire().await {
            Ok(_permit) => self.hibernate_vm(vm, steps).await,
            Err(_) => Outcome::Failed("permit", Status::internal("semaphore_closed")),
        };
        match &outcome {
            Outcome::Failed(step, e) => {
                tracing::warn!(vm_id = %vm.id, step, error = %e, "shutdown hibernate failed");
            }
            done => {
                tracing::info!(vm_id = %vm.id, outcome = done.as_str(), "shutdown hibernate vm");
            }
        }
        outcome
    }

    /// Re-reads `vm`, then pauses it (when RUNNING) and hibernates it when it is held. A RUNNING
    /// guest's filesystems are synced first (best effort, [`SHUTDOWN_SYNC_TIMEOUT`]): the pause
    /// itself skips the sync, and a failed hibernate leaves the guest paused with its disk unsynced.
    async fn hibernate_vm(&self, vm: &IdleVm, steps: &InFlight) -> Outcome {
        let row = match self.held_row(vm).await {
            Ok(row) => row,
            Err(outcome) => return outcome,
        };
        let paused = if row.state == VmState::Running {
            let spec = row.spec();
            let sync = self.sync_guest(&spec);
            if tokio::time::timeout(SHUTDOWN_SYNC_TIMEOUT, sync)
                .await
                .is_err()
            {
                tracing::warn!(vm_id = %row.id, "guest filesystems not synced in time before the shutdown pause");
            }
            match self.step(&row, Transition::Pause, VmOp::Pause, steps).await {
                Ok(paused) => paused,
                Err(e) => return Outcome::Failed("pause", e),
            }
        } else {
            row
        };
        let hibernate = Transition::Hibernate;
        match self.step(&paused, hibernate, VmOp::Hibernate, steps).await {
            Ok(_) => Outcome::Hibernated,
            Err(e) => Outcome::Failed("hibernate", e),
        }
    }

    /// The current row of `vm` when it is still RUNNING or PAUSED, holds no live claim and the
    /// driver holds a VMM for it; otherwise the outcome that ends its turn.
    async fn held_row(&self, vm: &IdleVm) -> Result<VmRow, Outcome> {
        let row = match self.store.get_by_id(&vm.user_id, &vm.id).await {
            Ok(Some(row)) if matches!(row.state, VmState::Running | VmState::Paused) => row,
            Ok(_) => return Err(Outcome::NotHeld),
            Err(e) => return Err(Outcome::Failed("read", e.into())),
        };
        if row.pending.is_some_and(|p| p.live(self.clock.now_secs())) {
            return Err(Outcome::Skipped);
        }
        match self.driver.has_vmm(&row.spec()).await {
            Ok(true) => Ok(row),
            Ok(false) => Err(Outcome::NotHeld),
            Err(e) => Err(Outcome::Failed("has_vmm", driver_status(&e))),
        }
    }
}

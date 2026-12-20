use std::sync::Arc;
use std::time::{Duration, SystemTime};

use serde_json::json;
use tokio::time::{sleep_until, timeout_at, Instant};
use tonic::{Code, Status};

use super::lease::{Fault, Leased};
use super::size::SizedBoot;
use super::wake_timing::WakeTiming;
use super::{vm_not_ready, Lifecycle};
use crate::desktop::PackageDriver;
use crate::driver::{ColdBootReason, DriverErrorKind, Restored, VmSpec};
use crate::machine::VmState;
use crate::metrics::Outcome;
use crate::packages::OfferCheck;
use crate::store::{Pending, VmKey, VmOp, VmRow};

#[path = "post_restore.rs"]
mod post_restore;

const READY_POLL: Duration = Duration::from_secs(1);
const EXIT_CHECK_DEADLINE: Duration = Duration::from_secs(5);

fn transient(e: &Status) -> bool {
    matches!(
        (e.code(), e.message()),
        (Code::Unavailable, "vm_busy") | (Code::Aborted, "concurrent_update")
    )
}

fn fault_names_size(fault: &Fault) -> bool {
    let Fault::Driver(e) = fault else {
        return false;
    };
    matches!(
        e.kind(),
        DriverErrorKind::HostMemoryInsufficient | DriverErrorKind::WorkspaceGrowFailed
    )
}

fn boot_spec(row: &VmRow, how: BringUp) -> VmSpec {
    let mut spec = row.spec();
    spec.fresh_root = row.fresh_root_next && matches!(how, BringUp::Start | BringUp::Reset { .. });
    spec
}

#[derive(Debug, Clone, Copy)]
pub(super) enum BringUp {
    Start,
    Reset { sync_first: bool },
    Resume,
    Restore,
    RestoreArchived,
}

impl BringUp {
    pub(super) const UNSYNCED_RESET: Self = Self::Reset { sync_first: false };
}

impl Lifecycle {
    pub(super) async fn bring_up(&self, claimed: VmRow, how: BringUp) -> Leased {
        self.bring_up_staged(claimed, how).await.0
    }

    async fn bring_up_staged(&self, claimed: VmRow, how: BringUp) -> (Leased, bool) {
        let mut timing = WakeTiming::start(how);
        self.forget_guest(&claimed.id);
        let row = claimed.clone();
        let mut spec = boot_spec(&claimed, how);
        let mut sized = None;
        let mut driven = false;
        let mut restored = Restored::Guest;
        let up = async {
            if !matches!(how, BringUp::Resume) {
                (spec, sized) = self.sized_spec(&row, spec.clone()).await?;
            }
            if let BringUp::Reset { sync_first: true } = how {
                self.before_running_reset(&row, &spec).await;
            }
            let since = Instant::now();
            let called = match how {
                BringUp::Start => self.driver.start(&spec).await,
                BringUp::Reset { .. } => self.driver.reset(&spec).await,
                BringUp::Resume => self.driver.resume(&spec).await,
                BringUp::Restore => self.driver.restore(&spec).await.map(|r| restored = r),
                BringUp::RestoreArchived => self
                    .driver
                    .restore_archived(&spec)
                    .await
                    .map(|r| restored = r),
            };
            timing.driver(since, &called);
            called?;
            driven = true;
            let since = Instant::now();
            let answered = self.desktops.ready(&spec).await;
            timing.daemon_ready(since, &answered);
            answered
        };
        let mut leased = self.leased(claimed, up).await;
        if leased.done.is_ok() {
            let since = Instant::now();
            self.after_bring_up(&spec, &leased.row, how, restored).await;
            timing.set_clock(since);
        }
        let cold_booted = matches!(restored, Restored::ColdBoot(_));
        if cold_booted {
            self.forget_programs(&leased.row).await;
        }
        if let Restored::ColdBoot(reason) = restored {
            self.report_fell_back(&leased.row, reason).await;
        }
        let cold = matches!(how, BringUp::Start | BringUp::Reset { .. }) || cold_booted;
        leased = self.note_cold_boot(leased, cold, sized, &spec).await;
        let outcome = Outcome::of(&leased.done);
        let how_restored = (driven && matches!(how, BringUp::Restore | BringUp::RestoreArchived))
            .then_some(restored);
        timing.finish(&self.metrics, &leased.row.id, outcome, cold, how_restored);
        if leased.done.is_ok() && !matches!(how, BringUp::Resume) {
            self.offer_packages(&leased.row);
        }
        (leased, driven)
    }

    async fn report_fell_back(&self, vm: &VmRow, reason: ColdBootReason) {
        let payload = json!({
            "vm_id": vm.id,
            "reason": reason.as_str(),
            "kind": vm.kind.as_str(),
            "agent_id": vm.agent_id,
        });
        if let Err(e) = self
            .vm_programs
            .append_restore_fell_back(vm, &payload)
            .await
        {
            tracing::warn!(error = %e, vm_id = %vm.id, reason = reason.as_str(), "restore_fell_back event lost");
        }
    }

    async fn before_running_reset(&self, row: &VmRow, spec: &VmSpec) {
        let check = self.forget_exited_programs(row);
        if tokio::time::timeout(EXIT_CHECK_DEADLINE, check)
            .await
            .is_err()
        {
            tracing::warn!(vm_id = %row.id, deadline_s = EXIT_CHECK_DEADLINE.as_secs(), error_kind = "exit_check_deadline", "exited programs not forgotten before the reset");
        }
        self.sync_guest(spec).await;
    }

    pub(super) async fn sync_guest(&self, spec: &VmSpec) {
        if let Err(e) = self.desktops.sync_filesystems(spec).await {
            let kind = e.kind();
            tracing::warn!(vm_id = %spec.id, error_kind = ?kind, error = %e, "guest filesystems not synced");
        }
    }

    async fn set_guest_clock(&self, spec: &VmSpec, held: &VmRow) {
        let held_until = held.pending.map_or(i64::MAX, |p| p.until);
        let set = self.desktops.set_clock(spec, SystemTime::now());
        match timeout_at(self.stop_at(held_until), set).await {
            Ok(Ok(_)) => {}
            Ok(Err(e)) => {
                let kind = e.kind();
                tracing::warn!(vm_id = %spec.id, error_kind = ?kind, error = %e, "guest clock not set");
            }
            Err(_) => {
                tracing::warn!(vm_id = %spec.id, held_until, error_kind = "lease_stop", "guest clock not set before the lease stop");
            }
        }
    }

    async fn note_cold_boot(
        &self,
        mut leased: Leased,
        cold: bool,
        sized: Option<SizedBoot>,
        spec: &VmSpec,
    ) -> Leased {
        match &leased.done {
            Ok(()) if cold => leased.row = self.note_booted(leased.row, sized, spec).await,
            Err(fault) if cold || fault_names_size(fault) => {
                self.note_failed_boot(&leased.row, sized, fault).await;
            }
            _ => {}
        }
        leased
    }

    fn offer_packages(&self, row: &VmRow) {
        let Some(packages) = &self.packages else {
            return;
        };
        let driver: Arc<dyn PackageDriver> = self.desktops.clone();
        let check = OfferCheck {
            vms: self.store.clone(),
            packages: packages.clone(),
            driver,
            clock: self.clock.clone(),
            pause_after: self.pause_after,
            row: row.clone(),
        };
        check.spawn(&self.offering);
    }

    pub(super) async fn wake_up(&self, claimed: VmRow) -> Result<(VmRow, Vec<Pending>), Status> {
        let how = match claimed.state {
            VmState::Paused => BringUp::Resume,
            VmState::Archived => BringUp::RestoreArchived,
            _ => BringUp::Restore,
        };
        let (leased, driven) = self.bring_up_staged(claimed, how).await;
        let Leased { row, unseen, done } = leased;
        let e = match done {
            Ok(()) => return Ok((row, unseen)),
            Err(Fault::Driver(e)) => e,
            Err(Fault::Timeout) => return Err(self.abandon(&row, VmOp::Wake, &unseen).await),
            Err(Fault::LeaseLost) => return Err(self.lease_lost(&row, VmOp::Wake, &unseen).await),
        };
        Err(match how {
            _ if e.kind() == DriverErrorKind::NothingArchived => {
                self.archive_missing(&row, &e, &unseen).await
            }
            BringUp::RestoreArchived if driven => self.fail_restored(&row, &e, &unseen).await,
            _ => self.mark_failed(&row, &e, &unseen).await,
        })
    }

    pub async fn wake_detached(self: &Arc<Self>, key: VmKey) -> Result<VmRow, Status> {
        let this = Arc::clone(self);
        tokio::spawn(async move { this.ensure_running(&key).await })
            .await
            .map_err(|e| {
                tracing::error!(error = %e, "wake task failed");
                Status::internal("wake_failed")
            })?
    }

    pub(crate) async fn wait_running(self: &Arc<Self>, key: &VmKey) -> Result<VmRow, Status> {
        let budget = Duration::from_secs(u64::try_from(self.claim_timeout).unwrap_or(0));
        let deadline = Instant::now() + budget;
        loop {
            match timeout_at(deadline, self.wake_detached(key.clone())).await {
                Err(_) => return Err(vm_not_ready()),
                Ok(Ok(row)) if row.state == VmState::Running => return Ok(row),
                Ok(Ok(_)) => {}
                Ok(Err(e)) if transient(&e) => {}
                Ok(Err(e)) => return Err(e),
            }
            if Instant::now() >= deadline {
                return Err(vm_not_ready());
            }
            sleep_until((Instant::now() + READY_POLL).min(deadline)).await;
        }
    }
}

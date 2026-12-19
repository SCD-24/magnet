//! Waking a VM so that no caller can drop the driver call, and waiting until it is RUNNING;
//! bringing a claimed VM up, which ends only once its daemon answers.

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

/// How long `wait_running` waits between looks at a VM that is not RUNNING yet.
const READY_POLL: Duration = Duration::from_secs(1);
/// Longest the exit check before a running reset ([`Lifecycle::forget_exited_programs`]) may take
/// in all, so a slow store or daemon cannot hold the reset up.
const EXIT_CHECK_DEADLINE: Duration = Duration::from_secs(5);

/// Whether `e` only means another call holds or just changed the row, so a later look may
/// find the VM RUNNING.
fn transient(e: &Status) -> bool {
    matches!(
        (e.code(), e.message()),
        (Code::Unavailable, "vm_busy") | (Code::Aborted, "concurrent_update")
    )
}

/// Whether `fault` can only come from a cold boot at the size it asked for.
fn fault_names_size(fault: &Fault) -> bool {
    let Fault::Driver(e) = fault else {
        return false;
    };
    matches!(
        e.kind(),
        DriverErrorKind::HostMemoryInsufficient | DriverErrorKind::WorkspaceGrowFailed
    )
}

/// The spec `how` brings `row` up with: a start or reset (a cold boot from the image) uses a fresh
/// system disk when the row says its next cold boot must; a resume or restore never asks for one.
fn boot_spec(row: &VmRow, how: BringUp) -> VmSpec {
    let mut spec = row.spec();
    spec.fresh_root = row.fresh_root_next && matches!(how, BringUp::Start | BringUp::Reset { .. });
    spec
}

/// The driver call that brings a claimed VM up.
#[derive(Debug, Clone, Copy)]
pub(super) enum BringUp {
    /// Boot from the image.
    Start,
    /// Rebuild from the image; with `sync_first` (the guest was RUNNING before the reset was
    /// claimed) its filesystems are synced first ([`Lifecycle::sync_guest`]).
    Reset {
        /// Whether the guest was RUNNING, so it has filesystems worth syncing.
        sync_first: bool,
    },
    /// Resume from PAUSED.
    Resume,
    /// Restore the HIBERNATED snapshot.
    Restore,
    /// Restore from cold storage (ARCHIVED).
    RestoreArchived,
}

impl BringUp {
    /// A reset of a guest that was not RUNNING, so it has no filesystems to sync first.
    pub(super) const UNSYNCED_RESET: Self = Self::Reset { sync_first: false };
}

impl Lifecycle {
    /// Runs `how` on `claimed` under its lease, then, still under the lease, waits for the
    /// VM's daemon to answer over mTLS (`DesktopDriver::ready`), so the caller settles
    /// RUNNING only once desktops can be reached. A daemon that never answers is a driver
    /// error, which fails the VM.
    pub(super) async fn bring_up(&self, claimed: VmRow, how: BringUp) -> Leased {
        self.bring_up_staged(claimed, how).await.0
    }

    /// [`Self::bring_up`], also telling whether the driver call itself succeeded (so a
    /// failure came from the daemon's `ready`, after the machine was brought up). A restore that
    /// cold-booted forgets the VM's program owners here, before anything can act on them, whatever
    /// `ready` then did: the next attempt finds the new guest and reports no cold boot. A start or
    /// reset does so once it settles. Only while the row is still the one this holder last saw
    /// ([`Self::forget_programs`]): a holder that stalled past a takeover forgets nothing. Anything
    /// that may cold-boot reads the VM's size right before the call, and a real cold boot records
    /// how it went ([`Self::note_cold_boot`]). A resume or a snapshot restore keeps its old size.
    /// Whatever was kept about the VM's guest is dropped first ([`Self::forget_guest`]). Each
    /// phase is timed ([`WakeTiming`]): the driver call, the daemon's first answer, the clock set.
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
        // Only a bring-up whose driver call ended says how the VM came up.
        let how_restored = (driven && matches!(how, BringUp::Restore | BringUp::RestoreArchived))
            .then_some(restored);
        timing.finish(&self.metrics, &leased.row.id, outcome, cold, how_restored);
        if leased.done.is_ok() && !matches!(how, BringUp::Resume) {
            self.offer_packages(&leased.row);
        }
        (leased, driven)
    }

    /// Appends the [`RESTORE_FELL_BACK_EVENT`](crate::vm_programs::RESTORE_FELL_BACK_EVENT) of a
    /// restore that cold-booted instead of loading the snapshot, whatever the reason: the lost
    /// snapshot of a fallback ([`ColdBootReason::is_fallback`]) and the routine identity renewal
    /// alike, since both close the guest's windows and the user is told of both. The payload is
    /// `{vm_id, reason, kind, agent_id}`: the reason a closed [`ColdBootReason`] name, `kind` the
    /// VM's `shared` or `isolated`, `agent_id` its agent (null if and only if shared), never a
    /// message or a path. The driver call already succeeded and the guest's memory is gone, so a
    /// lost event is logged and never fails the wake.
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

    /// What the running guest of `row` (`spec`) gets before a reset stops it: the records of its
    /// programs that exited cleanly are forgotten ([`Self::forget_exited_programs`]), so the reset
    /// does not start a finished one-shot again, then its filesystems are synced. Both best effort;
    /// the first stops at [`EXIT_CHECK_DEADLINE`] and the reset goes on.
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

    /// Flushes the filesystems of the running guest of `spec` before a pause or reset stops it.
    /// Best effort: a failure is logged and the caller goes on, as a guest that cannot sync must
    /// still be paused or reset.
    pub(super) async fn sync_guest(&self, spec: &VmSpec) {
        if let Err(e) = self.desktops.sync_filesystems(spec).await {
            let kind = e.kind();
            tracing::warn!(vm_id = %spec.id, error_kind = ?kind, error = %e, "guest filesystems not synced");
        }
    }

    /// Sets the guest clock of `spec`, just brought up under the claim `held` holds, from the
    /// host's: a guest restored from a snapshot resumes at the snapshot's time. Runs after the
    /// leased call, so it can never push that call past its deadline, and stops where the holder
    /// would stop ([`Self::stop_at`]), so the settle that follows still has the lease margin.
    /// Best effort: a failure or a set cut short is logged and the bring-up goes on (a daemon
    /// without `SetClock` is logged by the driver).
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

    /// Records how a bring-up went for the size it asked for: what a `cold` boot booted at, or why
    /// it failed. A failure before the driver reported a cold boot counts only when it names the
    /// size itself: a restore that fails may have nothing to do with it.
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

    /// Checks `row`, just brought up by a cold boot or a restore (which may cold-boot), for
    /// missing approved packages on its own task ([`OfferCheck`]); nothing without a package
    /// store. A resume keeps the same guest, so it is never checked.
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

    /// Brings the PAUSED, HIBERNATED or ARCHIVED `claimed` up under its wake claim (resume,
    /// restore, or restore from cold storage) and returns the row and unseen renewals to
    /// settle RUNNING with. On a failure, ends the call and returns the status to report: a
    /// restore that found nothing in cold storage keeps it ARCHIVED (`vm_archive_missing`);
    /// a driver error fails the VM, except a failed restore from ARCHIVED, which only
    /// releases the claim (the archive is intact) — once that restore landed, a daemon that
    /// never answers fails it too ([`Self::fail_restored`]).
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

    /// `ensure_running` on its own task: dropping the caller (a client cancel or deadline)
    /// never drops a driver call that holds the VM's claim.
    pub async fn wake_detached(self: &Arc<Self>, key: VmKey) -> Result<VmRow, Status> {
        let this = Arc::clone(self);
        tokio::spawn(async move { this.ensure_running(&key).await })
            .await
            .map_err(|e| {
                tracing::error!(error = %e, "wake task failed");
                Status::internal("wake_failed")
            })?
    }

    /// Wakes the VM of `key` and waits up to `claim_timeout` for it to be RUNNING, looking
    /// again every `READY_POLL` while a wake is in flight or the VM is busy. `UNAVAILABLE`
    /// (`vm_not_ready`) when the time runs out; other errors are returned at once.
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

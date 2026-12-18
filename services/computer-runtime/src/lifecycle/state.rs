//! VM state operations of the orchestrator: start, wake, sleep, and their settling (reset is in
//! the `reset` module).

use tonic::Status;

use crate::machine::{next, Transition, VmKind, VmState};
use crate::store::{NewVm, VmKey, VmOp, VmRow};

use super::erase::erasure_running;
use super::fence::Settle;
use super::lease::{Fault, Leased};
use super::ready::BringUp;
use super::{conflict, driver_status, vm_busy, Lifecycle, MAX_ATTEMPTS, REASON_TIMEOUT};

impl Lifecycle {
    /// Creates the VM if there is none, or wakes it from PAUSED, HIBERNATED or ARCHIVED (a
    /// cold-storage restore). Idempotent while STARTING or RUNNING. A FAILED VM is reset in the
    /// same call, as is a RUNNING or PAUSED one whose driver holds no VMM (failed `vmm_lost`
    /// first, so it cold-boots instead of resuming a VMM that is gone), unless
    /// the driver holds a local snapshot (a reset deletes it): a FAILED VM then answers
    /// `FAILED_PRECONDITION` and a RUNNING one is kept as is. A
    /// RUNNING or PAUSED VM whose guest identity is due for renewal is reset first
    /// ([`Self::renew_if_due`]), and a PAUSED, HIBERNATED or ARCHIVED VM off the target image is
    /// reset onto it instead of resumed or restored ([`Self::reset_if_stale`]); a RUNNING one is
    /// used as it is (the idle loop moves it once quiet). A STARTING VM whose claim expired is re-driven here; a live wake or start claim
    /// returns the row as is (never RUNNING: the row keeps its settled state until the call
    /// settles), any other live claim answers `UNAVAILABLE` (`vm_busy`), and any other expired
    /// claim fails the VM (`timeout`; an ARCHIVED VM, which cannot fail, has it released and
    /// is woken). A STARTING VM without a claim (started by an instance from before claims
    /// existed) counts as claimed until `claim_timeout` after it started. A wake from ARCHIVED
    /// that finds nothing in cold storage answers `FAILED_PRECONDITION` (`vm_archive_missing`).
    ///
    /// Creating a VM is refused with `FAILED_PRECONDITION` (`erasure_running`) while the user's
    /// account erasure request is running, and when the store cannot say (fail closed), so no VM
    /// appears after the last erase call and outlives the purge. Waking an existing VM is not
    /// refused: the erasure needs it awake to destroy it.
    pub async fn ensure_running(&self, key: &VmKey) -> Result<VmRow, Status> {
        let wants_shared = self.wants_shared(key).await?;
        for _ in 0..MAX_ATTEMPTS {
            let now = self.clock.now_secs();
            let Some(row) = self.store.get(key).await? else {
                next(None, Transition::Create)?;
                // `None`: a concurrent caller created it first; act on theirs.
                let Some(created) = self.create_unless_erasing(key, wants_shared, now).await?
                else {
                    continue;
                };
                let started = self.cold_boot(created, BringUp::Start).await;
                return self.complete_start(started).await;
            };
            if let Some(renewed) = self.renew_if_due(key, &row).await? {
                return Ok(renewed);
            }
            if let Some(rebuilt) = self.reset_if_stale(key, &row).await? {
                return Ok(rebuilt);
            }
            match (row.state, row.pending) {
                (VmState::Starting, Some(p)) if p.live(now) => return Ok(row),
                (VmState::Starting, None) if row.last_active_at > now - self.claim_timeout => {
                    return Ok(row);
                }
                (VmState::Starting, p) => {
                    // Expired or missing claim: take the start over (driver ops are idempotent).
                    let op = p.map_or(VmOp::Start, |p| p.op);
                    let Some(claimed) = self
                        .store
                        .claim(&row, Some(self.claim_until(op, now)))
                        .await?
                    else {
                        continue;
                    };
                    let how = if op == VmOp::Reset {
                        BringUp::UNSYNCED_RESET
                    } else {
                        BringUp::Start
                    };
                    let driven = self.cold_boot(claimed, how).await;
                    return self.complete_start(driven).await;
                }
                // A VMM gone with no snapshot (e.g. a runtime restart): a pause or resume cannot
                // succeed, so fail it (`vmm_lost`), forget its guest, and the next pass resets it.
                (VmState::Running | VmState::Paused, None)
                    if self.fail_vmm_lost(&row, now).await?.is_some() =>
                {
                    self.forget_guest(&row.id);
                }
                (VmState::Running, None) => {
                    // `None`: the row moved (or got a claim) since the read; look again.
                    if let Some(active) = self.store.mark_active(&row, now).await? {
                        return Ok(active);
                    }
                }
                (_, Some(p)) if p.live(now) => {
                    // Only a start, reset or wake in flight is answered with the row, and only
                    // while it is not RUNNING: RUNNING under a live claim would tell the caller
                    // the machine is up while another driver call holds it.
                    let waking = matches!(p.op, VmOp::Start | VmOp::Reset | VmOp::Wake);
                    if !waking || row.state == VmState::Running {
                        return Err(vm_busy());
                    }
                    return Ok(row);
                }
                (state, Some(_)) => {
                    // An expired claim on a settled row: the driver call is lost. A VM that
                    // cannot fail (ARCHIVED) only has the claim released, as the idle sweep does.
                    match next(Some(state), Transition::Fail) {
                        Ok(to) => {
                            self.store
                                .transition(&row, to, REASON_TIMEOUT, now, false, None)
                                .await?;
                        }
                        Err(_) if state == VmState::Archived => {
                            self.store.claim(&row, None).await?;
                        }
                        Err(e) => return Err(e.into()),
                    }
                }
                (VmState::Failed, None)
                    if !self
                        .driver
                        .has_snapshot(&row.spec())
                        .await
                        .map_err(|e| driver_status(&e))? =>
                {
                    let to = next(Some(row.state), Transition::Reset)?;
                    if let Some(starting) = self.claim_reset(row, to, wants_shared).await? {
                        let rebuilt = self.cold_boot(starting, BringUp::UNSYNCED_RESET).await;
                        return self.complete_start(rebuilt).await;
                    }
                }
                (_, None) => {
                    next(Some(row.state), Transition::Wake)?;
                    if let Some(woke) = self.wake(row, wants_shared).await? {
                        return Ok(woke);
                    }
                }
            }
        }
        Err(conflict())
    }

    /// Creates the VM row for `key`, unless the user's erasure runs: it would outlive the purge.
    /// A failed erasure read refuses too (fail closed). Only a create is checked, never a wake.
    /// `None` when a concurrent caller created the row first.
    async fn create_unless_erasing(
        &self,
        key: &VmKey,
        wants_shared: bool,
        now: i64,
    ) -> Result<Option<VmRow>, Status> {
        if self.store.erasure_running(&key.user_id).await? {
            tracing::warn!("ensure_running: create refused, the user's erasure is running");
            return Err(erasure_running());
        }
        let new = NewVm {
            id: ulid::Ulid::generate().to_string(),
            key: key.clone(),
            image_version: self.image_version.clone(),
            shared_enabled: wants_shared,
            start_until: now + self.claim_timeout,
        };
        Ok(self.store.create(&new, now).await?)
    }

    /// Cold-boots the start- or reset-claimed `claimed` ([`Self::bring_up`]) on the target image,
    /// first recording on its row that image's version and digest ([`Self::retarget`]).
    pub(super) async fn cold_boot(&self, claimed: VmRow, how: BringUp) -> Leased {
        let claimed = self.retarget(claimed).await;
        self.bring_up(claimed, how).await
    }

    /// Wakes a PAUSED, HIBERNATED or ARCHIVED `row` with no claim: claims the wake, drives the
    /// machine (resume, restore, or restore from cold storage), then settles RUNNING.
    /// `Ok(None)` when another caller won the claim race.
    async fn wake(&self, mut row: VmRow, wants_shared: bool) -> Result<Option<VmRow>, Status> {
        // Settings changed since the last wake take effect now.
        self.apply_shared(&mut row, wants_shared).await?;
        let now = self.clock.now_secs();
        let Some(claimed) = self
            .store
            .claim(&row, Some(self.claim_until(VmOp::Wake, now)))
            .await?
        else {
            return Ok(None);
        };
        let (claimed, unseen) = self.wake_up(claimed).await?;
        let settle = Settle {
            to: next(Some(claimed.state), Transition::Wake)?,
            reason: Transition::Wake.as_str(),
            active: true,
        };
        let woke = self
            .settle(&claimed, VmOp::Wake, settle, &unseen)
            .await?
            .ok_or_else(conflict)?;
        // Stops that waited for this VM to wake run before anything else reaches it.
        self.stop_due_programs(&woke).await;
        // A restore that booted cold left its programs due to start again.
        self.replay_programs(&woke);
        self.deliver_scratch_clears(&woke);
        Ok(Some(woke))
    }

    /// Makes `row` mount /shared or not, as its agent's settings say.
    /// Only isolated VMs carry the flag; a lost version race re-reads the row and retries.
    /// `UNAVAILABLE` (`vm_busy`) while a driver call holds the VM: the flag is never written
    /// under a live claim, so the call's final write cannot lose to it.
    pub(super) async fn apply_shared(
        &self,
        row: &mut VmRow,
        wants_shared: bool,
    ) -> Result<(), Status> {
        if row.kind != VmKind::Isolated {
            return Ok(());
        }
        for _ in 0..MAX_ATTEMPTS {
            if row.shared_enabled == wants_shared {
                return Ok(());
            }
            let now = self.clock.now_secs();
            if row.pending.is_some_and(|p| p.live(now)) {
                return Err(vm_busy());
            }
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

    /// Puts the VM to sleep one step: RUNNING to PAUSED, or PAUSED to HIBERNATED. It never
    /// archives: HIBERNATED answers `FAILED_PRECONDITION`, and only the idle loop archives,
    /// because an archived wake is a slow cold-storage fetch the caller did not ask for. A live
    /// claim answers `UNAVAILABLE` (`vm_busy`). An expired claim of the same operation is taken
    /// over (pause and hibernate are idempotent); an expired claim of another operation means
    /// that call is lost, so the VM is failed (`timeout`) as `ensure_running` does.
    pub async fn sleep(&self, key: &VmKey) -> Result<VmRow, Status> {
        let row = self.status(key).await?;
        let now = self.clock.now_secs();
        let (t, op) = if row.state == VmState::Paused {
            (Transition::Hibernate, VmOp::Hibernate)
        } else {
            (Transition::Pause, VmOp::Pause)
        };
        next(Some(row.state), t)?;
        match row.pending {
            Some(p) if p.live(now) => Err(vm_busy()),
            Some(p) if p.op != op => {
                let to = next(Some(row.state), Transition::Fail)?;
                let failed = self
                    .store
                    .transition(&row, to, REASON_TIMEOUT, now, false, None)
                    .await?
                    .ok_or_else(conflict)?;
                // Refused from FAILED (`FAILED_PRECONDITION`), as any later sleep is.
                self.advance(&failed, t).await
            }
            _ => self.advance(&row, t).await,
        }
    }

    /// Claims `row` for a reset to `to`; `None` when the row moved since it was read.
    pub(super) async fn claim_reset(
        &self,
        mut row: VmRow,
        to: VmState,
        wants_shared: bool,
    ) -> Result<Option<VmRow>, Status> {
        self.apply_shared(&mut row, wants_shared).await?;
        let now = self.clock.now_secs();
        let claim = self.claim_until(VmOp::Reset, now);
        Ok(self
            .store
            .transition(&row, to, Transition::Reset.as_str(), now, true, Some(claim))
            .await?)
    }

    /// Applies a sleep-direction edge (`Pause`, `Hibernate`, `Archive` or `Retire`): claims the
    /// row first (`ABORTED` when the row moved since `row` was read), runs the driver (`Archive`
    /// archives; `Retire` stops the VMM, then archives), then settles the state and releases
    /// the claim in one write. A driver failure releases the claim and leaves the state
    /// unchanged; a call past its deadline fails the VM (`driver_timeout`), and one whose lease
    /// could not be held fails it (`diverged`). From FAILED those two only release the claim.
    /// A pause first syncs the guest's filesystems.
    pub async fn advance(&self, row: &VmRow, t: Transition) -> Result<VmRow, Status> {
        self.advance_syncing(row, t, true).await
    }

    /// [`Self::advance`], with a pause syncing the guest's filesystems first only when `sync`: a
    /// pause on the way to a hibernate that snapshots memory loses nothing unsynced.
    pub(super) async fn advance_syncing(
        &self,
        row: &VmRow,
        t: Transition,
        sync: bool,
    ) -> Result<VmRow, Status> {
        let to = next(Some(row.state), t)?;
        let now = self.clock.now_secs();
        let op = match t {
            Transition::Pause => VmOp::Pause,
            Transition::Hibernate => VmOp::Hibernate,
            Transition::Archive | Transition::Retire => VmOp::Archive,
            _ => {
                return self
                    .store
                    .transition(row, to, t.as_str(), now, false, None)
                    .await?
                    .ok_or_else(conflict);
            }
        };
        let Some(claimed) = self
            .store
            .claim(row, Some(self.claim_until(op, now)))
            .await?
        else {
            return Err(conflict());
        };
        self.forget_guest(&claimed.id);
        let spec = claimed.spec();
        let Leased {
            row: claimed,
            unseen,
            done,
        } = match t {
            Transition::Pause => {
                let pause = async {
                    if sync {
                        self.sync_guest(&spec).await;
                    }
                    self.driver.pause(&spec).await
                };
                self.leased(claimed, pause).await
            }
            Transition::Hibernate => self.leased(claimed, self.driver.hibernate(&spec)).await,
            Transition::Retire => {
                let retire = async {
                    self.driver.stop(&spec).await?;
                    self.driver.archive(&spec).await
                };
                self.leased(claimed, retire).await
            }
            _ => self.leased(claimed, self.driver.archive(&spec)).await,
        };
        if let Err(fault) = done {
            let e = match fault {
                Fault::Driver(e) => e,
                Fault::Timeout => return Err(self.abandon(&claimed, op, &unseen).await),
                Fault::LeaseLost => return Err(self.lease_lost(&claimed, op, &unseen).await),
            };
            match self.release(&claimed, &unseen).await {
                Ok(Some(_)) => {}
                Ok(None) => {
                    tracing::warn!(vm_id = %row.id, "claim not released: row moved on");
                }
                Err(se) => {
                    tracing::error!(error = %se, vm_id = %row.id, "claim not released");
                }
            }
            return Err(driver_status(&e));
        }
        let settle = Settle {
            to,
            reason: t.as_str(),
            active: false,
        };
        self.settle(&claimed, op, settle, &unseen)
            .await?
            .ok_or_else(conflict)
    }

    /// Finishes a start or reset: STARTING to RUNNING, or STARTING to FAILED on a driver error
    /// (`driver_timeout` past the deadline, `diverged` when the lease could not be held).
    /// `ABORTED` when the row moved on during the call.
    pub(super) async fn complete_start(&self, driven: Leased) -> Result<VmRow, Status> {
        let Leased {
            row: starting,
            unseen,
            done,
        } = driven;
        let op = starting.pending.map_or(VmOp::Start, |p| p.op);
        match done {
            Ok(()) => {}
            Err(Fault::Driver(e)) => return Err(self.mark_failed(&starting, &e, &unseen).await),
            Err(Fault::Timeout) => return Err(self.abandon(&starting, op, &unseen).await),
            Err(Fault::LeaseLost) => return Err(self.lease_lost(&starting, op, &unseen).await),
        }
        self.replays.interrupt(&starting.id);
        let settle = Settle {
            to: next(Some(starting.state), Transition::Started)?,
            reason: Transition::Started.as_str(),
            active: true,
        };
        let booted = self
            .settle(&starting, op, settle, &unseen)
            .await?
            .ok_or_else(conflict)?;
        self.forget_programs(&booted).await;
        self.replay_programs(&booted);
        self.deliver_scratch_clears(&booted);
        Ok(booted)
    }
}

//! VM state operations of the orchestrator: start, wake, sleep, reset, and their settling.

use std::time::Duration;

use tonic::Status;

use crate::driver::DriverErrorKind;
use crate::machine::{next, Transition, VmKind, VmState};
use crate::store::{NewVm, VmKey, VmOp, VmRow};

use super::fence::Settle;
use super::lease::{Fault, Leased};
use super::{conflict, driver_status, vm_busy, Lifecycle, MAX_ATTEMPTS, REASON_TIMEOUT};

/// How long `reset` waits before re-reading a VM that was busy or moved on.
const RESET_BACKOFF: Duration = Duration::from_millis(200);

impl Lifecycle {
    /// Creates the VM if there is none, or wakes it from PAUSED, HIBERNATED or ARCHIVED (a
    /// cold-storage restore). Idempotent while STARTING or RUNNING; only a FAILED VM must be
    /// reset. A RUNNING or PAUSED VM whose guest identity is due for renewal is reset first
    /// ([`Self::renew_if_due`]). A STARTING VM whose claim expired is re-driven here; a live wake or start claim
    /// returns the row as is (never RUNNING: the row keeps its settled state until the call
    /// settles), any other live claim answers `UNAVAILABLE` (`vm_busy`), and any other expired
    /// claim fails the VM (`timeout`; an ARCHIVED VM, which cannot fail, has it released and
    /// is woken). A STARTING VM without a claim (started by an instance from before claims
    /// existed) counts as claimed until `claim_timeout` after it started. A wake from ARCHIVED
    /// that finds nothing in cold storage answers `FAILED_PRECONDITION` (`vm_archive_missing`).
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
                    shared_enabled: wants_shared,
                    start_until: now + self.claim_timeout,
                };
                // `None`: a concurrent caller created it first; act on theirs.
                let Some(created) = self.store.create(&new, now).await? else {
                    continue;
                };
                let spec = created.spec();
                let started = self.leased(created, self.driver.start(&spec)).await;
                return self.complete_start(started).await;
            };
            if let Some(renewed) = self.renew_if_due(key, &row).await? {
                return Ok(renewed);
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
                    let spec = claimed.spec();
                    let driven = if op == VmOp::Reset {
                        self.leased(claimed, self.driver.reset(&spec)).await
                    } else {
                        self.leased(claimed, self.driver.start(&spec)).await
                    };
                    return self.complete_start(driven).await;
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
        let spec = claimed.spec();
        let Leased {
            row: claimed,
            unseen,
            done,
        } = match claimed.state {
            VmState::Paused => self.leased(claimed, self.driver.resume(&spec)).await,
            VmState::Archived => {
                self.leased(claimed, self.driver.restore_archived(&spec))
                    .await
            }
            _ => self.leased(claimed, self.driver.restore(&spec)).await,
        };
        match done {
            Ok(()) => {}
            Err(Fault::Driver(e)) if e.kind() == DriverErrorKind::NothingArchived => {
                return Err(self.archive_missing(&claimed, &e, &unseen).await)
            }
            Err(Fault::Driver(e)) => return Err(self.mark_failed(&claimed, &e, &unseen).await),
            Err(Fault::Timeout) => return Err(self.abandon(&claimed, VmOp::Wake, &unseen).await),
            Err(Fault::LeaseLost) => {
                return Err(self.lease_lost(&claimed, VmOp::Wake, &unseen).await)
            }
        }
        let settle = Settle {
            to: next(Some(claimed.state), Transition::Wake)?,
            reason: Transition::Wake.as_str(),
            active: true,
        };
        let woke = self
            .settle(&claimed, VmOp::Wake, settle, &unseen)
            .await?
            .ok_or_else(conflict)?;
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

    /// Rebuilds the VM from its image (any state to STARTING); the /shared volume is kept.
    /// A live claim excludes the reset like any other driver call: it re-reads up to
    /// `MAX_ATTEMPTS` times, `RESET_BACKOFF` apart, then answers `UNAVAILABLE` (`vm_busy`). An
    /// expired claim is taken over (its holder is dead or hung); the call that held it is fenced
    /// when it returns (see the module doc).
    pub async fn reset(&self, key: &VmKey) -> Result<VmRow, Status> {
        self.reset_unless_moved(key, None).await
    }

    /// [`Self::reset`], except that with `Some(version)` the reset is skipped, returning the row
    /// as it is, once the row's version is no longer `version`: another call already moved the
    /// VM (a renewal reset another ensure ran while this one backed off), so the judgement that
    /// made this reset necessary is stale.
    pub async fn reset_unless_moved(
        &self,
        key: &VmKey,
        version: Option<i32>,
    ) -> Result<VmRow, Status> {
        let wants_shared = self.wants_shared(key).await?;
        let mut busy = false;
        for attempt in 0..MAX_ATTEMPTS {
            if attempt > 0 {
                tokio::time::sleep(RESET_BACKOFF).await;
            }
            let row = self.status(key).await?;
            let to = next(Some(row.state), Transition::Reset)?;
            if row.pending.is_some_and(|p| p.live(self.clock.now_secs())) {
                busy = true;
                continue;
            }
            busy = false;
            if version.is_some_and(|v| v != row.version) {
                return Ok(row);
            }
            let Some(starting) = self.claim_reset(row, to, wants_shared).await? else {
                continue;
            };
            let spec = starting.spec();
            let rebuilt = self.leased(starting, self.driver.reset(&spec)).await;
            return self.complete_start(rebuilt).await;
        }
        Err(if busy { vm_busy() } else { conflict() })
    }

    /// Claims `row` for a reset to `to`; `None` when the row moved since it was read.
    async fn claim_reset(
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
    pub async fn advance(&self, row: &VmRow, t: Transition) -> Result<VmRow, Status> {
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
        let spec = claimed.spec();
        let Leased {
            row: claimed,
            unseen,
            done,
        } = match t {
            Transition::Pause => self.leased(claimed, self.driver.pause(&spec)).await,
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
    async fn complete_start(&self, driven: Leased) -> Result<VmRow, Status> {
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
        let settle = Settle {
            to: next(Some(starting.state), Transition::Started)?,
            reason: Transition::Started.as_str(),
            active: true,
        };
        self.settle(&starting, op, settle, &unseen)
            .await?
            .ok_or_else(conflict)
    }
}

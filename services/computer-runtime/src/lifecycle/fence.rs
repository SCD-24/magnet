//! The final write of a leased driver call, and what happens when it does not land (see the
//! policy in the `lifecycle` module doc). A holder stops at its own `held_until` (less a
//! margin), so a claim expires only when its holder is dead, hung, or has itself stopped; a
//! final write that finds the row moved on comes from such a holder.

use tonic::Status;

use crate::driver::DriverError;
use crate::machine::{next, Transition, VmState};
use crate::store::{Pending, StoreError, VmOp, VmRow};

use super::{conflict, driver_status, Lifecycle, MAX_ATTEMPTS};

/// Event reason of a VM failed because a driver call passed its deadline.
pub(crate) const REASON_DRIVER_TIMEOUT: &str = "driver_timeout";
/// Event reason of a VM failed because a driver call succeeded after its lease lapsed, or was
/// stopped mid-way because its holder could no longer hold the lease.
pub(crate) const REASON_DIVERGED: &str = "diverged";
/// Status message of a driver call stopped because its holder could no longer hold the lease.
pub(crate) const LEASE_LOST: &str = "lease_lost";
/// Status message of a wake from ARCHIVED that found nothing in cold storage: reset the VM.
pub(crate) const ARCHIVE_MISSING: &str = "vm_archive_missing";

/// The final write of a driver call that succeeded: the state reached, the event reason, and
/// whether it counts as activity.
#[derive(Debug, Clone, Copy)]
pub(super) struct Settle {
    pub(super) to: VmState,
    pub(super) reason: &'static str,
    pub(super) active: bool,
}

impl Lifecycle {
    /// Records a driver failure as FAILED (best effort) and returns the status to report. A
    /// later version carrying one of the renewals `sent` by this holder that it never saw land
    /// is still ours, and is failed instead. From a state with no FAILED edge (ARCHIVED: the
    /// volume is still in cold storage) the state is kept and only the claim is released.
    pub(super) async fn mark_failed(
        &self,
        row: &VmRow,
        cause: &DriverError,
        sent: &[Pending],
    ) -> Status {
        let status = driver_status(cause);
        match next(Some(row.state), Transition::Fail) {
            Ok(to) => self.record_failed(row, to, sent).await,
            Err(_) => self.release_logged(row, sent).await,
        }
        status
    }

    /// A wake from ARCHIVED whose restore from cold storage landed (the archive copy is
    /// discarded and a VMM runs) but whose daemon then never answered: ARCHIVED no longer
    /// describes the machine, so the VM is failed like any other ready failure (its event
    /// records ARCHIVED to FAILED), for Retire to stop its VMM or reset to rebuild it.
    pub(super) async fn fail_restored(
        &self,
        row: &VmRow,
        cause: &DriverError,
        sent: &[Pending],
    ) -> Status {
        self.record_failed(row, VmState::Failed, sent).await;
        driver_status(cause)
    }

    /// Moves `row` to FAILED (`to`) and releases the claim (best effort), on a later version
    /// instead when it carries one of the renewals `sent` by this holder that it never saw land.
    async fn record_failed(&self, row: &VmRow, to: VmState, sent: &[Pending]) {
        let mut row = row.clone();
        for _ in 0..MAX_ATTEMPTS {
            let now = self.clock.now_secs();
            match self
                .store
                .transition(&row, to, Transition::Fail.as_str(), now, false, None)
                .await
            {
                Ok(Some(_)) => return,
                Ok(None) => match self.adopt(&row, sent).await {
                    Ok(Some(current)) => row = current,
                    Ok(None) => {
                        tracing::warn!(vm_id = %row.id, "vm failure not recorded: row moved on");
                        return;
                    }
                    Err(e) => {
                        tracing::error!(error = %e, vm_id = %row.id, "could not record vm failure");
                        return;
                    }
                },
                Err(e) => {
                    tracing::error!(error = %e, vm_id = %row.id, "could not record vm failure");
                    return;
                }
            }
        }
    }

    /// A wake from ARCHIVED found nothing in cold storage (an archive made without a driver
    /// call, by an older release): releases the claim, keeps the VM ARCHIVED and answers
    /// `FAILED_PRECONDITION` (`vm_archive_missing`), so the caller resets it. Never boots a
    /// fresh volume in its place.
    pub(super) async fn archive_missing(
        &self,
        ours: &VmRow,
        cause: &DriverError,
        sent: &[Pending],
    ) -> Status {
        tracing::warn!(vm_id = %ours.id, error = %cause, "archived vm has nothing in cold storage; reset required");
        self.release_logged(ours, sent).await;
        Status::failed_precondition(ARCHIVE_MISSING)
    }

    /// Settles `ours`, whose `op` just succeeded on the driver: moves it to `s.to` and releases
    /// the claim in one write. A later version carrying one of the renewals `sent` by this
    /// holder that it never saw land is still ours, and is settled instead. `Ok(Some)` when
    /// that landed; `Ok(None)` when the row moved on (the lease lapsed), after failing it as
    /// `diverged` where that applies.
    pub(super) async fn settle(
        &self,
        ours: &VmRow,
        op: VmOp,
        s: Settle,
        sent: &[Pending],
    ) -> Result<Option<VmRow>, Status> {
        self.finish(ours, op, s, Some(REASON_DIVERGED), sent).await
    }

    /// Abandons `ours`, whose `op` passed its deadline: fails the VM (`driver_timeout`) and
    /// releases the claim in one write, on a later version instead when it carries one of the
    /// renewals `sent` by this holder that it never saw land. Returns the status to report.
    ///
    /// The abandoned call is only dropped here. The driver must kill the VMM process when its
    /// call is dropped (the Firecracker driver does, through its `OpGuard`): an effect that
    /// lands after abandonment cannot be fenced without driver-side support.
    pub(super) async fn abandon(&self, ours: &VmRow, op: VmOp, sent: &[Pending]) -> Status {
        tracing::error!(vm_id = %ours.id, op = op.as_str(), "vm driver call passed its deadline: abandoned");
        let status = Status::unavailable(REASON_DRIVER_TIMEOUT);
        let Ok(to) = next(Some(ours.state), Transition::Fail) else {
            if let Err(e) = self.release(ours, sent).await {
                tracing::error!(error = %e, vm_id = %ours.id, "claim not released");
            }
            return status;
        };
        let fail = Settle {
            to,
            reason: REASON_DRIVER_TIMEOUT,
            active: false,
        };
        if let Err(e) = self
            .finish(ours, op, fail, Some(REASON_DRIVER_TIMEOUT), sent)
            .await
        {
            tracing::error!(error = %e, vm_id = %ours.id, "vm driver timeout not recorded");
        }
        status
    }

    /// Ends `ours`, whose `op` was dropped because the holder could no longer hold its lease
    /// (`Fault::LeaseLost`). The call stopped mid-way, so the machine may not be where the row
    /// says: while the row is still ours it is failed (`diverged`) and the claim released in
    /// one write. The row is still ours when it is `ours`, or a later version in the same state
    /// whose claim is one of the renewals `sent` by this holder that it never saw land (one
    /// committed as the holder stopped): that version is failed and released instead. Only a
    /// row with a claim this holder never sent has moved on: the holder stopped before anyone
    /// could take its claim over, so the newer row is left as it is. Answers `ABORTED`
    /// (`lease_lost`).
    ///
    /// As with `abandon`, the driver must stop the VMM operation when the call is dropped.
    pub(super) async fn lease_lost(&self, ours: &VmRow, op: VmOp, sent: &[Pending]) -> Status {
        let status = Status::aborted(LEASE_LOST);
        let Ok(to) = next(Some(ours.state), Transition::Fail) else {
            if let Err(e) = self.release(ours, sent).await {
                tracing::error!(error = %e, vm_id = %ours.id, "claim not released");
            }
            return status;
        };
        let fail = Settle {
            to,
            reason: REASON_DIVERGED,
            active: false,
        };
        if let Err(e) = self.finish(ours, op, fail, None, sent).await {
            tracing::error!(error = %e, vm_id = %ours.id, "vm lease loss not recorded");
        }
        status
    }

    /// Writes `s` over the claim this holder owns on `ours` (CAS on its version). A write that
    /// failed is retried while the stored version is still ours, so the claim is never left
    /// behind by a write that did not land; a failed write whose re-read finds exactly the row
    /// it meant to write (version one above ours, state `s.to`, no claim) landed, and counts as
    /// written. A re-read row in `ours`'s state whose claim is one of `sent` (renewals of this
    /// holder that landed unseen) is still ours: the write is retried on its version. When the
    /// row moved on, it is handed to `diverged` with `lost_reason` (left as is when `None`) and
    /// the call answers `Ok(None)`. After `MAX_ATTEMPTS` failed writes the last error is
    /// returned; the claim then expires and the sweep fails the VM (`timeout`).
    async fn finish(
        &self,
        ours: &VmRow,
        op: VmOp,
        s: Settle,
        lost_reason: Option<&'static str>,
        sent: &[Pending],
    ) -> Result<Option<VmRow>, Status> {
        let mut last = conflict();
        let mut adopted: Option<VmRow> = None;
        for _ in 0..MAX_ATTEMPTS {
            let ours = adopted.as_ref().unwrap_or(ours);
            let now = self.clock.now_secs();
            let erred = match self
                .store
                .transition(ours, s.to, s.reason, now, s.active, None)
                .await
            {
                Ok(Some(row)) => return Ok(Some(row)),
                Ok(None) => false,
                Err(e) => {
                    tracing::error!(error = %e, vm_id = %ours.id, op = op.as_str(), "vm final write failed");
                    last = e.into();
                    true
                }
            };
            match self.store.get_by_id(&ours.user_id, &ours.id).await {
                // Still ours: the write did not land. Write it again.
                Ok(Some(current)) if current.version == ours.version => {}
                // The failed write landed; only its reply was lost.
                Ok(Some(current))
                    if erred
                        && current.version == ours.version + 1
                        && current.state == s.to
                        && current.pending.is_none() =>
                {
                    return Ok(Some(current));
                }
                // A renewal this holder sent landed unseen: the row is still ours.
                Ok(Some(current)) if still_ours(ours, &current, sent) => {
                    adopted = Some(current);
                }
                Ok(Some(current)) => {
                    if let Some(reason) = lost_reason {
                        self.diverged(current, op, reason).await;
                    } else {
                        tracing::warn!(
                            vm_id = %current.id,
                            op = op.as_str(),
                            state = %current.state,
                            "vm moved on after its holder stopped: left as is"
                        );
                    }
                    return Ok(None);
                }
                Ok(None) => {
                    tracing::warn!(vm_id = %ours.id, op = op.as_str(), "vm gone after a driver call");
                    return Ok(None);
                }
                Err(e) => {
                    tracing::error!(error = %e, vm_id = %ours.id, op = op.as_str(), "vm re-read failed");
                    last = e.into();
                }
            }
        }
        Err(last)
    }

    /// Releases the claim this holder owns on `ours` (CAS on its version), leaving the state as
    /// it is. When the CAS misses and the re-read row is still ours (a later version carrying
    /// one of the renewals `sent` by this holder that it never saw land), the release is
    /// written on that version instead. `Ok(None)` when the row moved on.
    pub(super) async fn release(
        &self,
        ours: &VmRow,
        sent: &[Pending],
    ) -> Result<Option<VmRow>, StoreError> {
        let mut ours = ours.clone();
        for _ in 0..MAX_ATTEMPTS {
            if let Some(released) = self.store.claim(&ours, None).await? {
                return Ok(Some(released));
            }
            match self.adopt(&ours, sent).await? {
                Some(current) => ours = current,
                None => return Ok(None),
            }
        }
        Ok(None)
    }

    /// [`Self::release`], logging instead of returning a failure: for a caller that already
    /// has the status to report.
    pub(super) async fn release_logged(&self, ours: &VmRow, sent: &[Pending]) {
        match self.release(ours, sent).await {
            Ok(Some(_)) => {}
            Ok(None) => tracing::warn!(vm_id = %ours.id, "claim not released: row moved on"),
            Err(e) => tracing::error!(error = %e, vm_id = %ours.id, "claim not released"),
        }
    }

    /// Re-reads `ours` after a write on it missed, and returns the row when it is still ours:
    /// a later version carrying one of the renewals `sent` by this holder that it never saw
    /// land. `Ok(None)` when it moved on (never re-read when nothing was `sent` unseen).
    pub(super) async fn adopt(
        &self,
        ours: &VmRow,
        sent: &[Pending],
    ) -> Result<Option<VmRow>, StoreError> {
        if sent.is_empty() {
            return Ok(None);
        }
        let current = self.store.get_by_id(&ours.user_id, &ours.id).await?;
        Ok(current.filter(|current| still_ours(ours, current, sent)))
    }

    /// A driver call's final write lost: the row moved on while the call ran, so the machine
    /// may not be where the row says. Logs it and, unless the VM is already FAILED or another
    /// claim is live, fails it with `reason` (only a reset, which rebuilds the machine from its
    /// image from any state, recovers it). Never drives the machine.
    async fn diverged(&self, mut current: VmRow, op: VmOp, reason: &'static str) {
        tracing::warn!(
            vm_id = %current.id,
            op = op.as_str(),
            state = %current.state,
            pending = current.pending.map(|p| p.op.as_str()),
            "vm driver call outlived its lease: the row moved on"
        );
        for _ in 0..MAX_ATTEMPTS {
            let now = self.clock.now_secs();
            if current.state == VmState::Failed || current.pending.is_some_and(|p| p.live(now)) {
                return;
            }
            let Ok(to) = next(Some(current.state), Transition::Fail) else {
                return;
            };
            match self
                .store
                .transition(&current, to, reason, now, false, None)
                .await
            {
                Ok(Some(_)) => return,
                Ok(None) => {}
                Err(e) => {
                    tracing::error!(error = %e, vm_id = %current.id, "vm divergence not recorded");
                    return;
                }
            }
            current = match self.store.get_by_id(&current.user_id, &current.id).await {
                Ok(Some(row)) => row,
                Ok(None) => return,
                Err(e) => {
                    tracing::error!(error = %e, vm_id = %current.id, "vm divergence not recorded");
                    return;
                }
            };
        }
        tracing::error!(vm_id = %current.id, "vm divergence not recorded: the row kept moving");
    }
}

/// Whether `current`, re-read after a write on `ours` missed, is still this holder's row: a
/// later version in the same state whose claim is one of the renewals `sent` by this holder
/// that it never saw land.
fn still_ours(ours: &VmRow, current: &VmRow, sent: &[Pending]) -> bool {
    current.version > ours.version
        && current.state == ours.state
        && current.pending.is_some_and(|p| sent.contains(&p))
}

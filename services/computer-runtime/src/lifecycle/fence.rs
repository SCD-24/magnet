use tonic::Status;

use crate::driver::DriverError;
use crate::machine::{next, Transition, VmState};
use crate::store::{Pending, StoreError, VmOp, VmRow};

use super::{conflict, driver_status, Lifecycle, MAX_ATTEMPTS};

pub(crate) const REASON_DRIVER_TIMEOUT: &str = "driver_timeout";
pub(crate) const REASON_DIVERGED: &str = "diverged";
pub(crate) const LEASE_LOST: &str = "lease_lost";
pub(crate) const ARCHIVE_MISSING: &str = "vm_archive_missing";

#[derive(Debug, Clone, Copy)]
pub(super) struct Settle {
    pub(super) to: VmState,
    pub(super) reason: &'static str,
    pub(super) active: bool,
}

impl Lifecycle {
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

    pub(super) async fn fail_restored(
        &self,
        row: &VmRow,
        cause: &DriverError,
        sent: &[Pending],
    ) -> Status {
        self.record_failed(row, VmState::Failed, sent).await;
        driver_status(cause)
    }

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

    pub(super) async fn settle(
        &self,
        ours: &VmRow,
        op: VmOp,
        s: Settle,
        sent: &[Pending],
    ) -> Result<Option<VmRow>, Status> {
        self.finish(ours, op, s, Some(REASON_DIVERGED), sent).await
    }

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
                Ok(Some(current)) if current.version == ours.version => {}
                Ok(Some(current))
                    if erred
                        && current.version == ours.version + 1
                        && current.state == s.to
                        && current.pending.is_none() =>
                {
                    return Ok(Some(current));
                }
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

    pub(super) async fn release_logged(&self, ours: &VmRow, sent: &[Pending]) {
        match self.release(ours, sent).await {
            Ok(Some(_)) => {}
            Ok(None) => tracing::warn!(vm_id = %ours.id, "claim not released: row moved on"),
            Err(e) => tracing::error!(error = %e, vm_id = %ours.id, "claim not released"),
        }
    }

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

fn still_ours(ours: &VmRow, current: &VmRow, sent: &[Pending]) -> bool {
    current.version > ours.version
        && current.state == ours.state
        && current.pending.is_some_and(|p| sent.contains(&p))
}

//! The lifecycle orchestrator: state machine + driver + store + clock.
//!
//! Concurrency model: every state change is a compare-and-set on the row's `version`. A
//! caller that loses the race re-reads and acts on the winner's state, so concurrent callers
//! never both start (or both wake) one VM.

// `tonic::Status` is the error type of every gRPC-facing call.
#![allow(clippy::result_large_err)]

use std::sync::Arc;

use tonic::Status;

use crate::clock::Clock;
use crate::driver::{DriverError, VmDriver};
use crate::machine::{next, Transition, VmState};
use crate::store::{NewVm, VmKey, VmRow, VmStore};

/// How many times a call re-reads after losing a race before giving up.
const MAX_ATTEMPTS: usize = 5;

/// Drives VM lifecycle transitions.
pub struct Lifecycle {
    pub(crate) store: Arc<dyn VmStore>,
    pub(crate) driver: Arc<dyn VmDriver>,
    pub(crate) clock: Arc<dyn Clock>,
    image_version: String,
}

fn driver_status(e: &DriverError) -> Status {
    tracing::error!(error = %e, "driver failure");
    Status::unavailable("driver_failed")
}

fn conflict() -> Status {
    Status::aborted("concurrent_update")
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
        Self {
            store,
            driver,
            clock,
            image_version,
        }
    }

    /// Creates the VM if there is none, or wakes it from PAUSED or HIBERNATED. Idempotent
    /// while STARTING or RUNNING; FAILED and ARCHIVED VMs must be reset.
    pub async fn ensure_running(&self, key: &VmKey) -> Result<VmRow, Status> {
        for _ in 0..MAX_ATTEMPTS {
            let now = self.clock.now_secs();
            let Some(row) = self.store.get(key).await? else {
                next(None, Transition::Create)?;
                let new = NewVm {
                    id: ulid::Ulid::new().to_string(),
                    key: key.clone(),
                    image_version: self.image_version.clone(),
                };
                // `None`: a concurrent caller created it first; act on theirs.
                let Some(created) = self.store.create(&new, now).await? else {
                    continue;
                };
                let started = self.driver.start(&created.spec()).await;
                return self.complete_start(created, started).await;
            };
            if matches!(row.state, VmState::Starting | VmState::Running) {
                self.store.touch(&row, now).await?;
                return Ok(row);
            }
            let to = next(Some(row.state), Transition::Wake)?;
            // Claim the wake first so only one caller drives the machine.
            let Some(woke) = self
                .store
                .transition(&row, to, Transition::Wake.as_str(), now, true)
                .await?
            else {
                continue;
            };
            let spec = woke.spec();
            let res = if row.state == VmState::Paused {
                self.driver.resume(&spec).await
            } else {
                self.driver.restore(&spec).await
            };
            return match res {
                Ok(()) => Ok(woke),
                Err(e) => Err(self.mark_failed(&woke, &e).await),
            };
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

    /// Puts the VM to sleep one step: RUNNING to PAUSED, or PAUSED to HIBERNATED.
    pub async fn sleep(&self, key: &VmKey) -> Result<VmRow, Status> {
        let row = self.status(key).await?;
        let t = if row.state == VmState::Paused {
            Transition::Hibernate
        } else {
            Transition::Pause
        };
        self.advance(&row, t).await
    }

    /// Rebuilds the VM from its image (any state to STARTING); the /shared volume is kept.
    pub async fn reset(&self, key: &VmKey) -> Result<VmRow, Status> {
        let row = self.status(key).await?;
        let to = next(Some(row.state), Transition::Reset)?;
        let now = self.clock.now_secs();
        let Some(starting) = self
            .store
            .transition(&row, to, Transition::Reset.as_str(), now, true)
            .await?
        else {
            return Err(conflict());
        };
        let rebuilt = self.driver.reset(&starting.spec()).await;
        self.complete_start(starting, rebuilt).await
    }

    /// Applies a sleep-direction edge (`Pause`, `Hibernate` or `Archive`): runs the driver
    /// operation, then records the new state. A driver failure leaves the state unchanged.
    pub async fn advance(&self, row: &VmRow, t: Transition) -> Result<VmRow, Status> {
        let to = next(Some(row.state), t)?;
        let spec = row.spec();
        let done = match t {
            Transition::Pause => self.driver.pause(&spec).await,
            Transition::Hibernate => self.driver.hibernate(&spec).await,
            _ => Ok(()),
        };
        done.map_err(|e| driver_status(&e))?;
        let now = self.clock.now_secs();
        self.store
            .transition(row, to, t.as_str(), now, false)
            .await?
            .ok_or_else(conflict)
    }

    /// Finishes a start or reset: STARTING to RUNNING, or STARTING to FAILED on a driver error.
    async fn complete_start(
        &self,
        starting: VmRow,
        driven: Result<(), DriverError>,
    ) -> Result<VmRow, Status> {
        if let Err(e) = driven {
            return Err(self.mark_failed(&starting, &e).await);
        }
        let to = next(Some(starting.state), Transition::Started)?;
        let now = self.clock.now_secs();
        match self
            .store
            .transition(&starting, to, Transition::Started.as_str(), now, true)
            .await?
        {
            Some(running) => Ok(running),
            // A concurrent reset or failure moved it on; report where it is now.
            None => self
                .store
                .get_by_id(&starting.user_id, &starting.id)
                .await?
                .ok_or_else(|| Status::not_found("vm_not_found")),
        }
    }

    /// Records a driver failure as FAILED (best effort) and returns the status to report.
    async fn mark_failed(&self, row: &VmRow, cause: &DriverError) -> Status {
        let status = driver_status(cause);
        let Ok(to) = next(Some(row.state), Transition::Fail) else {
            return status;
        };
        let now = self.clock.now_secs();
        if let Err(e) = self
            .store
            .transition(row, to, Transition::Fail.as_str(), now, false)
            .await
        {
            tracing::error!(error = %e, vm_id = %row.id, "could not record vm failure");
        }
        status
    }
}

//! The detached reinstall of one installing offer, answered by the user or started
//! automatically right after a bring-up: the VM woken (answered only), daemon calls in chunks,
//! busy retries, activity kept fresh so the idle loop does not pause the VM mid-install, then
//! the offer finished and its outcome event appended. A VM that does not come up fails every
//! name.

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use tokio::task::JoinHandle;
use tonic::Status;

use crate::clock::Clock;
use crate::config::DEFAULT_PAUSE_AFTER_SECS;
use crate::desktop::{PackageDriver, Reinstall, ReinstallError, REINSTALL_PACKAGES_PER_CALL};
use crate::driver::VmSpec;
use crate::lifecycle::Lifecycle;
use crate::packages::{
    FailedPackage, Offer, OfferResult, PackageStore, BUSY_ATTEMPTS, EVENT_REINSTALLED,
    EVENT_REINSTALL_FAILED,
};
use crate::store::{VmKey, VmRow, VmStore};

/// Failure reason of every name left when the daemon stayed busy.
pub(super) const REASON_BUSY: &str = "install_busy";
/// Failure reason of every name left when a daemon call failed.
pub(super) const REASON_DRIVER: &str = "driver_failed";
/// Activity touches per pause timeout while a reinstall runs.
const TOUCHES_PER_PAUSE: u32 = 10;
/// Shortest wait between two activity touches, however short the pause timeout.
const MIN_ACTIVITY_INTERVAL: Duration = Duration::from_secs(1);
/// Failure reason of every name when the VM could not be brought to RUNNING.
pub(super) const REASON_NOT_READY: &str = "vm_not_ready";
/// Wait before the one retry of a failed `finish_offer`.
const FINISH_RETRY_DELAY: Duration = Duration::from_secs(1);

/// How often a running reinstall records activity on its VM when the idle loop pauses a VM
/// `pause_after` seconds after its last activity: a tenth of that, at least
/// [`MIN_ACTIVITY_INTERVAL`] (600 s gives 60 s).
pub(crate) fn activity_interval(pause_after: i64) -> Duration {
    let pause = Duration::from_secs(pause_after.unsigned_abs());
    (pause / TOUCHES_PER_PAUSE).max(MIN_ACTIVITY_INTERVAL)
}

/// How a reinstall reaches its RUNNING VM. An enum rather than an optional lifecycle, so a
/// reinstall always has exactly one way to its VM.
enum Target {
    /// An answered offer: the VM placed at the key is woken (and waited for) first.
    Wake(Arc<Lifecycle>, VmKey),
    /// An automatic reinstall: the VM a bring-up just settled RUNNING, used as is.
    Running(VmRow),
}

/// The detached reinstall of one installing offer.
pub(crate) struct Reinstaller {
    store: Arc<dyn PackageStore>,
    driver: Arc<dyn PackageDriver>,
    /// Where the VM's activity is recorded.
    vms: Arc<dyn VmStore>,
    /// The time activity is recorded at.
    clock: Arc<dyn Clock>,
    /// The VM the reinstall runs on.
    target: Target,
    /// The installing offer.
    offer: Offer,
    /// The approved names to reinstall, without duplicates.
    names: Vec<String>,
    /// How often the VM's activity is recorded while the reinstall runs.
    activity: Duration,
}

impl Reinstaller {
    /// A reinstall of `names` for the installing `offer` of the VM placed at `key`, recording
    /// activity at the default pause timeout's pace.
    pub(super) fn new(
        store: Arc<dyn PackageStore>,
        lifecycle: Arc<Lifecycle>,
        key: VmKey,
        offer: Offer,
        names: Vec<String>,
    ) -> Self {
        Self {
            store,
            driver: lifecycle.desktops.clone(),
            vms: lifecycle.store.clone(),
            clock: lifecycle.clock.clone(),
            target: Target::Wake(lifecycle, key),
            offer,
            names,
            activity: activity_interval(DEFAULT_PAUSE_AFTER_SECS),
        }
    }

    /// The automatic reinstall of `names` for the installing `offer` of `vm`, which a bring-up
    /// just settled RUNNING: no wake, and its events carry `auto: true`. Activity is recorded
    /// on `vms` at `clock`'s time, at the default pause timeout's pace.
    pub(crate) fn running(
        store: Arc<dyn PackageStore>,
        driver: Arc<dyn PackageDriver>,
        vms: Arc<dyn VmStore>,
        clock: Arc<dyn Clock>,
        vm: VmRow,
        offer: Offer,
        names: Vec<String>,
    ) -> Self {
        Self {
            store,
            driver,
            vms,
            clock,
            target: Target::Running(vm),
            offer,
            names,
            activity: activity_interval(DEFAULT_PAUSE_AFTER_SECS),
        }
    }

    /// Whether this is an automatic reinstall rather than an answered one.
    fn auto(&self) -> bool {
        matches!(self.target, Target::Running(_))
    }

    /// Records activity every `activity` while the reinstall runs.
    pub(crate) fn with_activity(mut self, activity: Duration) -> Self {
        self.activity = activity;
        self
    }

    /// Runs the reinstall on its own task, `base_delay` before the first busy retry.
    pub(crate) fn spawn(self, base_delay: Duration) -> JoinHandle<()> {
        tokio::spawn(self.run(base_delay))
    }

    /// Wakes the VM (answered only) and reinstalls, or fails every name ([`REASON_NOT_READY`])
    /// when the VM does not come up; then finishes the offer and appends its event. Store
    /// failures are logged.
    async fn run(self, base_delay: Duration) {
        let result = match self.running_vm().await {
            Ok(vm) => self.install_active(&vm, base_delay).await,
            Err(e) => {
                tracing::warn!(offer_id = %self.offer.id, error = %e, "reinstall vm not ready");
                failed(&self.names, REASON_NOT_READY)
            }
        };
        self.finish(&result).await;
        self.record(&result).await;
    }

    /// The RUNNING VM to reinstall on: woken and waited for, or the one already RUNNING.
    async fn running_vm(&self) -> Result<VmRow, Status> {
        match &self.target {
            Target::Wake(lifecycle, key) => lifecycle.wait_running(key).await,
            Target::Running(vm) => Ok(vm.clone()),
        }
    }

    /// [`Self::install`] on the RUNNING `vm`, touching its activity every `activity` meanwhile.
    async fn install_active(&self, vm: &VmRow, base_delay: Duration) -> OfferResult {
        let spec = vm.spec();
        let install = self.install(&spec, base_delay);
        tokio::pin!(install);
        let mut ticker = tokio::time::interval(self.activity);
        loop {
            tokio::select! {
                result = &mut install => return result,
                _ = ticker.tick() => self.touch(vm).await,
            }
        }
    }

    /// Records activity on `vm`; a failure is logged.
    async fn touch(&self, vm: &VmRow) {
        let now = self.clock.now_secs();
        if let Err(e) = self.vms.touch(vm, now).await {
            tracing::warn!(vm_id = %vm.id, error = %e, "reinstall activity not recorded");
        }
    }

    /// Moves the offer to done with `result`, retrying once after a store error.
    async fn finish(&self, result: &OfferResult) {
        let (user, offer_id) = (&self.offer.user_id, &self.offer.id);
        let mut done = self.store.finish_offer(user, offer_id, result).await;
        if done.is_err() {
            tokio::time::sleep(FINISH_RETRY_DELAY).await;
            done = self.store.finish_offer(user, offer_id, result).await;
        }
        match done {
            Ok(true) => {}
            Ok(false) => {
                tracing::warn!(offer_id = %offer_id, "package offer was not installing");
            }
            Err(e) => {
                tracing::warn!(offer_id = %offer_id, error = %e, "package offer not finished");
            }
        }
    }

    /// Reinstalls [`REINSTALL_PACKAGES_PER_CALL`] names at a time; once a call fails, every
    /// name not yet installed fails with its reason.
    async fn install(&self, spec: &VmSpec, base_delay: Duration) -> OfferResult {
        let mut result = OfferResult::default();
        for (i, chunk) in self.names.chunks(REINSTALL_PACKAGES_PER_CALL).enumerate() {
            match self.chunk(spec, chunk, base_delay).await {
                Ok(done) => absorb(&mut result, done),
                Err(reason) => {
                    let rest = &self.names[i * REINSTALL_PACKAGES_PER_CALL..];
                    result.failed.extend(failed(rest, reason).failed);
                    break;
                }
            }
        }
        result
    }

    /// One daemon call for `names`, retried with doubling waits from `base_delay` while the
    /// daemon is busy, at most [`BUSY_ATTEMPTS`] calls; the failure reason when it never ran.
    async fn chunk(
        &self,
        spec: &VmSpec,
        names: &[String],
        base_delay: Duration,
    ) -> Result<Reinstall, &'static str> {
        let mut delay = base_delay;
        for attempt in 1..=BUSY_ATTEMPTS {
            match self.driver.reinstall_packages(spec, names).await {
                Ok(done) => return Ok(done),
                Err(ReinstallError::Driver(e)) => {
                    tracing::warn!(vm_id = %spec.id, error = %e, "package reinstall failed");
                    return Err(REASON_DRIVER);
                }
                Err(ReinstallError::Busy) if attempt < BUSY_ATTEMPTS => {
                    tokio::time::sleep(delay).await;
                    delay *= 2;
                }
                Err(ReinstallError::Busy) => {}
            }
        }
        Err(REASON_BUSY)
    }

    /// Appends the outcome event: names and ids only, plus `auto: true` when automatic.
    async fn record(&self, result: &OfferResult) {
        let event = if result.failed.is_empty() {
            EVENT_REINSTALLED
        } else {
            EVENT_REINSTALL_FAILED
        };
        let failed: Vec<&str> = result.failed.iter().map(|f| f.package.as_str()).collect();
        let (user, vm_id) = (&self.offer.user_id, &self.offer.vm_id);
        let mut payload = json!({
            "vm_id": vm_id, "offer_id": self.offer.id,
            "installed": result.installed, "failed": failed,
        });
        if self.auto() {
            payload["auto"] = json!(true);
        }
        if let Err(e) = self.store.append_event(user, vm_id, event, &payload).await {
            tracing::warn!(vm_id = %vm_id, error = %e, "package reinstall event not recorded");
        }
    }
}

/// Adds one call's outcome to `result`; names already present count as installed.
fn absorb(result: &mut OfferResult, done: Reinstall) {
    result.installed.extend(done.installed);
    result.installed.extend(done.present);
    result.failed.extend(done.failed);
}

/// Every name of `names` failed with `reason`.
pub(super) fn failed(names: &[String], reason: &str) -> OfferResult {
    let failed = names.iter().map(|n| FailedPackage {
        package: n.clone(),
        reason: reason.to_owned(),
    });
    OfferResult {
        installed: Vec::new(),
        failed: failed.collect(),
    }
}

#[cfg(test)]
#[path = "packages_reinstall_tests.rs"]
mod tests;

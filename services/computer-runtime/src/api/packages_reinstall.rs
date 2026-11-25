//! The detached reinstall of one installing offer, answered by the user or started
//! automatically right after a bring-up: the VM woken (answered only), daemon calls in chunks,
//! busy retries, activity kept fresh so the idle loop does not pause the VM mid-install, then
//! the offer finished and its outcome event appended. A VM that does not come up fails every
//! name. Apt names install first, then approved local debs from their recorded file; a deb
//! row never goes through apt. Every other name, and every name when the approvals cannot be
//! read, goes to apt as before. A deb batch counts as a root action (#925): the VM's root taint is
//! written before it is sent, and when that fails the debs are skipped.

use std::collections::HashMap;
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
    ApprovedPackage, DebEntry, FailedPackage, Offer, OfferHold, OfferResult, PackageSource,
    PackageStore, BUSY_ATTEMPTS, EVENT_REINSTALLED, EVENT_REINSTALL_FAILED,
};
use crate::store::{VmKey, VmRow, VmStore};

/// Failure reason of every name left when the daemon stayed busy.
pub(super) const REASON_BUSY: &str = "install_busy";
/// Failure reason of every name left when a daemon call failed.
pub(super) const REASON_DRIVER: &str = "driver_failed";
/// Failure reason of every deb left when the VM's root taint could not be written (#925).
pub(super) const REASON_TAINT: &str = "root_taint_not_recorded";
/// Failure reason of every deb an automatic reinstall was handed: only an answer installs one.
pub(super) const REASON_DEB_NEEDS_ANSWER: &str = "deb_needs_answer";
/// Activity touches per pause timeout while a reinstall runs.
const TOUCHES_PER_PAUSE: u32 = 10;
/// Shortest wait between two activity touches, however short the pause timeout.
const MIN_ACTIVITY_INTERVAL: Duration = Duration::from_secs(1);
/// Failure reason of every name when the VM could not be brought to RUNNING.
pub(super) const REASON_NOT_READY: &str = "vm_not_ready";
/// Most `.deb` files per `ReinstallLocalDebs` call: the daemon refuses more.
const REINSTALL_DEBS_PER_CALL: usize = 10;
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

/// One daemon call's worth of names: apt names, or approved local debs.
#[derive(Clone, Copy)]
enum Batch<'a> {
    Apt(&'a [String]),
    Debs(&'a [DebEntry]),
}

impl Batch<'_> {
    /// The package names the call is for.
    fn names(self) -> Vec<String> {
        match self {
            Batch::Apt(names) => names.to_vec(),
            Batch::Debs(debs) => debs.iter().map(|d| d.package.clone()).collect(),
        }
    }
}

/// An offer's names split by how they reinstall: the deb rows of the user's approvals, and
/// every other name for apt.
#[derive(Default)]
struct Split {
    apt: Vec<String>,
    debs: Vec<DebEntry>,
}

/// Splits `names`: a name whose row in `rows` is a deb with its file is a deb, any other is apt.
fn split(names: &[String], rows: Vec<ApprovedPackage>) -> Split {
    let rows: HashMap<String, ApprovedPackage> =
        rows.into_iter().map(|r| (r.package.clone(), r)).collect();
    let mut out = Split::default();
    for name in names {
        match rows.get(name) {
            Some(ApprovedPackage {
                source: PackageSource::Deb,
                deb: Some(d),
                ..
            }) => out.debs.push(DebEntry {
                package: name.clone(),
                version: d.version.clone(),
                path: d.path.clone(),
                sha256: d.sha256.clone(),
            }),
            _ => out.apt.push(name.clone()),
        }
    }
    out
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
    /// The VM's package hold, kept until the offer is finished (automatic only).
    hold: Option<OfferHold>,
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
            hold: None,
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
            hold: None,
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

    /// Keeps `hold` until the offer is finished, so actions waiting on it run after the
    /// reinstall.
    pub(crate) fn holding(mut self, hold: OfferHold) -> Self {
        self.hold = Some(hold);
        self
    }

    /// Runs the reinstall on its own task, `base_delay` before the first busy retry.
    pub(crate) fn spawn(self, base_delay: Duration) -> JoinHandle<()> {
        tokio::spawn(self.run(base_delay))
    }

    /// Wakes the VM (answered only) and reinstalls, or fails every name ([`REASON_NOT_READY`])
    /// when the VM does not come up; then finishes the offer, releases its hold and appends its
    /// event. Store failures are logged.
    async fn run(mut self, base_delay: Duration) {
        let result = match self.running_vm().await {
            Ok(vm) => self.install_active(&vm, base_delay).await,
            Err(e) => {
                tracing::warn!(offer_id = %self.offer.id, error = %e, "reinstall vm not ready");
                failed(&self.names, REASON_NOT_READY)
            }
        };
        self.finish(&result).await;
        drop(self.hold.take());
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
        let install = self.install(vm, base_delay);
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

    /// The names split into apt and deb rows; every name is apt when the approvals cannot be
    /// read, which is how a reinstall ran before local debs.
    async fn routed(&self) -> Split {
        match self.store.approved(&self.offer.user_id).await {
            Ok(rows) => split(&self.names, rows),
            Err(e) => {
                tracing::warn!(offer_id = %self.offer.id, error = %e, "approved packages unreadable, reinstalling all via apt");
                Split {
                    apt: self.names.clone(),
                    debs: Vec::new(),
                }
            }
        }
    }

    /// Reinstalls the names: apt names [`REINSTALL_PACKAGES_PER_CALL`] at a time, then the deb
    /// rows among them [`REINSTALL_DEBS_PER_CALL`] at a time; once a call fails, every name
    /// not yet installed fails with its reason. An automatic reinstall installs no deb.
    async fn install(&self, vm: &VmRow, base_delay: Duration) -> OfferResult {
        let mut split = self.routed().await;
        let mut result = OfferResult::default();
        if self.auto() && !split.debs.is_empty() {
            // The offer check never hands an automatic reinstall a deb (#925); if one ever did,
            // it is refused here rather than installed without the user's answer.
            let debs = std::mem::take(&mut split.debs);
            let names: Vec<String> = debs.into_iter().map(|d| d.package).collect();
            result.failed = failed(&names, REASON_DEB_NEEDS_ANSWER).failed;
        }
        let apt = split
            .apt
            .chunks(REINSTALL_PACKAGES_PER_CALL)
            .map(Batch::Apt);
        let debs = split.debs.chunks(REINSTALL_DEBS_PER_CALL).map(Batch::Debs);
        let batches: Vec<Batch> = apt.chain(debs).collect();
        self.install_batches(vm, &batches, base_delay, &mut result)
            .await;
        result
    }

    /// Runs `batches` in order into `result`; once one fails, it and every later one fail with
    /// its reason.
    async fn install_batches(
        &self,
        vm: &VmRow,
        batches: &[Batch<'_>],
        base_delay: Duration,
        result: &mut OfferResult,
    ) {
        let spec = vm.spec();
        for (i, batch) in batches.iter().enumerate() {
            match self.chunk(vm, &spec, *batch, base_delay).await {
                Ok(done) => absorb(result, done),
                Err(reason) => {
                    let rest = batches[i..].iter().flat_map(|b| b.names());
                    result
                        .failed
                        .extend(failed(&rest.collect::<Vec<_>>(), reason).failed);
                    return;
                }
            }
        }
    }

    /// Before each send of a deb batch, records on `vm` that root-authored code is about to run
    /// there (`computer.vm.root_tainted`, #925): a deb is a file a root command installed, and
    /// its maintainer scripts run as root, so this is a root action even when the user approved
    /// the offer. Fails closed like `exec_root` does: the reason when the taint cannot be
    /// written, and the debs are not sent. Any apt batch passes. It is written before every
    /// attempt, not once per batch: a busy retry can come minutes later, and a Reset that
    /// cold-boots on a fresh disk meanwhile clears the taint.
    async fn taint_before_debs(&self, vm: &VmRow, batch: Batch<'_>) -> Result<(), &'static str> {
        if !matches!(batch, Batch::Debs(_)) {
            return Ok(());
        }
        self.vms.mark_root_tainted(vm).await.map_err(|e| {
            tracing::error!(vm_id = %vm.id, error = %e, "root taint not recorded: debs skipped");
            REASON_TAINT
        })
    }

    /// After a deb batch was sent, records the taint again, as `exec_root` does (#924): a Reset
    /// that settled on a fresh disk while the call was in flight cleared it, and the debs then
    /// ran in that new guest. The answer of the call is not changed (root may have run); a
    /// failed write is logged at error level.
    async fn taint_after_debs(&self, vm: &VmRow, batch: Batch<'_>) {
        if !matches!(batch, Batch::Debs(_)) {
            return;
        }
        if let Err(e) = self.vms.mark_root_tainted(vm).await {
            tracing::error!(vm_id = %vm.id, error = %e, "root taint not re-recorded after the debs were sent");
        }
    }

    /// The daemon call for `batch`.
    async fn call(&self, spec: &VmSpec, batch: Batch<'_>) -> Result<Reinstall, ReinstallError> {
        match batch {
            Batch::Apt(names) => self.driver.reinstall_packages(spec, names).await,
            Batch::Debs(debs) => self.driver.reinstall_local_debs(spec, debs).await,
        }
    }

    /// One daemon call for `batch`, retried with doubling waits from `base_delay` while the
    /// daemon is busy, at most [`BUSY_ATTEMPTS`] calls; the failure reason when it never ran. Deb
    /// calls are tainted before and after every attempt.
    async fn chunk(
        &self,
        vm: &VmRow,
        spec: &VmSpec,
        batch: Batch<'_>,
        base_delay: Duration,
    ) -> Result<Reinstall, &'static str> {
        let mut delay = base_delay;
        for attempt in 1..=BUSY_ATTEMPTS {
            self.taint_before_debs(vm, batch).await?;
            let called = self.call(spec, batch).await;
            self.taint_after_debs(vm, batch).await;
            match called {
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

#[cfg(test)]
#[path = "packages_reinstall_deb_tests.rs"]
mod deb_tests;

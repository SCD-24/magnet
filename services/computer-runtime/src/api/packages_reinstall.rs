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

pub(super) const REASON_BUSY: &str = "install_busy";
pub(super) const REASON_DRIVER: &str = "driver_failed";
pub(super) const REASON_TAINT: &str = "root_taint_not_recorded";
pub(super) const REASON_DEB_NEEDS_ANSWER: &str = "deb_needs_answer";
const TOUCHES_PER_PAUSE: u32 = 10;
const MIN_ACTIVITY_INTERVAL: Duration = Duration::from_secs(1);
pub(super) const REASON_NOT_READY: &str = "vm_not_ready";
const REINSTALL_DEBS_PER_CALL: usize = 10;
const FINISH_RETRY_DELAY: Duration = Duration::from_secs(1);

pub(crate) fn activity_interval(pause_after: i64) -> Duration {
    let pause = Duration::from_secs(pause_after.unsigned_abs());
    (pause / TOUCHES_PER_PAUSE).max(MIN_ACTIVITY_INTERVAL)
}

enum Target {
    Wake(Arc<Lifecycle>, VmKey),
    Running(VmRow),
}

#[derive(Clone, Copy)]
enum Batch<'a> {
    Apt(&'a [String]),
    Debs(&'a [DebEntry]),
}

impl Batch<'_> {
    fn names(self) -> Vec<String> {
        match self {
            Batch::Apt(names) => names.to_vec(),
            Batch::Debs(debs) => debs.iter().map(|d| d.package.clone()).collect(),
        }
    }
}

#[derive(Default)]
struct Split {
    apt: Vec<String>,
    debs: Vec<DebEntry>,
}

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

pub(crate) struct Reinstaller {
    store: Arc<dyn PackageStore>,
    driver: Arc<dyn PackageDriver>,
    vms: Arc<dyn VmStore>,
    clock: Arc<dyn Clock>,
    target: Target,
    offer: Offer,
    names: Vec<String>,
    activity: Duration,
    hold: Option<OfferHold>,
}

impl Reinstaller {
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

    fn auto(&self) -> bool {
        matches!(self.target, Target::Running(_))
    }

    pub(crate) fn with_activity(mut self, activity: Duration) -> Self {
        self.activity = activity;
        self
    }

    pub(crate) fn holding(mut self, hold: OfferHold) -> Self {
        self.hold = Some(hold);
        self
    }

    pub(crate) fn spawn(self, base_delay: Duration) -> JoinHandle<()> {
        tokio::spawn(self.run(base_delay))
    }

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

    async fn running_vm(&self) -> Result<VmRow, Status> {
        match &self.target {
            Target::Wake(lifecycle, key) => lifecycle.wait_running(key).await,
            Target::Running(vm) => Ok(vm.clone()),
        }
    }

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

    async fn touch(&self, vm: &VmRow) {
        let now = self.clock.now_secs();
        if let Err(e) = self.vms.touch(vm, now).await {
            tracing::warn!(vm_id = %vm.id, error = %e, "reinstall activity not recorded");
        }
    }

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

    async fn install(&self, vm: &VmRow, base_delay: Duration) -> OfferResult {
        let mut split = self.routed().await;
        let mut result = OfferResult::default();
        if self.auto() && !split.debs.is_empty() {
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

    async fn taint_before_debs(&self, vm: &VmRow, batch: Batch<'_>) -> Result<(), &'static str> {
        if !matches!(batch, Batch::Debs(_)) {
            return Ok(());
        }
        self.vms.mark_root_tainted(vm).await.map_err(|e| {
            tracing::error!(vm_id = %vm.id, error = %e, "root taint not recorded: debs skipped");
            REASON_TAINT
        })
    }

    async fn taint_after_debs(&self, vm: &VmRow, batch: Batch<'_>) {
        if !matches!(batch, Batch::Debs(_)) {
            return;
        }
        if let Err(e) = self.vms.mark_root_tainted(vm).await {
            tracing::error!(vm_id = %vm.id, error = %e, "root taint not re-recorded after the debs were sent");
        }
    }

    async fn call(&self, spec: &VmSpec, batch: Batch<'_>) -> Result<Reinstall, ReinstallError> {
        match batch {
            Batch::Apt(names) => self.driver.reinstall_packages(spec, names).await,
            Batch::Debs(debs) => self.driver.reinstall_local_debs(spec, debs).await,
        }
    }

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

fn absorb(result: &mut OfferResult, done: Reinstall) {
    result.installed.extend(done.installed);
    result.installed.extend(done.present);
    result.failed.extend(done.failed);
}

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

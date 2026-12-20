#![allow(clippy::missing_panics_doc)]

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use async_trait::async_trait;

use super::{ColdBootReason, DriverError, Observe, Observed, Restored, VmDriver, VmSpec, VmmState};
use crate::size::{BootSize, SizeLimits};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriverCall {
    pub op: &'static str,
    pub vm_id: String,
}

#[derive(Debug, Clone, Default)]
struct FakeVm {
    vmm: VmmState,
    snapshot: bool,
    archived: bool,
    archived_snapshot: bool,
    volume_id: Option<String>,
    volume_gib: u32,
}

impl FakeVm {
    fn check(&self, op: &str) -> Result<(), DriverError> {
        let met = match op {
            "pause" | "resume" => self.vmm != VmmState::None,
            "hibernate" => self.vmm != VmmState::None || self.snapshot,
            "restore" => self.snapshot || self.vmm != VmmState::None,
            "archive" => self.vmm == VmmState::None,
            "restore_archived" => self.archived || self.vmm != VmmState::None,
            _ => true,
        };
        let message = format!("{op}: precondition not met ({self:?})");
        match (met, op) {
            (true, _) => Ok(()),
            (false, "restore_archived") => Err(DriverError::nothing_archived(message)),
            (false, _) => Err(DriverError::new(message)),
        }
    }

    fn apply(&mut self, op: &str) {
        match op {
            "start" => {
                if self.vmm == VmmState::None {
                    self.vmm = VmmState::Running;
                }
                self.unarchive();
            }
            "pause" => self.vmm = VmmState::Paused,
            "resume" => self.vmm = VmmState::Running,
            "restore" | "restore_archived" => {
                if self.vmm == VmmState::None {
                    self.vmm = VmmState::Running;
                    self.snapshot = false;
                }
                if op == "restore_archived" {
                    self.unarchive();
                }
            }
            "hibernate" => {
                self.vmm = VmmState::None;
                self.snapshot = true;
            }
            "reset" => {
                self.vmm = VmmState::Running;
                self.snapshot = false;
                self.unarchive();
            }
            "stop" => self.vmm = VmmState::None,
            "archive" => {
                self.vmm = VmmState::None;
                self.archived = true;
                self.archived_snapshot |= self.snapshot;
                self.snapshot = false;
            }
            "destroy" => *self = Self::default(),
            _ => unreachable!("unknown driver op {op}"),
        }
    }

    fn unarchive(&mut self) {
        self.archived = false;
        self.archived_snapshot = false;
        if self.volume_id.is_none() {
            self.volume_id = Some(ulid::Ulid::generate().to_string());
        }
    }

    fn observed(&self) -> Observed {
        Observed {
            vmm: self.vmm,
            snapshot: self.snapshot,
            archived: self.archived,
            volume_id: self.volume_id.clone(),
        }
    }
}

#[derive(Debug, Default)]
pub struct FakeDriver {
    calls: Mutex<Vec<DriverCall>>,
    failing: Mutex<HashSet<&'static str>>,
    failing_after: Mutex<HashSet<&'static str>>,
    cold_tier_down: Mutex<HashSet<&'static str>>,
    delay: Mutex<Duration>,
    vms: Mutex<HashMap<String, FakeVm>>,
    renewals: Mutex<HashSet<String>>,
    unusable: Mutex<HashMap<String, ColdBootReason>>,
    image_digest: Mutex<Option<String>>,
    boots: Mutex<Vec<Option<BootSize>>>,
    fresh_roots: Mutex<Vec<bool>>,
    max_boot_mem_mib: Mutex<Option<u32>>,
    strict: bool,
}

impl FakeDriver {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn strict() -> Self {
        Self {
            strict: true,
            ..Self::default()
        }
    }

    pub fn fail_on(&self, op: &'static str) {
        self.failing.lock().unwrap().insert(op);
    }

    pub fn fail_after(&self, op: &'static str) {
        self.failing_after.lock().unwrap().insert(op);
    }

    pub fn fail_cold_tier_on(&self, op: &'static str) {
        self.cold_tier_down.lock().unwrap().insert(op);
    }

    pub fn succeed_on(&self, op: &'static str) {
        self.failing.lock().unwrap().remove(op);
        self.failing_after.lock().unwrap().remove(op);
        self.cold_tier_down.lock().unwrap().remove(op);
    }

    pub fn set_renewal_due(&self, vm_id: &str) {
        self.renewals.lock().unwrap().insert(vm_id.to_string());
    }

    pub fn set_snapshot_unusable(&self, vm_id: &str, reason: ColdBootReason) {
        self.unusable
            .lock()
            .unwrap()
            .insert(vm_id.to_string(), reason);
    }

    pub fn set_image_digest(&self, digest: Option<&str>) {
        *self.image_digest.lock().unwrap() = digest.map(str::to_string);
    }

    pub fn set_max_boot_mem_mib(&self, mib: Option<u32>) {
        *self.max_boot_mem_mib.lock().unwrap() = mib;
    }

    #[must_use]
    pub fn boots(&self) -> Vec<Option<BootSize>> {
        self.boots.lock().unwrap().clone()
    }

    #[must_use]
    pub fn fresh_roots(&self) -> Vec<bool> {
        self.fresh_roots.lock().unwrap().clone()
    }

    pub fn set_delay(&self, delay: Duration) {
        *self.delay.lock().unwrap() = delay;
    }

    #[must_use]
    pub fn calls(&self) -> Vec<DriverCall> {
        self.calls.lock().unwrap().clone()
    }

    #[must_use]
    pub fn count(&self, op: &str) -> usize {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.op == op)
            .count()
    }

    async fn run(&self, op: &'static str, vm: &VmSpec) -> Result<(), DriverError> {
        let delay = *self.delay.lock().unwrap();
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        self.calls.lock().unwrap().push(DriverCall {
            op,
            vm_id: vm.id.clone(),
        });
        if self.failing.lock().unwrap().contains(op) {
            return Err(DriverError::new(format!("{op} failed")));
        }
        if self.cold_tier_down.lock().unwrap().contains(op) {
            return Err(DriverError::cold_tier_unavailable(format!(
                "{op}: cold tier unavailable"
            )));
        }
        let mut vms = self.vms.lock().unwrap();
        let mut next = vms.get(&vm.id).cloned().unwrap_or_default();
        if self.strict {
            next.check(op)?;
        }
        next.apply(op);
        vms.insert(vm.id.clone(), next);
        if op == "reset" {
            self.renewals.lock().unwrap().remove(&vm.id);
        }
        if self.failing_after.lock().unwrap().contains(op) {
            return Err(DriverError::new(format!("{op} failed after taking effect")));
        }
        Ok(())
    }
}

impl FakeDriver {
    fn cold_boot(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.boots.lock().unwrap().push(vm.size);
        self.fresh_roots.lock().unwrap().push(vm.fresh_root);
        let asked = vm.size.and_then(|s| s.mem_mib);
        let most = *self.max_boot_mem_mib.lock().unwrap();
        if asked.zip(most).is_some_and(|(asked, most)| asked > most) {
            return Err(DriverError::host_memory_insufficient(
                crate::size::HOST_MEMORY_INSUFFICIENT,
            ));
        }
        Ok(())
    }

    fn grow(&self, vm: &VmSpec) {
        let wanted = vm.size.and_then(|s| s.workspace_gib);
        let wanted = wanted.unwrap_or(SizeLimits::UNCONFIGURED.default.workspace_gib);
        let mut vms = self.vms.lock().unwrap();
        let held = vms.entry(vm.id.clone()).or_default();
        held.volume_gib = held.volume_gib.max(wanted);
    }

    fn observed(&self, vm: &VmSpec, read: impl FnOnce(&FakeVm) -> bool) -> bool {
        self.vms.lock().unwrap().get(&vm.id).is_some_and(read)
    }

    async fn run_restore(
        &self,
        op: &'static str,
        vm: &VmSpec,
        cold: Option<ColdBootReason>,
    ) -> Result<Restored, DriverError> {
        let up = self.observed(vm, |v| v.vmm != VmmState::None);
        if !up && cold.is_some() {
            self.cold_boot(vm)?;
        }
        self.run(op, vm).await?;
        let Some(reason) = cold.filter(|_| !up) else {
            return Ok(Restored::Guest);
        };
        self.grow(vm);
        self.renewals.lock().unwrap().remove(&vm.id);
        self.unusable.lock().unwrap().remove(&vm.id);
        Ok(Restored::ColdBoot(reason))
    }

    fn cold_reason(&self, vm: &VmSpec) -> Option<ColdBootReason> {
        let unusable = self.unusable.lock().unwrap().get(&vm.id).copied();
        unusable.or_else(|| {
            let due = self.renewals.lock().unwrap().contains(&vm.id);
            due.then_some(ColdBootReason::IdentityRenewal)
        })
    }
}

#[async_trait]
impl VmDriver for FakeDriver {
    async fn start(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.cold_boot(vm)?;
        self.run("start", vm).await?;
        self.grow(vm);
        Ok(())
    }
    async fn pause(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("pause", vm).await
    }
    async fn resume(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("resume", vm).await
    }
    async fn hibernate(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("hibernate", vm).await
    }
    async fn restore(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        self.run_restore("restore", vm, self.cold_reason(vm)).await
    }
    async fn reset(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.cold_boot(vm)?;
        self.run("reset", vm).await?;
        self.grow(vm);
        Ok(())
    }
    async fn stop(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("stop", vm).await
    }
    async fn archive(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("archive", vm).await
    }
    async fn restore_archived(&self, vm: &VmSpec) -> Result<Restored, DriverError> {
        let no_snapshot = !self.observed(vm, |v| v.archived_snapshot);
        let cold = self
            .cold_reason(vm)
            .or_else(|| no_snapshot.then_some(ColdBootReason::NoSnapshot));
        self.run_restore("restore_archived", vm, cold).await
    }
    async fn destroy(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("destroy", vm).await
    }
    async fn renewal_due(&self, vm: &VmSpec) -> Result<Option<&'static str>, DriverError> {
        let due = self.renewals.lock().unwrap().contains(&vm.id);
        Ok(due.then_some("identity expires within the renewal margin"))
    }
    async fn image_digest(&self, _vm: &VmSpec) -> Result<Option<String>, DriverError> {
        Ok(self.image_digest.lock().unwrap().clone())
    }
    async fn has_vmm(&self, vm: &VmSpec) -> Result<bool, DriverError> {
        let vms = self.vms.lock().unwrap();
        Ok(vms.get(&vm.id).is_some_and(|v| v.vmm != VmmState::None))
    }
    async fn has_snapshot(&self, vm: &VmSpec) -> Result<bool, DriverError> {
        let vms = self.vms.lock().unwrap();
        Ok(vms.get(&vm.id).is_some_and(|v| v.snapshot))
    }
    async fn workspace_gib(&self, vm: &VmSpec) -> Result<Option<u32>, DriverError> {
        let vms = self.vms.lock().unwrap();
        Ok(vms.get(&vm.id).map(|v| v.volume_gib))
    }
}

#[async_trait]
impl Observe for FakeDriver {
    async fn observe(&self, vm: &VmSpec) -> Result<Observed, DriverError> {
        let vms = self.vms.lock().unwrap();
        Ok(vms.get(&vm.id).map_or_default(FakeVm::observed))
    }
}

#[cfg(test)]
#[path = "fake_tests.rs"]
mod tests;

#[cfg(test)]
mod destroy_tests {
    use super::tests::spec;
    use super::{DriverError, FakeDriver, Observe, Observed, VmDriver, VmSpec};

    async fn run(d: &FakeDriver, op: &str, vm: &VmSpec) -> Result<(), DriverError> {
        match op {
            "start" => d.start(vm).await,
            "pause" => d.pause(vm).await,
            "hibernate" => d.hibernate(vm).await,
            "archive" => d.archive(vm).await,
            _ => unreachable!("{op}"),
        }
    }

    #[tokio::test]
    async fn destroy_clears_the_vm_from_every_state_idempotently() {
        let states: [(&str, &[&str]); 5] = [
            ("running", &["start"]),
            ("paused", &["start", "pause"]),
            ("hibernated", &["start", "pause", "hibernate"]),
            ("archived", &["start", "pause", "hibernate", "archive"]),
            ("failed", &["start"]),
        ];
        for d in [FakeDriver::new(), FakeDriver::strict()] {
            for (name, ops) in states {
                let vm = spec(name);
                if name == "failed" {
                    d.fail_after("start");
                }
                for op in ops {
                    let _ = run(&d, op, &vm).await;
                }
                d.succeed_on("start");
                for round in 0..2 {
                    assert_eq!(d.destroy(&vm).await, Ok(()), "{name}, round {round}");
                    assert_eq!(d.observe(&vm).await.unwrap(), Observed::default(), "{name}");
                    assert!(!d.has_vmm(&vm).await.unwrap() && !d.has_snapshot(&vm).await.unwrap());
                }
            }
            assert_eq!(d.count("destroy"), 2 * states.len());
        }
    }
}

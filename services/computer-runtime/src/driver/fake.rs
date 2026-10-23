//! `FakeDriver`: the in-memory [`VmDriver`] used by unit and integration tests.

// Test double: its mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use async_trait::async_trait;

use super::{DriverError, Observe, Observed, VmDriver, VmSpec, VmmState};

/// One recorded driver call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriverCall {
    /// Operation name: `start`, `pause`, `resume`, `hibernate`, `restore`, `reset`, `stop`,
    /// `archive` or `restore_archived`.
    pub op: &'static str,
    /// The VM the call was for.
    pub vm_id: String,
}

/// What the fake holds for one VM.
#[derive(Debug, Clone, Default)]
struct FakeVm {
    vmm: VmmState,
    snapshot: bool,
    archived: bool,
    archived_snapshot: bool,
    volume_id: Option<String>,
}

impl FakeVm {
    /// The preconditions [`FakeDriver::strict`] enforces.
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

    /// The state after `op` succeeded.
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
            _ => unreachable!("unknown driver op {op}"),
        }
    }

    /// Fetches the volume back from cold storage, dropping any archived snapshot, and creates
    /// the volume if there is none yet.
    fn unarchive(&mut self) {
        self.archived = false;
        self.archived_snapshot = false;
        if self.volume_id.is_none() {
            self.volume_id = Some(ulid::Ulid::new().to_string());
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

/// A driver that records calls, models per-VM state and can be told to fail or to be slow.
///
/// State changes only once a call succeeded, so a failed or dropped call changes nothing.
/// [`FakeDriver::new`] is lenient: every call succeeds whatever the VM's state, because tests
/// seed rows without a prior start. [`FakeDriver::strict`] also rejects unmet preconditions.
#[derive(Debug, Default)]
pub struct FakeDriver {
    calls: Mutex<Vec<DriverCall>>,
    failing: Mutex<HashSet<&'static str>>,
    delay: Mutex<Duration>,
    vms: Mutex<HashMap<String, FakeVm>>,
    strict: bool,
}

impl FakeDriver {
    /// A driver whose operations all succeed immediately.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// A driver that fails calls whose precondition is not met: restore without a snapshot,
    /// archive while a VMM runs, `restore_archived` with nothing archived, pause, resume or
    /// hibernate without a VMM. Either restore of a VM with a VMM succeeds and changes nothing.
    #[must_use]
    pub fn strict() -> Self {
        Self {
            strict: true,
            ..Self::default()
        }
    }

    /// Makes every `op` call fail until `succeed_on` is called for it.
    pub fn fail_on(&self, op: &'static str) {
        self.failing.lock().unwrap().insert(op);
    }

    /// Stops failing `op`.
    pub fn succeed_on(&self, op: &'static str) {
        self.failing.lock().unwrap().remove(op);
    }

    /// Makes every call take `delay`, widening race windows in tests.
    pub fn set_delay(&self, delay: Duration) {
        *self.delay.lock().unwrap() = delay;
    }

    /// Every call so far, in order.
    #[must_use]
    pub fn calls(&self) -> Vec<DriverCall> {
        self.calls.lock().unwrap().clone()
    }

    /// How many `op` calls happened.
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
        let mut vms = self.vms.lock().unwrap();
        let mut next = vms.get(&vm.id).cloned().unwrap_or_default();
        if self.strict {
            next.check(op)?;
        }
        next.apply(op);
        vms.insert(vm.id.clone(), next);
        Ok(())
    }
}

#[async_trait]
impl VmDriver for FakeDriver {
    async fn start(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("start", vm).await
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
    async fn restore(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("restore", vm).await
    }
    async fn reset(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("reset", vm).await
    }
    async fn stop(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("stop", vm).await
    }
    async fn archive(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("archive", vm).await
    }
    async fn restore_archived(&self, vm: &VmSpec) -> Result<(), DriverError> {
        self.run("restore_archived", vm).await
    }
}

#[async_trait]
impl Observe for FakeDriver {
    async fn observe(&self, vm: &VmSpec) -> Result<Observed, DriverError> {
        let vms = self.vms.lock().unwrap();
        Ok(vms.get(&vm.id).map(FakeVm::observed).unwrap_or_default())
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{FakeDriver, Observe, Observed, VmDriver, VmSpec, VmmState};
    use crate::machine::VmKind;

    fn spec(id: &str) -> VmSpec {
        VmSpec {
            id: id.into(),
            user_id: "user".into(),
            kind: VmKind::Shared,
            agent_id: None,
            image_version: "img".into(),
        }
    }

    async fn run(d: &FakeDriver, op: &str, vm: &VmSpec) -> Result<(), super::DriverError> {
        match op {
            "start" => d.start(vm).await,
            "pause" => d.pause(vm).await,
            "resume" => d.resume(vm).await,
            "hibernate" => d.hibernate(vm).await,
            "restore" => d.restore(vm).await,
            "reset" => d.reset(vm).await,
            "stop" => d.stop(vm).await,
            "archive" => d.archive(vm).await,
            "restore_archived" => d.restore_archived(vm).await,
            _ => unreachable!("{op}"),
        }
    }

    async fn seen(d: &FakeDriver, vm: &VmSpec) -> Observed {
        d.observe(vm).await.unwrap()
    }

    #[tokio::test]
    async fn the_lenient_driver_runs_every_op_without_its_precondition() {
        let d = FakeDriver::new();
        for op in ["pause", "resume", "hibernate", "restore", "archive"] {
            let vm = spec(op);
            assert_eq!(run(&d, op, &vm).await, Ok(()), "{op}");
        }
        let vm = spec("running");
        d.start(&vm).await.unwrap();
        d.archive(&vm).await.unwrap();
        d.restore_archived(&spec("never-archived")).await.unwrap();
        assert_eq!(d.calls().len(), 8);
    }

    #[tokio::test]
    async fn the_strict_driver_rejects_unmet_preconditions_and_changes_nothing() {
        let d = FakeDriver::strict();
        let fresh = spec("fresh");
        for op in [
            "pause",
            "resume",
            "hibernate",
            "restore",
            "restore_archived",
        ] {
            assert!(run(&d, op, &fresh).await.is_err(), "{op} on a fresh VM");
        }
        assert_eq!(seen(&d, &fresh).await, Observed::default());

        let vm = spec("running");
        d.start(&vm).await.unwrap();
        let before = seen(&d, &vm).await;
        assert!(d.archive(&vm).await.is_err(), "archive on a running VM");
        assert_eq!(seen(&d, &vm).await, before);
        assert_eq!(d.count("archive"), 1, "rejected calls are still recorded");
        d.pause(&vm).await.unwrap();
        let paused = seen(&d, &vm).await;
        d.restore(&vm).await.unwrap();
        d.restore_archived(&vm).await.unwrap();
        assert_eq!(seen(&d, &vm).await, paused, "restoring changes nothing");
    }

    #[tokio::test]
    async fn the_strict_driver_walks_hibernate_archive_and_back_keeping_the_volume() {
        let d = FakeDriver::strict();
        let vm = spec("vm");
        d.start(&vm).await.unwrap();
        d.start(&vm).await.unwrap();
        let volume = seen(&d, &vm).await.volume_id;
        assert!(volume.is_some());

        d.pause(&vm).await.unwrap();
        assert_eq!(seen(&d, &vm).await.vmm, VmmState::Paused);
        d.hibernate(&vm).await.unwrap();
        d.hibernate(&vm).await.unwrap();
        let hibernated = seen(&d, &vm).await;
        assert_eq!(
            (hibernated.vmm, hibernated.snapshot),
            (VmmState::None, true)
        );

        d.archive(&vm).await.unwrap();
        d.archive(&vm).await.unwrap();
        let archived = seen(&d, &vm).await;
        assert_eq!((archived.archived, archived.snapshot), (true, false));
        assert!(
            d.restore(&vm).await.is_err(),
            "the snapshot is in cold storage"
        );

        d.restore_archived(&vm).await.unwrap();
        let back = seen(&d, &vm).await;
        assert_eq!(
            (back.vmm, back.archived, back.snapshot),
            (VmmState::Running, false, false)
        );
        assert_eq!(back.volume_id, volume);
    }

    #[tokio::test]
    async fn restore_consumes_the_snapshot_and_stop_and_reset_keep_the_volume() {
        let d = FakeDriver::strict();
        let vm = spec("vm");
        d.start(&vm).await.unwrap();
        let volume = seen(&d, &vm).await.volume_id;
        d.hibernate(&vm).await.unwrap();
        d.restore(&vm).await.unwrap();
        assert!(!seen(&d, &vm).await.snapshot);

        d.stop(&vm).await.unwrap();
        assert!(d.restore(&vm).await.is_err(), "the snapshot was consumed");
        d.stop(&vm).await.unwrap();
        d.stop(&spec("never-started")).await.unwrap();
        assert_eq!(seen(&d, &vm).await.vmm, VmmState::None);
        d.archive(&vm).await.unwrap();
        d.reset(&vm).await.unwrap();
        let reset = seen(&d, &vm).await;
        assert_eq!((reset.vmm, reset.archived), (VmmState::Running, false));
        assert_eq!(reset.volume_id, volume);
        assert_ne!(seen(&d, &spec("never-started")).await.volume_id, volume);
    }

    #[tokio::test]
    async fn a_failed_call_changes_nothing() {
        let d = FakeDriver::strict();
        let vm = spec("vm");
        d.fail_on("start");
        assert!(d.start(&vm).await.is_err());
        assert_eq!(seen(&d, &vm).await, Observed::default());
        d.succeed_on("start");
        d.start(&vm).await.unwrap();
        assert_eq!(seen(&d, &vm).await.vmm, VmmState::Running);
    }

    #[tokio::test(start_paused = true)]
    async fn a_dropped_call_changes_nothing() {
        let d = FakeDriver::new();
        let vm = spec("vm");
        d.set_delay(Duration::from_secs(10));
        let dropped = tokio::time::timeout(Duration::from_secs(1), d.start(&vm)).await;
        assert!(dropped.is_err());
        assert_eq!(seen(&d, &vm).await, Observed::default());
        assert_eq!(d.calls().len(), 0);
    }
}

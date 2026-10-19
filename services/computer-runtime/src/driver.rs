//! The hypervisor seam. Production drivers live outside this crate's tests; `FakeDriver` is
//! the in-memory implementation used by unit and integration tests.

// Test double: its mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]

use std::collections::HashSet;
use std::fmt;
use std::sync::Mutex;
use std::time::Duration;

use async_trait::async_trait;

use crate::machine::VmKind;

/// What the driver needs to know about a VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VmSpec {
    /// VM id (ULID).
    pub id: String,
    /// Owning user.
    pub user_id: String,
    /// Shared or isolated.
    pub kind: VmKind,
    /// Owning agent of an isolated VM.
    pub agent_id: Option<String>,
    /// Image the VM boots from.
    pub image_version: String,
}

/// Which hypervisor backs [`VmDriver`], from `VM_DRIVER`. Only `Fake` is implemented. The VM
/// driver spike (#182, `docs/spikes/vm-driver-spike.md`) recommends Firecracker with Cloud
/// Hypervisor as the fallback; those drivers land in #184.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VmDriverKind {
    /// The in-memory [`FakeDriver`]; no real VMs are started.
    #[default]
    Fake,
    /// Firecracker microVMs (reserved, #184).
    Firecracker,
    /// Cloud Hypervisor VMs (reserved, #184).
    CloudHypervisor,
}

impl VmDriverKind {
    /// Parses a `VM_DRIVER` value: `fake`, `firecracker` or `cloud-hypervisor`.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "fake" => Some(Self::Fake),
            "firecracker" => Some(Self::Firecracker),
            "cloud-hypervisor" => Some(Self::CloudHypervisor),
            _ => None,
        }
    }

    /// The `VM_DRIVER` spelling of this kind.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fake => "fake",
            Self::Firecracker => "firecracker",
            Self::CloudHypervisor => "cloud-hypervisor",
        }
    }

    /// Whether this crate ships a driver for the kind yet.
    #[must_use]
    pub fn is_implemented(self) -> bool {
        matches!(self, Self::Fake)
    }
}

/// A driver operation failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriverError(pub String);

impl fmt::Display for DriverError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "driver error: {}", self.0)
    }
}

impl std::error::Error for DriverError {}

/// Controls the machine behind a VM row. Operations must be idempotent.
#[async_trait]
pub trait VmDriver: Send + Sync {
    /// Boots the VM from its image.
    async fn start(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Suspends a running VM in memory.
    async fn pause(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Resumes a paused VM.
    async fn resume(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Snapshots a paused VM to disk and releases its memory.
    async fn hibernate(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Restores a hibernated VM from its snapshot.
    async fn restore(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Rebuilds the VM from its image, keeping the per-user home disk (`/shared` lives on the
    /// platform side).
    async fn reset(&self, vm: &VmSpec) -> Result<(), DriverError>;
}

/// One recorded driver call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriverCall {
    /// Operation name: `start`, `pause`, `resume`, `hibernate`, `restore` or `reset`.
    pub op: &'static str,
    /// The VM the call was for.
    pub vm_id: String,
}

/// A driver that records calls and can be told to fail or to be slow.
#[derive(Debug, Default)]
pub struct FakeDriver {
    calls: Mutex<Vec<DriverCall>>,
    failing: Mutex<HashSet<&'static str>>,
    delay: Mutex<Duration>,
}

impl FakeDriver {
    /// A driver whose operations all succeed immediately.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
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
            return Err(DriverError(format!("{op} failed")));
        }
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
}

#[cfg(test)]
mod tests {
    use super::VmDriverKind;

    #[test]
    fn driver_kinds_round_trip_and_only_the_fake_is_implemented() {
        for kind in [
            VmDriverKind::Fake,
            VmDriverKind::Firecracker,
            VmDriverKind::CloudHypervisor,
        ] {
            assert_eq!(VmDriverKind::parse(kind.as_str()), Some(kind));
        }
        assert_eq!(VmDriverKind::parse("qemu"), None);
        assert_eq!(VmDriverKind::default(), VmDriverKind::Fake);
        assert!(VmDriverKind::Fake.is_implemented());
        assert!(!VmDriverKind::Firecracker.is_implemented());
        assert!(!VmDriverKind::CloudHypervisor.is_implemented());
    }
}

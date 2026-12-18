//! The hypervisor seam. [`firecracker::ImageDriver`] runs real VMs; `FakeDriver` is the
//! in-memory implementation used by unit and integration tests.
//!
//! Beneath the driver sit two seams for other hypervisors: [`transport`] (the host side of the
//! vsock link) and [`launcher`] (starting, pausing, snapshotting and killing the hypervisor
//! process of one VM); Firecracker is the first implementation of both.

use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;

use crate::config::DriverConfig;
use crate::machine::VmKind;
use crate::size::{BootSize, SizeLimits};

pub mod config;
mod fake;
pub mod firecracker;
pub mod host_tools;
pub mod launcher;
pub mod layout;
pub mod relay;
pub mod relay_tls;
pub mod transport;

pub use fake::{DriverCall, FakeDriver};

/// What a restore left running. The lifecycle needs it because a cold boot ends every background
/// program, and a restore may cold-boot instead of loading a snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Restored {
    /// The guest as it was: its snapshot was loaded, or its VMM still answered.
    Guest,
    /// A new guest booted from the image, for the given reason. The workspace volume is kept;
    /// the guest's memory (open windows, running programs) is lost.
    ColdBoot(ColdBootReason),
}

/// Why a restore came up by a cold boot instead of loading the snapshot. A closed set, so it is
/// safe as a metric label and in a log field; it never carries a path or a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum ColdBootReason {
    /// The guest's identity is due for renewal, which only a cold boot does. Routine.
    IdentityRenewal,
    /// The VM was archived without a snapshot: nothing to load.
    NoSnapshot,
    /// The runtime refused the snapshot before launching a VMM: it predates the config drive, or
    /// names a shared disk that is gone.
    SnapshotRefused,
    /// The hypervisor, or an integrity check of the snapshot, rejected the snapshot.
    SnapshotRejected,
    /// The snapshot was loaded and consumed, but the guest could not be resumed: only a cold boot
    /// is left.
    AfterConsume,
    /// The snapshot names another owner than the VM's. It must be quarantined, not deleted.
    OwnerMismatch,
}

impl ColdBootReason {
    /// The stable name used in logs and metrics.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::IdentityRenewal => "identity_renewal",
            Self::NoSnapshot => "no_snapshot",
            Self::SnapshotRefused => "snapshot_refused",
            Self::SnapshotRejected => "snapshot_rejected",
            Self::AfterConsume => "after_consume",
            Self::OwnerMismatch => "owner_mismatch",
        }
    }

    /// Whether the cold boot is a fallback from a snapshot that could not be used (unexpected
    /// loss of the guest's memory), as opposed to the routine identity renewal. It classifies the
    /// loss; it no longer decides whether `computer.restore_fell_back` is appended: every cold
    /// boot of a restore is reported, and the reader tells the two apart by the reason. Every
    /// variant is named, so a new reason must be decided here.
    #[must_use]
    pub fn is_fallback(self) -> bool {
        match self {
            Self::IdentityRenewal => false,
            Self::NoSnapshot
            | Self::SnapshotRefused
            | Self::SnapshotRejected
            | Self::AfterConsume
            | Self::OwnerMismatch => true,
        }
    }
}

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
    /// The size of a cold boot of an isolated VM, set by the lifecycle right before the boot from
    /// the settings it reads then. `None` boots at the deployment defaults and leaves the volume
    /// as it is: every shared VM, and every call that is not a cold boot. A snapshot restore never
    /// uses it. CPU and memory apply at the next cold boot only.
    pub size: Option<BootSize>,
    /// Whether a cold boot must copy the root disk fresh from the image, even when the VM's kept
    /// copy was made from the current image. Ignored by every call that is not a cold boot.
    pub fresh_root: bool,
}

/// Builds the driver `cfg` selects. The Firecracker driver checks the host and adopts running
/// VMs first, so a misconfigured host fails here.
pub async fn build(cfg: &DriverConfig) -> Result<Arc<dyn VmDriver>, DriverError> {
    Ok(match cfg {
        DriverConfig::Fake => Arc::new(FakeDriver::new()),
        DriverConfig::Firecracker(fc) => Arc::new(firecracker::ImageDriver::new(fc.clone()).await?),
    })
}

/// What a driver failure means for the caller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DriverErrorKind {
    /// The operation failed; retrying may succeed.
    Failed,
    /// `restore_archived` found nothing in cold storage (and no VMM): only a reset, which
    /// rebuilds the VM from its image, brings it back.
    NothingArchived,
    /// The cold tier (archive storage) is not available; retrying once it is back may succeed.
    ColdTierUnavailable,
    /// The host has less memory available than the boot's size asks for.
    HostMemoryInsufficient,
    /// The workspace volume could not be grown to the boot's size; it stays usable.
    WorkspaceGrowFailed,
    /// A restore found the snapshot unusable, for the reason given: the driver's restore handles
    /// it with a cold boot and never returns it to the lifecycle. Transient failures (I/O, a
    /// failed launch, a timeout) are [`DriverErrorKind::Failed`] and keep the snapshot.
    SnapshotUnusable(ColdBootReason),
}

/// A driver operation failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriverError {
    message: String,
    kind: DriverErrorKind,
}

impl DriverError {
    /// A plain failure ([`DriverErrorKind::Failed`]).
    #[must_use]
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::Failed,
        }
    }

    /// `restore_archived` with nothing archived ([`DriverErrorKind::NothingArchived`]).
    #[must_use]
    pub fn nothing_archived(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::NothingArchived,
        }
    }

    /// The cold tier is not available ([`DriverErrorKind::ColdTierUnavailable`]).
    #[must_use]
    pub fn cold_tier_unavailable(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::ColdTierUnavailable,
        }
    }

    /// The host lacks the memory asked for ([`DriverErrorKind::HostMemoryInsufficient`]).
    #[must_use]
    pub fn host_memory_insufficient(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::HostMemoryInsufficient,
        }
    }

    /// The volume could not be grown ([`DriverErrorKind::WorkspaceGrowFailed`]).
    #[must_use]
    pub fn workspace_grow_failed(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::WorkspaceGrowFailed,
        }
    }

    /// A restore found its snapshot unusable ([`DriverErrorKind::SnapshotUnusable`]); `message`
    /// holds only paths under the state dir and the hypervisor's fault, no secrets.
    #[must_use]
    pub fn snapshot_unusable(reason: ColdBootReason, message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::SnapshotUnusable(reason),
        }
    }

    /// What the failure means for the caller.
    #[must_use]
    pub fn kind(&self) -> DriverErrorKind {
        self.kind
    }

    /// The failure, for logs.
    #[must_use]
    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for DriverError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "driver error: {}", self.message)
    }
}

impl std::error::Error for DriverError {}

/// Controls the machine behind a VM row. Operations must be idempotent.
///
/// A VM owns a persistent workspace volume that outlives its VMM (the hypervisor process):
/// every operation but two keeps it: `archive` moves it to cold storage, and `destroy` removes
/// it for good.
#[async_trait]
pub trait VmDriver: Send + Sync {
    /// Boots the VM from its image with its workspace volume, creating the volume on the first
    /// start.
    async fn start(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Suspends a running VM in memory.
    async fn pause(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Resumes a paused VM.
    async fn resume(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Snapshots a paused VM to disk and releases its memory. Deletes nothing but the in-memory
    /// VM: the snapshot and the workspace volume stay on disk.
    async fn hibernate(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Restores a hibernated VM from its snapshot. The snapshot is consumed: it is deleted once
    /// the restore succeeded. Cold-boots instead when the snapshot's identity is due for renewal.
    async fn restore(&self, vm: &VmSpec) -> Result<Restored, DriverError>;
    /// Rebuilds the VM from its image, keeping the workspace volume (fetched back from cold
    /// storage if the VM was archived) and dropping any snapshot. The per-user home disk
    /// (`/shared`) lives on the platform side.
    async fn reset(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Kills the VMM and releases its runtime resources (network namespace, tap), keeping the
    /// workspace volume and any snapshot. `Ok` when nothing runs.
    async fn stop(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Moves the snapshot (if any) and the workspace volume to cold storage. Requires that no
    /// VMM runs.
    async fn archive(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Brings an archived VM back from cold storage, then restores its snapshot if one was
    /// archived, else cold-boots from the image with the restored volume. Ends running. Fails
    /// with [`DriverErrorKind::NothingArchived`] when there is no archive and no VMM.
    async fn restore_archived(&self, vm: &VmSpec) -> Result<Restored, DriverError>;
    /// Kills any VMM, deletes the workspace volume, the snapshot and the rootfs copy, and
    /// discards the cold archive: the VM is gone for good. `Ok` when nothing is left.
    async fn destroy(&self, vm: &VmSpec) -> Result<(), DriverError>;
    /// Why the VM's running (or paused) guest must be cold-booted (`reset`) before it is used,
    /// if it must: a guest keeps the identity it booted with, so only a cold boot renews one
    /// that expires soon. `None` (the default) for a driver whose guests need no renewal.
    async fn renewal_due(&self, _vm: &VmSpec) -> Result<Option<&'static str>, DriverError> {
        Ok(None)
    }
    /// The digest of the image `vm` boots from as it is now on disk, which changes on every
    /// rebuild of that image. A VM that cold-booted from another digest runs a stale image and
    /// must be cold-booted (`reset`) before it is used. `None` (the default) when the image has
    /// no digest, so a VM is never judged stale. Cheap: no guest call.
    async fn image_digest(&self, _vm: &VmSpec) -> Result<Option<String>, DriverError> {
        Ok(None)
    }
    /// Whether the driver holds a VMM (running or paused) for `vm`. Cheap: no guest call. `true`
    /// (the default) for a driver that cannot tell, so callers keep trusting the row.
    async fn has_vmm(&self, _vm: &VmSpec) -> Result<bool, DriverError> {
        Ok(true)
    }
    /// Whether a local snapshot of `vm` exists. Cheap: no guest call. `true` (the default) for a
    /// driver that cannot tell, so callers never discard one.
    async fn has_snapshot(&self, _vm: &VmSpec) -> Result<bool, DriverError> {
        Ok(true)
    }
    /// The deployment's default and largest VM size, which only the driver's configuration knows.
    fn size_limits(&self) -> SizeLimits {
        SizeLimits::UNCONFIGURED
    }
    /// How large `vm`'s workspace filesystem is now, in GiB; `None` (the default) when the driver
    /// cannot tell. Cheap: no guest call.
    async fn workspace_gib(&self, _vm: &VmSpec) -> Result<Option<u32>, DriverError> {
        Ok(None)
    }
}

/// The hypervisor process behind a VM, as the driver sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VmmState {
    /// No VMM runs.
    #[default]
    None,
    /// The VMM runs the guest.
    Running,
    /// The VMM holds the guest suspended in memory.
    Paused,
}

/// What a driver currently holds for one VM.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Observed {
    /// The VMM, if any.
    pub vmm: VmmState,
    /// A local snapshot exists.
    pub snapshot: bool,
    /// The workspace volume (and snapshot, if any) is in cold storage.
    pub archived: bool,
    /// Identity of the workspace volume, once one was created.
    pub volume_id: Option<String>,
}

/// Reads back a driver's view of a VM, for tests and diagnostics.
#[async_trait]
pub trait Observe: Send + Sync {
    /// What the driver holds for `vm`; a VM it never saw observes as [`Observed::default`].
    async fn observe(&self, vm: &VmSpec) -> Result<Observed, DriverError>;
}

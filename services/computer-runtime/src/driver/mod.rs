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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Restored {
    Guest,
    ColdBoot(ColdBootReason),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum ColdBootReason {
    IdentityRenewal,
    NoSnapshot,
    SnapshotRefused,
    SnapshotRejected,
    AfterConsume,
    OwnerMismatch,
}

impl ColdBootReason {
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VmSpec {
    pub id: String,
    pub user_id: String,
    pub kind: VmKind,
    pub agent_id: Option<String>,
    pub image_version: String,
    pub size: Option<BootSize>,
    pub fresh_root: bool,
}

pub async fn build(cfg: &DriverConfig) -> Result<Arc<dyn VmDriver>, DriverError> {
    Ok(match cfg {
        DriverConfig::Fake => Arc::new(FakeDriver::new()),
        DriverConfig::Firecracker(fc) => Arc::new(firecracker::ImageDriver::new(fc.clone()).await?),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DriverErrorKind {
    Failed,
    NothingArchived,
    ColdTierUnavailable,
    HostMemoryInsufficient,
    WorkspaceGrowFailed,
    SnapshotUnusable(ColdBootReason),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriverError {
    message: String,
    kind: DriverErrorKind,
}

impl DriverError {
    #[must_use]
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::Failed,
        }
    }

    #[must_use]
    pub fn nothing_archived(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::NothingArchived,
        }
    }

    #[must_use]
    pub fn cold_tier_unavailable(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::ColdTierUnavailable,
        }
    }

    #[must_use]
    pub fn host_memory_insufficient(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::HostMemoryInsufficient,
        }
    }

    #[must_use]
    pub fn workspace_grow_failed(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::WorkspaceGrowFailed,
        }
    }

    #[must_use]
    pub fn snapshot_unusable(reason: ColdBootReason, message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: DriverErrorKind::SnapshotUnusable(reason),
        }
    }

    #[must_use]
    pub fn kind(&self) -> DriverErrorKind {
        self.kind
    }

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

#[async_trait]
pub trait VmDriver: Send + Sync {
    async fn start(&self, vm: &VmSpec) -> Result<(), DriverError>;
    async fn pause(&self, vm: &VmSpec) -> Result<(), DriverError>;
    async fn resume(&self, vm: &VmSpec) -> Result<(), DriverError>;
    async fn hibernate(&self, vm: &VmSpec) -> Result<(), DriverError>;
    async fn restore(&self, vm: &VmSpec) -> Result<Restored, DriverError>;
    async fn reset(&self, vm: &VmSpec) -> Result<(), DriverError>;
    async fn stop(&self, vm: &VmSpec) -> Result<(), DriverError>;
    async fn archive(&self, vm: &VmSpec) -> Result<(), DriverError>;
    async fn restore_archived(&self, vm: &VmSpec) -> Result<Restored, DriverError>;
    async fn destroy(&self, vm: &VmSpec) -> Result<(), DriverError>;
    async fn renewal_due(&self, _vm: &VmSpec) -> Result<Option<&'static str>, DriverError> {
        Ok(None)
    }
    async fn image_digest(&self, _vm: &VmSpec) -> Result<Option<String>, DriverError> {
        Ok(None)
    }
    async fn has_vmm(&self, _vm: &VmSpec) -> Result<bool, DriverError> {
        Ok(true)
    }
    async fn has_snapshot(&self, _vm: &VmSpec) -> Result<bool, DriverError> {
        Ok(true)
    }
    fn size_limits(&self) -> SizeLimits {
        SizeLimits::UNCONFIGURED
    }
    async fn workspace_gib(&self, _vm: &VmSpec) -> Result<Option<u32>, DriverError> {
        Ok(None)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VmmState {
    #[default]
    None,
    Running,
    Paused,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Observed {
    pub vmm: VmmState,
    pub snapshot: bool,
    pub archived: bool,
    pub volume_id: Option<String>,
}

#[async_trait]
pub trait Observe: Send + Sync {
    async fn observe(&self, vm: &VmSpec) -> Result<Observed, DriverError>;
}

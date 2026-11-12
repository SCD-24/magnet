//! Why a shared-file call failed, and how that maps onto gRPC.

use std::fmt;

use tonic::Status;

use crate::files::PATH_OUTSIDE;
use crate::shared_path::PathError;
use crate::store::StoreError;

/// Why a shared-file call failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SharedError {
    /// A malformed argument; carries a stable code.
    Invalid(&'static str),
    /// The caller is not an agent of a VM allowed to write the shared folder.
    Denied,
    /// The path is outside the shared root and the caller's own folder (another agent's
    /// folder, or `agents` itself).
    OutsideAgentFolder,
    /// No file at the path.
    NotFound,
    /// The destination of a move exists.
    Exists,
    /// `expected_version` is stale.
    VersionConflict,
    /// The write would exceed the user's quota.
    QuotaExceeded,
    /// The uploaded object is absent or of another size.
    ObjectMissing,
    /// No object store is configured.
    Unavailable,
    /// The database or object store failed.
    Backend(String),
}

impl SharedError {
    /// The stable error code carried as the gRPC message.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid(c) => c,
            Self::Denied => "caller_not_allowed",
            Self::OutsideAgentFolder => PATH_OUTSIDE,
            Self::NotFound => "not_found",
            Self::Exists => "already_exists",
            Self::VersionConflict => "version_conflict",
            Self::QuotaExceeded => "quota_exceeded",
            Self::ObjectMissing => "object_missing",
            Self::Unavailable => "shared_files_unavailable",
            Self::Backend(_) => "internal",
        }
    }
}

impl fmt::Display for SharedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Backend(e) => write!(f, "shared files backend: {e}"),
            other => f.write_str(other.code()),
        }
    }
}

impl std::error::Error for SharedError {}

impl From<PathError> for SharedError {
    fn from(e: PathError) -> Self {
        Self::Invalid(e.code())
    }
}

impl From<StoreError> for SharedError {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::AgentNotOwned => Self::Denied,
            StoreError::Backend(m) => Self::Backend(m),
        }
    }
}

impl From<SharedError> for Status {
    fn from(e: SharedError) -> Self {
        let code = e.code();
        match e {
            SharedError::Invalid(_) => Status::invalid_argument(code),
            SharedError::Denied | SharedError::OutsideAgentFolder => {
                Status::permission_denied(code)
            }
            SharedError::NotFound => Status::not_found(code),
            SharedError::Exists => Status::already_exists(code),
            SharedError::VersionConflict => Status::aborted(code),
            SharedError::QuotaExceeded => Status::resource_exhausted(code),
            SharedError::ObjectMissing => Status::failed_precondition(code),
            SharedError::Unavailable => Status::unavailable(code),
            SharedError::Backend(_) => {
                tracing::error!(error = %e, "shared files failure");
                Status::internal("shared files failure")
            }
        }
    }
}

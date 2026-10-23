//! How a failed `files@1` action ends: as a result, a released claim, or a used-up decision.

use crate::shared::SharedError;

/// An error the model can act on (`Expected`), a failure of the backend before anything was
/// persisted (`Backend`: the claim is released), or one that may have come after the write
/// landed or will not pass on a retry (`Consumed`: the decision is used up).
pub(super) enum Fail {
    Expected(&'static str),
    Backend(SharedError),
    Consumed(SharedError),
}

impl From<SharedError> for Fail {
    fn from(e: SharedError) -> Self {
        match e {
            SharedError::NotFound => Self::Expected("not_found"),
            SharedError::VersionConflict => Self::Expected("version_conflict"),
            SharedError::QuotaExceeded => Self::Expected("quota_exceeded"),
            SharedError::ObjectMissing => Self::Consumed(SharedError::ObjectMissing),
            other => Self::Backend(other),
        }
    }
}

/// A failure of the write or remove transaction: its commit may have landed, so anything but
/// an expected error consumes the decision.
pub(super) fn persisted(e: SharedError) -> Fail {
    match Fail::from(e) {
        Fail::Backend(e) => Fail::Consumed(e),
        other => other,
    }
}

impl From<&'static str> for Fail {
    fn from(code: &'static str) -> Self {
        Self::Expected(code)
    }
}

pub(super) fn backend(e: String) -> Fail {
    Fail::Backend(SharedError::Backend(e))
}

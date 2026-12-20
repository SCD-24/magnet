use crate::shared::SharedError;

pub(super) enum Fail {
    Expected(&'static str),
    Backend(SharedError),
    Consumed(SharedError),
}

impl From<SharedError> for Fail {
    fn from(e: SharedError) -> Self {
        match e {
            SharedError::NotFound => Self::Expected("not_found"),
            SharedError::Exists => Self::Expected("already_exists"),
            SharedError::VersionConflict => Self::Expected("version_conflict"),
            SharedError::QuotaExceeded => Self::Expected("quota_exceeded"),
            SharedError::ObjectMissing => Self::Consumed(SharedError::ObjectMissing),
            other => Self::Backend(other),
        }
    }
}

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

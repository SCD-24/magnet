use std::fmt;

use tonic::Status;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreError {
    AgentNotOwned,
    Backend(String),
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AgentNotOwned => f.write_str("agent_not_owned"),
            Self::Backend(e) => write!(f, "store error: {e}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<StoreError> for Status {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::AgentNotOwned => Status::permission_denied(e.to_string()),
            StoreError::Backend(_) => {
                tracing::error!(error = %e, "store failure");
                Status::internal("store failure")
            }
        }
    }
}

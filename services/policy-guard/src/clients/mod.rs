//! Outbound dependencies, each behind a trait so tests can inject fakes.

mod grpc;
mod payload_codec;
mod temporal;

pub use grpc::{check_peers, check_plaintext, GrpcClients};
pub use payload_codec::{PayloadKey, PayloadKeyError, ENCRYPTED_ENCODING, KEY_ID_METADATA};
pub use temporal::{
    signal_request, workflow_id_for, Retry, TemporalSignals, TemporalTlsMaterial, DEFAULT_RETRY,
    SIGNAL_APPROVAL_RESOLVED,
};

use async_trait::async_trait;
use guard_proto::guard::v1::{
    AgentPrincipal, CodeHost, ExecuteRequest, GetAgentPrincipalRequest, GetToolRiskRequest,
    GetToolRisksRequest, GetToolRisksResponse, JudgeRequest, JudgeVerdict, KeySet,
    ListGrantsRequest, ListGrantsResponse, ToolRiskInfo,
};

/// Failure of an outbound call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientError {
    /// The dependency does not know the entity.
    NotFound,
    /// The dependency rejected the request as invalid.
    Invalid,
    /// Transport or server failure; retryable.
    Unavailable(String),
    /// The dependency answered `FAILED_PRECONDITION`; carries its message.
    FailedPrecondition(String),
}

impl ClientError {
    /// Whether the failure leaves the dependency unusable (fail closed, retryable): transport
    /// failures and any `FAILED_PRECONDITION` the caller does not act on by message.
    #[must_use]
    pub fn is_unavailable(&self) -> bool {
        matches!(self, Self::Unavailable(_) | Self::FailedPrecondition(_))
    }
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound => f.write_str("not found"),
            Self::Invalid => f.write_str("invalid request"),
            Self::Unavailable(why) => write!(f, "unavailable: {why}"),
            Self::FailedPrecondition(why) => write!(f, "failed precondition: {why}"),
        }
    }
}

impl std::error::Error for ClientError {}

/// Agent Registry lookups.
#[async_trait]
pub trait Principals: Send + Sync {
    /// Resolves an agent owned by a user.
    async fn get_agent_principal(
        &self,
        req: GetAgentPrincipalRequest,
    ) -> Result<AgentPrincipal, ClientError>;
    /// Lists the tool grants of an agent.
    async fn list_grants(&self, req: ListGrantsRequest) -> Result<ListGrantsResponse, ClientError>;
}

/// Tool registry risk metadata.
#[async_trait]
pub trait ToolRisk: Send + Sync {
    /// Returns risk metadata for a tool action.
    async fn get_tool_risk(&self, req: GetToolRiskRequest) -> Result<ToolRiskInfo, ClientError>;
    /// Returns risk metadata for many tool actions; each ref succeeds or fails independently.
    async fn get_tool_risks(
        &self,
        req: GetToolRisksRequest,
    ) -> Result<GetToolRisksResponse, ClientError>;
    /// Lists the code hosts of the listed connector catalogue. The default lists none.
    async fn list_code_hosts(&self) -> Result<Vec<CodeHost>, ClientError> {
        Ok(Vec::new())
    }
}

/// Connector runner dispatch.
#[async_trait]
pub trait Executor: Send + Sync {
    /// Executes an allowed action; returns the untrusted result bytes.
    async fn execute(&self, req: ExecuteRequest) -> Result<Vec<u8>, ClientError>;
}

/// Intent judge.
#[async_trait]
pub trait IntentJudge: Send + Sync {
    /// Judges an action against the task intent; returns the verdict and the judge's reason
    /// (empty when it gave none).
    async fn judge(&self, req: JudgeRequest) -> Result<(JudgeVerdict, String), ClientError>;
}

/// A resolved user: id plus account approval status (`approved` is the only passing value).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedUser {
    /// User ULID.
    pub user_id: String,
    /// Account status as reported by the registry.
    pub status: String,
}

/// Maps OIDC identities to users (hosted by the Agent Registry).
#[async_trait]
pub trait UserDirectory: Send + Sync {
    /// Resolves an existing user by OIDC issuer and subject; returns the id and account status.
    async fn resolve_user(&self, issuer: &str, subject: &str) -> Result<ResolvedUser, ClientError>;
    /// Reads the account status of `user_id` (`approved` is the only passing value).
    async fn account_status(&self, user_id: &str) -> Result<String, ClientError>;
}

/// Delivers approval outcomes to the task workflow.
#[async_trait]
pub trait WorkflowSignals: Send + Sync {
    /// Signals `approvalResolved` to the workflow of `task_id`. A workflow that no longer
    /// exists counts as delivered.
    async fn signal_approval(
        &self,
        task_id: &str,
        approval_id: &str,
        approved: bool,
    ) -> Result<(), ClientError>;
}

/// Egress proxy key distribution.
#[async_trait]
pub trait KeyDistribution: Send + Sync {
    /// Pushes the full key set; returns the number of keys accepted.
    async fn publish_keys(&self, keys: KeySet) -> Result<u32, ClientError>;
}

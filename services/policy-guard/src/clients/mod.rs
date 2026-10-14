//! Outbound dependencies, each behind a trait so tests can inject fakes.

mod grpc;

pub use grpc::GrpcClients;

use async_trait::async_trait;
use guard_proto::guard::v1::{
    AgentPrincipal, ExecuteRequest, GetAgentPrincipalRequest, GetToolRiskRequest,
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
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound => f.write_str("not found"),
            Self::Invalid => f.write_str("invalid request"),
            Self::Unavailable(why) => write!(f, "unavailable: {why}"),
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
    /// Judges an action against the task intent.
    async fn judge(&self, req: JudgeRequest) -> Result<JudgeVerdict, ClientError>;
}

/// Egress proxy key distribution.
#[async_trait]
pub trait KeyDistribution: Send + Sync {
    /// Pushes the full key set; returns the number of keys accepted.
    async fn publish_keys(&self, keys: KeySet) -> Result<u32, ClientError>;
}

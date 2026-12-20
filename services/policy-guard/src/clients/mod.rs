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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientError {
    NotFound,
    Invalid,
    Unavailable(String),
    FailedPrecondition(String),
}

impl ClientError {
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

#[async_trait]
pub trait Principals: Send + Sync {
    async fn get_agent_principal(
        &self,
        req: GetAgentPrincipalRequest,
    ) -> Result<AgentPrincipal, ClientError>;
    async fn list_grants(&self, req: ListGrantsRequest) -> Result<ListGrantsResponse, ClientError>;
}

#[async_trait]
pub trait ToolRisk: Send + Sync {
    async fn get_tool_risk(&self, req: GetToolRiskRequest) -> Result<ToolRiskInfo, ClientError>;
    async fn get_tool_risks(
        &self,
        req: GetToolRisksRequest,
    ) -> Result<GetToolRisksResponse, ClientError>;
    async fn list_code_hosts(&self) -> Result<Vec<CodeHost>, ClientError> {
        Ok(Vec::new())
    }
}

#[async_trait]
pub trait Executor: Send + Sync {
    async fn execute(&self, req: ExecuteRequest) -> Result<Vec<u8>, ClientError>;
}

#[async_trait]
pub trait IntentJudge: Send + Sync {
    async fn judge(&self, req: JudgeRequest) -> Result<(JudgeVerdict, String), ClientError>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedUser {
    pub user_id: String,
    pub status: String,
}

#[async_trait]
pub trait UserDirectory: Send + Sync {
    async fn resolve_user(&self, issuer: &str, subject: &str) -> Result<ResolvedUser, ClientError>;
    async fn account_status(&self, user_id: &str) -> Result<String, ClientError>;
}

#[async_trait]
pub trait WorkflowSignals: Send + Sync {
    async fn signal_approval(
        &self,
        task_id: &str,
        approval_id: &str,
        approved: bool,
    ) -> Result<(), ClientError>;
}

#[async_trait]
pub trait KeyDistribution: Send + Sync {
    async fn publish_keys(&self, keys: KeySet) -> Result<u32, ClientError>;
}

//! Real gRPC clients over mTLS channels presenting the guard SVID.

use async_trait::async_trait;
use guard_proto::guard::v1::executor_client::ExecutorClient;
use guard_proto::guard::v1::intent_judge_client::IntentJudgeClient;
use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
use guard_proto::guard::v1::principals_client::PrincipalsClient;
use guard_proto::guard::v1::tool_risk_client::ToolRiskClient;
use guard_proto::guard::v1::{
    AgentPrincipal, ExecuteRequest, GetAgentPrincipalRequest, GetToolRiskRequest,
    GetToolRisksRequest, GetToolRisksResponse, JudgeRequest, JudgeVerdict, KeySet,
    ListGrantsRequest, ListGrantsResponse, ToolRiskInfo,
};
use guard_proto::platform::v1::user_directory_client::UserDirectoryClient;
use guard_proto::platform::v1::ResolveUserRequest;
use service_kit::mtls::MtlsConfig;
use tonic::transport::{Channel, Endpoint};
use tonic::Code;

use super::{
    ClientError, Executor, IntentJudge, KeyDistribution, Principals, ToolRisk, UserDirectory,
};
use crate::eval::parse_destination;

/// Lazily connecting mTLS channel to one dependency.
#[derive(Clone)]
pub struct GrpcClients {
    channel: Channel,
}

impl GrpcClients {
    /// Builds a lazy mTLS channel to `url` (https), verifying the server for its host name.
    pub fn connect(url: &str, tls: &MtlsConfig) -> Result<Self, ClientError> {
        let host = parse_destination(url, "GET")
            .map(|d| d.host)
            .ok_or(ClientError::Invalid)?;
        let channel = Endpoint::from_shared(url.to_string())
            .and_then(|e| e.tls_config(tls.client_tls(&host)))
            .map_err(|e| ClientError::Unavailable(e.to_string()))?
            .connect_lazy();
        Ok(Self { channel })
    }
}

fn map_status(s: &tonic::Status) -> ClientError {
    match s.code() {
        Code::NotFound => ClientError::NotFound,
        Code::InvalidArgument => ClientError::Invalid,
        c => ClientError::Unavailable(format!("{c:?}")),
    }
}

#[async_trait]
impl Principals for GrpcClients {
    async fn get_agent_principal(
        &self,
        req: GetAgentPrincipalRequest,
    ) -> Result<AgentPrincipal, ClientError> {
        let mut c = PrincipalsClient::new(self.channel.clone());
        let res = c.get_agent_principal(req).await;
        res.map(tonic::Response::into_inner)
            .map_err(|s| map_status(&s))
    }

    async fn list_grants(&self, req: ListGrantsRequest) -> Result<ListGrantsResponse, ClientError> {
        let mut c = PrincipalsClient::new(self.channel.clone());
        let res = c.list_grants(req).await;
        res.map(tonic::Response::into_inner)
            .map_err(|s| map_status(&s))
    }
}

#[async_trait]
impl ToolRisk for GrpcClients {
    async fn get_tool_risk(&self, req: GetToolRiskRequest) -> Result<ToolRiskInfo, ClientError> {
        let mut c = ToolRiskClient::new(self.channel.clone());
        let res = c.get_tool_risk(req).await;
        res.map(tonic::Response::into_inner)
            .map_err(|s| map_status(&s))
    }

    async fn get_tool_risks(
        &self,
        req: GetToolRisksRequest,
    ) -> Result<GetToolRisksResponse, ClientError> {
        let mut c = ToolRiskClient::new(self.channel.clone());
        let res = c.get_tool_risks(req).await;
        res.map(tonic::Response::into_inner)
            .map_err(|s| map_status(&s))
    }
}

#[async_trait]
impl Executor for GrpcClients {
    async fn execute(&self, req: ExecuteRequest) -> Result<Vec<u8>, ClientError> {
        let mut c = ExecutorClient::new(self.channel.clone());
        let res = c.execute(req).await;
        res.map(|r| r.into_inner().result)
            .map_err(|s| map_status(&s))
    }
}

#[async_trait]
impl IntentJudge for GrpcClients {
    async fn judge(&self, req: JudgeRequest) -> Result<JudgeVerdict, ClientError> {
        let mut c = IntentJudgeClient::new(self.channel.clone());
        let res = c.judge(req).await;
        res.map(|r| r.into_inner().verdict())
            .map_err(|s| map_status(&s))
    }
}

#[async_trait]
impl KeyDistribution for GrpcClients {
    async fn publish_keys(&self, keys: KeySet) -> Result<u32, ClientError> {
        let mut c = KeyDistributionClient::new(self.channel.clone());
        let res = c.publish_keys(keys).await;
        res.map(|r| r.into_inner().accepted)
            .map_err(|s| map_status(&s))
    }
}

#[async_trait]
impl UserDirectory for GrpcClients {
    async fn resolve_user(&self, issuer: &str, subject: &str) -> Result<String, ClientError> {
        let mut c = UserDirectoryClient::new(self.channel.clone());
        let req = ResolveUserRequest {
            issuer: issuer.to_string(),
            subject: subject.to_string(),
        };
        let res = c.resolve_user(req).await;
        res.map(|r| r.into_inner().user_id)
            .map_err(|s| map_status(&s))
    }
}

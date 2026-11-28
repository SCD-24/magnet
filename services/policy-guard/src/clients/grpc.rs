//! Real gRPC clients over mTLS channels presenting the guard SVID.

use std::time::Duration;

use async_trait::async_trait;
use guard_proto::guard::v1::executor_client::ExecutorClient;
use guard_proto::guard::v1::intent_judge_client::IntentJudgeClient;
use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
use guard_proto::guard::v1::principals_client::PrincipalsClient;
use guard_proto::guard::v1::tool_risk_client::ToolRiskClient;
use guard_proto::guard::v1::{
    AgentPrincipal, CodeHost, ExecuteRequest, GetAgentPrincipalRequest, GetToolRiskRequest,
    GetToolRisksRequest, GetToolRisksResponse, JudgeRequest, JudgeResponse, JudgeVerdict, KeySet,
    ListCodeHostsRequest, ListGrantsRequest, ListGrantsResponse, ToolRiskInfo,
};
use guard_proto::platform::v1::user_directory_client::UserDirectoryClient;
use guard_proto::platform::v1::{GetAccountStatusRequest, ResolveUserRequest};
use service_kit::mtls::MtlsConfig;
use tonic::transport::{Channel, Endpoint};
use tonic::Code;

use super::{
    ClientError, Executor, IntentJudge, KeyDistribution, Principals, ResolvedUser, ToolRisk,
    UserDirectory,
};
use crate::eval::parse_destination;

/// Lazily connecting mTLS channel to one dependency.
#[derive(Clone)]
pub struct GrpcClients {
    channel: Channel,
    /// Per-request deadline for `judge`; `None` leaves the call unbounded.
    judge_timeout: Option<Duration>,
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
        Ok(Self {
            channel,
            judge_timeout: None,
        })
    }

    /// Bounds every `IntentJudge.Judge` call: the deadline is sent to the server and enforced
    /// locally, and expiry is reported as `Unavailable`.
    #[must_use]
    pub fn with_judge_timeout(mut self, timeout: Duration) -> Self {
        self.judge_timeout = Some(timeout);
        self
    }
}

/// Checks one gRPC peer URL. tonic sends plaintext for any scheme but `https`, so such a
/// URL warns outside production and is refused in production. `name` is the peer's setting;
/// neither the log line nor the error carries the URL.
pub fn check_plaintext(name: &str, url: &str, production: bool) -> Result<(), String> {
    if url.starts_with("https://") {
        return Ok(());
    }
    if production {
        return Err(format!(
            "{name} is not https while NODE_ENV=production; gRPC peers must use https with mTLS"
        ));
    }
    tracing::warn!(
        event = "grpc_peer_plaintext",
        setting = name,
        "gRPC peer URL is not https; the connection is not encrypted or mutually authenticated"
    );
    Ok(())
}

/// Runs [`check_plaintext`] over `(setting, url)` pairs, skipping unset optional peers, and
/// stops at the first refusal.
pub fn check_peers(peers: &[(&str, Option<&str>)], production: bool) -> Result<(), String> {
    peers
        .iter()
        .filter_map(|(name, url)| url.map(|u| (*name, u)))
        .try_for_each(|(name, url)| check_plaintext(name, url, production))
}

fn map_status(s: &tonic::Status) -> ClientError {
    match s.code() {
        Code::NotFound => ClientError::NotFound,
        Code::InvalidArgument => ClientError::Invalid,
        Code::FailedPrecondition => ClientError::FailedPrecondition(s.message().to_string()),
        c => ClientError::Unavailable(format!("{c:?}")),
    }
}

/// The verdict and the reason of a judge answer.
fn judged(r: JudgeResponse) -> (JudgeVerdict, String) {
    (r.verdict(), r.reason)
}

/// Maps a failed judge call. Every failure leaves the judge stage unavailable (the caller
/// answers ASK); only the status code is logged, never a message that could echo input.
fn judge_failure(s: &tonic::Status) -> ClientError {
    if matches!(
        s.code(),
        tonic::Code::Cancelled | tonic::Code::DeadlineExceeded
    ) {
        // The grpc-timeout deadline can fire in the transport just before our own timer.
        tracing::warn!(code = ?s.code(), "intent judge timed out");
    } else {
        tracing::warn!(code = ?s.code(), "intent judge call failed");
    }
    ClientError::Unavailable(format!("{:?}", s.code()))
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

    async fn list_code_hosts(&self) -> Result<Vec<CodeHost>, ClientError> {
        let mut c = ToolRiskClient::new(self.channel.clone());
        let res = c.list_code_hosts(ListCodeHostsRequest {}).await;
        res.map(|r| r.into_inner().hosts)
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
    async fn judge(&self, req: JudgeRequest) -> Result<(JudgeVerdict, String), ClientError> {
        let mut c = IntentJudgeClient::new(self.channel.clone());
        let mut request = tonic::Request::new(req);
        let Some(limit) = self.judge_timeout else {
            let res = c.judge(request).await;
            return res
                .map(|r| judged(r.into_inner()))
                .map_err(|s| judge_failure(&s));
        };
        request.set_timeout(limit);
        let Ok(res) = tokio::time::timeout(limit, c.judge(request)).await else {
            tracing::warn!(timeout_ms = limit.as_millis(), "intent judge timed out");
            return Err(ClientError::Unavailable("deadline exceeded".to_string()));
        };
        res.map(|r| judged(r.into_inner()))
            .map_err(|s| judge_failure(&s))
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
    async fn resolve_user(&self, issuer: &str, subject: &str) -> Result<ResolvedUser, ClientError> {
        let mut c = UserDirectoryClient::new(self.channel.clone());
        let req = ResolveUserRequest {
            issuer: issuer.to_string(),
            subject: subject.to_string(),
        };
        let res = c.resolve_user(req).await;
        res.map(|r| {
            let r = r.into_inner();
            ResolvedUser {
                user_id: r.user_id,
                status: r.status,
            }
        })
        .map_err(|s| map_status(&s))
    }

    async fn account_status(&self, user_id: &str) -> Result<String, ClientError> {
        let mut c = UserDirectoryClient::new(self.channel.clone());
        let req = GetAccountStatusRequest {
            user_id: user_id.to_string(),
        };
        let res = c.get_account_status(req).await;
        res.map(|r| r.into_inner().status)
            .map_err(|s| map_status(&s))
    }
}

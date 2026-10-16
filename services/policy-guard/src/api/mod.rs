//! gRPC handlers.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

mod approval;
mod batch;
mod channel_approval;
mod convert;
mod decide;
mod list_approvals;
mod propose;
mod record;
mod resume;

use std::sync::Arc;

use guard_proto::guard::v1::policy_guard_server::{PolicyGuard, PolicyGuardServer};
use guard_proto::guard::v1::{
    ActionBatch, ActionBatchOutcome, ActionOutcome, ActionRequest, ConvertApprovalToRuleRequest,
    ConvertApprovalToRuleResponse, DecideApprovalRequest, DecideApprovalResponse,
    DecideChannelApprovalRequest, ListAgentApprovalsRequest, ListAgentApprovalsResponse,
};
use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tonic::{Request, Response, Status};

pub use approval::{convert as convert_approval_to_rule, decide as decide_approval};
pub use batch::handle as propose_actions;
pub use channel_approval::{decide as decide_channel_approval, AttemptLimiter};
pub use list_approvals::handle as list_agent_approvals;
pub use propose::handle as propose_action;

use crate::clients::{Executor, IntentJudge, Principals, ToolRisk, UserDirectory, WorkflowSignals};
use crate::config::{CHANNEL_GATEWAY_WORKLOAD, PLATFORM_API_WORKLOAD};
use crate::oidc::{StepUp, TokenVerifier};
use crate::store::Store;
use crate::token::SharedKeyring;

/// Everything the handlers depend on.
pub struct Deps {
    /// Database.
    pub store: Store,
    /// Agent Registry.
    pub principals: Arc<dyn Principals>,
    /// Tool registry.
    pub tool_risk: Arc<dyn ToolRisk>,
    /// Connector runner.
    pub executor: Arc<dyn Executor>,
    /// Intent judge.
    pub judge: Arc<dyn IntentJudge>,
    /// Signing keys.
    pub keyring: SharedKeyring,
    /// Seconds a new approval stays valid.
    pub approval_ttl_secs: i64,
    /// User OIDC token validation.
    pub oidc: Arc<dyn TokenVerifier>,
    /// Step-up requirements.
    pub step_up: StepUp,
    /// OIDC identity to user lookup.
    pub users: Arc<dyn UserDirectory>,
    /// Task workflow signals.
    pub signals: Arc<dyn WorkflowSignals>,
}

/// The `PolicyGuard` gRPC service.
pub struct Guard {
    deps: Arc<Deps>,
    limiter: AttemptLimiter,
}

impl Guard {
    /// Creates the service.
    #[must_use]
    pub fn new(deps: Arc<Deps>) -> Self {
        Self {
            deps,
            limiter: AttemptLimiter::default(),
        }
    }

    /// Wraps the service for a tonic server.
    #[must_use]
    pub fn into_server(self) -> PolicyGuardServer<Self> {
        PolicyGuardServer::new(self)
    }
}

/// The agent id of the calling SVID.
fn caller_of<T>(request: &Request<T>) -> Result<String, Status> {
    let peer = peer_spiffe_id(request)?;
    let id = peer
        .agent_id()
        .map_err(|e| Status::permission_denied(e.to_string()))?;
    Ok(id.to_string())
}

/// Refuses every workload except the Platform API.
pub fn check_platform_api(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == PLATFORM_API_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

/// Refuses every workload except the channel gateway.
pub fn check_channel_gateway(peer: &SpiffeId) -> Result<(), Status> {
    if peer.workload() == CHANNEL_GATEWAY_WORKLOAD {
        Ok(())
    } else {
        Err(Status::permission_denied("caller_not_allowed"))
    }
}

fn require_platform_api<T>(request: &Request<T>) -> Result<(), Status> {
    check_platform_api(&peer_spiffe_id(request)?)
}

#[tonic::async_trait]
impl PolicyGuard for Guard {
    async fn propose_action(
        &self,
        request: Request<ActionRequest>,
    ) -> Result<Response<ActionOutcome>, Status> {
        let caller = caller_of(&request)?;
        let out = propose::handle(&self.deps, &caller, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn propose_actions(
        &self,
        request: Request<ActionBatch>,
    ) -> Result<Response<ActionBatchOutcome>, Status> {
        let caller = caller_of(&request)?;
        let out = batch::handle(&self.deps, &caller, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn decide_approval(
        &self,
        request: Request<DecideApprovalRequest>,
    ) -> Result<Response<DecideApprovalResponse>, Status> {
        require_platform_api(&request)?;
        let out = approval::decide(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn decide_channel_approval(
        &self,
        request: Request<DecideChannelApprovalRequest>,
    ) -> Result<Response<DecideApprovalResponse>, Status> {
        check_channel_gateway(&peer_spiffe_id(&request)?)?;
        let out = channel_approval::decide(&self.deps, &self.limiter, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn convert_approval_to_rule(
        &self,
        request: Request<ConvertApprovalToRuleRequest>,
    ) -> Result<Response<ConvertApprovalToRuleResponse>, Status> {
        require_platform_api(&request)?;
        let out = approval::convert(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn list_agent_approvals(
        &self,
        request: Request<ListAgentApprovalsRequest>,
    ) -> Result<Response<ListAgentApprovalsResponse>, Status> {
        require_platform_api(&request)?;
        let out = list_approvals::handle(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(uri: &str) -> Result<(), Status> {
        check_platform_api(&SpiffeId::parse(uri).unwrap())
    }

    #[test]
    fn only_platform_api_is_allowed() {
        assert!(check("spiffe://magnet.local/platform-api").is_ok());
        let agent = "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV";
        for uri in [agent, "spiffe://magnet.local/egress-proxy"] {
            let err = check(uri).unwrap_err();
            assert_eq!(err.code(), tonic::Code::PermissionDenied);
        }
    }
}

//! gRPC handlers.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

mod batch;
mod convert;
mod decide;
mod propose;
mod record;
mod resume;

use std::sync::Arc;

use guard_proto::guard::v1::policy_guard_server::{PolicyGuard, PolicyGuardServer};
use guard_proto::guard::v1::{
    ActionBatch, ActionBatchOutcome, ActionOutcome, ActionRequest, ConvertApprovalToRuleRequest,
    ConvertApprovalToRuleResponse, DecideApprovalRequest, DecideApprovalResponse,
};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

pub use batch::handle as propose_actions;
pub use propose::handle as propose_action;

use crate::clients::{Executor, IntentJudge, Principals, ToolRisk};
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
}

/// The `PolicyGuard` gRPC service.
pub struct Guard {
    deps: Arc<Deps>,
}

impl Guard {
    /// Creates the service.
    #[must_use]
    pub fn new(deps: Arc<Deps>) -> Self {
        Self { deps }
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
        _request: Request<DecideApprovalRequest>,
    ) -> Result<Response<DecideApprovalResponse>, Status> {
        Err(Status::unimplemented("DecideApproval"))
    }

    async fn convert_approval_to_rule(
        &self,
        _request: Request<ConvertApprovalToRuleRequest>,
    ) -> Result<Response<ConvertApprovalToRuleResponse>, Status> {
        Err(Status::unimplemented("ConvertApprovalToRule"))
    }
}

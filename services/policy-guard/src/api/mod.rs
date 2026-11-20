//! gRPC handlers.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

mod action_token;
mod allowlist;
mod approval;
mod approval_scope;
mod batch;
mod bundles;
mod channel_approval;
mod check_egress;
mod control_token;
mod convert;
mod convertible;
mod decide;
mod dev_egress;
mod egress_key;
mod gate_facts;
mod gate_switches;
mod introspect;
mod list_approvals;
mod origin;
mod pr_probe;
mod pr_settings;
mod pr_settings_audit;
mod pr_stage;
mod preflight;
mod propose;
mod raise_egress;
mod record;
mod record_ask;
pub mod report_gate_mode;
mod resignal;
mod resume;
mod route;
mod set_switches;

use std::sync::Arc;

use guard_proto::guard::v1::policy_guard_server::{PolicyGuard, PolicyGuardServer};
use guard_proto::guard::v1::{
    ActionBatch, ActionBatchOutcome, ActionKind, ActionOutcome, ActionRequest,
    AddDestinationAllowRequest, AddDestinationBundleRequest, CheckDevEgressRequest,
    CheckDevEgressResponse, CheckEgressRequest, CheckEgressResponse, CheckPushRequest,
    CheckPushResponse, ConvertApprovalToRuleRequest, ConvertApprovalToRuleResponse,
    DecideApprovalRequest, DecideApprovalResponse, DecideChannelApprovalRequest, DestinationAllow,
    DestinationBundle, EditDestinationBundleRequest, GetGateModeRequest, GetGateModeResponse,
    GetGateSwitchesRequest, GetGateSwitchesResponse, GetPrApprovalRequest,
    GrantRunDestinationsRequest, GrantRunDestinationsResponse, IntrospectMcpServerRequest,
    IntrospectMcpServerResponse, IssueControlTokenRequest, IssueControlTokenResponse,
    ListAgentApprovalsRequest, ListAgentApprovalsResponse, ListDestinationAllowRequest,
    ListDestinationAllowResponse, ListDestinationBundlesRequest, ListDestinationBundlesResponse,
    PrApproval, RaiseEgressApprovalRequest, RaiseEgressApprovalResponse,
    RemoveDestinationAllowRequest, RemoveDestinationAllowResponse, RemoveDestinationBundleRequest,
    RemoveDestinationBundleResponse, ReportEgressGateModeRequest, ReportEgressGateModeResponse,
    SetAgentOverrideRequest, SetAgentOverrideResponse, SetAgentSkipAllRequest,
    SetAgentSkipAllResponse, SetDestinationBundleAllowedRequest, SetPrApprovalRequest,
    SetSkipAllRequest, SetSkipAllResponse,
};
use service_kit::mtls::{peer_spiffe_id, SpiffeId};
use tonic::{Request, Response, Status};

pub use allowlist::{add_destination_allow, list_destination_allow, remove_destination_allow};
pub use approval::{convert as convert_approval_to_rule, decide as decide_approval};
pub use batch::handle as propose_actions;
pub use bundles::{
    add_destination_bundle, edit_destination_bundle, list_destination_bundles,
    remove_destination_bundle, set_destination_bundle_allowed,
};
pub use channel_approval::{decide as decide_channel_approval, AttemptLimiter};
pub use check_egress::{check_egress_proxy, handle as check_egress};
pub use control_token::handle as issue_control_token;
pub use dev_egress::{check_dev_egress, check_push};
pub use gate_facts::{apply_gate, GateInput};
pub use gate_switches::{load_gate_switches, try_load_gate_switches};
pub use list_approvals::handle as list_agent_approvals;
pub use pr_settings::{get_pr_approval, set_pr_approval};
pub use preflight::grant_run_destinations;
pub use propose::handle as propose_action;
pub use raise_egress::handle as raise_egress_approval;
pub use resignal::{resignal_once, run_resignal_loop};
pub use set_switches::{get_gate_switches, set_agent_override, set_agent_skip_all, set_skip_all};

use crate::clients::{Executor, IntentJudge, Principals, ToolRisk, UserDirectory, WorkflowSignals};
use crate::config::{
    GateMode, AGENT_RUNTIME_WORKLOAD, CHANNEL_GATEWAY_WORKLOAD, PLATFORM_API_WORKLOAD,
};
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
    /// Seconds a computer ALLOW stays executable before a fresh proposal supersedes it.
    pub computer_decision_ttl_secs: i64,
    /// Most sub-agents running at once under one root task.
    pub sub_agent_max_concurrent: i32,
    /// Deepest a sub-agent may sit below the user's task.
    pub sub_agent_max_depth: i32,
    /// Most sub-agents one root task may ever create.
    pub sub_agent_max_total: i32,
    /// User OIDC token validation.
    pub oidc: Arc<dyn TokenVerifier>,
    /// Step-up requirements.
    pub step_up: StepUp,
    /// OIDC identity to user lookup.
    pub users: Arc<dyn UserDirectory>,
    /// Task workflow signals.
    pub signals: Arc<dyn WorkflowSignals>,
    /// Destination gate mode.
    pub gate_mode: GateMode,
    /// VM egress gate. The computer taint exemption applies only while this enforces.
    pub vm_gate_mode: GateMode,
    /// The egress proxy's last reported VM gate mode; see [`Deps::effective_vm_gate`].
    pub vm_gate_report: report_gate_mode::GateReport,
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

/// The agent a single proposal acts for: the agent runtime may only propose messages and
/// delegations, on behalf of the request's agent; any other peer must be that agent itself.
fn proposer_of(peer: &SpiffeId, req: &ActionRequest) -> Result<String, Status> {
    let runtime_only = req.kind == ActionKind::Message as i32
        || req.kind == ActionKind::Delegate as i32
        || req.kind == ActionKind::SpawnSubagent as i32;
    if peer.workload() == AGENT_RUNTIME_WORKLOAD {
        if runtime_only {
            return Ok(req.agent_id.clone());
        }
        return Err(Status::permission_denied("caller_not_allowed"));
    }
    if runtime_only {
        return Err(Status::permission_denied("caller_not_allowed"));
    }
    peer.agent_id()
        .map(str::to_string)
        .map_err(|e| Status::permission_denied(e.to_string()))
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
        let caller = proposer_of(&peer_spiffe_id(&request)?, request.get_ref())?;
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

    async fn issue_control_token(
        &self,
        request: Request<IssueControlTokenRequest>,
    ) -> Result<Response<IssueControlTokenResponse>, Status> {
        require_platform_api(&request)?;
        let out = control_token::handle(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn check_egress(
        &self,
        request: Request<CheckEgressRequest>,
    ) -> Result<Response<CheckEgressResponse>, Status> {
        check_egress_proxy(&peer_spiffe_id(&request)?)?;
        let out = check_egress::handle(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn raise_egress_approval(
        &self,
        request: Request<RaiseEgressApprovalRequest>,
    ) -> Result<Response<RaiseEgressApprovalResponse>, Status> {
        check_egress_proxy(&peer_spiffe_id(&request)?)?;
        let out = raise_egress::handle(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn report_egress_gate_mode(
        &self,
        request: Request<ReportEgressGateModeRequest>,
    ) -> Result<Response<ReportEgressGateModeResponse>, Status> {
        check_egress_proxy(&peer_spiffe_id(&request)?)?;
        report_gate_mode::handle(&self.deps, request.get_ref()).map(Response::new)
    }

    async fn check_dev_egress(
        &self,
        request: Request<CheckDevEgressRequest>,
    ) -> Result<Response<CheckDevEgressResponse>, Status> {
        check_egress_proxy(&peer_spiffe_id(&request)?)?;
        dev_egress::check_dev_egress(&self.deps, request.into_inner())
            .await
            .map(Response::new)
    }

    async fn check_push(
        &self,
        request: Request<CheckPushRequest>,
    ) -> Result<Response<CheckPushResponse>, Status> {
        check_egress_proxy(&peer_spiffe_id(&request)?)?;
        dev_egress::check_push(&self.deps, request.into_inner())
            .await
            .map(Response::new)
    }

    async fn set_agent_override(
        &self,
        request: Request<SetAgentOverrideRequest>,
    ) -> Result<Response<SetAgentOverrideResponse>, Status> {
        require_platform_api(&request)?;
        let out = set_switches::set_agent_override(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn set_skip_all(
        &self,
        request: Request<SetSkipAllRequest>,
    ) -> Result<Response<SetSkipAllResponse>, Status> {
        require_platform_api(&request)?;
        let out = set_switches::set_skip_all(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn set_agent_skip_all(
        &self,
        request: Request<SetAgentSkipAllRequest>,
    ) -> Result<Response<SetAgentSkipAllResponse>, Status> {
        require_platform_api(&request)?;
        let out = set_switches::set_agent_skip_all(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn get_gate_switches(
        &self,
        request: Request<GetGateSwitchesRequest>,
    ) -> Result<Response<GetGateSwitchesResponse>, Status> {
        require_platform_api(&request)?;
        let out = set_switches::get_gate_switches(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn get_pr_approval(
        &self,
        request: Request<GetPrApprovalRequest>,
    ) -> Result<Response<PrApproval>, Status> {
        require_platform_api(&request)?;
        let out = pr_settings::get_pr_approval(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn set_pr_approval(
        &self,
        request: Request<SetPrApprovalRequest>,
    ) -> Result<Response<PrApproval>, Status> {
        require_platform_api(&request)?;
        let out = pr_settings::set_pr_approval(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn get_gate_mode(
        &self,
        request: Request<GetGateModeRequest>,
    ) -> Result<Response<GetGateModeResponse>, Status> {
        let peer = peer_spiffe_id(&request)?;
        peer.agent_id()
            .map_err(|_| Status::permission_denied("caller_not_allowed"))?;
        let gate_mode = self.deps.gate_mode.as_str().to_string();
        Ok(Response::new(GetGateModeResponse { gate_mode }))
    }

    async fn list_destination_allow(
        &self,
        request: Request<ListDestinationAllowRequest>,
    ) -> Result<Response<ListDestinationAllowResponse>, Status> {
        require_platform_api(&request)?;
        let out = allowlist::list_destination_allow(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn add_destination_allow(
        &self,
        request: Request<AddDestinationAllowRequest>,
    ) -> Result<Response<DestinationAllow>, Status> {
        require_platform_api(&request)?;
        let out = allowlist::add_destination_allow(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn remove_destination_allow(
        &self,
        request: Request<RemoveDestinationAllowRequest>,
    ) -> Result<Response<RemoveDestinationAllowResponse>, Status> {
        require_platform_api(&request)?;
        let out = allowlist::remove_destination_allow(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn list_destination_bundles(
        &self,
        request: Request<ListDestinationBundlesRequest>,
    ) -> Result<Response<ListDestinationBundlesResponse>, Status> {
        require_platform_api(&request)?;
        let out = bundles::list_destination_bundles(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn add_destination_bundle(
        &self,
        request: Request<AddDestinationBundleRequest>,
    ) -> Result<Response<DestinationBundle>, Status> {
        require_platform_api(&request)?;
        let out = bundles::add_destination_bundle(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn edit_destination_bundle(
        &self,
        request: Request<EditDestinationBundleRequest>,
    ) -> Result<Response<DestinationBundle>, Status> {
        require_platform_api(&request)?;
        let out = bundles::edit_destination_bundle(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn remove_destination_bundle(
        &self,
        request: Request<RemoveDestinationBundleRequest>,
    ) -> Result<Response<RemoveDestinationBundleResponse>, Status> {
        require_platform_api(&request)?;
        let out = bundles::remove_destination_bundle(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn set_destination_bundle_allowed(
        &self,
        request: Request<SetDestinationBundleAllowedRequest>,
    ) -> Result<Response<DestinationBundle>, Status> {
        require_platform_api(&request)?;
        let out = bundles::set_destination_bundle_allowed(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn grant_run_destinations(
        &self,
        request: Request<GrantRunDestinationsRequest>,
    ) -> Result<Response<GrantRunDestinationsResponse>, Status> {
        require_platform_api(&request)?;
        let out = preflight::grant_run_destinations(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }

    async fn introspect_mcp_server(
        &self,
        request: Request<IntrospectMcpServerRequest>,
    ) -> Result<Response<IntrospectMcpServerResponse>, Status> {
        introspect::check_tool_registry(&peer_spiffe_id(&request)?)?;
        let out = introspect::handle(&self.deps, request.into_inner()).await?;
        Ok(Response::new(out))
    }
}

#[cfg(test)]
mod access_tests;

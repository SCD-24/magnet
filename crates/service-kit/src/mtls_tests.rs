//! End-to-end mTLS tests over a real tonic server using generated certs.

#![allow(clippy::result_large_err)]

use std::sync::{Arc, Mutex};

use guard_proto::guard::v1::policy_guard_client::PolicyGuardClient;
use guard_proto::guard::v1::policy_guard_server::{PolicyGuard, PolicyGuardServer};
use guard_proto::guard::v1::{
    ActionBatch, ActionBatchOutcome, ActionOutcome, ActionRequest, AddDestinationAllowRequest,
    AddDestinationBundleRequest, CheckAgentPlacementRequest, CheckAgentPlacementResponse,
    CheckDevEgressRequest, CheckDevEgressResponse, CheckEgressRequest, CheckEgressResponse,
    CheckPushRequest, CheckPushResponse, CheckRegistryHostRequest, CheckRegistryHostResponse,
    CheckSystemDevEgressRequest, ConvertApprovalToRuleRequest, ConvertApprovalToRuleResponse,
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
use guard_proto::guard::v1::{
    CloseSecretWindowsRequest, CloseSecretWindowsResponse, ListOpenSecretWindowsRequest,
    ListOpenSecretWindowsResponse,
};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::{Request, Response, Status};

use crate::mtls::{peer_spiffe_id, MtlsConfig, SpiffeId};
use crate::test_certs::{TestCa, TEST_DNS_NAME};

const AGENT_URI: &str = "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV";

const FOREIGN_URI: &str = "spiffe://evil.example/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV";

struct Probe(Arc<Mutex<Option<SpiffeId>>>);

#[tonic::async_trait]
impl PolicyGuard for Probe {
    async fn propose_action(
        &self,
        request: Request<ActionRequest>,
    ) -> Result<Response<ActionOutcome>, Status> {
        let id = peer_spiffe_id(&request)?;
        *self.0.lock().unwrap() = Some(id);
        Ok(Response::new(ActionOutcome::default()))
    }
    async fn propose_actions(
        &self,
        _: Request<ActionBatch>,
    ) -> Result<Response<ActionBatchOutcome>, Status> {
        Err(Status::unimplemented("x"))
    }
    async fn decide_approval(
        &self,
        _: Request<DecideApprovalRequest>,
    ) -> Result<Response<DecideApprovalResponse>, Status> {
        Err(Status::unimplemented("x"))
    }
    async fn decide_channel_approval(
        &self,
        _: Request<DecideChannelApprovalRequest>,
    ) -> Result<Response<DecideApprovalResponse>, Status> {
        Err(Status::unimplemented("x"))
    }
    async fn convert_approval_to_rule(
        &self,
        _: Request<ConvertApprovalToRuleRequest>,
    ) -> Result<Response<ConvertApprovalToRuleResponse>, Status> {
        Err(Status::unimplemented("x"))
    }
    async fn list_agent_approvals(
        &self,
        _: Request<ListAgentApprovalsRequest>,
    ) -> Result<Response<ListAgentApprovalsResponse>, Status> {
        Err(Status::unimplemented("x"))
    }
    async fn issue_control_token(
        &self,
        _: Request<IssueControlTokenRequest>,
    ) -> Result<Response<IssueControlTokenResponse>, Status> {
        Err(Status::unimplemented("x"))
    }
    async fn check_egress(
        &self,
        _: Request<CheckEgressRequest>,
    ) -> Result<Response<CheckEgressResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn raise_egress_approval(
        &self,
        _: Request<RaiseEgressApprovalRequest>,
    ) -> Result<Response<RaiseEgressApprovalResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn set_agent_override(
        &self,
        _: Request<SetAgentOverrideRequest>,
    ) -> Result<Response<SetAgentOverrideResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn set_skip_all(
        &self,
        _: Request<SetSkipAllRequest>,
    ) -> Result<Response<SetSkipAllResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn set_agent_skip_all(
        &self,
        _: Request<SetAgentSkipAllRequest>,
    ) -> Result<Response<SetAgentSkipAllResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn get_gate_switches(
        &self,
        _: Request<GetGateSwitchesRequest>,
    ) -> Result<Response<GetGateSwitchesResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn get_pr_approval(
        &self,
        _: Request<GetPrApprovalRequest>,
    ) -> Result<Response<PrApproval>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn set_pr_approval(
        &self,
        _: Request<SetPrApprovalRequest>,
    ) -> Result<Response<PrApproval>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn get_gate_mode(
        &self,
        _: Request<GetGateModeRequest>,
    ) -> Result<Response<GetGateModeResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn report_egress_gate_mode(
        &self,
        _: Request<ReportEgressGateModeRequest>,
    ) -> Result<Response<ReportEgressGateModeResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn check_dev_egress(
        &self,
        _: Request<CheckDevEgressRequest>,
    ) -> Result<Response<CheckDevEgressResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn check_system_dev_egress(
        &self,
        _: Request<CheckSystemDevEgressRequest>,
    ) -> Result<Response<CheckDevEgressResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn check_push(
        &self,
        _: Request<CheckPushRequest>,
    ) -> Result<Response<CheckPushResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn check_agent_placement(
        &self,
        _: Request<CheckAgentPlacementRequest>,
    ) -> Result<Response<CheckAgentPlacementResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn list_open_secret_windows(
        &self,
        _: Request<ListOpenSecretWindowsRequest>,
    ) -> Result<Response<ListOpenSecretWindowsResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn close_secret_windows(
        &self,
        _: Request<CloseSecretWindowsRequest>,
    ) -> Result<Response<CloseSecretWindowsResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn check_registry_host(
        &self,
        _: Request<CheckRegistryHostRequest>,
    ) -> Result<Response<CheckRegistryHostResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn list_destination_allow(
        &self,
        _: Request<ListDestinationAllowRequest>,
    ) -> Result<Response<ListDestinationAllowResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn add_destination_allow(
        &self,
        _: Request<AddDestinationAllowRequest>,
    ) -> Result<Response<DestinationAllow>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn remove_destination_allow(
        &self,
        _: Request<RemoveDestinationAllowRequest>,
    ) -> Result<Response<RemoveDestinationAllowResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn list_destination_bundles(
        &self,
        _: Request<ListDestinationBundlesRequest>,
    ) -> Result<Response<ListDestinationBundlesResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn add_destination_bundle(
        &self,
        _: Request<AddDestinationBundleRequest>,
    ) -> Result<Response<DestinationBundle>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn edit_destination_bundle(
        &self,
        _: Request<EditDestinationBundleRequest>,
    ) -> Result<Response<DestinationBundle>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn remove_destination_bundle(
        &self,
        _: Request<RemoveDestinationBundleRequest>,
    ) -> Result<Response<RemoveDestinationBundleResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn set_destination_bundle_allowed(
        &self,
        _: Request<SetDestinationBundleAllowedRequest>,
    ) -> Result<Response<DestinationBundle>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn grant_run_destinations(
        &self,
        _: Request<GrantRunDestinationsRequest>,
    ) -> Result<Response<GrantRunDestinationsResponse>, Status> {
        Err(Status::unimplemented("x"))
    }

    async fn introspect_mcp_server(
        &self,
        _: Request<IntrospectMcpServerRequest>,
    ) -> Result<Response<IntrospectMcpServerResponse>, Status> {
        Err(Status::unimplemented("x"))
    }
}

fn cfg(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

async fn start(ca: &TestCa) -> (u16, Arc<Mutex<Option<SpiffeId>>>) {
    let seen = Arc::new(Mutex::new(None));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(ca, "spiffe://magnet.local/service/guard").server_tls())
        .unwrap()
        .add_service(PolicyGuardServer::new(Probe(seen.clone())))
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    (port, seen)
}

fn connect(port: u16, tls: tonic::transport::ClientTlsConfig) -> Channel {
    Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(tls)
        .unwrap()
        .connect_lazy()
}

async fn call(channel: Channel) -> Result<(), Status> {
    let mut client = PolicyGuardClient::new(channel);
    client
        .propose_action(ActionRequest::default())
        .await
        .map(|_| ())
}

#[tokio::test]
async fn valid_svid_accepted_and_identified() {
    let ca = TestCa::new();
    let (port, seen) = start(&ca).await;
    let tls = cfg(&ca, AGENT_URI).client_tls(TEST_DNS_NAME);
    call(connect(port, tls)).await.unwrap();
    let id = seen.lock().unwrap().clone().unwrap();
    assert_eq!(id.workload(), "/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV");
    assert_eq!(id.agent_id().unwrap(), "01ARZ3NDEKTSV4RRFFQ69G5FAV");
}

#[tokio::test]
async fn client_without_cert_rejected() {
    let ca = TestCa::new();
    let (port, seen) = start(&ca).await;
    let tls = tonic::transport::ClientTlsConfig::new()
        .ca_certificate(tonic::transport::Certificate::from_pem(ca.ca_pem()))
        .domain_name(TEST_DNS_NAME);
    let err = call(connect(port, tls)).await.unwrap_err();
    // Handshake must fail at transport level, not via the handler's Unauthenticated.
    assert_ne!(err.code(), tonic::Code::Unauthenticated, "{err:?}");
    assert!(seen.lock().unwrap().is_none());
}

#[tokio::test]
async fn two_uri_sans_unauthenticated() {
    let ca = TestCa::new();
    let (port, _) = start(&ca).await;
    let svid = ca.issue_with_uris(&[AGENT_URI, "spiffe://magnet.local/agent/other"]);
    let cfg = MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem());
    let err = call(connect(port, cfg.client_tls(TEST_DNS_NAME)))
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::Unauthenticated);
}

#[test]
fn lax_spiffe_ids_rejected() {
    for uri in [
        "spiffe://magnet.local/a?x=1",
        "spiffe://magnet.local/a#frag",
        "spiffe://magnet.local",
        "spiffe://magnet.local/",
        "spiffe://magnet.local//a",
        "spiffe://magnet.local/a//b",
        "spiffe://magnet.local/./a",
        "spiffe://magnet.local/a/../b",
        "spiffe://magnet.local/a/",
        "spiffe://magnet.local/a b",
        "spiffe://magnet.local/a%20b",
        "spiffe://magnet.local/é",
    ] {
        assert!(SpiffeId::parse(uri).is_err(), "{uri}");
    }
}

#[tokio::test]
async fn foreign_trust_domain_unauthenticated() {
    let ca = TestCa::new();
    let (port, _) = start(&ca).await;
    let client_cfg = cfg(&ca, FOREIGN_URI);
    let tls = client_cfg.client_tls(TEST_DNS_NAME);
    let err = call(connect(port, tls)).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::Unauthenticated);
}

#[test]
fn malformed_agent_path_errors() {
    for uri in [
        "spiffe://magnet.local/agent/not-a-ulid",
        "spiffe://magnet.local/service/x",
        "spiffe://magnet.local/agent/81ARZ3NDEKTSV4RRFFQ69G5FAV",
    ] {
        assert!(SpiffeId::parse(uri).unwrap().agent_id().is_err(), "{uri}");
    }
    assert!(SpiffeId::parse("http://magnet.local/a").is_err());
}

#[test]
fn from_env_fails_when_missing() {
    assert!(MtlsConfig::from_env("MAGNET_NO_SUCH_PREFIX").is_err());
}

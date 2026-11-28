//! Temporal signal client and `UserDirectory` client against in-process stub servers.
// tonic stubs return `Result<_, tonic::Status>`; that shape is fixed by tonic.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::stub::{serve, Directory, Temporal};
use guard_proto::platform::v1::{
    GetAccountStatusRequest, GetAccountStatusResponse, ResolveUserRequest, ResolveUserResponse,
};
use guard_proto::temporal::api::workflowservice::v1::{
    SignalWorkflowExecutionRequest, SignalWorkflowExecutionResponse,
};
use policy_guard::clients::{
    ClientError, GrpcClients, PayloadKey, Retry, TemporalSignals, TemporalTlsMaterial,
    UserDirectory, WorkflowSignals,
};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tonic::{Code, Status};

const NO_WAIT: Retry = Retry {
    attempts: 3,
    delay: Duration::ZERO,
};

async fn temporal(
    handler: impl Fn(SignalWorkflowExecutionRequest) -> Result<SignalWorkflowExecutionResponse, Status>
        + Send
        + Sync
        + 'static,
) -> TemporalSignals {
    let port = serve::<Temporal, _, _>(handler, None).await;
    TemporalSignals::connect(&format!("http://127.0.0.1:{port}"), "magnet-ns")
        .unwrap()
        .with_retry(NO_WAIT)
}

#[tokio::test]
async fn signal_has_workflow_id_name_and_json_payload() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    let client = temporal(move |req| {
        sink.lock().unwrap().push(req);
        Ok(SignalWorkflowExecutionResponse {})
    })
    .await;
    client.signal_approval("T1", "A1", true).await.unwrap();
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    let req = &seen[0];
    assert_eq!(req.namespace, "magnet-ns");
    assert_eq!(
        req.workflow_execution.as_ref().unwrap().workflow_id,
        "task-T1"
    );
    assert_eq!(req.signal_name, "approvalResolved");
    assert_eq!(req.request_id, "A1");
    let payload = &req.input.as_ref().unwrap().payloads[0];
    assert_eq!(payload.metadata["encoding"], b"json/plain".to_vec());
    let body: serde_json::Value = serde_json::from_slice(&payload.data).unwrap();
    assert_eq!(
        body,
        serde_json::json!({"approvalId": "A1", "approved": true})
    );
}

#[tokio::test]
async fn a_signal_is_encrypted_when_the_client_has_a_payload_key() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    let port = serve::<Temporal, _, _>(
        move |req: SignalWorkflowExecutionRequest| {
            sink.lock().unwrap().push(req);
            Ok(SignalWorkflowExecutionResponse {})
        },
        None,
    )
    .await;
    let key = PayloadKey::parse("k1:AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=").unwrap();
    let client = TemporalSignals::connect(&format!("http://127.0.0.1:{port}"), "magnet-ns")
        .unwrap()
        .with_retry(NO_WAIT)
        .with_payload_key(key);
    client.signal_approval("T1", "A1", true).await.unwrap();
    let seen = seen.lock().unwrap();
    let payload = &seen[0].input.as_ref().unwrap().payloads[0];
    assert_eq!(payload.metadata["encoding"], b"binary/encrypted".to_vec());
    assert_eq!(payload.metadata["encryption-key-id"], b"k1".to_vec());
    assert!(!String::from_utf8_lossy(&payload.data).contains("approvalId"));
}

#[tokio::test]
async fn missing_workflow_counts_as_delivered() {
    let client = temporal(|_| Err(Status::not_found("workflow gone"))).await;
    client.signal_approval("T1", "A1", false).await.unwrap();
}

#[tokio::test]
async fn failures_are_retried_then_succeed() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let client = temporal(move |_| {
        if counter.fetch_add(1, Ordering::SeqCst) < 2 {
            return Err(Status::unavailable("busy"));
        }
        Ok(SignalWorkflowExecutionResponse {})
    })
    .await;
    client.signal_approval("T1", "A1", true).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn gives_up_after_the_last_attempt() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let client = temporal(move |_| {
        counter.fetch_add(1, Ordering::SeqCst);
        Err(Status::unavailable("down"))
    })
    .await;
    let err = client.signal_approval("T1", "A1", true).await.unwrap_err();
    assert!(matches!(err, ClientError::Unavailable(_)));
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

async fn directory<Req, Resp>(
    handler: impl Fn(Req) -> Result<Resp, Status> + Send + Sync + 'static,
) -> GrpcClients
where
    Req: prost::Message + Default + Send + 'static,
    Resp: prost::Message + Default + Send + 'static,
{
    let ca = TestCa::new();
    let mk = |uri: &str| {
        let svid = ca.issue(uri);
        MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
    };
    let server = mk("spiffe://magnet.local/agent-registry");
    let port = serve::<Directory, _, _>(handler, Some(server.server_tls())).await;
    let url = format!("https://{TEST_DNS_NAME}:{port}");
    GrpcClients::connect(&url, &mk("spiffe://magnet.local/policy-guard")).unwrap()
}

#[tokio::test]
async fn resolve_user_maps_replies_and_errors() {
    let client = directory(|req: ResolveUserRequest| match req.subject.as_str() {
        "known" => {
            assert_eq!(req.issuer, "https://idp.test");
            Ok(ResolveUserResponse {
                user_id: "U1".into(),
                status: "approved".into(),
            })
        }
        "missing" => Err(Status::new(Code::NotFound, "no user")),
        _ => Err(Status::unavailable("down")),
    })
    .await;
    let idp = "https://idp.test";
    let known = client.resolve_user(idp, "known").await.unwrap();
    assert_eq!(
        (known.user_id.as_str(), known.status.as_str()),
        ("U1", "approved")
    );
    assert_eq!(
        client.resolve_user(idp, "missing").await,
        Err(ClientError::NotFound)
    );
    let down = client.resolve_user(idp, "other").await.unwrap_err();
    assert!(matches!(down, ClientError::Unavailable(_)));
}

#[tokio::test]
async fn account_status_maps_replies_and_errors() {
    let client = directory(|req: GetAccountStatusRequest| match req.user_id.as_str() {
        "U1" => Ok(GetAccountStatusResponse {
            status: "suspended".into(),
        }),
        _ => Err(Status::unavailable("down")),
    })
    .await;
    assert_eq!(client.account_status("U1").await.unwrap(), "suspended");
    let down = client.account_status("U2").await.unwrap_err();
    assert!(matches!(down, ClientError::Unavailable(_)));
}

/// mTLS material for a Temporal client issued by `ca`, verified as `server_name`.
fn temporal_material(ca: &TestCa, server_name: Option<&str>) -> TemporalTlsMaterial {
    let svid = ca.issue("spiffe://magnet.local/policy-guard");
    TemporalTlsMaterial {
        cert_pem: svid.cert_pem.into_bytes(),
        key_pem: svid.key_pem.into_bytes(),
        ca_pem: ca.ca_pem().into_bytes(),
        server_name: server_name.map(str::to_string),
    }
}

/// A stub Temporal frontend that requires a client certificate issued by `ca`.
async fn temporal_mtls(ca: &TestCa, calls: Arc<AtomicUsize>) -> u16 {
    let svid = ca.issue("spiffe://magnet.local/temporal");
    let server = MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem());
    serve::<Temporal, _, _>(
        move |_: SignalWorkflowExecutionRequest| {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(SignalWorkflowExecutionResponse {})
        },
        Some(server.server_tls()),
    )
    .await
}

#[tokio::test]
async fn connect_tls_signals_over_mtls() {
    let ca = TestCa::new();
    let calls = Arc::new(AtomicUsize::new(0));
    let port = temporal_mtls(&ca, calls.clone()).await;
    // No scheme: https is implied and the host name is verified.
    let client = TemporalSignals::connect_tls(
        &format!("{TEST_DNS_NAME}:{port}"),
        "magnet-ns",
        &temporal_material(&ca, None),
    )
    .unwrap()
    .with_retry(NO_WAIT);
    client.signal_approval("T1", "A1", true).await.unwrap();
    // An IP address verified against the configured server name.
    let named = TemporalSignals::connect_tls(
        &format!("https://127.0.0.1:{port}"),
        "magnet-ns",
        &temporal_material(&ca, Some(TEST_DNS_NAME)),
    )
    .unwrap()
    .with_retry(NO_WAIT);
    named.signal_approval("T1", "A1", true).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn an_mtls_frontend_rejects_a_client_without_a_trusted_certificate() {
    use guard_proto::temporal::api::workflowservice::v1::workflow_service_client::WorkflowServiceClient;
    use tonic::transport::{Certificate, ClientTlsConfig, Endpoint};

    let ca = TestCa::new();
    let calls = Arc::new(AtomicUsize::new(0));
    let port = temporal_mtls(&ca, calls.clone()).await;
    let url = format!("https://{TEST_DNS_NAME}:{port}");
    // TLS that trusts the server but presents no client certificate.
    let no_cert = Endpoint::from_shared(url.clone())
        .unwrap()
        .tls_config(ClientTlsConfig::new().ca_certificate(Certificate::from_pem(ca.ca_pem())))
        .unwrap()
        .connect_lazy();
    let req =
        guard_proto::temporal::api::workflowservice::v1::SignalWorkflowExecutionRequest::default();
    // Under TLS 1.3 the server's refusal may surface as a handshake or a stream error;
    // either way the call fails and the handler never runs.
    let refused = WorkflowServiceClient::new(no_cert)
        .signal_workflow_execution(req)
        .await;
    assert!(refused.is_err(), "{refused:?}");
    // A client certificate from another CA (whose CA it also trusts, so the server is refused
    // too): the handshake fails and the signal is never delivered.
    let other = TestCa::new();
    let mut foreign = temporal_material(&other, None);
    foreign.ca_pem = ca.ca_pem().into_bytes();
    let client = TemporalSignals::connect_tls(&url, "magnet-ns", &foreign)
        .unwrap()
        .with_retry(NO_WAIT);
    let err = client.signal_approval("T1", "A1", true).await.unwrap_err();
    assert!(matches!(err, ClientError::Unavailable(_)), "{err:?}");
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn connect_tls_refuses_garbage_pem_and_a_plaintext_address() {
    let ca = TestCa::new();
    let garbage = |f: fn(&mut TemporalTlsMaterial)| {
        let mut m = temporal_material(&ca, None);
        f(&mut m);
        TemporalSignals::connect_tls("temporal:7233", "ns", &m).err()
    };
    for (what, err) in [
        ("cert", garbage(|m| m.cert_pem = b"not a pem".to_vec())),
        ("key", garbage(|m| m.key_pem = b"not a pem".to_vec())),
        ("ca", garbage(|m| m.ca_pem = b"not a pem".to_vec())),
    ] {
        assert!(
            matches!(err, Some(ClientError::Unavailable(_))),
            "{what}: {err:?}"
        );
    }
    let plain =
        TemporalSignals::connect_tls("http://temporal:7233", "ns", &temporal_material(&ca, None))
            .err();
    assert!(
        matches!(plain, Some(ClientError::Unavailable(_))),
        "{plain:?}"
    );
}

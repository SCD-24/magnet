//! Temporal signal client and `UserDirectory` client against in-process stub servers.
// tonic stubs return `Result<_, tonic::Status>`; that shape is fixed by tonic.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::stub::{serve, Directory, Temporal};
use guard_proto::platform::v1::{ResolveUserRequest, ResolveUserResponse};
use guard_proto::temporal::api::workflowservice::v1::{
    SignalWorkflowExecutionRequest, SignalWorkflowExecutionResponse,
};
use policy_guard::clients::{
    ClientError, GrpcClients, Retry, TemporalSignals, UserDirectory, WorkflowSignals,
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

async fn directory(
    handler: impl Fn(ResolveUserRequest) -> Result<ResolveUserResponse, Status> + Send + Sync + 'static,
) -> GrpcClients {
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
    let client = directory(|req| match req.subject.as_str() {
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

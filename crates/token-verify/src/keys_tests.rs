//! mTLS end-to-end tests for `PublishKeys`.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use exec_token::{Claims, Destination, SigningKey};
use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
use guard_proto::guard::v1::key_distribution_server::KeyDistributionServer;
use guard_proto::guard::v1::{KeySet, PublicKey};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};

use crate::keys::{KeyPublisher, KeyState};

const GUARD_URI: &str = "spiffe://magnet.local/policy-guard";
const AGENT_URI: &str = "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV";
const GUARD_WORKLOAD: &str = "/policy-guard";
const RUNTIME_WORKLOAD: &str = "/service/computer-runtime";
const RUNTIME_URI: &str = "spiffe://magnet.local/service/computer-runtime";
const PROXY_URI: &str = "spiffe://magnet.local/service/egress-proxy";

fn now() -> i64 {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    i64::try_from(d.as_secs()).unwrap()
}

fn now_u() -> u64 {
    u64::try_from(now()).unwrap()
}

fn cfg(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

async fn start(ca: &TestCa) -> (u16, Arc<KeyState>) {
    start_for(ca, GUARD_WORKLOAD).await
}

async fn start_for(ca: &TestCa, allowed: &'static str) -> (u16, Arc<KeyState>) {
    let state = Arc::new(KeyState::new());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(ca, PROXY_URI).server_tls())
        .unwrap()
        .add_service(KeyDistributionServer::new(KeyPublisher::new(
            state.clone(),
            allowed,
        )))
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    (port, state)
}

fn client(ca: &TestCa, uri: &str, port: u16) -> KeyDistributionClient<Channel> {
    let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(cfg(ca, uri).client_tls(TEST_DNS_NAME))
        .unwrap()
        .connect_lazy();
    KeyDistributionClient::new(channel)
}

fn ts(secs: i64) -> prost_types::Timestamp {
    prost_types::Timestamp {
        seconds: secs,
        nanos: 0,
    }
}

fn pk(kid: &str, key: &SigningKey, not_after: i64) -> PublicKey {
    PublicKey {
        kid: kid.into(),
        ed25519: key.public_key_bytes().to_vec(),
        not_before: Some(ts(now() - 10)),
        not_after: Some(ts(not_after)),
    }
}

fn set(keys: Vec<PublicKey>) -> KeySet {
    KeySet {
        keys,
        ..Default::default()
    }
}

fn token(key: &SigningKey) -> String {
    let iat = now_u();
    let claims = Claims {
        jti: "j".into(),
        iss: "policy-guard".into(),
        aud: "egress-proxy".into(),
        sub: "a".into(),
        uid: "u".into(),
        tid: "t".into(),
        ah: "h".into(),
        bh: None,
        dst: Destination {
            scheme: "https".into(),
            host: "h".into(),
            port: 443,
            method: "GET".into(),
            path_prefix: "/".into(),
        },
        cred: String::new(),
        iat,
        exp: iat + 30,
        n: 1,
        rd: None,
    };
    exec_token::mint(key, &claims).unwrap()
}

#[tokio::test]
async fn guard_publishes_ok() {
    let ca = TestCa::new();
    let (port, state) = start(&ca).await;
    assert!(state.snapshot().is_empty());
    assert!(state.is_empty());
    let key = SigningKey::generate("k1");
    let req = set(vec![pk("k1", &key, now() + 600)]);
    let mut c = client(&ca, GUARD_URI, port);
    let res = c.publish_keys(req).await.unwrap();
    assert_eq!(res.into_inner().accepted, 1);
    let claims = exec_token::verify(&token(&key), &state.snapshot(), now_u());
    assert!(claims.is_ok());
}

#[tokio::test]
async fn agent_svid_denied() {
    let ca = TestCa::new();
    let (port, state) = start(&ca).await;
    let key = SigningKey::generate("k1");
    let req = set(vec![pk("k1", &key, now() + 600)]);
    let mut c = client(&ca, AGENT_URI, port);
    let err = c.publish_keys(req).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::PermissionDenied);
    assert!(state.snapshot().is_empty());
}

#[tokio::test]
async fn invalid_key_rejected_and_previous_set_intact() {
    let ca = TestCa::new();
    let (port, state) = start(&ca).await;
    let (a, b) = (SigningKey::generate("a"), SigningKey::generate("b"));
    let mut c = client(&ca, GUARD_URI, port);
    c.publish_keys(set(vec![pk("a", &a, now() + 600)]))
        .await
        .unwrap();
    let mut bad = pk("c", &b, now() + 600);
    bad.ed25519.truncate(5);
    let req = set(vec![pk("b", &b, now() + 600), bad]);
    let err = c.publish_keys(req).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);
    let snap = state.snapshot();
    assert!(exec_token::verify(&token(&a), &snap, now_u()).is_ok());
    assert!(exec_token::verify(&token(&b), &snap, now_u()).is_err());
}

#[tokio::test]
async fn expired_key_dropped_not_fatal() {
    let ca = TestCa::new();
    let (port, state) = start(&ca).await;
    let (a, b) = (SigningKey::generate("a"), SigningKey::generate("b"));
    let req = set(vec![pk("a", &a, now() - 1), pk("b", &b, now() + 600)]);
    let mut c = client(&ca, GUARD_URI, port);
    let res = c.publish_keys(req).await.unwrap();
    assert_eq!(res.into_inner().accepted, 1);
    let snap = state.snapshot();
    assert!(exec_token::verify(&token(&a), &snap, now_u()).is_err());
    assert!(exec_token::verify(&token(&b), &snap, now_u()).is_ok());
}

#[tokio::test]
async fn duplicate_kid_rejected() {
    let ca = TestCa::new();
    let (port, _) = start(&ca).await;
    let a = SigningKey::generate("a");
    let req = set(vec![pk("a", &a, now() + 600), pk("a", &a, now() + 600)]);
    let mut c = client(&ca, GUARD_URI, port);
    let err = c.publish_keys(req).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);
}

#[tokio::test]
async fn empty_kid_rejected() {
    let ca = TestCa::new();
    let (port, state) = start(&ca).await;
    let a = SigningKey::generate("a");
    let mut c = client(&ca, GUARD_URI, port);
    let err = c
        .publish_keys(set(vec![pk("", &a, now() + 600)]))
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);
    assert!(state.is_empty());
}

#[tokio::test]
async fn short_key_rejected() {
    let ca = TestCa::new();
    let (port, state) = start(&ca).await;
    let a = SigningKey::generate("a");
    let mut bad = pk("a", &a, now() + 600);
    bad.ed25519.truncate(31);
    let mut c = client(&ca, GUARD_URI, port);
    let err = c.publish_keys(set(vec![bad])).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);
    assert!(state.is_empty());
}

#[tokio::test]
async fn only_the_configured_workload_may_publish() {
    let ca = TestCa::new();
    let (port, state) = start_for(&ca, RUNTIME_WORKLOAD).await;
    let a = SigningKey::generate("a");
    let req = set(vec![pk("a", &a, now() + 600)]);
    let err = client(&ca, GUARD_URI, port)
        .publish_keys(req.clone())
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::PermissionDenied);
    assert!(state.is_empty());
    let res = client(&ca, RUNTIME_URI, port)
        .publish_keys(req)
        .await
        .unwrap();
    assert_eq!(res.into_inner().accepted, 1);
    assert!(!state.is_empty());
}

#[tokio::test]
async fn published_round_trips_unexpired_keys_and_is_replaced() {
    let ca = TestCa::new();
    let (port, state) = start(&ca).await;
    assert_eq!(state.published(), set(vec![]));
    let (a, b) = (SigningKey::generate("a"), SigningKey::generate("b"));
    let (live, dead) = (pk("a", &a, now() + 600), pk("b", &b, now() - 1));
    let mut c = client(&ca, GUARD_URI, port);
    let signed = KeySet {
        signed_key_set: "v4.public.opaque-not-verified".into(),
        ..set(vec![live.clone(), dead])
    };
    c.publish_keys(signed.clone()).await.unwrap();
    let expect = KeySet {
        keys: vec![live],
        ..signed
    };
    assert_eq!(state.published(), expect);
    let next = pk("b", &b, now() + 600);
    c.publish_keys(set(vec![next.clone()])).await.unwrap();
    assert_eq!(state.published(), set(vec![next]));
}

#[tokio::test]
async fn rejected_publish_keeps_published_set() {
    let ca = TestCa::new();
    let (port, state) = start(&ca).await;
    let a = SigningKey::generate("a");
    let live = pk("a", &a, now() + 600);
    let mut c = client(&ca, GUARD_URI, port);
    c.publish_keys(set(vec![live.clone()])).await.unwrap();
    let dup = set(vec![live.clone(), live.clone()]);
    c.publish_keys(dup).await.unwrap_err();
    assert_eq!(state.published(), set(vec![live]));
}

//! Key push to an in-process egress-proxy `KeyPublisher` over mTLS, then token verification.
mod common;

use std::sync::Arc;

use egress_proxy::keys::{KeyPublisher, KeyState};
use exec_token::{Claims, Destination, SigningKey, AUDIENCE_EGRESS_PROXY};
use guard_proto::guard::v1::key_distribution_server::KeyDistributionServer;
use policy_guard::clients::GrpcClients;
use policy_guard::token::{mint, push_once, unix_now, Keyring, LoadedKey};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::Server;

fn cfg(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

#[tokio::test]
async fn pushed_keys_verify_minted_token() {
    let ca = TestCa::new();
    let state = Arc::new(KeyState::new());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(&ca, "spiffe://magnet.local/egress-proxy").server_tls())
        .unwrap()
        .add_service(KeyDistributionServer::new(KeyPublisher::new(state.clone())))
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);

    let now = unix_now();
    let ring = Keyring::new(vec![LoadedKey {
        signing: SigningKey::generate("kp1"),
        not_before: now - 1000,
        not_after: now + 100_000,
    }]);
    let guard_cfg = cfg(&ca, "spiffe://magnet.local/policy-guard");
    let url = format!("https://{TEST_DNS_NAME}:{port}");
    let clients = GrpcClients::connect(&url, &guard_cfg).unwrap();
    assert_eq!(push_once(&clients, &ring, now).await.unwrap(), 1);

    let claims = Claims {
        jti: "j1".into(),
        iss: "policy-guard".into(),
        aud: AUDIENCE_EGRESS_PROXY.into(),
        sub: "a".into(),
        uid: "u".into(),
        tid: "t".into(),
        ah: "00".into(),
        bh: None,
        dst: Destination {
            scheme: "https".into(),
            host: "api.example.com".into(),
            port: 443,
            method: "GET".into(),
            path_prefix: "/".into(),
        },
        cred: "h".into(),
        iat: now,
        exp: now + 30,
        n: 1,
        rd: None,
    };
    let minted = mint(&ring, &claims, now).unwrap();
    assert_eq!(minted.kid, "kp1");
    let verified = exec_token::verify(&minted.token, &state.snapshot(), now).unwrap();
    assert_eq!(verified, claims);
}

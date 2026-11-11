//! `IssueControlToken`: Platform API only, the user from the relayed OIDC token, ownership from
//! the Agent Registry, and a 60 s control token signed with a key valid until its expiry.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::Arc;

use common::{lazy_store, new_id, Harness};
use exec_token::{
    verify_action, verify_control, KeySet, AUDIENCE_DESKTOP_CONTROL, MAX_CONTROL_TOKEN_TTL_SECS,
};
use guard_proto::guard::v1::policy_guard_client::PolicyGuardClient;
use guard_proto::guard::v1::{IssueControlTokenRequest, IssueControlTokenResponse};
use policy_guard::api::{issue_control_token, Guard};
use policy_guard::token::{unix_now, Keyring, LoadedKey, SharedKeyring};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::{Code, Status};

const SUBJECT: &str = "alice";

fn harness() -> (Harness, String) {
    let h = Harness::new(lazy_store());
    let user = new_id();
    h.users.link(SUBJECT, &user);
    (h, user)
}

fn request(token: &str, agent_id: &str) -> IssueControlTokenRequest {
    IssueControlTokenRequest {
        user_oidc_token: token.into(),
        agent_id: agent_id.into(),
    }
}

fn verifier_keys(h: &Harness) -> KeySet {
    let mut keys = KeySet::new();
    for k in h.deps.keyring.current().key_set(unix_now()).keys {
        let secs = |t: Option<prost_types::Timestamp>| u64::try_from(t.unwrap().seconds).unwrap();
        assert!(keys.insert(&k.kid, &k.ed25519, secs(k.not_before), secs(k.not_after)));
    }
    keys
}

fn assert_status(err: &Status, code: Code, message: &str) {
    assert_eq!((err.code(), err.message()), (code, message));
}

#[tokio::test]
async fn minted_token_is_a_60s_control_token_for_the_users_agent() {
    let (h, user) = harness();
    let agent = new_id();
    let out = issue_control_token(&h.deps, request(SUBJECT, &agent))
        .await
        .unwrap();
    let keys = verifier_keys(&h);
    let claims = verify_control(&out.control_token, &keys, unix_now()).unwrap();
    assert_eq!(claims.aud, AUDIENCE_DESKTOP_CONTROL);
    assert_eq!(claims.iss, "policy-guard");
    assert_eq!(
        (claims.sub.as_str(), claims.uid.as_str()),
        (agent.as_str(), user.as_str())
    );
    assert_eq!(claims.exp - claims.iat, MAX_CONTROL_TOKEN_TTL_SECS);
    assert!(claims.iat.abs_diff(unix_now()) <= 5);
    let expires = out.expires_at.unwrap();
    assert_eq!(
        (expires.seconds, expires.nanos),
        (i64::try_from(claims.exp).unwrap(), 0)
    );
    assert!(verify_action(&out.control_token, &keys, unix_now(), 0).is_err());
}

#[tokio::test]
async fn the_user_comes_from_the_oidc_token_and_must_own_the_agent() {
    let (h, _) = harness();
    let agent = new_id();
    let err = issue_control_token(&h.deps, request("bad", &agent))
        .await
        .unwrap_err();
    assert_status(&err, Code::Unauthenticated, "invalid_token");
    let err = issue_control_token(&h.deps, request("mallory", &agent))
        .await
        .unwrap_err();
    assert_status(&err, Code::PermissionDenied, "unknown_user");
    h.principals.not_owned.lock().unwrap().insert(agent.clone());
    let err = issue_control_token(&h.deps, request(SUBJECT, &agent))
        .await
        .unwrap_err();
    assert_status(&err, Code::NotFound, "agent_not_found");
}

#[tokio::test]
async fn only_an_approved_account_may_act() {
    let (h, _) = harness();
    let agent = new_id();
    for (subject, status) in [
        ("p", "pending"),
        ("r", "rejected"),
        ("e", ""),
        ("w", "bogus"),
    ] {
        h.users.link_with_status(subject, &new_id(), status);
        let err = issue_control_token(&h.deps, request(subject, &agent))
            .await
            .unwrap_err();
        assert_status(&err, Code::PermissionDenied, "account_not_approved");
    }
    h.users.link_with_status("a", &new_id(), "approved");
    assert!(issue_control_token(&h.deps, request("a", &agent))
        .await
        .is_ok());
}

#[tokio::test]
async fn bad_agent_id_and_registry_outage_are_refused() {
    let (h, _) = harness();
    let err = issue_control_token(&h.deps, request(SUBJECT, "not-a-ulid"))
        .await
        .unwrap_err();
    assert_status(&err, Code::InvalidArgument, "agent_id_must_be_ulid");
    *h.principals.outage.lock().unwrap() = true;
    let err = issue_control_token(&h.deps, request(SUBJECT, &new_id()))
        .await
        .unwrap_err();
    assert_status(&err, Code::Unavailable, "dependency_unavailable");
}

#[tokio::test]
async fn no_key_valid_until_expiry_is_signing_unavailable() {
    let (mut h, _) = harness();
    let now = unix_now();
    h.deps.keyring = SharedKeyring::new(Keyring::new(vec![LoadedKey {
        signing: exec_token::SigningKey::generate("short"),
        not_before: now - 100,
        not_after: now + MAX_CONTROL_TOKEN_TTL_SECS / 2,
    }]));
    let err = issue_control_token(&h.deps, request(SUBJECT, &new_id()))
        .await
        .unwrap_err();
    assert_status(&err, Code::Unavailable, "signing_unavailable");
}

fn mtls(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

/// Serves the guard over mTLS and returns its port.
async fn serve(ca: &TestCa, h: Harness) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(mtls(ca, "spiffe://magnet.local/policy-guard").server_tls())
        .unwrap()
        .add_service(Guard::new(Arc::new(h.deps)).into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    port
}

async fn call_as(
    ca: &TestCa,
    port: u16,
    uri: &str,
    agent: &str,
) -> Result<IssueControlTokenResponse, Status> {
    let tls = mtls(ca, uri).client_tls(TEST_DNS_NAME);
    let endpoint = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(tls)
        .unwrap();
    let channel: Channel = endpoint.connect().await.unwrap();
    let mut client = PolicyGuardClient::new(channel);
    client
        .issue_control_token(request(SUBJECT, agent))
        .await
        .map(tonic::Response::into_inner)
}

#[tokio::test]
async fn only_platform_api_may_issue() {
    let ca = TestCa::new();
    let (h, _) = harness();
    let port = serve(&ca, h).await;
    let agent = new_id();
    let ok = call_as(&ca, port, "spiffe://magnet.local/platform-api", &agent).await;
    assert_ne!(ok.unwrap().control_token, "");
    let agent_svid = format!("spiffe://magnet.local/agent/{agent}");
    for uri in [
        agent_svid.as_str(),
        "spiffe://magnet.local/computer-runtime",
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/channel-gateway",
    ] {
        let err = call_as(&ca, port, uri, &agent).await.unwrap_err();
        assert_status(&err, Code::PermissionDenied, "caller_not_allowed");
    }
}

//! `CheckRegistryHost`: a registry host the user added is reached only in an attended run
//! (DB-gated on `DATABASE_URL`, except the input, fail-closed and caller checks).
#![allow(clippy::result_large_err)]
mod common;

use std::sync::Arc;

use common::{connect, lazy_store, new_id, Harness, Seed};
use guard_proto::guard::v1::policy_guard_client::PolicyGuardClient;
use guard_proto::guard::v1::CheckRegistryHostRequest;
use policy_guard::api::{check_registry_host, Guard};
use policy_guard::store::Store;
use serde_json::json;
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use sqlx::postgres::PgPoolOptions;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Endpoint, Server};
use tonic::{Code, Status};

/// The host the user adds.
const HOST: &str = "pkgs.example.org";
const NOWHERE: &str = "postgres://unused@127.0.0.1:1/none";
/// A host refused before any read, so a lazy store is never dialled; the principal still wins.
const NUL_HOST: &str = "a\0.org";

fn request(user: &str, agent: &str, host: &str) -> CheckRegistryHostRequest {
    let (user_id, agent_id, host) = (user.into(), agent.into(), host.into());
    CheckRegistryHostRequest {
        user_id,
        agent_id,
        host,
    }
}

fn code(e: &Status) -> (Code, &str) {
    (e.code(), e.message())
}

/// Whether `seed`'s agent may reach `host`.
async fn ask(h: &Harness, seed: &Seed, host: &str) -> Result<bool, Status> {
    let req = request(&seed.user, &seed.agent, host);
    check_registry_host(&h.deps, req).await.map(|r| r.allowed)
}

/// A harness on the database and a user whose agent has one open task without a run.
async fn setup() -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    let h = Harness::new(Store::from_pool(pool.clone()));
    Some((h, Seed::new(pool).await))
}

#[tokio::test]
async fn an_added_host_is_allowed_in_an_attended_run_and_no_other_host_or_user_is() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    seed.set_registry_hosts(&json!([HOST])).await;
    assert!(!ask(&h, &seed, HOST).await.unwrap(), "no open run");
    seed.open_task(Some(&new_id()), false).await;
    assert!(ask(&h, &seed, HOST).await.unwrap());
    assert!(ask(&h, &seed, "PKGS.Example.org.").await.unwrap());
    for host in ["mirror.example.org", "cdn.pkgs.example.org", "example.org"] {
        assert!(!ask(&h, &seed, host).await.unwrap(), "{host}");
    }
    let err = ask(&h, &seed, "*.example.org").await.unwrap_err();
    assert_eq!(code(&err), (Code::InvalidArgument, "host_not_exact"));
    let other = Seed::new(seed.pool.clone()).await;
    other.open_task(Some(&new_id()), false).await;
    assert!(!ask(&h, &other, HOST).await.unwrap(), "another user");
    other.cleanup_dev_settings().await;
    seed.cleanup_dev_settings().await;
}

#[tokio::test]
async fn an_unattended_task_keeps_the_agent_to_the_fixed_list() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    seed.set_registry_hosts(&json!([HOST])).await;
    seed.open_task(Some(&new_id()), true).await;
    assert!(!ask(&h, &seed, HOST).await.unwrap(), "unattended");
    seed.open_task(Some(&new_id()), false).await;
    assert!(
        !ask(&h, &seed, HOST).await.unwrap(),
        "attended and unattended"
    );
    seed.cleanup_dev_settings().await;
}

#[tokio::test]
async fn a_malformed_stored_value_allows_no_host() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    seed.open_task(Some(&new_id()), false).await;
    let bad = [
        json!(HOST),
        json!([HOST, 5]),
        json!([HOST, HOST]),
        json!(["PKGS.EXAMPLE.ORG"]),
    ];
    for value in bad {
        seed.set_registry_hosts(&value).await;
        assert!(!ask(&h, &seed, HOST).await.unwrap(), "{value}");
    }
    seed.set_registry_hosts(&json!([HOST])).await;
    assert!(ask(&h, &seed, HOST).await.unwrap());
    seed.cleanup_dev_settings().await;
}

#[tokio::test]
async fn a_failing_attended_read_is_unavailable_never_allowed() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    seed.set_registry_hosts(&json!([HOST])).await;
    seed.open_task(Some(&new_id()), false).await;
    assert!(ask(&h, &seed, HOST).await.unwrap());
    // Only the attended read touches runtime.sub_agent: while it is locked, that read times out
    // on a pool with a short lock timeout and the hosts read still answers.
    let opts = (*seed.pool.connect_options()).clone();
    let opts = opts.options([("lock_timeout", "100")]);
    let pool = PgPoolOptions::new().connect_with(opts).await.unwrap();
    let locked = Harness::new(Store::from_pool(pool));
    let mut tx = seed.tx().await;
    sqlx::query("LOCK TABLE runtime.sub_agent IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *tx)
        .await
        .unwrap();
    let hosts = locked.deps.store.dev_registry_hosts(&seed.user).await;
    let err = ask(&locked, &seed, HOST).await.unwrap_err();
    tx.rollback().await.unwrap();
    assert_eq!(hosts.unwrap(), [HOST]);
    assert_eq!(code(&err), (Code::Unavailable, "store_unavailable"));
    seed.cleanup_dev_settings().await;
}

#[tokio::test]
async fn bad_input_a_foreign_agent_and_an_unreadable_store_are_refused() {
    let h = Harness::new(lazy_store());
    let (user, agent, foreign) = (new_id(), new_id(), new_id());
    h.principals
        .not_owned
        .lock()
        .unwrap()
        .insert(foreign.clone());
    let refused = [
        (request("not-a-ulid", &agent, HOST), "user_id_must_be_ulid"),
        (request(&user, "not-a-ulid", HOST), "agent_id_must_be_ulid"),
        (request(&user, &agent, NUL_HOST), "host_not_exact"),
    ];
    for (req, why) in refused {
        let err = check_registry_host(&h.deps, req).await.unwrap_err();
        assert_eq!(code(&err), (Code::InvalidArgument, why));
    }
    let err = check_registry_host(&h.deps, request(&user, &foreign, NUL_HOST)).await;
    assert_eq!(code(&err.unwrap_err()), (Code::NotFound, "agent_not_found"));
    // A closed pool refuses every read at once.
    let pool = PgPoolOptions::new().connect_lazy(NOWHERE).unwrap();
    pool.close().await;
    let closed = Harness::new(Store::from_pool(pool));
    let err = check_registry_host(&closed.deps, request(&user, &agent, HOST)).await;
    assert_eq!(err.unwrap_err().code(), Code::Unavailable);
}

fn mtls(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

/// The question asked by the workload `uri` about `agent`, as a status.
async fn asked_by(ca: &TestCa, port: u16, uri: &str, agent: &str) -> (Code, String) {
    let endpoint = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(mtls(ca, uri).client_tls(TEST_DNS_NAME))
        .unwrap();
    let mut client = PolicyGuardClient::new(endpoint.connect().await.unwrap());
    let req = request(&new_id(), agent, NUL_HOST);
    let err = client.check_registry_host(req).await.unwrap_err();
    (err.code(), err.message().to_string())
}

#[tokio::test]
async fn only_the_egress_proxy_may_ask() {
    let ca = TestCa::new();
    let h = Harness::new(lazy_store());
    let foreign = new_id();
    h.principals
        .not_owned
        .lock()
        .unwrap()
        .insert(foreign.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(mtls(&ca, "spiffe://magnet.local/policy-guard").server_tls())
        .unwrap()
        .add_service(Guard::new(Arc::new(h.deps)).into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    let proxy = asked_by(&ca, port, "spiffe://magnet.local/egress-proxy", &foreign).await;
    assert_eq!(proxy, (Code::NotFound, "agent_not_found".to_string()));
    let agent_svid = format!("spiffe://magnet.local/agent/{foreign}");
    let denied = (Code::PermissionDenied, "caller_not_allowed".to_string());
    for uri in [agent_svid.as_str(), "spiffe://magnet.local/platform-api"] {
        assert_eq!(asked_by(&ca, port, uri, &foreign).await, denied, "{uri}");
    }
}

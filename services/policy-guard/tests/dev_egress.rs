//! `CheckDevEgress`, `CheckSystemDevEgress` and `CheckPush`: the egress proxy's questions about a
//! gated agent and a system caller, with a registry fake that lists one code host on example.org
//! names (DB-gated on `DATABASE_URL`, except the fail-closed and caller checks).
#![allow(clippy::result_large_err)]
mod common;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use common::dev::{COMMIT_A, COMMIT_B};
use common::gate::Fixture;
use common::{lazy_store, new_id, set_control_lock, Harness, Seed};
use guard_proto::guard::v1::policy_guard_client::PolicyGuardClient;
use guard_proto::guard::v1::{
    CheckDevEgressRequest, CheckPushRequest, CheckSystemDevEgressRequest, CodeHost, DevEgressMode,
    GetToolRiskRequest, GetToolRisksRequest, GetToolRisksResponse, RefUpdate, ToolRiskInfo,
};
use policy_guard::api::{check_dev_egress, check_push, check_system_dev_egress, Guard};
use policy_guard::clients::{ClientError, ToolRisk};
use policy_guard::config::GateMode;
use policy_guard::store::Store;
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use sqlx::postgres::PgPoolOptions;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Endpoint, Server};
use tonic::{Code, Status};

const GIT_HOST: &str = "git.example.org";
const API_HOST: &str = "api.example.org";
/// A plan's host that no code host lists, and that plan's key.
const PLAN_HOST: &str = "code.example.net";
const PLAN_KEY: &str = "code.example.net/team/app";
const KEY: &str = "git.example.org/team/app";
const LIB_KEY: &str = "git.example.org/team/lib";
const PATH: &str = "/team/app.git/git-receive-pack";
const LIB_PATH: &str = "/team/lib.git/git-receive-pack";
const FEATURE: &str = "refs/heads/feature-x";
const UNAVAILABLE: (Code, &str) = (Code::Unavailable, "dev_gate_unavailable");
const NOWHERE: &str = "postgres://unused@127.0.0.1:1/none";

/// Registry fake listing one code host; `down` fails `ListCodeHosts`.
#[derive(Default)]
struct Registry {
    down: AtomicBool,
}

#[async_trait]
impl ToolRisk for Registry {
    async fn get_tool_risk(&self, _: GetToolRiskRequest) -> Result<ToolRiskInfo, ClientError> {
        Err(ClientError::NotFound)
    }

    async fn get_tool_risks(
        &self,
        _: GetToolRisksRequest,
    ) -> Result<GetToolRisksResponse, ClientError> {
        Err(ClientError::NotFound)
    }

    async fn list_code_hosts(&self) -> Result<Vec<CodeHost>, ClientError> {
        if self.down.load(Ordering::SeqCst) {
            return Err(ClientError::Unavailable("registry down".into()));
        }
        Ok(vec![CodeHost {
            web_host: "example.org".into(),
            git_hosts: vec![GIT_HOST.into()],
            api_hosts: vec![API_HOST.into()],
            fold_case: true,
        }])
    }
}

/// A gate fixture whose registry is a fresh `Registry`.
async fn fx() -> Option<(Fixture, Arc<Registry>)> {
    let mut f = Fixture::new(GateMode::Enforce).await?;
    let registry = Arc::new(Registry::default());
    f.h.deps.tool_risk = registry.clone();
    Some((f, registry))
}

fn code(e: &Status) -> (Code, &str) {
    (e.code(), e.message())
}

fn egress(user: &str, agent: &str, host: &str) -> CheckDevEgressRequest {
    let (user_id, agent_id, host) = (user.into(), agent.into(), host.into());
    CheckDevEgressRequest {
        user_id,
        agent_id,
        host,
    }
}

/// The mode of a connection of the fixture's agent to `host`.
async fn mode(f: &Fixture, host: &str) -> Result<DevEgressMode, Status> {
    let req = egress(&f.seed.user, &f.seed.agent, host);
    check_dev_egress(&f.h.deps, req).await.map(|r| r.mode())
}

/// Asserts the mode of a connection of the fixture's agent to `host`.
async fn assert_mode(f: &Fixture, host: &str, want: DevEgressMode) {
    assert_eq!(mode(f, host).await.unwrap(), want, "{host}");
}

fn system(user: &str, host: &str) -> CheckSystemDevEgressRequest {
    let (user_id, host) = (user.into(), host.into());
    CheckSystemDevEgressRequest { user_id, host }
}

/// The mode of a system caller of the fixture's user connecting to `host`.
async fn system_mode(f: &Fixture, host: &str) -> DevEgressMode {
    let out = check_system_dev_egress(&f.h.deps, system(&f.seed.user, host)).await;
    out.unwrap().mode()
}

fn update(name: &str, new_sha: &str) -> RefUpdate {
    RefUpdate {
        r#ref: name.into(),
        old_sha: "1".repeat(40),
        new_sha: new_sha.into(),
    }
}

fn push_request(user: &str, agent: &str, path: &str, updates: Vec<RefUpdate>) -> CheckPushRequest {
    CheckPushRequest {
        user_id: user.into(),
        agent_id: agent.into(),
        host: format!("{GIT_HOST}:443"),
        path: path.into(),
        updates,
    }
}

/// The refusal reason of `agent`'s push of `updates` to `path`; empty when allowed.
async fn push_at(f: &Fixture, agent: &str, path: &str, updates: Vec<RefUpdate>) -> String {
    let req = push_request(&f.seed.user, agent, path, updates);
    let out = check_push(&f.h.deps, req).await.unwrap();
    assert_eq!(out.allowed, out.reason.is_empty(), "{out:?}");
    out.reason
}

/// The refusal reason of `agent`'s push of `name` to `new_sha` on `KEY`; empty when allowed.
async fn push(f: &Fixture, agent: &str, name: &str, new_sha: &str) -> String {
    push_at(f, agent, PATH, vec![update(name, new_sha)]).await
}

/// `(agent_id, repo_key, ref, new_sha)` of the user's observed pushes, which are then removed.
async fn observed(f: &Fixture) -> Vec<(String, String, String, String)> {
    let mut tx = f.seed.pool.begin().await.unwrap();
    let set = sqlx::query("SELECT set_config('app.user_id', $1, true)").bind(&f.seed.user);
    set.execute(&mut *tx).await.unwrap();
    let rows = sqlx::query_as(
        "SELECT agent_id::text, repo_key, ref, new_sha FROM policy.observed_push ORDER BY 1, 3, 4",
    );
    let rows = rows.fetch_all(&mut *tx).await.unwrap();
    let delete = sqlx::query("DELETE FROM policy.observed_push");
    delete.execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    rows
}

/// A plan of `seed`'s agent in `status` on `key` with `(branch, base)`; returns its id.
async fn plan(seed: &Seed, status: &str, key: &str, (branch, base): (&str, &str)) -> String {
    let id = new_id();
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, status, request, \
         goal, branch, base_ref) VALUES ($1::text, $2::text, $3::text, $4, 'team/app', $5, 'r', \
         'g', $6, $7)",
    )
    .bind(&id)
    .bind(&seed.user)
    .bind(&seed.agent)
    .bind(key)
    .bind(status)
    .bind(branch)
    .bind(base)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

#[tokio::test]
async fn a_gated_agent_gets_the_mode_of_its_host_whatever_lifts_the_gate_and_others_none() {
    let Some((f, _)) = fx().await else { return };
    for host in [API_HOST, GIT_HOST, "127.0.0.1", "[::1]:22"] {
        assert_mode(&f, host, DevEgressMode::None).await;
    }
    f.seed.require_gate(true).await;
    plan(&f.seed, "open", PLAN_KEY, ("feature-x", "main")).await;
    let cases = [
        ("API.example.org.", DevEgressMode::ApiReadOnly),
        ("git.example.org:443", DevEgressMode::GitPushRule),
        (PLAN_HOST, DevEgressMode::GitPushRule),
        ("unrelated.example.com", DevEgressMode::None),
        ("127.0.0.1", DevEgressMode::Refuse),
        ("[::1]:22", DevEgressMode::Refuse),
        ("::1", DevEgressMode::Refuse),
    ];
    for (host, want) in cases {
        assert_mode(&f, host, want).await;
    }
    // No allowlist row, switch or held input lock lifts a dev mode.
    f.allowlist(API_HOST).await;
    f.skip_all_on().await;
    f.agent_skip_all_on().await;
    f.override_on().await;
    set_control_lock(&f.seed, "user").await;
    assert_mode(&f, API_HOST, DevEgressMode::ApiReadOnly).await;
    assert_mode(&f, "10.0.0.1", DevEgressMode::Refuse).await;
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_system_caller_gets_the_code_and_plan_host_modes_once_any_agent_of_the_user_is_gated() {
    let Some((f, _)) = fx().await else { return };
    let other = f.seed.sibling().await;
    plan(&other, "open", PLAN_KEY, ("feature-x", "main")).await;
    for host in [API_HOST, GIT_HOST, PLAN_HOST, "127.0.0.1"] {
        assert_eq!(system_mode(&f, host).await, DevEgressMode::None, "{host}");
    }
    other.require_gate(true).await;
    let cases = [
        ("API.example.org.", DevEgressMode::ApiReadOnly),
        ("git.example.org:443", DevEgressMode::GitPushRule),
        (PLAN_HOST, DevEgressMode::GitPushRule),
        ("unrelated.example.com", DevEgressMode::None),
        ("127.0.0.1", DevEgressMode::Refuse),
        ("[::1]:22", DevEgressMode::Refuse),
    ];
    for (host, want) in cases {
        assert_eq!(system_mode(&f, host).await, want, "{host}");
    }
    // No allowlist row or switch lifts a dev mode.
    f.allowlist(GIT_HOST).await;
    f.allowlist("93.184.216.34").await;
    f.skip_all_on().await;
    assert_eq!(system_mode(&f, GIT_HOST).await, DevEgressMode::GitPushRule);
    assert_eq!(
        system_mode(&f, "93.184.216.34").await,
        DevEgressMode::Refuse
    );
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn the_users_own_require_gate_setting_alone_refuses_a_system_caller_an_ip_literal() {
    let Some((f, _)) = fx().await else { return };
    let other = f.seed.sibling().await;
    plan(&other, "open", PLAN_KEY, ("feature-x", "main")).await;
    for host in ["93.184.216.34:443", "[2606:2800:220:1::]:443", "1.2.3.4.5"] {
        assert_eq!(system_mode(&f, host).await, DevEgressMode::None, "{host}");
    }
    f.seed.user_require_gate(true).await;
    let cases = [
        (API_HOST, DevEgressMode::ApiReadOnly),
        (GIT_HOST, DevEgressMode::GitPushRule),
        (PLAN_HOST, DevEgressMode::GitPushRule),
        ("unrelated.example.com", DevEgressMode::None),
        ("93.184.216.34:443", DevEgressMode::Refuse),
        ("[2606:2800:220:1::]:443", DevEgressMode::Refuse),
        ("1.2.3.4.5", DevEgressMode::Refuse),
    ];
    for (host, want) in cases {
        assert_eq!(system_mode(&f, host).await, want, "{host}");
    }
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn a_system_caller_of_an_unknown_user_gets_the_code_host_modes_alone_and_no_ip_literal() {
    // A closed pool refuses every read: the answers below read no store.
    let pool = PgPoolOptions::new().connect_lazy(NOWHERE).unwrap();
    pool.close().await;
    let mut h = Harness::new(Store::from_pool(pool));
    h.deps.tool_risk = Arc::new(Registry::default());
    let cases = [
        ("API.example.org.", DevEgressMode::ApiReadOnly),
        ("git.example.org:443", DevEgressMode::GitPushRule),
        (PLAN_HOST, DevEgressMode::None),
        ("unrelated.example.com", DevEgressMode::None),
        ("93.184.216.34", DevEgressMode::Refuse),
        ("[::1]:443", DevEgressMode::Refuse),
    ];
    for (host, want) in cases {
        let out = check_system_dev_egress(&h.deps, system("", host)).await;
        assert_eq!(out.unwrap().mode(), want, "{host}");
    }
}

#[tokio::test]
async fn a_registry_outage_answers_the_cached_hosts_and_without_them_fails_closed() {
    let Some((f, reg)) = fx().await else { return };
    f.seed.require_gate(true).await;
    assert_mode(&f, API_HOST, DevEgressMode::ApiReadOnly).await;
    reg.down.store(true, Ordering::SeqCst);
    assert_mode(&f, API_HOST, DevEgressMode::ApiReadOnly).await;
    let Some((g, cold)) = fx().await else { return };
    cold.down.store(true, Ordering::SeqCst);
    assert_mode(&g, API_HOST, DevEgressMode::None).await;
    g.seed.require_gate(true).await;
    assert_eq!(code(&mode(&g, API_HOST).await.unwrap_err()), UNAVAILABLE);
    let refs = vec![update(FEATURE, COMMIT_A)];
    let req = push_request(&g.seed.user, &g.seed.agent, PATH, refs);
    let err = check_push(&g.h.deps, req).await.unwrap_err();
    assert_eq!(code(&err), UNAVAILABLE);
    // A facts read with no answer is an error, never "not gated".
    let empty = f.h.deps.store.dev_agent_gate("", &f.seed.agent).await;
    assert!(empty.is_err());
    f.seed.cleanup_dev().await;
    g.seed.cleanup_dev().await;
}

#[tokio::test]
async fn each_allowed_update_is_recorded_a_refusal_records_none_and_ready_takes_only_the_gate() {
    let Some((f, _)) = fx().await else { return };
    let agent = f.seed.agent.clone();
    let zeros = "0".repeat(40);
    assert_eq!(push(&f, &agent, "refs/heads/main", &zeros).await, "");
    assert_eq!(observed(&f).await.len(), 0);
    f.seed.require_gate(true).await;
    plan(&f.seed, "open", KEY, ("feature-x", "main")).await;
    let two = vec![update(FEATURE, COMMIT_A), update(FEATURE, COMMIT_B)];
    assert_eq!(push_at(&f, &agent, PATH, two).await, "");
    let row = |sha: &str| (agent.clone(), KEY.into(), FEATURE.into(), sha.to_string());
    assert_eq!(observed(&f).await, [row(COMMIT_A), row(COMMIT_B)]);
    let folded = "/Team/App.git/git-receive-pack";
    let one = vec![update(FEATURE, COMMIT_A)];
    assert_eq!(push_at(&f, &agent, folded, one).await, "");
    assert_eq!(observed(&f).await, [row(COMMIT_A)]);
    let other_ref = update("refs/heads/other", COMMIT_A);
    let second = vec![update(FEATURE, COMMIT_A), other_ref];
    let refused = push_at(&f, &agent, PATH, second).await;
    assert_eq!(refused, "push_ref_not_allowed");
    assert_eq!(observed(&f).await.len(), 0);
    // A ready_to_ship plan's branch takes only its gate's commit.
    let id = plan(&f.seed, "ready_to_ship", LIB_KEY, ("feature-x", "main")).await;
    f.seed.set_gate(&id, "passed", COMMIT_A, false).await;
    let off = vec![update(FEATURE, COMMIT_B)];
    assert_eq!(
        push_at(&f, &agent, LIB_PATH, off).await,
        "push_not_gate_commit"
    );
    let gate = vec![update(FEATURE, COMMIT_A)];
    assert_eq!(push_at(&f, &agent, LIB_PATH, gate).await, "");
    assert_eq!(observed(&f).await.len(), 1);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn deletes_tags_and_base_branches_of_any_plan_are_refused() {
    let Some((f, _)) = fx().await else { return };
    let other = f.seed.sibling().await;
    f.seed.require_gate(true).await;
    let agent = f.seed.agent.clone();
    plan(&f.seed, "open", KEY, ("feature-x", "develop")).await;
    plan(&other, "open", KEY, ("feature-b", "origin/main")).await;
    plan(&other, "shipped", KEY, ("old", "release")).await;
    plan(&other, "abandoned", KEY, ("gone", "trunk")).await;
    let stable = ("feature-c", "refs/heads/origin/stable");
    plan(&other, "paused", LIB_KEY, stable).await;
    let zeros = "0".repeat(40);
    let cases = [
        (FEATURE, zeros.as_str(), "push_ref_delete"),
        ("refs/tags/v1", COMMIT_A, "push_ref_not_allowed"),
        ("refs/heads/develop", COMMIT_A, "push_base_branch"),
        ("refs/heads/main", COMMIT_A, "push_base_branch"),
        ("refs/heads/release", COMMIT_A, "push_base_branch"),
        ("refs/heads/trunk", COMMIT_A, "push_ref_not_allowed"),
    ];
    for (name, sha, want) in cases {
        assert_eq!(push(&f, &agent, name, sha).await, want, "{name}");
    }
    let stable = vec![update("refs/heads/stable", COMMIT_A)];
    let refused = push_at(&f, &agent, LIB_PATH, stable).await;
    assert_eq!(refused, "push_base_branch");
    assert_eq!(observed(&f).await.len(), 0);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn without_a_live_plan_of_the_agent_on_the_repository_the_push_has_no_plan() {
    let Some((f, _)) = fx().await else { return };
    f.seed.require_gate(true).await;
    let agent = f.seed.agent.clone();
    let stranger = Seed::new(f.seed.pool.clone()).await;
    plan(&stranger, "open", KEY, ("feature-x", "main")).await;
    assert_eq!(push(&f, &agent, FEATURE, COMMIT_A).await, "push_no_plan");
    plan(&f.seed, "shipped", KEY, ("feature-x", "main")).await;
    assert_eq!(push(&f, &agent, FEATURE, COMMIT_A).await, "push_no_plan");
    plan(&f.seed, "open", LIB_KEY, ("feature-x", "main")).await;
    assert_eq!(push(&f, &agent, FEATURE, COMMIT_A).await, "push_no_plan");
    let base = push(&f, &agent, "refs/heads/main", COMMIT_A).await;
    assert_eq!(base, "push_base_branch");
    assert_eq!(observed(&f).await.len(), 0);
    stranger.cleanup_dev().await;
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn two_agents_on_one_repository_each_push_only_their_own_branch() {
    let Some((f, _)) = fx().await else { return };
    let other = f.seed.sibling().await;
    f.seed.require_gate(true).await;
    other.require_gate(true).await;
    plan(&f.seed, "open", KEY, ("feature-x", "main")).await;
    plan(&other, "needs_user", KEY, ("feature-b", "main")).await;
    let (a, b, theirs) = (&f.seed.agent, &other.agent, "refs/heads/feature-b");
    assert_eq!(push(&f, a, FEATURE, COMMIT_A).await, "");
    assert_eq!(push(&f, b, theirs, COMMIT_A).await, "");
    assert_eq!(push(&f, a, theirs, COMMIT_A).await, "push_ref_not_allowed");
    assert_eq!(push(&f, b, FEATURE, COMMIT_A).await, "push_ref_not_allowed");
    assert_eq!(observed(&f).await.len(), 2);
    f.seed.cleanup_dev().await;
}

#[tokio::test]
async fn an_unreadable_store_fails_both_questions_closed_and_bad_input_is_refused() {
    // A closed pool refuses every read at once.
    let pool = PgPoolOptions::new().connect_lazy(NOWHERE).unwrap();
    pool.close().await;
    let h = Harness::new(Store::from_pool(pool));
    let (user, agent) = (new_id(), new_id());
    let err = check_dev_egress(&h.deps, egress(&user, &agent, API_HOST)).await;
    let err = err.unwrap_err();
    assert_eq!(code(&err), UNAVAILABLE);
    let req = push_request(&user, &agent, PATH, vec![update(FEATURE, COMMIT_A)]);
    let err = check_push(&h.deps, req).await.unwrap_err();
    assert_eq!(code(&err), UNAVAILABLE);
    let err = check_system_dev_egress(&h.deps, system(&user, API_HOST)).await;
    assert_eq!(code(&err.unwrap_err()), UNAVAILABLE);
    for bad_user in ["u1", "00000000000000000000000000", " "] {
        let err = check_system_dev_egress(&h.deps, system(bad_user, API_HOST)).await;
        let err = err.unwrap_err();
        assert_eq!(code(&err), (Code::InvalidArgument, "user_id_must_be_ulid"));
    }
    let bad = [update("heads/x", COMMIT_A), update(FEATURE, "ABC")];
    for u in bad.into_iter().map(|u| vec![u]).chain([vec![]]) {
        let req = push_request(&user, &agent, PATH, u);
        let err = check_push(&h.deps, req).await.unwrap_err();
        assert_eq!(err.code(), Code::InvalidArgument);
    }
}

fn mtls(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

/// Both questions asked by the workload `uri`, with their status codes.
async fn asked_by(ca: &TestCa, port: u16, uri: &str, agent: &str) -> [(Code, String); 2] {
    let endpoint = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(mtls(ca, uri).client_tls(TEST_DNS_NAME))
        .unwrap();
    let mut client = PolicyGuardClient::new(endpoint.connect().await.unwrap());
    let user = new_id();
    let asked = client
        .check_dev_egress(egress(&user, agent, API_HOST))
        .await;
    let push = push_request(&user, agent, PATH, vec![update(FEATURE, COMMIT_A)]);
    let pushed = client.check_push(push).await.unwrap_err();
    [asked.unwrap_err(), pushed].map(|e| (e.code(), e.message().to_string()))
}

#[tokio::test]
async fn only_the_egress_proxy_may_ask() {
    let ca = TestCa::new();
    let h = Harness::new(lazy_store());
    let foreign = new_id();
    let not_owned = &h.principals.not_owned;
    not_owned.lock().unwrap().insert(foreign.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(mtls(&ca, "spiffe://magnet.local/policy-guard").server_tls())
        .unwrap()
        .add_service(Guard::new(Arc::new(h.deps)).into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    let proxy = asked_by(&ca, port, "spiffe://magnet.local/egress-proxy", &foreign).await;
    let not_found = (Code::NotFound, "agent_not_found".to_string());
    assert_eq!(proxy, [not_found.clone(), not_found]);
    let agent_svid = format!("spiffe://magnet.local/agent/{foreign}");
    let denied = (Code::PermissionDenied, "caller_not_allowed".to_string());
    for uri in [agent_svid.as_str(), "spiffe://magnet.local/platform-api"] {
        let asked = asked_by(&ca, port, uri, &foreign).await;
        assert_eq!(asked, [denied.clone(), denied.clone()], "{uri}");
    }
}

#[tokio::test]
async fn only_the_egress_proxy_may_ask_for_a_system_caller() {
    let ca = TestCa::new();
    let h = Harness::new(lazy_store());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(mtls(&ca, "spiffe://magnet.local/policy-guard").server_tls())
        .unwrap()
        .add_service(Guard::new(Arc::new(h.deps)).into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    let agent_svid = format!("spiffe://magnet.local/agent/{}", new_id());
    let cases = [
        ("spiffe://magnet.local/egress-proxy", Code::InvalidArgument),
        (agent_svid.as_str(), Code::PermissionDenied),
        ("spiffe://magnet.local/platform-api", Code::PermissionDenied),
    ];
    for (uri, want) in cases {
        let endpoint = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
            .unwrap()
            .tls_config(mtls(&ca, uri).client_tls(TEST_DNS_NAME))
            .unwrap();
        let mut client = PolicyGuardClient::new(endpoint.connect().await.unwrap());
        let asked = client.check_system_dev_egress(system("u1", API_HOST)).await;
        assert_eq!(asked.unwrap_err().code(), want, "{uri}");
    }
}

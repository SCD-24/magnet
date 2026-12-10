//! `CheckEgress`: egress proxy only, ownership from the Agent Registry, `allow` from a user-wide
//! or agent allowlist row, a live run grant, or (enforce mode) the user holding the agent's
//! computer lock with reason `user_control`, and `approval_required` for everything else.
#![allow(clippy::result_large_err)]
mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{connect, new_id, set_control_lock, Harness, Seed};
use guard_proto::guard::v1::policy_guard_client::PolicyGuardClient;
use guard_proto::guard::v1::{
    CheckEgressRequest, CheckEgressResponse, EgressAllowReason, EgressDecision,
};
use policy_guard::api::{check_egress, Guard};
use policy_guard::config::GateMode;
use policy_guard::store::{NewRunGrant, Store};
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::{Code, Status};

const HOST: &str = "api.example.com";
const TTL_SECS: i64 = 3600;
const EXPIRED_TTL_SECS: i64 = -1;

fn request(user: &str, agent: &str, host: &str) -> CheckEgressRequest {
    CheckEgressRequest {
        user_id: user.into(),
        agent_id: agent.into(),
        host: host.into(),
        port: 0,
    }
}

/// A harness on the real database with a user and an agent of theirs.
struct Fixture {
    h: Harness,
    seed: Seed,
    pool: PgPool,
}

impl Fixture {
    async fn new() -> Option<Self> {
        let pool = connect().await?;
        let h = Harness::new(Store::from_pool(pool.clone()));
        let seed = Seed::new(pool.clone()).await;
        Some(Self { h, seed, pool })
    }

    async fn answer(&self, agent: &str, host: &str) -> Result<CheckEgressResponse, Status> {
        check_egress(&self.h.deps, request(&self.seed.user, agent, host)).await
    }

    async fn check(&self, host: &str) -> Result<EgressDecision, Status> {
        let out = self.answer(&self.seed.agent, host).await?;
        Ok(EgressDecision::try_from(out.decision).unwrap())
    }

    async fn allow_row(&self, user: &str, agent: Option<&str>, host: &str) {
        let mut tx = self.pool.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(user)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO policy.destination_allow (user_id, agent_id, host, source) \
             VALUES ($1::text, $2::text, $3, 'user')",
        )
        .bind(user)
        .bind(agent)
        .bind(host)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    async fn bundle_row(&self, user: &str, name: &str, host: &str) {
        let mut tx = self.pool.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(user)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO policy.destination_bundle (user_id, name, hosts) \
             VALUES ($1::text, $2, ARRAY[$3]::text[])",
        )
        .bind(user)
        .bind(name)
        .bind(host)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    /// A task of this agent in `run` with `status`.
    async fn task_in_run(&self, run: &str, status: Option<&str>) {
        let mut tx = self.seed.tx().await;
        sqlx::query(
            "INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, \
             status, run_id) VALUES ($1::text, $2::text, $3::text, 'normal', 0, $4, $5::text)",
        )
        .bind(new_id())
        .bind(&self.seed.agent)
        .bind(&self.seed.user)
        .bind(status)
        .bind(run)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    async fn grant(&self, agent: &str, run: &str, host: &str, ttl_secs: i64) {
        let grant = NewRunGrant {
            user_id: self.seed.user.clone(),
            agent_id: agent.into(),
            run_id: run.into(),
            host: Some(host.into()),
            tool_class: None,
            ttl_secs,
        };
        self.h.deps.store.insert_run_grant(&grant).await.unwrap();
    }
}

fn assert_status(err: &Status, code: Code, message: &str) {
    assert_eq!((err.code(), err.message()), (code, message));
}

#[tokio::test]
async fn a_user_wide_or_own_agent_row_allows_on_the_exact_host_only() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    assert_eq!(
        f.check(HOST).await.unwrap(),
        EgressDecision::ApprovalRequired
    );
    let (user, agent) = (f.seed.user.clone(), f.seed.agent.clone());
    f.allow_row(&user, None, HOST).await;
    f.allow_row(&user, Some(&agent), "own.example.com").await;
    assert_eq!(f.check(HOST).await.unwrap(), EgressDecision::Allow);
    assert_eq!(
        f.check("API.Example.com.").await.unwrap(),
        EgressDecision::Allow
    );
    assert_eq!(
        f.check("own.example.com").await.unwrap(),
        EgressDecision::Allow
    );
    let sub = f.check("sub.api.example.com").await.unwrap();
    assert_eq!(sub, EgressDecision::ApprovalRequired);
}

#[tokio::test]
async fn rows_of_a_sibling_agent_or_another_user_do_not_allow() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    f.allow_row(&f.seed.user, Some(&new_id()), HOST).await;
    f.allow_row(&new_id(), None, HOST).await;
    assert_eq!(
        f.check(HOST).await.unwrap(),
        EgressDecision::ApprovalRequired
    );
}

#[tokio::test]
async fn bundles_grant_nothing_by_themselves() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    f.bundle_row(&f.seed.user, "listed", HOST).await;
    assert_eq!(
        f.check(HOST).await.unwrap(),
        EgressDecision::ApprovalRequired
    );
}

#[tokio::test]
async fn a_live_grant_allows_until_its_run_finishes() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let (run, agent) = (new_id(), f.seed.agent.clone());
    f.task_in_run(&run, Some("running")).await;
    f.task_in_run(&run, Some("done")).await;
    f.grant(&agent, &run, HOST, TTL_SECS).await;
    assert_eq!(f.check(HOST).await.unwrap(), EgressDecision::Allow);
    let mut tx = f.seed.tx().await;
    sqlx::query("UPDATE runtime.task SET status = 'done' WHERE run_id = $1::text")
        .bind(&run)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(
        f.check(HOST).await.unwrap(),
        EgressDecision::ApprovalRequired
    );
}

#[tokio::test]
async fn every_terminal_status_and_an_unknown_run_are_not_live() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let agent = f.seed.agent.clone();
    for status in ["done", "failed", "cancelled"] {
        let (run, host) = (new_id(), format!("{status}.example.com"));
        f.task_in_run(&run, Some(status)).await;
        f.grant(&agent, &run, &host, TTL_SECS).await;
        let got = f.check(&host).await.unwrap();
        assert_eq!(got, EgressDecision::ApprovalRequired, "{status}");
    }
    let null_status_run = new_id();
    f.task_in_run(&null_status_run, None).await;
    f.grant(&agent, &null_status_run, "null.example.com", TTL_SECS)
        .await;
    let null_status = f.check("null.example.com").await.unwrap();
    assert_eq!(null_status, EgressDecision::ApprovalRequired);
    f.grant(&agent, &new_id(), HOST, TTL_SECS).await;
    assert_eq!(
        f.check(HOST).await.unwrap(),
        EgressDecision::ApprovalRequired
    );
}

#[tokio::test]
async fn every_unfinished_status_is_live() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let agent = f.seed.agent.clone();
    for status in ["queued", "running", "awaiting_approval", "awaiting_control"] {
        let (run, host) = (new_id(), format!("{status}.example.com").replace('_', "-"));
        f.task_in_run(&run, Some(status)).await;
        f.grant(&agent, &run, &host, TTL_SECS).await;
        assert_eq!(
            f.check(&host).await.unwrap(),
            EgressDecision::Allow,
            "{status}"
        );
    }
}

#[tokio::test]
async fn an_expired_grant_or_a_grant_of_another_agent_does_not_allow() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let (run, agent) = (new_id(), f.seed.agent.clone());
    f.task_in_run(&run, Some("running")).await;
    f.grant(&agent, &run, HOST, EXPIRED_TTL_SECS).await;
    assert_eq!(
        f.check(HOST).await.unwrap(),
        EgressDecision::ApprovalRequired
    );
    f.grant(&new_id(), &run, "sibling.example.com", TTL_SECS)
        .await;
    let sibling = f.check("sibling.example.com").await.unwrap();
    assert_eq!(sibling, EgressDecision::ApprovalRequired);
}

#[tokio::test]
async fn run_liveness_is_scoped_to_the_user_and_a_null_run_is_never_live() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let run = new_id();
    f.task_in_run(&run, Some("running")).await;
    let mut tx = f.seed.tx().await;
    let live = |run: Option<String>| {
        sqlx::query_as::<_, (bool,)>("SELECT policy.run_is_live($1)").bind(run)
    };
    assert!(live(Some(run.clone())).fetch_one(&mut *tx).await.unwrap().0);
    assert!(!live(None).fetch_one(&mut *tx).await.unwrap().0);
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(new_id())
        .execute(&mut *tx)
        .await
        .unwrap();
    assert!(!live(Some(run)).fetch_one(&mut *tx).await.unwrap().0);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn insert_run_grant_stores_the_normalized_host() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let (run, agent) = (new_id(), f.seed.agent.clone());
    f.task_in_run(&run, Some("running")).await;
    f.grant(&agent, &run, "API.Example.com.", TTL_SECS).await;
    let rows =
        f.h.deps
            .store
            .run_grants(&f.seed.user, &agent, &run)
            .await
            .unwrap();
    assert_eq!(rows[0].host.as_deref(), Some(HOST));
    assert_eq!(f.check(HOST).await.unwrap(), EgressDecision::Allow);
}

#[tokio::test]
async fn a_host_that_is_not_exact_after_normalizing_is_invalid() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    for host in [
        "",
        ".",
        "*.amazonaws.com",
        "a..b",
        "a.b..",
        "host:443",
        "a b.com",
        "a.com\n",
        "a\0.com",
    ] {
        let err = f.check(host).await.unwrap_err();
        assert_status(&err, Code::InvalidArgument, "host_not_exact");
    }
}

#[tokio::test]
async fn a_foreign_agent_is_refused_rather_than_answered() {
    let h = Harness::new(fast_failing_store());
    let agent = new_id();
    h.principals.not_owned.lock().unwrap().insert(agent.clone());
    let err = check_egress(&h.deps, request(&new_id(), &agent, HOST))
        .await
        .unwrap_err();
    assert_status(&err, Code::NotFound, "agent_not_found");
}

#[tokio::test]
async fn bad_ids_and_a_registry_outage_are_refused() {
    let h = Harness::new(fast_failing_store());
    let (user, agent) = (new_id(), new_id());
    let err = check_egress(&h.deps, request("not-a-ulid", &agent, HOST))
        .await
        .unwrap_err();
    assert_status(&err, Code::InvalidArgument, "user_id_must_be_ulid");
    let err = check_egress(&h.deps, request(&user, "not-a-ulid", HOST))
        .await
        .unwrap_err();
    assert_status(&err, Code::InvalidArgument, "agent_id_must_be_ulid");
    let far = CheckEgressRequest {
        port: 65_536,
        ..request(&user, &agent, HOST)
    };
    let err = check_egress(&h.deps, far).await.unwrap_err();
    assert_status(&err, Code::InvalidArgument, "port_out_of_range");
    *h.principals.outage.lock().unwrap() = true;
    let err = check_egress(&h.deps, request(&user, &agent, HOST))
        .await
        .unwrap_err();
    assert_status(&err, Code::Unavailable, "dependency_unavailable");
}

#[tokio::test]
async fn the_principal_error_wins_over_host_not_exact_when_both_fail() {
    let h = Harness::new(fast_failing_store());
    let (user, agent) = (new_id(), new_id());
    h.principals.not_owned.lock().unwrap().insert(agent.clone());
    for host in ["a\0.com", HOST] {
        let err = check_egress(&h.deps, request(&user, &agent, host))
            .await
            .unwrap_err();
        assert_status(&err, Code::NotFound, "agent_not_found");
    }
    *h.principals.outage.lock().unwrap() = true;
    let err = check_egress(&h.deps, request(&user, &agent, "a\0.com"))
        .await
        .unwrap_err();
    assert_status(&err, Code::Unavailable, "dependency_unavailable");
    let healthy = new_id();
    *h.principals.outage.lock().unwrap() = false;
    let err = check_egress(&h.deps, request(&user, &healthy, "a\0.com"))
        .await
        .unwrap_err();
    assert_status(&err, Code::InvalidArgument, "host_not_exact");
}

#[tokio::test]
async fn a_foreign_agent_is_refused_even_for_a_host_that_is_not_exact() {
    let Some(f) = Fixture::new().await else {
        return;
    };
    let foreign = new_id();
    f.h.principals
        .not_owned
        .lock()
        .unwrap()
        .insert(foreign.clone());
    let err = f.answer(&foreign, "a b.com").await.unwrap_err();
    assert_status(&err, Code::NotFound, "agent_not_found");
}

fn reason(raw: i32) -> EgressAllowReason {
    EgressAllowReason::try_from(raw).unwrap()
}

#[tokio::test]
async fn a_user_held_lock_allows_as_user_control_in_enforce_mode() {
    let Some(mut f) = Fixture::new().await else {
        return;
    };
    f.h.deps.gate_mode = GateMode::Enforce;
    for state in ["user", "handoff_pending"] {
        set_control_lock(&f.seed, state).await;
        let out = f.answer(&f.seed.agent, HOST).await.unwrap();
        assert_eq!(out.decision, EgressDecision::Allow as i32, "{state}");
        assert_eq!(
            reason(out.reason),
            EgressAllowReason::UserControl,
            "{state}"
        );
    }
}

#[tokio::test]
async fn the_user_control_allow_ends_when_the_lock_is_released() {
    let Some(mut f) = Fixture::new().await else {
        return;
    };
    f.h.deps.gate_mode = GateMode::Enforce;
    set_control_lock(&f.seed, "user").await;
    assert_eq!(f.check(HOST).await.unwrap(), EgressDecision::Allow);
    set_control_lock(&f.seed, "agent").await;
    let out = f.answer(&f.seed.agent, HOST).await.unwrap();
    assert_eq!(out.decision, EgressDecision::ApprovalRequired as i32);
    assert_eq!(reason(out.reason), EgressAllowReason::Unspecified);
}

#[tokio::test]
async fn an_agent_held_or_missing_lock_still_needs_approval() {
    let Some(mut f) = Fixture::new().await else {
        return;
    };
    f.h.deps.gate_mode = GateMode::Enforce;
    assert_eq!(
        f.check(HOST).await.unwrap(),
        EgressDecision::ApprovalRequired,
        "no lock row"
    );
    set_control_lock(&f.seed, "agent").await;
    assert_eq!(
        f.check(HOST).await.unwrap(),
        EgressDecision::ApprovalRequired,
        "agent holds"
    );
}

#[tokio::test]
async fn off_and_shadow_do_not_let_a_user_held_lock_allow() {
    let Some(mut f) = Fixture::new().await else {
        return;
    };
    set_control_lock(&f.seed, "user").await;
    for mode in [GateMode::Off, GateMode::Shadow] {
        f.h.deps.gate_mode = mode;
        let out = f.answer(&f.seed.agent, HOST).await.unwrap();
        assert_eq!(out.decision, EgressDecision::ApprovalRequired as i32);
        assert_eq!(reason(out.reason), EgressAllowReason::Unspecified);
    }
}

#[tokio::test]
async fn another_agent_of_the_user_is_not_let_through_by_this_lock() {
    let Some(mut f) = Fixture::new().await else {
        return;
    };
    f.h.deps.gate_mode = GateMode::Enforce;
    set_control_lock(&f.seed, "user").await;
    let sibling = f.seed.sibling().await;
    let out = f.answer(&sibling.agent, HOST).await.unwrap();
    assert_eq!(out.decision, EgressDecision::ApprovalRequired as i32);
    assert_eq!(reason(out.reason), EgressAllowReason::Unspecified);
}

#[tokio::test]
async fn an_allowlisted_host_allows_with_no_reason_while_the_user_holds_the_lock() {
    let Some(mut f) = Fixture::new().await else {
        return;
    };
    f.h.deps.gate_mode = GateMode::Enforce;
    set_control_lock(&f.seed, "user").await;
    let (user, agent) = (f.seed.user.clone(), f.seed.agent.clone());
    f.allow_row(&user, Some(&agent), HOST).await;
    let out = f.answer(&agent, HOST).await.unwrap();
    assert_eq!(out.decision, EgressDecision::Allow as i32);
    assert_eq!(reason(out.reason), EgressAllowReason::Unspecified);
}

#[tokio::test]
async fn a_user_control_allow_writes_no_grant_or_allowlist_row() {
    let Some(mut f) = Fixture::new().await else {
        return;
    };
    f.h.deps.gate_mode = GateMode::Enforce;
    set_control_lock(&f.seed, "user").await;
    let before = grant_and_allow_rows(&f.seed).await;
    let out = f.answer(&f.seed.agent, HOST).await.unwrap();
    assert_eq!(reason(out.reason), EgressAllowReason::UserControl);
    assert_eq!(grant_and_allow_rows(&f.seed).await, before);
}

/// Row counts of the run grant and allowlist tables, as the user sees them.
async fn grant_and_allow_rows(seed: &Seed) -> (i64, i64) {
    (
        seed.count_rows("policy.run_grant").await,
        seed.count_rows("policy.destination_allow").await,
    )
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

async fn client_as(ca: &TestCa, port: u16, uri: &str) -> PolicyGuardClient<Channel> {
    let endpoint = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(mtls(ca, uri).client_tls(TEST_DNS_NAME))
        .unwrap();
    PolicyGuardClient::new(endpoint.connect().await.unwrap())
}

// Both proxy RPCs must answer the same refusal.
async fn call_as(
    ca: &TestCa,
    port: u16,
    uri: &str,
    agent: &str,
) -> Result<CheckEgressResponse, Status> {
    let mut client = client_as(ca, port, uri).await;
    let raise = guard_proto::guard::v1::RaiseEgressApprovalRequest {
        user_id: new_id(),
        agent_id: agent.into(),
        host: HOST.into(),
        port: 0,
    };
    let raised = client.raise_egress_approval(raise).await;
    let checked = client.check_egress(request(&new_id(), agent, HOST)).await;
    let (a, b) = (raised.as_ref().err(), checked.as_ref().err());
    assert_eq!(a.map(Status::message), b.map(Status::message));
    assert_eq!(a.map(Status::code), b.map(Status::code));
    checked.map(tonic::Response::into_inner)
}

/// A store whose database is unreachable, like `common::lazy_store`, but a read gives up at once
/// instead of after sqlx's 30 s acquire timeout. `checked_key` reads the store alongside the
/// principal lookup and answers the principal's refusal only once that read ends, so with
/// `lazy_store` each refused call took 30 s.
fn fast_failing_store() -> Store {
    let pool = PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(100))
        .connect_lazy("postgres://unused@127.0.0.1:1/none")
        .unwrap();
    Store::from_pool(pool)
}

/// A store whose pool needs the full `secs` to give up acquiring a connection, like production's
/// sqlx default of 30 s when the database is down or its pool is busy.
fn slow_failing_store(secs: u64) -> Store {
    let pool = PgPoolOptions::new()
        .acquire_timeout(Duration::from_secs(secs))
        .connect_lazy("postgres://unused@127.0.0.1:1/none")
        .unwrap();
    Store::from_pool(pool)
}

/// #42: a refusal the principal lookup already decides must not wait for the host's store read,
/// which needs a connection the pool cannot give. The store here waits 20 s to give up.
#[tokio::test]
async fn a_principal_refusal_does_not_wait_for_the_store() {
    let h = Harness::new(slow_failing_store(20));
    let (user, foreign, down) = (new_id(), new_id(), new_id());
    h.principals
        .not_owned
        .lock()
        .unwrap()
        .insert(foreign.clone());
    h.principals.outage_for.lock().unwrap().insert(down.clone());
    for (agent, code, message) in [
        (&foreign, Code::NotFound, "agent_not_found"),
        (&down, Code::Unavailable, "dependency_unavailable"),
    ] {
        let started = std::time::Instant::now();
        let err = check_egress(&h.deps, request(&user, agent, HOST))
            .await
            .unwrap_err();
        assert_status(&err, code, message);
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{message} took {:?}: the refusal waited for the store",
            started.elapsed()
        );
    }
}

#[tokio::test]
async fn only_the_egress_proxy_may_call() {
    let ca = TestCa::new();
    let h = Harness::new(fast_failing_store());
    let foreign = new_id();
    h.principals
        .not_owned
        .lock()
        .unwrap()
        .insert(foreign.clone());
    let port = serve(&ca, h).await;
    let proxy = call_as(&ca, port, "spiffe://magnet.local/egress-proxy", &foreign).await;
    assert_status(&proxy.unwrap_err(), Code::NotFound, "agent_not_found");
    let agent_svid = format!("spiffe://magnet.local/agent/{foreign}");
    for uri in [
        agent_svid.as_str(),
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/agent-runtime",
        "spiffe://magnet.local/channel-gateway",
    ] {
        let err = call_as(&ca, port, uri, &foreign).await.unwrap_err();
        assert_status(&err, Code::PermissionDenied, "caller_not_allowed");
    }
}

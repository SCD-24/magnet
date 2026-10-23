//! The real Policy Guard `ProposeAction` handler (store on Postgres) feeding the real Computer
//! Runtime `ExecuteComputerAction` handler (`computer_service`, fake VM and desktop drivers) over
//! mTLS gRPC: the decision rows the guard writes are the ones the runtime re-checks. DB-gated on
//! `DATABASE_URL`.
#[path = "../../policy-guard/tests/common/mod.rs"]
mod guard_common;

use std::sync::Arc;
use std::time::Duration;

use computer_runtime::api::ComputerService;
use computer_runtime::clock::SystemClock;
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::driver::FakeDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::pg::PgStore;
use guard_common::{Harness, Seed};
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::{ExecuteComputerActionRequest, ExecuteComputerActionResponse};
use guard_proto::guard::v1::{ActionOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::store::Store;
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};
use tonic::Code;

const CLICK: &[u8] = br#"{"button":"1"}"#;

fn cfg(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

struct Chain {
    seed: Seed,
    guard: Harness,
    desktops: Arc<FakeDesktopDriver>,
    ca: TestCa,
    port: u16,
}

impl Chain {
    /// The agent worker's client of the Computer Runtime.
    fn worker(&self) -> ComputerClient<Channel> {
        self.client("spiffe://magnet.local/agent-worker")
    }

    fn client(&self, uri: &str) -> ComputerClient<Channel> {
        let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{}", self.port))
            .unwrap()
            .tls_config(cfg(&self.ca, uri).client_tls(TEST_DNS_NAME))
            .unwrap()
            .connect_lazy();
        ComputerClient::new(channel)
    }

    /// A click proposal for the seeded task with a fresh request id.
    fn click(&self) -> ActionRequest {
        let mut req = self.seed.request();
        req.tool_ref = "computer@1:click".into();
        req.arguments = CLICK.to_vec();
        req
    }

    async fn propose(&self, req: &ActionRequest) -> ActionOutcome {
        propose_action(&self.guard.deps, &self.seed.agent, req.clone())
            .await
            .unwrap()
    }

    /// Proposes `req` and expects an ALLOW; returns its decision id.
    async fn allowed(&self, req: &ActionRequest) -> String {
        let out = self.propose(req).await;
        assert_eq!(out.outcome(), Outcome::Allow);
        assert_ne!(out.decision_id, "");
        out.decision_id
    }

    #[allow(clippy::result_large_err)]
    async fn execute(
        &self,
        decision_id: &str,
        req: &ActionRequest,
    ) -> Result<ExecuteComputerActionResponse, tonic::Status> {
        self.worker()
            .execute_computer_action(exec_request(&self.seed, decision_id, req))
            .await
            .map(tonic::Response::into_inner)
    }

    /// Moves every decision of the task `secs` into the past.
    async fn age_decisions(&self, secs: f64) {
        let mut tx = self.seed.tx().await;
        sqlx::query(
            "UPDATE policy.policy_decision SET decided_at = decided_at - make_interval(secs => $1) \
             WHERE task_id = $2::text",
        )
        .bind(secs)
        .bind(&self.seed.task)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    async fn cleanup(&self) {
        let mut tx = self.seed.tx().await;
        sqlx::query("DELETE FROM computer.action_execution")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        self.seed.cleanup().await;
    }

    /// The `computer.action_execution` rows of the user and the audit events of the agent, as
    /// text: none may carry the action's arguments.
    async fn assert_no_arguments_stored(&self) {
        let mut tx = scoped(&self.seed.pool, "computer_service", &self.seed.user).await;
        let rows: Vec<(String,)> =
            sqlx::query_as("SELECT row_to_json(e)::text FROM computer.action_execution e")
                .fetch_all(&mut *tx)
                .await
                .unwrap();
        tx.rollback().await.unwrap();
        assert_ne!(rows.len(), 0);
        let mut tx = scoped(&self.seed.pool, "platform_api_reader", &self.seed.user).await;
        let events: Vec<(String,)> = sqlx::query_as(
            "SELECT payload::text FROM event_log.event WHERE agent_id = $1::text \
             AND type LIKE 'computer.action_%' AND source = 'computer-runtime'",
        )
        .bind(&self.seed.agent)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        assert_ne!(events.len(), 0);
        for (text,) in rows.iter().chain(events.iter()) {
            assert!(!text.contains("button"), "arguments leaked: {text}");
            assert!(!text.contains("arguments"), "arguments leaked: {text}");
        }
    }
}

/// A transaction as `role` with `app.user_id` set to `user`, so grants and row-level security
/// apply as for the service that owns `role`.
async fn scoped(
    pool: &sqlx::PgPool,
    role: &str,
    user: &str,
) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(&format!("SET LOCAL ROLE {role}"))
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

fn exec_request(
    seed: &Seed,
    decision_id: &str,
    req: &ActionRequest,
) -> ExecuteComputerActionRequest {
    ExecuteComputerActionRequest {
        decision_id: decision_id.into(),
        request_id: req.request_id.clone(),
        task_id: seed.task.clone(),
        user_id: seed.user.clone(),
        agent_id: seed.agent.clone(),
        tool_ref: req.tool_ref.clone(),
        arguments: req.arguments.clone(),
        destination: req.destination.clone(),
        credential_handle: req.credential_handle.clone(),
    }
}

/// Registers the seeded user and agent in the registry, which the runtime resolves placement
/// and ownership from.
async fn register(seed: &Seed) {
    let mut tx = seed.tx().await;
    sqlx::query("INSERT INTO registry.\"user\" (id, username) VALUES ($1::text, $2)")
        .bind(&seed.user)
        .bind(format!("chain-{}", seed.user))
        .execute(&mut *tx)
        .await
        .unwrap();
    register_agent(&mut tx, seed).await;
    tx.commit().await.unwrap();
}

async fn register_agent(tx: &mut sqlx::Transaction<'static, sqlx::Postgres>, seed: &Seed) {
    sqlx::query(
        "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1::text, $2::text, 'active')",
    )
    .bind(&seed.agent)
    .bind(&seed.user)
    .execute(&mut **tx)
    .await
    .unwrap();
}

/// A guard and a runtime over one database; the computer grant has `mode`, and both services
/// use a decision lifetime of `ttl` seconds. `None` without `DATABASE_URL`.
async fn chain(mode: GrantMode, ttl: i64) -> Option<Chain> {
    let pool = guard_common::connect().await?;
    let seed = Seed::new(pool.clone()).await;
    register(&seed).await;
    let mut guard = Harness::new(Store::from_pool(pool));
    guard.deps.computer_decision_ttl_secs = ttl;
    guard
        .principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("computer".into(), mode));

    let url = std::env::var("DATABASE_URL").unwrap();
    let service: PgPool = PgPoolOptions::new()
        .max_connections(8)
        .after_connect(|conn, _| {
            Box::pin(async move {
                sqlx::query("SET ROLE computer_service")
                    .execute(&mut *conn)
                    .await?;
                Ok(())
            })
        })
        .connect(&url)
        .await
        .unwrap();
    let store = PgStore::from_pool(service);
    let desktops = Arc::new(FakeDesktopDriver::new());
    let lifecycle = Arc::new(
        Lifecycle::new(
            Arc::new(store.clone()),
            Arc::new(FakeDriver::new()),
            Arc::new(SystemClock),
            "img-1".into(),
        )
        .with_settings(Arc::new(store.clone()))
        .with_desktops(desktops.clone())
        .with_actions(Arc::new(store.clone()))
        .with_decision_ttl(ttl)
        .with_locks(Arc::new(store)),
    );

    let ca = TestCa::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(&ca, "spiffe://magnet.local/computer-runtime").server_tls())
        .unwrap()
        .add_service(ComputerService::new(lifecycle).into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    Some(Chain {
        seed,
        guard,
        desktops,
        ca,
        port,
    })
}

#[tokio::test]
async fn a_grant_allowed_click_executes_once_and_stores_no_arguments() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    let req = c.click();
    let decision = c.allowed(&req).await;
    let done = c.execute(&decision, &req).await.unwrap();
    assert_eq!(done.status, "executed");
    assert!(!done.already_executed);
    let inputs = c.desktops.inputs();
    assert_eq!(inputs.len(), 1);
    assert_eq!(
        (inputs[0].kind.as_str(), inputs[0].args.clone()),
        ("click", vec!["1".to_string()])
    );
    c.assert_no_arguments_stored().await;
    c.cleanup().await;
}

#[tokio::test]
async fn executing_again_is_answered_from_the_record_and_runs_nothing() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    let req = c.click();
    let decision = c.allowed(&req).await;
    c.execute(&decision, &req).await.unwrap();
    let again = c.execute(&decision, &req).await.unwrap();
    assert!(again.already_executed);
    assert_eq!(again.status, "executed");
    assert!(String::from_utf8(again.result)
        .unwrap()
        .contains("computer@1:click"));
    assert_eq!(c.desktops.inputs().len(), 1);
    // The guard hands the same decision back for the same request id.
    assert_eq!(c.allowed(&req).await, decision);
    c.cleanup().await;
}

#[tokio::test]
async fn a_claim_still_in_flight_is_refused_as_decision_used() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    // An earlier action boots the VM, so both calls below claim at once.
    let warm = c.click();
    c.execute(&c.allowed(&warm).await, &warm).await.unwrap();
    let req = c.click();
    let decision = c.allowed(&req).await;
    // The winner's input keeps its claim open while the other call claims.
    c.desktops.set_input_delay(Duration::from_millis(400));
    let (a, b) = tokio::join!(c.execute(&decision, &req), c.execute(&decision, &req));
    let mut results = [a, b];
    results.sort_by_key(Result::is_ok);
    let [refused, ok] = results;
    assert!(ok.is_ok());
    let refused = refused.unwrap_err();
    assert_eq!(refused.code(), Code::FailedPrecondition);
    assert_eq!(refused.message(), "decision_used");
    assert_eq!(c.desktops.inputs().len(), 2);
    c.cleanup().await;
}

#[tokio::test]
async fn decisions_bind_user_agent_task_request_and_arguments() {
    let Some(c) = chain(GrantMode::Allow, 60).await else {
        return;
    };
    let req = c.click();
    let decision = c.allowed(&req).await;
    let sibling = c.seed.sibling().await;
    {
        let mut tx = sibling.tx().await;
        register_agent(&mut tx, &sibling).await;
        tx.commit().await.unwrap();
    }
    let stranger = Seed::new(c.seed.pool.clone()).await;
    register(&stranger).await;

    let base = exec_request(&c.seed, &decision, &req);
    let mut tampered = base.clone();
    tampered.arguments = br#"{"button":"2"}"#.to_vec();
    let mut other_agent = base.clone();
    other_agent.agent_id = sibling.agent.clone();
    let mut other_task = base.clone();
    other_task.task_id = sibling.task.clone();
    let mut other_request = base.clone();
    other_request.request_id = guard_common::new_id();
    for (name, forged) in [
        ("tampered arguments", tampered),
        ("other agent", other_agent),
        ("other task", other_task),
        ("other request id", other_request),
    ] {
        let err = c
            .worker()
            .execute_computer_action(forged)
            .await
            .unwrap_err();
        assert_eq!(err.message(), "decision_mismatch", "{name}");
    }
    let mut other_user = base.clone();
    other_user.user_id = stranger.user.clone();
    other_user.agent_id = stranger.agent.clone();
    let err = c
        .worker()
        .execute_computer_action(other_user)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "decision_not_found");

    assert_eq!(
        c.desktops.inputs().len(),
        0,
        "nothing ran for a forged call"
    );
    // The genuine call still works: refusals do not consume the decision.
    c.execute(&decision, &req).await.unwrap();
    assert_eq!(c.desktops.inputs().len(), 1);
    c.cleanup().await;
    stranger.cleanup().await;
    sibling.cleanup().await;
}

#[tokio::test]
async fn block_and_ask_decisions_are_not_executable() {
    let Some(c) = chain(GrantMode::Approve, 60).await else {
        return;
    };
    let asked = c.click();
    let ask = c.propose(&asked).await;
    assert_eq!(ask.outcome(), Outcome::Ask);
    let err = c.execute(&ask.decision_id, &asked).await.unwrap_err();
    assert_eq!(err.message(), "decision_not_allowed");

    assert_eq!(c.desktops.inputs().len(), 0);
    c.cleanup().await;

    let Some(c) = chain(GrantMode::Deny, 60).await else {
        return;
    };
    let denied = c.click();
    let block = c.propose(&denied).await;
    assert_eq!(block.outcome(), Outcome::Block);
    let err = c.execute(&block.decision_id, &denied).await.unwrap_err();
    assert_eq!(err.message(), "decision_not_allowed");
    assert_eq!(c.desktops.inputs().len(), 0);
    c.cleanup().await;
}

#[tokio::test]
async fn an_allow_older_than_the_ttl_is_expired() {
    let Some(c) = chain(GrantMode::Allow, 2).await else {
        return;
    };
    let req = c.click();
    let decision = c.allowed(&req).await;
    c.age_decisions(10.0).await;
    let err = c.execute(&decision, &req).await.unwrap_err();
    assert_eq!(err.code(), Code::FailedPrecondition);
    assert_eq!(err.message(), "decision_expired");
    assert_eq!(c.desktops.inputs().len(), 0);
    c.cleanup().await;
}

#[tokio::test]
async fn an_expired_allow_is_superseded_by_a_fresh_proposal_that_executes_once() {
    let Some(c) = chain(GrantMode::Allow, 2).await else {
        return;
    };
    let req = c.click();
    let first = c.allowed(&req).await;
    c.age_decisions(10.0).await;
    let err = c.execute(&first, &req).await.unwrap_err();
    assert_eq!(err.message(), "decision_expired");
    let fresh = c.allowed(&req).await;
    assert_ne!(fresh, first);
    c.execute(&fresh, &req).await.unwrap();
    assert_eq!(c.desktops.inputs().len(), 1);
    // The superseded decision never runs, and the fresh one only replays.
    let err = c.execute(&first, &req).await.unwrap_err();
    assert_eq!(err.message(), "decision_expired");
    assert!(c.execute(&fresh, &req).await.unwrap().already_executed);
    assert_eq!(c.desktops.inputs().len(), 1);
    c.cleanup().await;
}

#[tokio::test]
async fn an_approval_granted_after_the_ttl_still_executes_exactly_once() {
    let Some(c) = chain(GrantMode::Approve, 2).await else {
        return;
    };
    let req = c.click();
    let ask = c.propose(&req).await;
    assert_eq!(ask.outcome(), Outcome::Ask);
    // The user approves long after the decision lifetime.
    c.age_decisions(10.0).await;
    c.seed
        .set_approval_status(&req.request_id, "approved")
        .await;
    let allow = c.propose(&req).await;
    assert_eq!(allow.outcome(), Outcome::Allow);
    assert_ne!(allow.decision_id, ask.decision_id);
    let done = c.execute(&allow.decision_id, &req).await.unwrap();
    assert!(!done.already_executed);
    assert_eq!(c.desktops.inputs().len(), 1);
    // A retry of the whole step under the same request id runs nothing more.
    let again = c.allowed(&req).await;
    assert_eq!(again, allow.decision_id);
    assert!(c.execute(&again, &req).await.unwrap().already_executed);
    assert_eq!(c.desktops.inputs().len(), 1);
    c.cleanup().await;
}

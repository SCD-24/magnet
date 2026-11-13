//! The guard-to-runtime chain shared by `guard_chain` and `guard_chain_race`: the real Policy
//! Guard `ProposeAction` handler and the real Computer Runtime service over one database and
//! mTLS gRPC.
#![allow(dead_code)]

use std::sync::Arc;

use computer_runtime::api::ComputerService;
use computer_runtime::clock::FakeClock;
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::driver::FakeDriver;
use computer_runtime::execute::{hash_of, ActionRequest as RuntimeRequest};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::pg::PgStore;
use exec_token::KeySet;
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::{ExecuteComputerActionRequest, ExecuteComputerActionResponse};
use guard_proto::guard::v1::{ActionOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::store::Store;
use policy_guard::token::unix_now;
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use token_verify::keys::KeyState;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};

use crate::guard_common::{self, Harness, Seed};

pub const CLICK: &[u8] = br#"{"button":"1"}"#;

pub fn cfg(ca: &TestCa, uri: &str) -> MtlsConfig {
    let svid = ca.issue(uri);
    MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem())
}

pub struct Chain {
    pub seed: Seed,
    pub guard: Harness,
    /// The runtime's action store (as `computer_service`).
    pub store: PgStore,
    /// The runtime's clock: it judges the action tokens' expiry on arrival.
    pub clock: Arc<FakeClock>,
    pub desktops: Arc<FakeDesktopDriver>,
    pub ca: TestCa,
    pub port: u16,
}

impl Chain {
    /// The agent worker's client of the Computer Runtime.
    pub fn worker(&self) -> ComputerClient<Channel> {
        self.client("spiffe://magnet.local/agent-worker")
    }

    pub fn client(&self, uri: &str) -> ComputerClient<Channel> {
        let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{}", self.port))
            .unwrap()
            .tls_config(cfg(&self.ca, uri).client_tls(TEST_DNS_NAME))
            .unwrap()
            .connect_lazy();
        ComputerClient::new(channel)
    }

    /// A click proposal for the seeded task with a fresh request id.
    pub fn click(&self) -> ActionRequest {
        let mut req = self.seed.request();
        req.tool_ref = "computer@1:click".into();
        req.arguments = CLICK.to_vec();
        req
    }

    pub async fn propose(&self, req: &ActionRequest) -> ActionOutcome {
        propose_action(&self.guard.deps, &self.seed.agent, req.clone())
            .await
            .unwrap()
    }

    /// Proposes `req` and expects an ALLOW with an action token.
    pub async fn allowed(&self, req: &ActionRequest) -> ActionOutcome {
        let out = self.propose(req).await;
        assert_eq!(out.outcome(), Outcome::Allow);
        assert_ne!(out.decision_id, "");
        assert_ne!(out.execution_token, "");
        out
    }

    /// Executes `req` as agent-worker does: under the decision and with the token of `out`.
    #[allow(clippy::result_large_err)]
    pub async fn execute(
        &self,
        out: &ActionOutcome,
        req: &ActionRequest,
    ) -> Result<ExecuteComputerActionResponse, tonic::Status> {
        self.worker()
            .execute_computer_action(exec_request(&self.seed, out, req))
            .await
            .map(tonic::Response::into_inner)
    }

    /// Moves every decision of the task `secs` into the past.
    pub async fn age_decisions(&self, secs: f64) {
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

    /// The request the runtime claims for `req` under `out` once its token verified unexpired.
    pub fn runtime_request(&self, out: &ActionOutcome, req: &ActionRequest) -> RuntimeRequest {
        let arguments: serde_json::Value = serde_json::from_slice(&req.arguments).unwrap();
        RuntimeRequest {
            decision_id: out.decision_id.clone(),
            request_id: req.request_id.clone(),
            task_id: self.seed.task.clone(),
            user_id: self.seed.user.clone(),
            agent_id: self.seed.agent.clone(),
            tool_ref: req.tool_ref.clone(),
            action_hash: hash_of(
                &self.seed.user,
                &self.seed.agent,
                &self.seed.task,
                &req.tool_ref,
                &req.destination,
                &req.credential_handle,
                &arguments,
            ),
            token_expired: false,
            execution_token: out.execution_token.clone(),
            arguments: action_hash::canonicalize(&arguments),
            destination: req.destination.clone(),
            credential_handle: req.credential_handle.clone(),
        }
    }

    pub async fn cleanup(&self) {
        let mut tx = self.seed.tx().await;
        sqlx::query("DELETE FROM computer.action_execution")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        self.seed.cleanup().await;
    }

    /// The `computer.action_execution` rows of the user and the audit events of the agent, as
    /// text: none may carry the action's arguments or its `token`.
    pub async fn assert_no_arguments_stored(&self, token: &str) {
        let mut tx = scoped("computer_service", &self.seed.user).await;
        let rows: Vec<(String,)> =
            sqlx::query_as("SELECT row_to_json(e)::text FROM computer.action_execution e")
                .fetch_all(&mut *tx)
                .await
                .unwrap();
        tx.rollback().await.unwrap();
        assert_ne!(rows.len(), 0);
        let mut tx = scoped("platform_api_reader", &self.seed.user).await;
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
            assert!(!text.contains(token), "token leaked: {text}");
        }
    }
}

/// A transaction as `role` with `app.user_id` set to `user`, so grants and row-level security
/// apply as for the service that owns `role`. It runs on a migrator connection from
/// `DATABASE_URL`: the Guard login of `Seed.pool` is not a member of the service roles.
pub async fn scoped(role: &'static str, user: &str) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let url = service_kit::test_db::database_url();
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url.expect("DATABASE_URL is set once a chain exists"))
        .await
        .unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!("SET LOCAL ROLE {role}")))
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

pub fn exec_request(
    seed: &Seed,
    out: &ActionOutcome,
    req: &ActionRequest,
) -> ExecuteComputerActionRequest {
    ExecuteComputerActionRequest {
        decision_id: out.decision_id.clone(),
        request_id: req.request_id.clone(),
        task_id: seed.task.clone(),
        user_id: seed.user.clone(),
        agent_id: seed.agent.clone(),
        tool_ref: req.tool_ref.clone(),
        arguments: req.arguments.clone(),
        destination: req.destination.clone(),
        credential_handle: req.credential_handle.clone(),
        execution_token: out.execution_token.clone(),
    }
}

/// The runtime's key state holding the guard harness's published keys, as `PublishKeys` would
/// leave it.
pub fn runtime_keys(guard: &Harness) -> Arc<KeyState> {
    let published = guard.deps.keyring.current().key_set(unix_now());
    let mut set = KeySet::new();
    for k in &published.keys {
        let not_before = u64::try_from(k.not_before.as_ref().unwrap().seconds).unwrap();
        let not_after = u64::try_from(k.not_after.as_ref().unwrap().seconds).unwrap();
        assert!(set.insert(&k.kid, &k.ed25519, not_before, not_after));
    }
    let state = KeyState::new();
    state.replace(set, published);
    Arc::new(state)
}

/// Registers the seeded user and agent in the registry, which the runtime resolves placement
/// and ownership from.
pub async fn register(seed: &Seed) {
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

pub async fn register_agent(tx: &mut sqlx::Transaction<'static, sqlx::Postgres>, seed: &Seed) {
    sqlx::query(
        "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1::text, $2::text, 'active')",
    )
    .bind(&seed.agent)
    .bind(&seed.user)
    .execute(&mut **tx)
    .await
    .unwrap();
}

/// A guard and a runtime over one database; the computer grant has `mode`, and the guard mints
/// action tokens that live `ttl` seconds. The runtime's clock starts at the wall clock and moves
/// only when a test advances it. `None` without `DATABASE_URL`.
pub async fn chain(mode: GrantMode, ttl: i64) -> Option<Chain> {
    let url = service_kit::test_db::database_url();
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

    let url = url.expect("guard_common::connect returned a pool, so DATABASE_URL is set");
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
    let clock = Arc::new(FakeClock::new(i64::try_from(unix_now()).unwrap()));
    let desktops = Arc::new(FakeDesktopDriver::new());
    let lifecycle = Arc::new(
        Lifecycle::new(
            Arc::new(store.clone()),
            Arc::new(FakeDriver::new()),
            clock.clone(),
            "img-1".into(),
        )
        .with_settings(Arc::new(store.clone()))
        .with_desktops(desktops.clone())
        .with_actions(Arc::new(store.clone()))
        .with_locks(Arc::new(store.clone())),
    );

    let ca = TestCa::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(&ca, "spiffe://magnet.local/computer-runtime").server_tls())
        .unwrap()
        .add_service(
            ComputerService::new(lifecycle)
                .with_keys(runtime_keys(&guard))
                .into_server(),
        )
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    Some(Chain {
        seed,
        guard,
        store,
        clock,
        desktops,
        ca,
        port,
    })
}

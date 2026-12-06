//! `ExecuteFileAction` (the `files@1` tool) against a real database (skipped without
//! `DATABASE_URL`, which CI sets): decisions are scoped to their user, the audit events are
//! untrusted and carry no content, and agent writes share the per-user quota lock with every
//! other shared-file writer.
#[path = "../common/mod.rs"]
mod common;

mod archived;
mod attachments;
mod audit;
mod decisions;
mod discard;
mod quota;

use std::sync::Arc;

use common::actions::{signed_request, Call};
use common::pg::{read_events, ulid};
use common::scoped;
use computer_runtime::clock::{Clock, FakeClock};
use computer_runtime::control::{Action, Control};
use computer_runtime::execute::{hash_of, ActionRequest};
use computer_runtime::files::{action_of, FileActions, FileLimits, FileOutcome, MemObjects};
use computer_runtime::pg::PgStore;
use serde_json::{json, Value};
use sqlx::postgres::{PgPool, PgPoolOptions};

const T0: i64 = 1_800_000_000;

struct Env {
    admin: PgPool,
    store: PgStore,
    clock: Arc<FakeClock>,
    objects: Arc<MemObjects>,
    control: Arc<Control>,
}

/// `None` when `DATABASE_URL` is unset; panics instead under `REQUIRE_INTEGRATION_SERVICES=1`.
/// Refuses any database whose name does not end in `_test`.
async fn env() -> Option<Env> {
    let Some(url) = service_kit::test_db::database_url() else {
        assert!(
            std::env::var("REQUIRE_INTEGRATION_SERVICES").as_deref() != Ok("1"),
            "DATABASE_URL must be set when REQUIRE_INTEGRATION_SERVICES=1"
        );
        eprintln!("DATABASE_URL unset: skipping DB test");
        return None;
    };
    eprintln!("DB TEST EXECUTING against DATABASE_URL");
    let admin = PgPoolOptions::new()
        .max_connections(8)
        .connect(&url)
        .await
        .unwrap();
    common::pg::assert_test_db(&admin).await;
    let service = PgPoolOptions::new()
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
    common::pg::assert_test_db(&service).await;
    let store = PgStore::from_pool(service);
    let clock = Arc::new(FakeClock::new(T0));
    let control = Arc::new(Control::new(Arc::new(store.clone()), clock.clone()));
    Some(Env {
        admin,
        store,
        clock,
        objects: Arc::new(MemObjects::new()),
        control,
    })
}

impl Env {
    fn actions(&self, agent_quota: i64, user_quota: i64) -> Arc<FileActions> {
        Arc::new(FileActions::new(
            Arc::new(self.store.clone()),
            Arc::new(self.store.clone()),
            Some(self.objects.clone()),
            self.control.clone(),
            self.clock.clone(),
            Arc::new(self.store.clone()),
            FileLimits {
                agent_quota,
                user_quota,
            },
        ))
    }

    /// Seeds an allow decision for exactly `tool` with `args`, decided just now, for `agent` of
    /// `user`; returns the request that executes it.
    async fn decision(&self, user: &str, agent: &str, tool: &str, args: &Value) -> ActionRequest {
        self.decision_on(user, agent, &ulid(), tool, args).await
    }

    /// Like `decision`, for the existing `task`.
    async fn decision_on(
        &self,
        user: &str,
        agent: &str,
        task: &str,
        tool: &str,
        args: &Value,
    ) -> ActionRequest {
        let (decision, request) = (ulid(), ulid());
        let hash = hash_of(user, agent, task, tool, "", "", args);
        // Decisions are written by the policy engine, whose table owner is the only role that may.
        let mut tx = scoped(&self.admin, "policy_owner", user).await;
        sqlx::query(
            "INSERT INTO policy.policy_decision (id, user_id, agent_id, task_id, action_hash, \
             outcome, stage, reason, decided_at, request_id, tool_ref) \
             VALUES ($1::text, $2::text, $3::text, $4::text, $5, 'allow', 's', 'r', \
             to_timestamp($6::bigint), $7::text, $8)",
        )
        .bind(&decision)
        .bind(user)
        .bind(agent)
        .bind(task)
        .bind(hash.to_vec())
        .bind(self.clock.now_secs() - 5)
        .bind(&request)
        .bind(tool)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        signed_request(&Call {
            decision_id: decision,
            request_id: request,
            task_id: task.into(),
            user_id: user.into(),
            agent_id: agent.into(),
            tool_ref: tool.into(),
            destination: String::new(),
            credential_handle: String::new(),
            arguments: args.clone(),
            iat: self.clock.now_secs() - 5,
        })
    }

    /// Runs `tool` with `args` through a fresh allow decision.
    #[allow(clippy::result_large_err)]
    async fn run(
        &self,
        svc: &FileActions,
        user: &str,
        agent: &str,
        tool: &str,
        args: &Value,
    ) -> Result<FileOutcome, tonic::Status> {
        let req = self.decision(user, agent, tool, args).await;
        let action = action_of(tool, args).unwrap();
        svc.execute(&req, &action).await
    }

    /// Bytes the user keeps in the shared folder.
    async fn used(&self, user: &str) -> i64 {
        let mut tx = scoped(&self.admin, "computer_service", user).await;
        let total = sqlx::query_scalar(
            "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM computer.shared_file \
             WHERE user_id = $1::text",
        )
        .bind(user)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        total
    }
}

/// Seeds a user owning `n` agents; returns `(user, agents)`.
async fn seed(pool: &PgPool, n: usize) -> (String, Vec<String>) {
    let user = ulid();
    let agents: Vec<String> = (0..n).map(|_| ulid()).collect();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(&user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO registry.\"user\" (id, username) VALUES ($1::text, $2)")
        .bind(&user)
        .bind(format!("fpg-{user}"))
        .execute(&mut *tx)
        .await
        .unwrap();
    for agent in &agents {
        sqlx::query(
            "INSERT INTO registry.agent (id, owner_id, status) \
             VALUES ($1::text, $2::text, 'active')",
        )
        .bind(agent)
        .bind(&user)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
    (user, agents)
}

type EventRow = (String, String, String, Option<String>, Value);

/// The user's `shared_file.*` events, oldest first, read as `platform_api_reader` scoped to the
/// user so row-level security applies as for the product's own readers.
async fn events(pool: &PgPool, user: &str) -> Vec<EventRow> {
    read_events(
        pool,
        user,
        "SELECT type, trust, source, agent_id::text, payload FROM event_log.event \
         WHERE user_id = $1::text AND type LIKE 'shared_file.%' ORDER BY occurred_at, id::text",
        user,
    )
    .await
}

fn result(outcome: FileOutcome) -> Value {
    match outcome {
        FileOutcome::Result(v) => v,
        FileOutcome::Replayed(s) => panic!("unexpected replay: {s}"),
    }
}

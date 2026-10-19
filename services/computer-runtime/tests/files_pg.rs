//! `ExecuteFileAction` (the `files@1` tool) against a real database (skipped without
//! `DATABASE_URL`, which CI sets): decisions are scoped to their user, the audit events are
//! untrusted and carry no content, and agent writes share the per-user quota lock with every
//! other shared-file writer.
mod common;

use std::sync::Arc;

use common::scoped;
use computer_runtime::clock::{Clock, FakeClock};
use computer_runtime::execute::{hash_of, ActionRequest};
use computer_runtime::files::{action_of, FileActions, FileLimits, FileOutcome, MemObjects};
use computer_runtime::pg::PgStore;
use serde_json::{json, Value};
use sqlx::postgres::{PgPool, PgPoolOptions};

const T0: i64 = 1_800_000_000;

fn ulid() -> String {
    ulid::Ulid::new().to_string()
}

struct Env {
    admin: PgPool,
    store: PgStore,
    clock: Arc<FakeClock>,
    objects: Arc<MemObjects>,
}

/// `None` when `DATABASE_URL` is unset; panics instead under `REQUIRE_INTEGRATION_SERVICES=1`.
async fn env() -> Option<Env> {
    let Ok(url) = std::env::var("DATABASE_URL") else {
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
    Some(Env {
        admin,
        store: PgStore::from_pool(service),
        clock: Arc::new(FakeClock::new(T0)),
        objects: Arc::new(MemObjects::new()),
    })
}

impl Env {
    fn actions(&self, agent_quota: i64, user_quota: i64) -> Arc<FileActions> {
        Arc::new(FileActions::new(
            Arc::new(self.store.clone()),
            Arc::new(self.store.clone()),
            Some(self.objects.clone()),
            self.clock.clone(),
            60,
            FileLimits {
                agent_quota,
                user_quota,
            },
        ))
    }

    /// Seeds an allow decision for exactly `tool` with `args`, decided just now, for `agent` of
    /// `user`; returns the request that executes it.
    async fn decision(&self, user: &str, agent: &str, tool: &str, args: &Value) -> ActionRequest {
        let (decision, request, task) = (ulid(), ulid(), ulid());
        let hash = hash_of(user, agent, &task, tool, "", "", args);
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
        .bind(&task)
        .bind(hash.to_vec())
        .bind(self.clock.now_secs() - 5)
        .bind(&request)
        .bind(tool)
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        ActionRequest {
            decision_id: decision,
            request_id: request,
            task_id: task,
            user_id: user.into(),
            agent_id: agent.into(),
            tool_ref: tool.into(),
            action_hash: hash,
        }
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
    let mut tx = scoped(pool, "platform_api_reader", user).await;
    let rows = sqlx::query_as(
        "SELECT type, trust, source, agent_id::text, payload FROM event_log.event \
         WHERE user_id = $1::text AND type LIKE 'shared_file.%' ORDER BY occurred_at, id::text",
    )
    .bind(user)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    rows
}

fn result(outcome: FileOutcome) -> Value {
    match outcome {
        FileOutcome::Result(v) => v,
        FileOutcome::Replayed(s) => panic!("unexpected replay: {s}"),
    }
}

#[tokio::test]
async fn another_users_decision_is_not_found() {
    let Some(e) = env().await else { return };
    let (user_a, agents_a) = seed(&e.admin, 1).await;
    let (user_b, agents_b) = seed(&e.admin, 1).await;
    let svc = e.actions(1_000_000, 1_000_000);
    let args = json!({ "path": "notes.md", "content": "secret" });
    let tool = "files@1:write";

    // B's decision, presented as A's: row-level security hides it from A's claim.
    let theirs = e.decision(&user_b, &agents_b[0], tool, &args).await;
    let forged = ActionRequest {
        user_id: user_a.clone(),
        agent_id: agents_a[0].clone(),
        ..theirs
    };
    let err = svc
        .execute(&forged, &action_of(tool, &args).unwrap())
        .await
        .unwrap_err();
    assert_eq!(err.message(), "decision_not_found");
    assert_eq!(e.used(&user_a).await, 0);
    assert_eq!(e.used(&user_b).await, 0);
    assert_eq!(e.objects.len(), 0, "nothing was uploaded");
}

#[tokio::test]
async fn agent_writes_are_audited_as_untrusted_without_content() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let agent = &agents[0];
    let svc = e.actions(1_000_000, 1_000_000);
    let actor = format!("agent:{agent}");

    let created = result(
        e.run(
            &svc,
            &user,
            agent,
            "files@1:write",
            &json!({ "path": "a.md", "content": "top secret body" }),
        )
        .await
        .unwrap(),
    );
    assert_eq!(created["version"], 1);
    let updated = result(
        e.run(
            &svc,
            &user,
            agent,
            "files@1:write",
            &json!({ "path": "a.md", "content": "second body", "expected_version": 1 }),
        )
        .await
        .unwrap(),
    );
    assert_eq!(updated["version"], 2);
    let stale = result(
        e.run(
            &svc,
            &user,
            agent,
            "files@1:write",
            &json!({ "path": "a.md", "content": "lost", "expected_version": 1 }),
        )
        .await
        .unwrap(),
    );
    assert_eq!(stale, json!({ "error": "version_conflict" }));
    let read = result(
        e.run(
            &svc,
            &user,
            agent,
            "files@1:read",
            &json!({ "path": "a.md" }),
        )
        .await
        .unwrap(),
    );
    assert_eq!(read["text"], "second body");
    let gone = result(
        e.run(
            &svc,
            &user,
            agent,
            "files@1:delete",
            &json!({ "path": "a.md" }),
        )
        .await
        .unwrap(),
    );
    assert_eq!(gone["deleted"], true);

    let rows = events(&e.admin, &user).await;
    let kinds: Vec<&str> = rows.iter().map(|r| r.0.as_str()).collect();
    assert_eq!(
        kinds,
        [
            "shared_file.created",
            "shared_file.updated",
            "shared_file.deleted"
        ],
        "rejected and read calls append nothing"
    );
    for (_, trust, source, agent_id, payload) in &rows {
        assert_eq!(trust, "untrusted");
        assert_eq!(source, &actor);
        assert_eq!(agent_id.as_deref(), Some(agent.as_str()));
        let mut keys: Vec<_> = payload.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["path", "sha256", "size_bytes", "version"]);
        assert!(!payload.to_string().contains("secret"));
    }
    assert_eq!(rows[0].4["path"], format!("agents/{agent}/a.md"));
}

#[tokio::test]
async fn agent_and_user_writers_never_exceed_the_quota() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let agent = agents[0].clone();
    // Room for exactly two 40-byte files, whoever writes them.
    let svc = e.actions(1_000_000, 100);
    let body = "x".repeat(40);

    let mut calls = Vec::new();
    for n in 0..4 {
        let (svc, user, agent, body) = (svc.clone(), user.clone(), agent.clone(), body.clone());
        let req = e
            .decision(
                &user,
                &agent,
                "files@1:write",
                &json!({ "path": format!("f{n}.md"), "content": body }),
            )
            .await;
        calls.push(tokio::spawn(async move {
            let action = action_of(
                "files@1:write",
                &json!({ "path": format!("f{n}.md"), "content": body }),
            )
            .unwrap();
            let done = svc.execute(&req, &action).await.unwrap();
            result(done).get("path").is_some()
        }));
    }
    // The platform API's `putSharedFile`: the same advisory lock key, then a quota check and an
    // insert in one transaction.
    for n in 0..4 {
        let (pool, user) = (e.admin.clone(), user.clone());
        calls.push(tokio::spawn(async move {
            let mut tx = scoped(&pool, "computer_service", &user).await;
            sqlx::query(
                "SELECT pg_advisory_xact_lock(hashtextextended('shared_file_quota:' || $1::text, 0))",
            )
            .bind(&user)
            .execute(&mut *tx)
            .await
            .unwrap();
            let held: i64 = sqlx::query_scalar(
                "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM computer.shared_file \
                 WHERE user_id = $1::text",
            )
            .bind(&user)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            if held + 40 > 100 {
                tx.rollback().await.unwrap();
                return false;
            }
            sqlx::query(
                "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, \
                 content_type, sha256, updated_by, created_at, updated_at) \
                 VALUES ($1::text, $2::text, $3, $4, 40, 'text/plain', $5, 'user', \
                 clock_timestamp(), clock_timestamp())",
            )
            .bind(ulid())
            .bind(&user)
            .bind(format!("user/u{n}.md"))
            .bind(format!("shared/{user}/u{n}"))
            .bind("ab".repeat(32))
            .execute(&mut *tx)
            .await
            .unwrap();
            tx.commit().await.unwrap();
            true
        }));
    }
    let mut stored = 0;
    for call in calls {
        if call.await.unwrap() {
            stored += 1;
        }
    }
    assert_eq!(stored, 2, "only two 40-byte files fit in 100 bytes");
    assert_eq!(e.used(&user).await, 80);
}

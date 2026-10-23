//! Shared-file RPC logic against a real database (skipped without `DATABASE_URL`, which CI
//! sets): row-level security, optimistic versions, the per-user quota under concurrency, the
//! change feed and the untrusted audit events.
mod common;

use std::sync::Arc;

use async_trait::async_trait;
use common::{isolated, scoped, shared, IMAGE, T0};
use computer_runtime::clock::FakeClock;
use computer_runtime::driver::FakeDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::pg::PgStore;
use computer_runtime::shared::{Caller, ObjectStore, SharedError, SharedFiles};
use sqlx::postgres::{PgPool, PgPoolOptions};

fn ulid() -> String {
    ulid::Ulid::new().to_string()
}

fn sha(n: u8) -> String {
    format!("{n:02x}").repeat(32)
}

/// Every object exists with the size the test declares for it.
struct Present(i64);

#[async_trait]
impl ObjectStore for Present {
    fn put_url(&self, key: &str, sha256: &str, size: i64, _: i64) -> Result<String, String> {
        Ok(format!("put:{key}:{sha256}:{size}"))
    }
    fn get_url(&self, key: &str, _: i64) -> String {
        format!("get:{key}")
    }
    async fn size(&self, _: &str, _: i64) -> Result<Option<i64>, String> {
        Ok(Some(self.0))
    }
}

struct Env {
    admin: PgPool,
    lifecycle: Arc<Lifecycle>,
    store: Arc<PgStore>,
    clock: Arc<FakeClock>,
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
        .max_connections(2)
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
    let clock = Arc::new(FakeClock::new(T0));
    let store = Arc::new(PgStore::from_pool(service));
    let lifecycle = Arc::new(Lifecycle::new(
        store.clone(),
        Arc::new(FakeDriver::new()),
        clock.clone(),
        IMAGE.into(),
    ));
    Some(Env {
        admin,
        lifecycle,
        store,
        clock,
    })
}

/// Seeds a user owning one agent; returns `(user, agent)`.
async fn seed(pool: &PgPool) -> (String, String) {
    let (user, agent) = (ulid(), ulid());
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(&user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO registry.\"user\" (id, username) VALUES ($1::text, $2)")
        .bind(&user)
        .bind(format!("sf-{user}"))
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1::text, $2::text, 'active')",
    )
    .bind(&agent)
    .bind(&user)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    (user, agent)
}

/// A user with a running shared VM hosting the agent's desktop.
async fn caller(e: &Env) -> Caller {
    let (user, agent) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    e.lifecycle
        .ensure_desktop(&shared(&user), &agent)
        .await
        .unwrap();
    Caller {
        user_id: user,
        vm_id: vm.id,
        agent_id: agent,
    }
}

fn service(e: &Env, size: i64, quota: i64) -> SharedFiles {
    SharedFiles::new(
        e.store.clone(),
        e.store.clone(),
        Some(Arc::new(Present(size))),
        e.clock.clone(),
        quota,
    )
}

/// `(type, trust, source, agent_id)` of the user's `shared_file.*` events, by type. Read as
/// `platform_api_reader` scoped to the user, so row-level security applies as for the product's
/// own readers (the plain login sees no event rows under CI's non-superuser `DATABASE_URL`).
async fn events(pool: &PgPool, user: &str) -> Vec<(String, String, String, Option<String>)> {
    let mut tx = scoped(pool, "platform_api_reader", user).await;
    let mut rows: Vec<(String, String, String, Option<String>)> = sqlx::query_as(
        "SELECT type, trust, source, agent_id::text FROM event_log.event \
         WHERE user_id = $1::text AND type LIKE 'shared_file.%'",
    )
    .bind(user)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    rows.sort();
    rows
}

#[tokio::test]
async fn commit_replace_move_and_delete_keep_versions_and_audit_every_change() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let svc = service(&e, 10, 1_000);
    let actor = format!("agent:{}", c.agent_id);

    let up = svc
        .put(&c, "docs/a.txt", &sha(1), 10, "text/plain", Some(0))
        .await
        .unwrap();
    let key = format!("shared/{}/{}/{}", c.user_id, c.agent_id, sha(1));
    assert_eq!(up.object_key, key);
    assert_eq!(up.url, format!("put:{key}:{}:10", sha(1)));
    assert_eq!(svc.changes(&c, "", 0).await.unwrap().files.len(), 0);

    let f = svc
        .commit(&c, "docs/a.txt", &sha(1), 10, "text/plain", Some(0))
        .await
        .unwrap();
    assert_eq!((f.version, f.updated_by.as_str()), (1, actor.as_str()));
    assert_eq!(f.object_key, key);
    let err = svc
        .commit(&c, "docs/a.txt", &sha(2), 10, "", Some(0))
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::VersionConflict);
    let f = svc
        .commit(&c, "docs/a.txt", &sha(2), 10, "", Some(1))
        .await
        .unwrap();
    assert_eq!((f.version, f.sha256.as_str()), (2, sha(2).as_str()));
    assert_eq!(f.content_type, "application/octet-stream");

    let err = svc
        .rename(&c, "docs/a.txt", "docs/b.txt", Some(1))
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::VersionConflict);
    let err = svc
        .rename(&c, "nope", "docs/b.txt", None)
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::NotFound);
    svc.commit(&c, "docs/b.txt", &sha(3), 10, "", None)
        .await
        .unwrap();
    let err = svc
        .rename(&c, "docs/a.txt", "docs/b.txt", None)
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::Exists);
    let moved = svc
        .rename(&c, "docs/a.txt", "docs/c.txt", Some(2))
        .await
        .unwrap();
    assert_eq!((moved.path.as_str(), moved.version), ("docs/c.txt", 3));

    let err = svc.delete(&c, "docs/c.txt", Some(2)).await.unwrap_err();
    assert_eq!(err, SharedError::VersionConflict);
    let gone = svc.delete(&c, "docs/c.txt", Some(3)).await.unwrap();
    assert_eq!(gone.sha256, sha(2));
    assert_eq!(
        svc.delete(&c, "docs/c.txt", None).await.unwrap_err(),
        SharedError::NotFound
    );

    let ev = |t: &str| {
        (
            t.to_string(),
            "untrusted".to_string(),
            actor.clone(),
            Some(c.agent_id.clone()),
        )
    };
    assert_eq!(
        events(&e.admin, &c.user_id).await,
        vec![
            ev("shared_file.deleted"),
            ev("shared_file.moved"),
            ev("shared_file.written"),
            ev("shared_file.written"),
            ev("shared_file.written"),
        ]
    );
    // Rejected calls left no event behind and the feed shows the survivor only.
    let page = svc.changes(&c, "", 0).await.unwrap();
    assert_eq!(
        page.files
            .iter()
            .map(|(f, _)| f.path.as_str())
            .collect::<Vec<_>>(),
        ["docs/b.txt"]
    );
}

#[tokio::test]
async fn quota_holds_under_concurrent_commits() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let svc = Arc::new(service(&e, 40, 100));
    let calls: Vec<_> = (0..6u8)
        .map(|n| {
            let (svc, c) = (svc.clone(), c.clone());
            tokio::spawn(async move {
                svc.commit(&c, &format!("f{n}"), &sha(n), 40, "", None)
                    .await
            })
        })
        .collect();
    let mut ok = 0;
    for call in calls {
        match call.await.unwrap() {
            Ok(_) => ok += 1,
            Err(err) => assert_eq!(err, SharedError::QuotaExceeded),
        }
    }
    assert_eq!(ok, 2);
    let mut tx = scoped(&e.admin, "computer_service", &c.user_id).await;
    let used: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM computer.shared_file \
         WHERE user_id = $1::text",
    )
    .bind(&c.user_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(used, 80);
    let err = svc.put(&c, "g", &sha(9), 40, "", None).await.unwrap_err();
    assert_eq!(err, SharedError::QuotaExceeded);
    svc.put(&c, "f0", &sha(9), 100, "", None).await.unwrap_err();
}

#[tokio::test]
async fn changes_page_oldest_first_and_stay_inside_the_users_rows() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let other = caller(&e).await;
    let svc = service(&e, 1, 1_000);
    for (n, p) in ["a", "b", "c"].iter().enumerate() {
        svc.commit(&c, p, &sha(u8::try_from(n).unwrap()), 1, "", None)
            .await
            .unwrap();
    }
    svc.commit(&other, "theirs", &sha(7), 1, "", None)
        .await
        .unwrap();
    // A rewrite moves the file to the end of the feed.
    svc.commit(&c, "a", &sha(5), 1, "", None).await.unwrap();

    let first = svc.changes(&c, "", 2).await.unwrap();
    let paths = |p: &computer_runtime::shared::Changes| {
        p.files
            .iter()
            .map(|(f, _)| f.path.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(paths(&first), ["b", "c"]);
    assert_eq!(
        first.files[0].1,
        format!("get:shared/{}/{}/{}", c.user_id, c.agent_id, sha(1))
    );
    let second = svc.changes(&c, &first.next_cursor, 2).await.unwrap();
    assert_eq!(paths(&second), ["a"]);
    let end = svc.changes(&c, &second.next_cursor, 2).await.unwrap();
    assert_eq!(end.files.len(), 0);
    assert_eq!(end.next_cursor, second.next_cursor);
    assert_eq!(
        paths(&svc.changes(&other, "", 0).await.unwrap()),
        ["theirs"]
    );
}

#[tokio::test]
async fn only_agents_with_a_desktop_on_a_shared_vm_may_write() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let svc = service(&e, 1, 1_000);

    // Another user's VM id, a VM of this user without the agent's desktop, an isolated VM.
    let stranger = caller(&e).await;
    let wrong_vm = Caller {
        vm_id: stranger.vm_id.clone(),
        ..c.clone()
    };
    assert_eq!(
        svc.put(&wrong_vm, "a", &sha(1), 1, "", None)
            .await
            .unwrap_err(),
        SharedError::Denied
    );
    let (_, other_agent) = seed(&e.admin).await;
    let wrong_agent = Caller {
        agent_id: other_agent,
        ..c.clone()
    };
    assert_eq!(
        svc.put(&wrong_agent, "a", &sha(1), 1, "", None)
            .await
            .unwrap_err(),
        SharedError::Denied
    );

    let iso = e
        .lifecycle
        .ensure_running(&isolated(&c.user_id, &c.agent_id))
        .await
        .unwrap();
    e.lifecycle
        .ensure_desktop(&isolated(&c.user_id, &c.agent_id), &c.agent_id)
        .await
        .unwrap();
    let from_iso = Caller {
        vm_id: iso.id,
        ..c.clone()
    };
    assert_eq!(
        svc.put(&from_iso, "a", &sha(1), 1, "", None)
            .await
            .unwrap_err(),
        SharedError::Denied
    );
    assert!(svc.put(&c, "a", &sha(1), 1, "", None).await.is_ok());
}

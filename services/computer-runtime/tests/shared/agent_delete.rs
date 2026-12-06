//! Deleting an agent releases its own shared folder through the 7-day path (#1430 D1, E1)
//! against a real database: the rows go, their object keys get release rows, no object is
//! touched before the window, and nothing outside `agents/<agent>/` is affected.
use std::cell::RefCell;
use std::io;
use std::sync::Once;

use computer_runtime::machine::DeleteReason;
use computer_runtime::shared::RELEASE_WINDOW_SECS;
use computer_runtime::store::AgentRows;

use super::sweep::{age, sweep, Bucket};
use super::writes::released;
use super::*;

const FOLDER_EVENT: &str = "shared_file.agent_folder_released";

/// Inserts a shared file row of `user` at `path` whose bytes are `key`, as the service role.
async fn put(e: &Env, user: &str, path: &str, key: &str) -> String {
    let id = ulid();
    let mut tx = scoped(&e.admin, "computer_service", user).await;
    sqlx::query(
        "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, sha256, \
         updated_by) VALUES ($1::text, $2::text, $3, $4, 10, $5, 'test')",
    )
    .bind(&id)
    .bind(user)
    .bind(path)
    .bind(key)
    .bind(sha(1))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

/// The paths of `user`'s shared files, sorted.
async fn paths(e: &Env, user: &str) -> Vec<String> {
    let mut tx = scoped(&e.admin, "computer_service", user).await;
    let rows = sqlx::query_scalar("SELECT path FROM computer.shared_file ORDER BY path")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    rows
}

/// Purges `agent` as platform-api does: archived, then `registry.purge_agent`, which deletes the
/// row and appends the system `agent.deleted` event the folder reconcile requires.
async fn purge(e: &Env, user: &str, agent: &str) {
    let mut tx = e.admin.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE registry.agent SET status = 'archived' WHERE id = $1::text")
        .bind(agent)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let mut tx = scoped(&e.admin, "registry_service", user).await;
    let outcome: String =
        sqlx::query_scalar("SELECT registry.purge_agent($1::public.ulid, $2::public.ulid)")
            .bind(agent)
            .bind(ulid())
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(outcome, "deleted");
}

async fn delete_agent(e: &Env, user: &str, agent: &str) -> Result<Option<String>, tonic::Status> {
    let reason = DeleteReason::AgentDeleted;
    e.lifecycle.delete_own_computer(user, agent, reason).await
}

/// `(trust, source, payload)` of the user's folder release events.
async fn folder_events(e: &Env, user: &str) -> Vec<(String, String, serde_json::Value)> {
    let mut tx = scoped(&e.admin, "platform_api_reader", user).await;
    let rows = sqlx::query_as(
        "SELECT trust, source, payload FROM event_log.event \
         WHERE user_id = $1::text AND type = $2",
    )
    .bind(user)
    .bind(FOLDER_EVENT)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    rows
}

#[tokio::test]
async fn the_three_key_shapes_are_released_and_no_object_is_deleted() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    let sha_key = format!("shared/{user}/{a}/{}", sha(1));
    let keys = [
        format!("{user}/{}", ulid()),
        format!("shared/{user}/{}", ulid()),
        sha_key.clone(),
    ];
    let bucket = Arc::new(Bucket::new(10));
    for (i, key) in keys.iter().enumerate() {
        put(&e, &user, &format!("agents/{a}/f{i}.txt"), key).await;
        bucket.keys.lock().unwrap().insert(key.clone());
    }
    let bare = format!("{user}/{}", ulid());
    put(&e, &user, &format!("agents/{a}"), &bare).await;

    assert_eq!(delete_agent(&e, &user, &a).await.unwrap(), None);

    assert_eq!(paths(&e, &user).await, Vec::<String>::new());
    // The bare `agents/<agent>` row (a sync with the write scope off can write it) went too.
    let mut want: Vec<String> = keys.to_vec();
    want.push(bare);
    want.sort();
    assert_eq!(released(&e, &user).await, want);
    assert_eq!(want.len(), 4);
    assert_eq!(bucket.deletes.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(
        keys.iter().all(|k| bucket.has(k)),
        "no object is deleted at release"
    );
    // Not due: a sweep right now deletes nothing.
    let now = sweep(&e, &bucket, &user).await;
    assert_eq!((now.deleted, now.kept), (0, 0));

    let events = folder_events(&e, &user).await;
    assert_eq!(events.len(), 1);
    let (trust, source, payload) = &events[0];
    assert_eq!(
        (trust.as_str(), source.as_str()),
        ("system", "computer-runtime")
    );
    assert_eq!(
        payload,
        &serde_json::json!({"agent_id": a, "files": 4, "keys_released": 4, "keys_skipped": 0})
    );
    let text = payload.to_string();
    assert!(
        !text.contains("agents/") && !text.contains(&user),
        "counts only: {text}"
    );
}

#[tokio::test]
async fn only_the_agents_own_folder_goes() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    let (other_user, other_agent) = seed(&e.admin).await;
    let b = ulid();
    let key = |n: u8| format!("shared/{user}/{a}/{}", sha(n));
    put(&e, &user, &format!("agents/{a}/mine.txt"), &key(1)).await;
    put(&e, &user, &format!("agents/{a}/deep/er/x.txt"), &key(2)).await;
    put(&e, &user, &format!("agents/{b}/theirs.txt"), &key(3)).await;
    put(&e, &user, &format!("agents/{a}x/lookalike.txt"), &key(4)).await;
    put(&e, &user, "root.txt", &key(5)).await;
    put(&e, &user, &format!("agents/{a}-notes.txt"), &key(6)).await;
    let other_key = format!("shared/{other_user}/{other_agent}/{}", sha(7));
    put(
        &e,
        &other_user,
        &format!("agents/{a}/same-id.txt"),
        &other_key,
    )
    .await;

    delete_agent(&e, &user, &a).await.unwrap();

    let mut stay = vec![
        format!("agents/{a}-notes.txt"),
        format!("agents/{a}x/lookalike.txt"),
        format!("agents/{b}/theirs.txt"),
        "root.txt".to_string(),
    ];
    stay.sort();
    assert_eq!(paths(&e, &user).await, stay);
    assert_eq!(released(&e, &user).await, vec![key(1), key(2)]);
    // Another user's row at the same path, and that user's keys, are untouched.
    assert_eq!(
        paths(&e, &other_user).await,
        vec![format!("agents/{a}/same-id.txt")]
    );
    assert_eq!(released(&e, &other_user).await, Vec::<String>::new());
}

#[tokio::test]
async fn a_key_a_root_file_still_uses_survives_the_sweep() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    let shared_key = format!("shared/{user}/{a}/{}", sha(1));
    let own_key = format!("shared/{user}/{a}/{}", sha(2));
    put(&e, &user, &format!("agents/{a}/x.txt"), &shared_key).await;
    put(&e, &user, &format!("agents/{a}/y.txt"), &own_key).await;
    put(&e, &user, "x-copy.txt", &shared_key).await;
    let bucket = Arc::new(Bucket::new(10));
    bucket
        .keys
        .lock()
        .unwrap()
        .extend([shared_key.clone(), own_key.clone()]);

    delete_agent(&e, &user, &a).await.unwrap();
    assert_eq!(
        released(&e, &user).await,
        vec![shared_key.clone(), own_key.clone()]
    );

    age(&e, &user, RELEASE_WINDOW_SECS + 60).await;
    let report = sweep(&e, &bucket, &user).await;
    assert_eq!((report.deleted, report.kept), (1, 1));
    assert!(bucket.has(&shared_key), "the root file's object stays");
    assert!(!bucket.has(&own_key));
    assert_eq!(released(&e, &user).await, Vec::<String>::new());
    assert_eq!(paths(&e, &user).await, vec!["x-copy.txt".to_string()]);
}

#[tokio::test]
async fn an_object_is_there_a_minute_before_the_window_and_gone_a_minute_after() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    let key = format!("shared/{user}/{a}/{}", sha(1));
    put(&e, &user, &format!("agents/{a}/x.txt"), &key).await;
    let bucket = Arc::new(Bucket::new(10));
    bucket.keys.lock().unwrap().insert(key.clone());
    delete_agent(&e, &user, &a).await.unwrap();

    age(&e, &user, RELEASE_WINDOW_SECS - 60).await;
    let early = sweep(&e, &bucket, &user).await;
    assert_eq!(early.deleted, 0);
    assert!(bucket.has(&key));
    age(&e, &user, 120).await;
    let late = sweep(&e, &bucket, &user).await;
    assert_eq!(late.deleted, 1);
    assert!(!bucket.has(&key));
}

#[tokio::test]
async fn a_second_call_finds_nothing_and_a_retry_finishes_what_a_batch_left() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    for i in 0..5u8 {
        let key = format!("shared/{user}/{a}/{}", sha(i + 1));
        put(&e, &user, &format!("agents/{a}/f{i}.txt"), &key).await;
    }
    // A first call that stopped after one small batch (a crash between batches).
    let first = e.store.release_folder_batch(&user, &a, 2).await.unwrap();
    assert_eq!((first.files, first.keys), (2, 2));
    assert_eq!(paths(&e, &user).await.len(), 3);

    delete_agent(&e, &user, &a).await.unwrap();
    assert_eq!(paths(&e, &user).await, Vec::<String>::new());
    assert_eq!(released(&e, &user).await.len(), 5);
    let before = folder_events(&e, &user).await.len();
    delete_agent(&e, &user, &a).await.unwrap();
    assert_eq!(released(&e, &user).await.len(), 5);
    assert_eq!(
        folder_events(&e, &user).await.len(),
        before,
        "nothing to release, no event"
    );
    // A release already recorded is moved forward, not duplicated.
    assert_eq!(before, 2);
}

/// The statement of the TypeScript half (`releaseAgentFolder`, #1457), read from its source so the
/// test runs what platform-api runs; the template literal's `\\` is one backslash at run time.
fn ts_release_sql() -> String {
    let ts = include_str!("../../../../packages/db/src/shared-files-agent.ts");
    let head = "const RELEASE_AGENT_FOLDER_SQL = `";
    let start = ts
        .find(head)
        .expect("RELEASE_AGENT_FOLDER_SQL in shared-files-agent.ts")
        + head.len();
    let end = start
        + ts[start..]
            .find('`')
            .expect("end of RELEASE_AGENT_FOLDER_SQL");
    ts[start..end].replace("\\\\", "\\")
}

/// Runs the TS half's release as platform-api does (`platform_api_files`, the per-user lock, one
/// statement); returns `(files, released, skipped)`.
async fn ts_release(e: &Env, user: &str, agent: &str) -> (i32, i32, i32) {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('shared_file_quota:' || $1::text, 0))",
    )
    .bind(user)
    .execute(&mut *tx)
    .await
    .unwrap();
    let sql = ts_release_sql();
    let row: (i32, i32, i32) = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(user)
        .bind(format!("agents/{agent}/"))
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    row
}

/// `(object_key, released_at, delete_after)` of the user's release rows, sorted by key.
async fn release_times(e: &Env, user: &str) -> Vec<(String, String, String)> {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    let rows = sqlx::query_as(
        "SELECT object_key, released_at::text, delete_after::text \
         FROM computer.shared_object_release WHERE user_id = $1::text ORDER BY object_key",
    )
    .bind(user)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    rows
}

/// Both halves of E1 are on main (the TS statement in platform-api's cleanup, this one in
/// `DeleteOwnComputer`), so they must be safe together: whichever runs second finds no rows and
/// writes nothing. Here the TS path ran first (a retry after its transaction committed, or a
/// deploy where only it was live): the Rust release, a second delete call and the reconcile of
/// the purged agent all find nothing, raise no error, add no event and move no `delete_after`.
#[tokio::test]
async fn the_ts_path_ran_first_and_the_rust_path_finds_nothing() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    let keys: Vec<String> = (1..=3)
        .map(|n| format!("shared/{user}/{a}/{}", sha(n)))
        .collect();
    for (i, key) in keys.iter().enumerate() {
        put(&e, &user, &format!("agents/{a}/f{i}.txt"), key).await;
    }
    assert_eq!(ts_release(&e, &user, &a).await, (3, 3, 0));
    assert_eq!(paths(&e, &user).await, Vec::<String>::new());
    let times = release_times(&e, &user).await;
    assert_eq!(times.len(), 3);

    assert_eq!(delete_agent(&e, &user, &a).await.unwrap(), None);
    assert_eq!(delete_agent(&e, &user, &a).await.unwrap(), None);
    purge(&e, &user, &a).await;
    e.lifecycle.reconcile_orphans().await;

    assert_eq!(
        folder_events(&e, &user).await.len(),
        0,
        "no Rust event, no duplicate"
    );
    assert_eq!(
        release_times(&e, &user).await,
        times,
        "no release row moved or added"
    );
}

/// The other order, which is the live one (platform-api deletes the VM, so the Rust release
/// runs, before its own cleanup transaction): the TS statement then finds no rows.
#[tokio::test]
async fn the_rust_path_ran_first_and_the_ts_path_finds_nothing() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    for n in 1..=3u8 {
        let key = format!("shared/{user}/{a}/{}", sha(n));
        put(&e, &user, &format!("agents/{a}/f{n}.txt"), &key).await;
    }
    delete_agent(&e, &user, &a).await.unwrap();
    let times = release_times(&e, &user).await;
    assert_eq!(times.len(), 3);
    assert_eq!(folder_events(&e, &user).await.len(), 1);

    assert_eq!(ts_release(&e, &user, &a).await, (0, 0, 0));
    assert_eq!(
        release_times(&e, &user).await,
        times,
        "the TS path moved nothing"
    );
    assert_eq!(folder_events(&e, &user).await.len(), 1);
}

#[tokio::test]
async fn unused_releases_nothing() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    put(
        &e,
        &user,
        &format!("agents/{a}/x.txt"),
        &format!("{user}/{}", ulid()),
    )
    .await;
    let reason = DeleteReason::Unused;
    e.lifecycle
        .delete_own_computer(&user, &a, reason)
        .await
        .unwrap();
    assert_eq!(paths(&e, &user).await, vec![format!("agents/{a}/x.txt")]);
    assert_eq!(released(&e, &user).await, Vec::<String>::new());
}

#[tokio::test]
async fn an_id_that_is_not_a_ulid_is_refused_and_matches_nothing() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    put(
        &e,
        &user,
        &format!("agents/{a}/x.txt"),
        &format!("{user}/{}", ulid()),
    )
    .await;
    put(&e, &user, "agents/_/x.txt", &format!("{user}/{}", ulid())).await;
    for bad in ["%", "_", "", "../x", &a.to_lowercase(), &format!("{a}/")] {
        assert!(
            e.store.release_folder_batch(&user, bad, 10).await.is_err(),
            "{bad:?}"
        );
        assert!(
            e.lifecycle.release_agent_folder(&user, bad).await.is_err(),
            "{bad:?}"
        );
    }
    assert_eq!(paths(&e, &user).await.len(), 2);
    assert_eq!(released(&e, &user).await, Vec::<String>::new());
}

#[tokio::test]
async fn a_write_after_the_delete_is_released_once_the_agent_is_purged() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    delete_agent(&e, &user, &a).await.unwrap();
    // A files@1 call that was already running lands after the release.
    let key = format!("shared/{user}/{}", ulid());
    put(&e, &user, &format!("agents/{a}/late.txt"), &key).await;

    // The agent still exists (archived, say): its folder is left alone.
    e.lifecycle.reconcile_orphans().await;
    assert_eq!(paths(&e, &user).await.len(), 1);

    purge(&e, &user, &a).await;
    // Other tests share the database and its cross-tenant reconcile: look at the state only.
    e.lifecycle.reconcile_orphans().await;
    assert_eq!(paths(&e, &user).await, Vec::<String>::new());
    assert_eq!(released(&e, &user).await, vec![key]);
    e.lifecycle.reconcile_orphans().await;
    assert_eq!(folder_events(&e, &user).await.len(), 1);
}

/// F1 of the review: `agents/<ulid>/` for a ulid that never was an agent is the user's own files
/// (the web path and a VM sync can create it), and so is the folder of an agent that still
/// exists. The reconcile leaves both alone, however often it runs.
#[tokio::test]
async fn the_reconcile_leaves_a_folder_without_a_deleted_agent_alone() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    let never = ulid();
    let key = |n: &str| format!("shared/{user}/{n}");
    put(&e, &user, &format!("agents/{never}/notes.txt"), &key("n")).await;
    put(&e, &user, &format!("agents/{never}"), &key("bare")).await;
    put(&e, &user, &format!("agents/{a}/live.txt"), &key("l")).await;
    // An agent of ANOTHER user was purged: that evidence is not this user's.
    let (other, b) = seed(&e.admin).await;
    purge(&e, &other, &b).await;
    put(&e, &user, &format!("agents/{b}/x.txt"), &key("x")).await;

    e.lifecycle.reconcile_orphans().await;
    assert_eq!(paths(&e, &user).await.len(), 4);
    assert_eq!(released(&e, &user).await, Vec::<String>::new());
    assert_eq!(folder_events(&e, &user).await.len(), 0, "no release event");
}

/// Pinned on purpose: a folder of an agent purged before the folder release existed is released
/// by the first reconcile after deploy (an `agent.deleted` event is the evidence), through the
/// 7-day window; nothing else of the user's goes.
#[tokio::test]
async fn the_reconcile_releases_the_folder_of_an_agent_purged_earlier() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    let never = ulid();
    let key = format!("shared/{user}/{}", ulid());
    put(&e, &user, &format!("agents/{a}/old.txt"), &key).await;
    put(
        &e,
        &user,
        &format!("agents/{never}/mine.txt"),
        &format!("shared/{user}/m"),
    )
    .await;
    put(&e, &user, "root.txt", &format!("shared/{user}/r")).await;
    purge(&e, &user, &a).await;

    e.lifecycle.reconcile_orphans().await;
    assert_eq!(
        paths(&e, &user).await,
        vec![format!("agents/{never}/mine.txt"), "root.txt".to_string()]
    );
    assert_eq!(released(&e, &user).await, vec![key]);
}

#[tokio::test]
async fn the_index_and_the_change_feed_forget_the_released_files() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    {
        let mut tx = scoped(&e.admin, "memory_engine_writer", &user).await;
        sqlx::query("INSERT INTO memory.index_state (user_id) VALUES ($1::text)")
            .bind(&user)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    let id = put(
        &e,
        &user,
        &format!("agents/{a}/x.txt"),
        &format!("{user}/{}", ulid()),
    )
    .await;
    delete_agent(&e, &user, &a).await.unwrap();

    let mut tx = scoped(&e.admin, "memory_engine_reader", &user).await;
    let queued: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM memory.index_queue WHERE source = 'file' AND source_id = $1",
    )
    .bind(&id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(queued, 1, "index_forget queued the deleted file");
    let mut tx = scoped(&e.admin, "computer_service", &user).await;
    let tombstones: Vec<String> =
        sqlx::query_scalar("SELECT path FROM computer.shared_file_tombstone")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(tombstones, vec![format!("agents/{a}/x.txt")]);
}

thread_local! {
    /// The lines the test subscriber wrote on this thread while a capture is open.
    static CAPTURED: RefCell<Option<Vec<u8>>> = const { RefCell::new(None) };
}

/// Writes into this thread's open capture, and drops everything when none is open.
struct ThreadLines;

impl io::Write for ThreadLines {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        CAPTURED.with(|c| {
            if let Some(lines) = c.borrow_mut().as_mut() {
                lines.extend_from_slice(buf);
            }
        });
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Installs the one process-wide test subscriber, once. A per-test `set_default` is not
/// parallel-safe: tests on other threads race on the callsite interest cache and a log line of
/// this test can be dropped. The global subscriber is the same for every thread, and each
/// thread keeps its own lines in [`CAPTURED`] (a `#[tokio::test]` runs on its own thread).
fn install_subscriber() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let sub = tracing_subscriber::fmt()
            .with_writer(|| ThreadLines)
            .with_ansi(false)
            .with_max_level(tracing::Level::DEBUG)
            .finish();
        tracing::subscriber::set_global_default(sub).expect("no other global subscriber");
    });
}

#[tokio::test]
async fn the_logs_carry_counts_and_no_path_key_or_user() {
    let Some(e) = env().await else { return };
    let (user, a) = seed(&e.admin).await;
    let (key, path) = (
        format!("shared/{user}/{}", ulid()),
        format!("agents/{a}/secret-plan.txt"),
    );
    put(&e, &user, &path, &key).await;
    install_subscriber();
    CAPTURED.with(|c| *c.borrow_mut() = Some(Vec::new()));
    let deleted = delete_agent(&e, &user, &a).await;
    let lines = CAPTURED.with(|c| c.borrow_mut().take()).unwrap();
    deleted.unwrap();
    let text = String::from_utf8(lines).unwrap();
    assert!(text.contains("deleted agent's folder released"), "{text}");
    assert!(text.contains("files=1"), "{text}");
    for secret in ["secret-plan", "agents/", &key, &user] {
        assert!(!text.contains(secret), "log leaks {secret}: {text}");
    }
}

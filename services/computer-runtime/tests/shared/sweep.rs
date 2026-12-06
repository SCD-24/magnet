//! The retention sweep of released objects against a real database: `delete_after` from the
//! database clock, `computer.users_with_due_releases`, and `discard_release` under `lock_user`.
//! The object store is a map, so the tests can see what was deleted and when.
use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use computer_runtime::files::{FileStore, FileWrite};
use computer_runtime::pg::PgStore;
use computer_runtime::shared::{
    sweep_releases, BucketVersioning, Caller, DeleteFailure, Discarded, ReleaseStore, SharedError,
    SharedFiles, SweepLimits, DELETE_SETTLE_SECS, RELEASE_WINDOW_SECS,
};
use tokio::sync::Notify;

use super::writes::released;
use super::*;

/// Objects by key, each of `size` bytes. A delete can fail, hang, count itself, or stop at a gate.
pub(super) struct Bucket {
    size: i64,
    pub(super) keys: Mutex<HashSet<String>>,
    pub(super) deletes: AtomicUsize,
    fail: Mutex<bool>,
    hang: Mutex<bool>,
    /// Every delete is refused for good (a 403): the store did nothing and has nothing in flight.
    refuse: Mutex<bool>,
    gate: Option<(Arc<Notify>, Arc<Notify>)>,
}

impl Bucket {
    pub(super) fn new(size: i64) -> Self {
        Self {
            size,
            keys: Mutex::default(),
            deletes: AtomicUsize::new(0),
            fail: Mutex::new(false),
            hang: Mutex::new(false),
            refuse: Mutex::new(false),
            gate: None,
        }
    }

    pub(super) fn has(&self, key: &str) -> bool {
        self.keys.lock().unwrap().contains(key)
    }
}

#[async_trait]
impl ObjectStore for Bucket {
    fn put_url(&self, key: &str, _: &str, _: i64, _: i64) -> Result<String, String> {
        Ok(format!("put:{key}"))
    }
    fn get_url(&self, key: &str, _: i64) -> String {
        format!("get:{key}")
    }
    async fn size(&self, key: &str, _: i64) -> Result<Option<i64>, String> {
        Ok(self.has(key).then_some(self.size))
    }
    async fn try_delete_object(&self, key: &str, now: i64) -> Result<(), DeleteFailure> {
        if *self.refuse.lock().unwrap() {
            self.deletes.fetch_add(1, Ordering::SeqCst);
            return Err(DeleteFailure::Refused("object store answered 403".into()));
        }
        self.delete_object(key, now)
            .await
            .map_err(DeleteFailure::Unclear)
    }

    async fn bucket_versioning(&self, _: i64) -> Result<BucketVersioning, String> {
        Ok(BucketVersioning::Unversioned)
    }
    async fn delete_object(&self, key: &str, _: i64) -> Result<(), String> {
        self.deletes.fetch_add(1, Ordering::SeqCst);
        if let Some((entered, go)) = &self.gate {
            entered.notify_one();
            go.notified().await;
        }
        let hang = *self.hang.lock().unwrap();
        if hang {
            std::future::pending::<()>().await; // an object store that never answers
        }
        if *self.fail.lock().unwrap() {
            return Err("object store answered 500".into());
        }
        self.keys.lock().unwrap().remove(key);
        Ok(())
    }
}

fn files(e: &Env, bucket: &Arc<Bucket>) -> SharedFiles {
    SharedFiles::new(
        e.store.clone(),
        e.store.clone(),
        Some(bucket.clone() as Arc<dyn ObjectStore>),
        e.clock.clone(),
        1_000,
    )
}

/// The VM's upload of content `n`: the object is in the bucket.
fn write_object(bucket: &Bucket, c: &Caller, n: u8) {
    bucket.keys.lock().unwrap().insert(key_of(c, n));
}

/// Whether the release row of `key` is marked `delete_attempted_at` (an unclear delete).
async fn attempted(e: &Env, user: &str, key: &str) -> bool {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    let marked = sqlx::query_scalar(
        "SELECT delete_attempted_at IS NOT NULL FROM computer.shared_object_release \
         WHERE user_id = $1::text AND object_key = $2",
    )
    .bind(user)
    .bind(key)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    marked
}

/// Moves the `delete_attempted_at` mark of `user`'s rows `secs` into the past.
async fn age_mark(e: &Env, user: &str, secs: i64) {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    sqlx::query(
        "UPDATE computer.shared_object_release \
         SET delete_attempted_at = delete_attempted_at - $2 * interval '1 second' \
         WHERE user_id = $1::text AND delete_attempted_at IS NOT NULL",
    )
    .bind(user)
    .bind(secs)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// Writes `a.txt` with content `n`, as the VM would: the object is uploaded, then committed.
async fn write(svc: &SharedFiles, bucket: &Bucket, c: &Caller, n: u8, version: Option<i32>) {
    bucket
        .keys
        .lock()
        .unwrap()
        .insert(format!("shared/{}/{}/{}", c.user_id, c.agent_id, sha(n)));
    svc.commit(c, "a.txt", &sha(n), bucket.size, "", version)
        .await
        .unwrap();
}

fn key_of(c: &Caller, n: u8) -> String {
    format!("shared/{}/{}/{}", c.user_id, c.agent_id, sha(n))
}

/// Moves every release row of `user` `secs` into the past, as if that much time had gone by.
pub(super) async fn age(e: &Env, user: &str, secs: i64) {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    sqlx::query(
        "UPDATE computer.shared_object_release \
         SET released_at = released_at - $2 * interval '1 second', \
             delete_after = delete_after - $2 * interval '1 second' WHERE user_id = $1::text",
    )
    .bind(user)
    .bind(secs)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// The real store, but listing only one user: the tests share a database and run in parallel, so
/// a sweep must not pick up another test's aged rows.
struct OnlyUser<'a>(&'a PgStore, &'a str);

#[async_trait]
impl ReleaseStore for OnlyUser<'_> {
    async fn users_with_due_releases(&self, limit: i64) -> Result<Vec<String>, SharedError> {
        let all = self.0.users_with_due_releases(1_000).await?;
        Ok(all
            .into_iter()
            .filter(|u| u == self.1)
            .take(usize::try_from(limit).unwrap_or(0))
            .collect())
    }
    async fn due_releases(&self, user_id: &str, limit: i64) -> Result<Vec<String>, SharedError> {
        self.0.due_releases(user_id, limit).await
    }
    async fn discard_release(
        &self,
        user_id: &str,
        key: &str,
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<Discarded, SharedError> {
        self.0.discard_release(user_id, key, objects, now).await
    }
}

pub(super) async fn sweep(
    e: &Env,
    bucket: &Bucket,
    user: &str,
) -> computer_runtime::shared::SweepReport {
    let report = sweep_releases(
        &OnlyUser(e.store.as_ref(), user),
        bucket,
        e.clock.as_ref(),
        SweepLimits::default(),
    )
    .await
    .unwrap();
    // Each test has its own user, so nobody else holds this user's lock: a `busy` here is a lock
    // that an earlier discard of this test did not release, and it would show up as a missing
    // `deleted` somewhere else (#1455 flake). Fail at the cause.
    assert_eq!(report.busy, 0, "the user's lock was still held: {report:?}");
    report
}

#[tokio::test]
async fn delete_after_is_the_database_clock_plus_seven_days_and_a_second_release_moves_it() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await;
    write(&svc, &bucket, &c, 2, Some(1)).await;

    let window = |user: String| {
        let admin = e.admin.clone();
        async move {
            let mut tx = scoped(&admin, "platform_api_files", &user).await;
            let secs: i64 = sqlx::query_scalar(
                "SELECT round(extract(epoch FROM delete_after - released_at))::bigint \
                 FROM computer.shared_object_release WHERE user_id = $1::text",
            )
            .bind(&user)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            tx.rollback().await.unwrap();
            secs
        }
    };
    let secs = window(c.user_id.clone()).await;
    assert_eq!(RELEASE_WINDOW_SECS, 604_800);
    // The window in the migration and the constant in the code are the same number.
    assert_eq!(secs, RELEASE_WINDOW_SECS);

    // Releasing key 1 again (write it back, then replace it) moves both times forward.
    age(&e, &c.user_id, 3_600).await;
    write(&svc, &bucket, &c, 1, Some(2)).await;
    write(&svc, &bucket, &c, 3, Some(3)).await;
    let mut tx = scoped(&e.admin, "platform_api_files", &c.user_id).await;
    let remaining: i64 = sqlx::query_scalar(
        "SELECT extract(epoch FROM delete_after - clock_timestamp())::bigint \
         FROM computer.shared_object_release WHERE user_id = $1::text AND object_key = $2",
    )
    .bind(&c.user_id)
    .bind(key_of(&c, 1))
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert!(
        (RELEASE_WINDOW_SECS - 5..=RELEASE_WINDOW_SECS).contains(&remaining),
        "the window restarted at the last release: {remaining}"
    );
}

#[tokio::test]
async fn an_object_is_there_at_the_window_minus_a_minute_and_gone_at_the_window_plus_a_minute() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    // The paths of one writer, VM sync: an overwrite and a delete.
    write(&svc, &bucket, &c, 1, Some(0)).await;
    write(&svc, &bucket, &c, 2, Some(1)).await;
    svc.delete(&c, "a.txt", Some(2)).await.unwrap();
    let (first, second) = (key_of(&c, 1), key_of(&c, 2));
    assert_eq!(released(&e, &c.user_id).await.len(), 2);

    age(&e, &c.user_id, RELEASE_WINDOW_SECS - 60).await;
    let early = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!((early.deleted, early.kept), (0, 0));
    assert!(bucket.has(&first) && bucket.has(&second));
    assert_eq!(released(&e, &c.user_id).await.len(), 2);

    age(&e, &c.user_id, 120).await;
    let late = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!(late.deleted, 2);
    assert!(!bucket.has(&first) && !bucket.has(&second));
    assert_eq!(released(&e, &c.user_id).await, Vec::<String>::new());
}

#[tokio::test]
async fn a_key_referenced_again_keeps_its_object_and_loses_its_release_row() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await;
    svc.delete(&c, "a.txt", Some(1)).await.unwrap();
    // The same bytes come back at another path before the sweep.
    svc.commit(&c, "b.txt", &sha(1), 10, "", Some(0))
        .await
        .unwrap();
    age(&e, &c.user_id, RELEASE_WINDOW_SECS + 60).await;

    let report = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!((report.kept, report.deleted), (1, 0));
    assert_eq!(bucket.deletes.load(Ordering::SeqCst), 0);
    assert!(bucket.has(&key_of(&c, 1)));
    assert_eq!(released(&e, &c.user_id).await, Vec::<String>::new());
}

#[tokio::test]
async fn a_delete_error_leaves_the_row_and_the_next_run_deletes_the_object() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await;
    svc.delete(&c, "a.txt", Some(1)).await.unwrap();
    age(&e, &c.user_id, RELEASE_WINDOW_SECS + 60).await;

    *bucket.fail.lock().unwrap() = true;
    let failed = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!((failed.failed, failed.deleted), (1, 0));
    assert!(bucket.has(&key_of(&c, 1)));
    assert_eq!(released(&e, &c.user_id).await, vec![key_of(&c, 1)]);

    *bucket.fail.lock().unwrap() = false;
    age_mark(&e, &c.user_id, DELETE_SETTLE_SECS + 1).await;
    assert_eq!(sweep(&e, &bucket, &c.user_id).await.deleted, 1);
    assert!(!bucket.has(&key_of(&c, 1)));
    assert_eq!(released(&e, &c.user_id).await, Vec::<String>::new());
}

#[tokio::test]
async fn a_delete_that_never_answers_is_given_up_before_the_lock_can_expire_and_keeps_the_row() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await;
    svc.delete(&c, "a.txt", Some(1)).await.unwrap();
    age(&e, &c.user_id, RELEASE_WINDOW_SECS + 60).await;
    let key = key_of(&c, 1);

    *bucket.hang.lock().unwrap() = true;
    let started = std::time::Instant::now();
    let err = e
        .store
        .discard_release(&c.user_id, &key, bucket.as_ref(), 0)
        .await
        .unwrap_err();
    // Real time: the sweep's own limit (10 s) ends it, well before the server's 20 s idle cap
    // could free the lock under a delete that is still running.
    assert!(
        matches!(err, SharedError::Backend(_)),
        "a timed-out delete is a failure: {err:?}"
    );
    assert!(
        (Duration::from_secs(9)..Duration::from_secs(18)).contains(&started.elapsed()),
        "gave up after {:?}",
        started.elapsed()
    );
    assert_eq!(bucket.deletes.load(Ordering::SeqCst), 1);
    assert!(bucket.has(&key), "the object was not deleted");
    assert_eq!(released(&e, &c.user_id).await, vec![key.clone()]);

    // The lock went with the rolled-back transaction: once the mark has settled, the next run deletes and removes the row.
    *bucket.hang.lock().unwrap() = false;
    age_mark(&e, &c.user_id, DELETE_SETTLE_SECS + 1).await;
    assert_eq!(sweep(&e, &bucket, &c.user_id).await.deleted, 1);
    assert!(!bucket.has(&key));
    assert_eq!(released(&e, &c.user_id).await, Vec::<String>::new());
}

/// #1450: a delete with no clear result may still be carried out by the store afterwards, with no
/// lock held. Until a later run gets a clear result for the key, a commit must not point a row at it.
async fn commit_is_refused_after_an_unclear_delete(unclear: impl Fn(&Bucket, bool)) {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await;
    svc.delete(&c, "a.txt", Some(1)).await.unwrap();
    age(&e, &c.user_id, RELEASE_WINDOW_SECS + 60).await;
    let key = key_of(&c, 1);

    unclear(&bucket, true);
    let err = e
        .store
        .discard_release(&c.user_id, &key, bucket.as_ref(), 0)
        .await
        .unwrap_err();
    assert!(matches!(err, SharedError::Backend(_)), "{err:?}");
    assert!(bucket.has(&key), "the HEAD would still find the object");
    // The mark was committed, not rolled back with the failed call, and the row stays.
    assert!(attempted(&e, &c.user_id, &key).await);
    assert_eq!(released(&e, &c.user_id).await, vec![key.clone()]);

    // A commit of the same bytes must not be accepted on that HEAD: it is told to upload again.
    let refused = svc
        .commit(&c, "b.txt", &sha(1), bucket.size, "", Some(0))
        .await
        .unwrap_err();
    assert_eq!(refused, SharedError::ObjectMissing);
    let live = svc.changes(&c, "", 0).await.unwrap();
    assert!(
        live.files.iter().all(|(ch, _)| ch.deleted),
        "no live row points at an object a late DELETE may remove"
    );

    // A later run gets a clear result: row and mark go, and a commit after a fresh upload works.
    unclear(&bucket, false);
    age_mark(&e, &c.user_id, DELETE_SETTLE_SECS + 1).await;
    assert_eq!(sweep(&e, &bucket, &c.user_id).await.deleted, 1);
    assert_eq!(released(&e, &c.user_id).await, Vec::<String>::new());
    write_object(&bucket, &c, 1);
    svc.commit(&c, "b.txt", &sha(1), bucket.size, "", Some(0))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_commit_is_refused_while_a_timed_out_delete_is_unconfirmed() {
    commit_is_refused_after_an_unclear_delete(|b, on| *b.hang.lock().unwrap() = on).await;
}

#[tokio::test]
async fn a_commit_is_refused_while_a_failed_delete_is_unconfirmed() {
    commit_is_refused_after_an_unclear_delete(|b, on| *b.fail.lock().unwrap() = on).await;
}

/// A clear refusal (a 4xx) means nothing was deleted and nothing is in flight: no mark, and the
/// commit still works.
#[tokio::test]
async fn a_clear_refusal_leaves_no_mark_and_commits_still_work() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await;
    svc.delete(&c, "a.txt", Some(1)).await.unwrap();
    age(&e, &c.user_id, RELEASE_WINDOW_SECS + 60).await;
    let key = key_of(&c, 1);

    *bucket.refuse.lock().unwrap() = true;
    assert_eq!(sweep(&e, &bucket, &c.user_id).await.failed, 1);
    assert!(!attempted(&e, &c.user_id, &key).await);
    assert_eq!(released(&e, &c.user_id).await, vec![key.clone()]);
    svc.commit(&c, "b.txt", &sha(1), bucket.size, "", Some(0))
        .await
        .unwrap();
}

/// F1 of the #1451 review: the mark is committed before the request leaves, so a sweep that dies
/// during the delete (its transaction dropped, nothing committed) still leaves the key refused.
#[tokio::test]
async fn a_sweep_that_dies_during_the_delete_still_leaves_the_mark() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let (entered, go) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let mut gated = Bucket::new(10);
    gated.gate = Some((entered.clone(), go));
    let bucket = Arc::new(gated);
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await;
    svc.delete(&c, "a.txt", Some(1)).await.unwrap();
    age(&e, &c.user_id, RELEASE_WINDOW_SECS + 60).await;
    let key = key_of(&c, 1);

    let discard = tokio::spawn({
        let (store, bucket) = (e.store.clone(), bucket.clone());
        let (user, key) = (c.user_id.clone(), key.clone());
        async move { store.discard_release(&user, &key, bucket.as_ref(), 0).await }
    });
    entered.notified().await; // inside the delete, holding lock_user
    discard.abort(); // the process dies: the transaction is dropped and rolled back
    let _ = discard.await;

    assert!(
        attempted(&e, &c.user_id, &key).await,
        "the mark outlived the sweep"
    );
    assert_eq!(released(&e, &c.user_id).await, vec![key.clone()]);
    assert!(bucket.has(&key));
    let refused = svc
        .commit(&c, "b.txt", &sha(1), bucket.size, "", Some(0))
        .await
        .unwrap_err();
    assert_eq!(refused, SharedError::ObjectMissing);
}

/// F2 of the #1451 review: a clear result right after an unclear one must not drop the mark while
/// the first DELETE (signed for 300 s) may still arrive.
#[tokio::test]
async fn a_young_mark_survives_a_clear_result_and_a_settled_one_does_not() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await;
    svc.delete(&c, "a.txt", Some(1)).await.unwrap();
    age(&e, &c.user_id, RELEASE_WINDOW_SECS + 60).await;
    let key = key_of(&c, 1);

    *bucket.fail.lock().unwrap() = true;
    assert_eq!(sweep(&e, &bucket, &c.user_id).await.failed, 1);
    *bucket.fail.lock().unwrap() = false;
    let deletes = bucket.deletes.load(Ordering::SeqCst);

    let early = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!((early.unsettled, early.deleted), (1, 0));
    assert_eq!(
        bucket.deletes.load(Ordering::SeqCst),
        deletes,
        "no request was sent"
    );
    assert!(bucket.has(&key));
    assert_eq!(released(&e, &c.user_id).await, vec![key.clone()]);
    let refused = svc
        .commit(&c, "b.txt", &sha(1), bucket.size, "", Some(0))
        .await
        .unwrap_err();
    assert_eq!(refused, SharedError::ObjectMissing);

    age_mark(&e, &c.user_id, DELETE_SETTLE_SECS + 1).await;
    let late = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!(late.deleted, 1, "the settled mark's sweep: {late:?}");
    assert!(!bucket.has(&key));
    assert_eq!(released(&e, &c.user_id).await, Vec::<String>::new());
}

/// An early return of `discard_release` frees the user's lock before it returns: the next key of
/// the same user, in the same run, is not found `Busy` by its own predecessor (#1455).
#[tokio::test]
async fn an_unsettled_key_does_not_hold_the_users_lock_against_the_next_key() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    for (n, path) in [(1, "a.txt"), (2, "b.txt")] {
        write_object(&bucket, &c, n);
        svc.commit(&c, path, &sha(n), bucket.size, "", Some(0))
            .await
            .unwrap();
        svc.delete(&c, path, Some(1)).await.unwrap();
    }
    age(&e, &c.user_id, RELEASE_WINDOW_SECS + 60).await;
    // The first key to be tried carries a fresh mark (an earlier unclear attempt), so it is
    // `Unsettled` and returns early; the second is clean and due.
    let (first, second) = (key_of(&c, 1), key_of(&c, 2));
    let mut tx = scoped(&e.admin, "platform_api_files", &c.user_id).await;
    sqlx::query(
        "UPDATE computer.shared_object_release SET delete_attempted_at = clock_timestamp(), \
         delete_after = delete_after - interval '1 hour' \
         WHERE user_id = $1::text AND object_key = $2",
    )
    .bind(&c.user_id)
    .bind(&first)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let report = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!((report.unsettled, report.deleted), (1, 1), "{report:?}");
    assert!(bucket.has(&first) && !bucket.has(&second));
    assert_eq!(released(&e, &c.user_id).await, vec![first]);
}

#[tokio::test]
async fn a_user_with_a_busy_lock_is_skipped_and_the_sweep_does_not_wait() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await;
    svc.delete(&c, "a.txt", Some(1)).await.unwrap();
    age(&e, &c.user_id, RELEASE_WINDOW_SECS + 60).await;

    // Another writer of this user holds the lock.
    let mut writer = scoped(&e.admin, "platform_api_files", &c.user_id).await;
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('shared_file_quota:' || $1::text, 0))",
    )
    .bind(&c.user_id)
    .execute(&mut *writer)
    .await
    .unwrap();
    let key = key_of(&c, 1);
    let busy = tokio::time::timeout(
        Duration::from_secs(10),
        e.store
            .discard_release(&c.user_id, &key, bucket.as_ref(), 0),
    )
    .await
    .expect("must not wait for the lock")
    .unwrap();
    assert_eq!(busy, Discarded::Busy);
    assert_eq!(bucket.deletes.load(Ordering::SeqCst), 0);
    writer.rollback().await.unwrap();
    assert_eq!(released(&e, &c.user_id).await, vec![key]);
}

#[tokio::test]
async fn a_key_outside_the_users_prefix_is_refused_before_any_object_call() {
    let Some(e) = env().await else { return };
    let (user, other) = (ulid(), ulid());
    let bucket = Bucket::new(10);
    for key in [
        format!("shared/{other}/a/{}", sha(1)),
        format!("{other}/{}", ulid()),
        format!("step-checkpoints/{}", sha(1)),
        format!("shared/{user}/../{other}/x"),
        format!("{user}/"),
    ] {
        let err = e
            .store
            .discard_release(&user, &key, &bucket, 0)
            .await
            .unwrap_err();
        assert_eq!(err, SharedError::Invalid("key_outside_prefix"), "{key}");
    }
    assert_eq!(bucket.deletes.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn only_users_with_a_due_release_are_listed_and_only_their_own_keys_are_scanned() {
    let Some(e) = env().await else { return };
    let (a, b) = (caller(&e).await, caller(&e).await);
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    for c in [&a, &b] {
        write(&svc, &bucket, c, 1, Some(0)).await;
        svc.delete(c, "a.txt", Some(1)).await.unwrap();
    }
    age(&e, &a.user_id, RELEASE_WINDOW_SECS + 60).await;

    let users = e.store.users_with_due_releases(1_000).await.unwrap();
    assert!(
        users.contains(&a.user_id) && !users.contains(&b.user_id),
        "{users:?}"
    );
    assert_eq!(
        e.store.due_releases(&a.user_id, 10).await.unwrap(),
        vec![key_of(&a, 1)]
    );
    assert_eq!(
        e.store.due_releases(&b.user_id, 10).await.unwrap(),
        Vec::<String>::new()
    );
}

#[tokio::test]
async fn a_commit_that_waits_on_the_sweep_finds_the_object_gone_and_writes_no_row() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let (entered, go) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let mut gated = Bucket::new(10);
    gated.gate = Some((entered.clone(), go.clone()));
    let bucket = Arc::new(gated);
    let svc = Arc::new(files(&e, &bucket));
    write(&svc, &bucket, &c, 1, Some(0)).await;
    svc.delete(&c, "a.txt", Some(1)).await.unwrap();
    age(&e, &c.user_id, RELEASE_WINDOW_SECS + 60).await;

    let key = key_of(&c, 1);
    let discard = tokio::spawn({
        let (store, bucket) = (e.store.clone(), bucket.clone());
        let (user, key) = (c.user_id.clone(), key.clone());
        async move { store.discard_release(&user, &key, bucket.as_ref(), 0).await }
    });
    entered.notified().await; // inside delete_object, holding lock_user
    let commit = tokio::spawn({
        let (svc, c) = (svc.clone(), c.clone());
        async move { svc.commit(&c, "b.txt", &sha(1), 10, "", Some(0)).await }
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!commit.is_finished(), "the commit waits for lock_user");

    go.notify_one();
    assert_eq!(discard.await.unwrap().unwrap(), Discarded::Deleted);
    assert_eq!(
        commit.await.unwrap().unwrap_err(),
        SharedError::ObjectMissing
    );
    assert!(!bucket.has(&key));
    let live = svc.changes(&c, "", 0).await.unwrap();
    assert!(
        live.files.iter().all(|(ch, _)| ch.deleted),
        "no live row points at the deleted object"
    );
}

// ---- R10 of #1430: one test per writer path, each at the window minus and plus a minute. ----

/// The files tool's write: a new object under `shared/<user>/<ulid>` replaces the stored file at
/// `a.txt` (`FileStore::write`, the call `files@1:write` makes). Returns what the tool would
/// discard inline.
async fn tool_overwrite(e: &Env, bucket: &Bucket, c: &Caller) -> Option<String> {
    let key = format!("shared/{}/{}", c.user_id, ulid());
    bucket.keys.lock().unwrap().insert(key.clone());
    let write = FileWrite {
        path: "a.txt".into(),
        folder: String::new(),
        object_key: key,
        sha256: sha(9),
        size_bytes: 4,
        content_type: "text/plain".into(),
        expected_version: None,
        folder_quota: 1_000_000,
        user_quota: 1_000_000,
    };
    e.store.write(c, &write).await.unwrap().discard
}

/// A content-addressed file made by VM sync, then dropped by the files tool (overwritten, or
/// removed with `remove`). The inline discard skips such a key, so only the window protects it:
/// still there at the window minus a minute, gone at the window plus a minute.
async fn content_addressed_file_dropped_by_the_files_tool(remove: bool) {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await;
    let ca = key_of(&c, 1);

    let discard = if remove {
        e.store.remove(&c, "a.txt", None).await.unwrap().discard
    } else {
        tool_overwrite(&e, &bucket, &c).await
    };
    assert_eq!(
        discard, None,
        "no inline discard of a content-addressed key"
    );
    assert_eq!(bucket.deletes.load(Ordering::SeqCst), 0);
    assert!(
        released(&e, &c.user_id).await.contains(&ca),
        "a release row for it"
    );

    age(&e, &c.user_id, RELEASE_WINDOW_SECS - 60).await;
    let early = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!((early.users, early.deleted, early.kept), (0, 0, 0));
    assert!(bucket.has(&ca));
    assert!(released(&e, &c.user_id).await.contains(&ca));
    // The window is checked again per key, not only when the users are listed.
    assert_eq!(
        e.store.due_releases(&c.user_id, 50).await.unwrap(),
        Vec::<String>::new()
    );
    let now = computer_runtime::clock::Clock::now_secs(e.clock.as_ref());
    assert_eq!(
        e.store
            .discard_release(&c.user_id, &ca, bucket.as_ref(), now)
            .await
            .unwrap(),
        Discarded::NotDue
    );
    assert!(bucket.has(&ca));

    age(&e, &c.user_id, 120).await;
    let late = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!((late.deleted, late.failed, late.refused), (1, 0, 0));
    assert_eq!(bucket.deletes.load(Ordering::SeqCst), 1);
    assert!(!bucket.has(&ca), "gone at the window plus a minute");
    assert!(!released(&e, &c.user_id).await.contains(&ca));
}

#[tokio::test]
async fn t1_a_files_tool_overwrite_of_a_vm_synced_file_keeps_the_object_for_the_window() {
    content_addressed_file_dropped_by_the_files_tool(false).await;
}

#[tokio::test]
async fn t2_a_files_tool_delete_of_a_vm_synced_file_keeps_the_object_for_the_window() {
    content_addressed_file_dropped_by_the_files_tool(true).await;
}

/// The sweep, listing only `user`, with `extra` added to the keys it finds due: a row the
/// database would refuse to hold, as a bug elsewhere might leave one.
struct WithExtraKey<'a>(OnlyUser<'a>, String);

#[async_trait]
impl ReleaseStore for WithExtraKey<'_> {
    async fn users_with_due_releases(&self, limit: i64) -> Result<Vec<String>, SharedError> {
        self.0.users_with_due_releases(limit).await
    }
    async fn due_releases(&self, user_id: &str, limit: i64) -> Result<Vec<String>, SharedError> {
        let mut keys = self.0.due_releases(user_id, limit).await?;
        keys.push(self.1.clone());
        Ok(keys)
    }
    async fn discard_release(
        &self,
        user_id: &str,
        key: &str,
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<Discarded, SharedError> {
        self.0.discard_release(user_id, key, objects, now).await
    }
}

/// The platform API's release statement (`RELEASE_SQL`, `packages/db/src/shared-files-core.ts`,
/// `recordRelease`), copied verbatim: nothing in Rust writes `<user>/<ulid>` keys.
const WEB_RELEASE_SQL: &str =
    "INSERT INTO computer.shared_object_release (user_id, object_key, released_at)
  VALUES ($1, $2, clock_timestamp())
  ON CONFLICT (user_id, object_key) DO UPDATE
    SET released_at = EXCLUDED.released_at, delete_after = EXCLUDED.delete_after";

/// Releases `key` as the web writer does, in a transaction as `platform_api_files`.
async fn web_release(e: &Env, user: &str, key: &str) {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    sqlx::query(WEB_RELEASE_SQL)
        .bind(user)
        .bind(key)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn t5_a_web_key_is_kept_at_the_window_minus_a_minute_and_swept_at_the_window_plus_a_minute() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let web_key = format!("{}/{}", c.user_id, ulid());
    bucket.keys.lock().unwrap().insert(web_key.clone());
    web_release(&e, &c.user_id, &web_key).await;
    assert_eq!(released(&e, &c.user_id).await, vec![web_key.clone()]);

    age(&e, &c.user_id, RELEASE_WINDOW_SECS - 60).await;
    let early = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!((early.users, early.deleted, early.refused), (0, 0, 0));
    assert!(bucket.has(&web_key));
    assert_eq!(released(&e, &c.user_id).await, vec![web_key.clone()]);

    age(&e, &c.user_id, 120).await;
    let late = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!((late.deleted, late.failed, late.refused), (1, 0, 0));
    assert!(!bucket.has(&web_key));
    assert_eq!(released(&e, &c.user_id).await, Vec::<String>::new());
}

#[tokio::test]
async fn t5_another_users_web_key_is_refused_and_never_reaches_the_store() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let other_key = format!("{}/{}", ulid(), ulid());
    bucket.keys.lock().unwrap().insert(other_key.clone());

    // The table refuses such a row to begin with (migration 0305's CHECK) ...
    let mut tx = scoped(&e.admin, "platform_api_files", &c.user_id).await;
    let insert = sqlx::query(WEB_RELEASE_SQL)
        .bind(&c.user_id)
        .bind(&other_key)
        .execute(&mut *tx)
        .await;
    assert!(insert.is_err(), "the key of another user is not accepted");
    tx.rollback().await.unwrap();

    // ... and the sweep refuses it too if one ever came back from the store.
    let own = format!("{}/{}", c.user_id, ulid());
    bucket.keys.lock().unwrap().insert(own.clone());
    web_release(&e, &c.user_id, &own).await;
    age(&e, &c.user_id, RELEASE_WINDOW_SECS + 60).await;
    let report = sweep_releases(
        &WithExtraKey(OnlyUser(e.store.as_ref(), &c.user_id), other_key.clone()),
        bucket.as_ref(),
        e.clock.as_ref(),
        SweepLimits::default(),
    )
    .await
    .unwrap();
    assert_eq!((report.refused, report.deleted), (1, 1));
    assert!(
        bucket.has(&other_key),
        "the other user's object was not touched"
    );
    assert_eq!(
        bucket.deletes.load(Ordering::SeqCst),
        1,
        "only the user's own key"
    );
}

#[tokio::test]
async fn t9_an_overwrite_releases_a_key_another_path_still_uses_and_the_sweep_keeps_the_object() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await;
    // The same bytes at a second path: both rows hold the one object.
    svc.commit(&c, "b.txt", &sha(1), 10, "", Some(0))
        .await
        .unwrap();
    write(&svc, &bucket, &c, 2, Some(1)).await; // a.txt moves on to other bytes
    let shared = key_of(&c, 1);
    assert_eq!(released(&e, &c.user_id).await, vec![shared.clone()]);

    age(&e, &c.user_id, RELEASE_WINDOW_SECS - 60).await;
    let early = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!((early.users, early.deleted, early.kept), (0, 0, 0));

    age(&e, &c.user_id, 120).await;
    let late = sweep(&e, &bucket, &c.user_id).await;
    assert_eq!((late.kept, late.deleted), (1, 0));
    assert!(bucket.has(&shared), "b.txt still points at it");
    assert_eq!(bucket.deletes.load(Ordering::SeqCst), 0);
    assert_eq!(released(&e, &c.user_id).await, Vec::<String>::new());
}

/// Whether nobody holds the user's quota lock: tried from another connection, so a transaction
/// that returned early and was only dropped (a pooled sqlx transaction rolls back later) shows
/// up as `false`.
async fn lock_is_free(e: &Env, user: &str) -> bool {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    let free: bool = sqlx::query_scalar(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('shared_file_quota:' || $1::text, 0))",
    )
    .bind(user)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    free
}

/// #1461 follow-up: every writer that returns early with the user's lock taken (a stale version,
/// a missing file) must end its transaction, so the user's next lock taker is not told `Busy`.
#[tokio::test]
async fn a_refused_write_of_any_writer_leaves_the_users_lock_free() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Arc::new(Bucket::new(10));
    let svc = files(&e, &bucket);
    write(&svc, &bucket, &c, 1, Some(0)).await; // a.txt at version 1
    write_object(&bucket, &c, 2);
    let user = c.user_id.as_str();

    let err = svc
        .commit(&c, "a.txt", &sha(2), bucket.size, "", Some(7))
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::VersionConflict, "commit");
    assert!(lock_is_free(&e, user).await, "commit left the lock held");

    let err = svc.rename(&c, "nope.txt", "b.txt", None).await.unwrap_err();
    assert_eq!(err, SharedError::NotFound, "rename");
    assert!(lock_is_free(&e, user).await, "rename left the lock held");

    let err = svc.delete(&c, "nope.txt", None).await.unwrap_err();
    assert_eq!(err, SharedError::NotFound, "remove");
    assert!(lock_is_free(&e, user).await, "remove left the lock held");

    let err = svc
        .put(&c, "a.txt", &sha(2), bucket.size, "", Some(7))
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::VersionConflict, "check_write");
    assert!(
        lock_is_free(&e, user).await,
        "check_write left the lock held"
    );

    let stale = FileWrite {
        path: "a.txt".into(),
        folder: String::new(),
        object_key: format!("shared/{user}/{}", ulid()),
        sha256: sha(9),
        size_bytes: 4,
        content_type: "text/plain".into(),
        expected_version: Some(7),
        folder_quota: 1_000_000,
        user_quota: 1_000_000,
    };
    let err = e.store.write(&c, &stale).await.map(|_| ()).unwrap_err();
    assert_eq!(err, SharedError::VersionConflict, "files write");
    assert!(
        lock_is_free(&e, user).await,
        "files write left the lock held"
    );

    let err = e
        .store
        .remove(&c, "nope.txt", None)
        .await
        .map(|_| ())
        .unwrap_err();
    assert_eq!(err, SharedError::NotFound, "files remove");
    assert!(
        lock_is_free(&e, user).await,
        "files remove left the lock held"
    );
}

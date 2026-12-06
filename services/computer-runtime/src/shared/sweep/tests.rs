//! The sweep against an in-memory store that follows the contract of [`ReleaseStore`]: the real
//! one (`pg/sweep.rs`) is covered by `tests/shared/sweep.rs` against Postgres.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

use super::*;
use crate::clock::FakeClock;
use crate::shared::{ensure_object, DeleteFailure, ReleaseHealth};

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const T0: i64 = 1_000_000;

fn key(n: u8) -> String {
    format!("shared/{USER}/01ARZ3NDEKTSV4RRFFQ69G5FAX/{n:02x}")
}

#[derive(Default)]
struct State {
    /// `(user, key)` of every live shared file.
    refs: Vec<(String, String)>,
    /// `(user, key, delete_after)` of every release row.
    releases: Vec<(String, String, i64)>,
    /// `(user, key, at)` of every release row marked `delete_attempted_at`.
    attempted: Vec<(String, String, i64)>,
}

/// `computer.shared_file` and `computer.shared_object_release` with the per-user lock.
struct MemRelease {
    clock: Arc<FakeClock>,
    state: Mutex<State>,
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    discards: AtomicUsize,
    /// What `release_health` answers; `Err` makes it fail, `None` is a store that cannot tell.
    health: Mutex<Option<Result<ReleaseHealth, ()>>>,
}

impl MemRelease {
    fn new(clock: Arc<FakeClock>) -> Self {
        Self {
            clock,
            state: Mutex::default(),
            locks: Mutex::default(),
            discards: AtomicUsize::new(0),
            health: Mutex::new(None),
        }
    }

    fn lock_of(&self, user: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.locks
            .lock()
            .unwrap()
            .entry(user.to_string())
            .or_default()
            .clone()
    }

    /// A release at the clock's time: the window runs from the last one.
    fn release(&self, user: &str, key: &str) {
        let due = self.clock.now_secs() + RELEASE_WINDOW_SECS;
        let mut s = self.state.lock().unwrap();
        s.releases.retain(|(u, k, _)| !(u == user && k == key));
        s.attempted.retain(|(u, k, _)| !(u == user && k == key));
        s.releases.push((user.into(), key.into(), due));
    }

    /// A row that references `key`, with no check.
    fn reference(&self, user: &str, key: &str) {
        self.state
            .lock()
            .unwrap()
            .refs
            .push((user.into(), key.into()));
    }

    /// What a VM commit does: under the user's lock, the object must exist before a row points
    /// at it (`ensure_object`, as `PgStore::commit` does).
    async fn commit(
        &self,
        user: &str,
        key: &str,
        objects: &dyn ObjectStore,
    ) -> Result<(), SharedError> {
        let lock = self.lock_of(user);
        let _held = lock.lock().await;
        let marked = {
            let s = self.state.lock().unwrap();
            s.attempted.iter().any(|(u, k, _)| u == user && k == key)
                && !s.refs.iter().any(|(u, k)| u == user && k == key)
        };
        if marked {
            return Err(SharedError::ObjectMissing);
        }
        ensure_object(objects, key, 1, self.clock.now_secs()).await?;
        self.reference(user, key);
        Ok(())
    }

    fn releases_of(&self, user: &str) -> Vec<String> {
        let s = self.state.lock().unwrap();
        s.releases
            .iter()
            .filter(|(u, _, _)| u == user)
            .map(|(_, k, _)| k.clone())
            .collect()
    }

    fn due(&self, user: Option<&str>, limit: i64) -> Vec<(String, String)> {
        let now = self.clock.now_secs();
        let s = self.state.lock().unwrap();
        let mut due: Vec<_> = s
            .releases
            .iter()
            .filter(|(u, _, at)| *at <= now && user.is_none_or(|x| x == u))
            .cloned()
            .collect();
        due.sort_by_key(|(_, _, at)| *at);
        due.into_iter()
            .map(|(u, k, _)| (u, k))
            .take(usize::try_from(limit).unwrap_or(0))
            .collect()
    }
}

#[async_trait]
impl ReleaseStore for MemRelease {
    async fn release_health(
        &self,
        mark_age_secs: i64,
    ) -> Result<Option<ReleaseHealth>, SharedError> {
        assert_eq!(
            mark_age_secs, MARK_ALERT_SECS,
            "the alert age is the constant"
        );
        match *self.health.lock().unwrap() {
            None => Ok(None),
            Some(Ok(h)) => Ok(Some(h)),
            Some(Err(())) => Err(SharedError::Backend("database down".into())),
        }
    }

    async fn users_with_due_releases(&self, limit: i64) -> Result<Vec<String>, SharedError> {
        let mut users = Vec::new();
        for (u, _) in self.due(None, i64::MAX) {
            if !users.contains(&u) {
                users.push(u);
            }
        }
        users.truncate(usize::try_from(limit).unwrap_or(0));
        Ok(users)
    }

    async fn due_releases(&self, user_id: &str, limit: i64) -> Result<Vec<String>, SharedError> {
        Ok(self
            .due(Some(user_id), limit)
            .into_iter()
            .map(|(_, k)| k)
            .collect())
    }

    async fn discard_release(
        &self,
        user_id: &str,
        key: &str,
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<Discarded, SharedError> {
        self.discards.fetch_add(1, Ordering::SeqCst);
        if !key_belongs_to(user_id, key) {
            return Err(SharedError::Invalid("key_outside_prefix"));
        }
        let lock = self.lock_of(user_id);
        let Ok(_held) = lock.try_lock() else {
            return Ok(Discarded::Busy);
        };
        if !self
            .due(Some(user_id), i64::MAX)
            .iter()
            .any(|(_, k)| k == key)
        {
            return Ok(Discarded::NotDue);
        }
        let drop_row = |s: &mut State| {
            s.releases.retain(|(u, k, _)| !(u == user_id && k == key));
            s.attempted.retain(|(u, k, _)| !(u == user_id && k == key));
        };
        let referenced = self
            .state
            .lock()
            .unwrap()
            .refs
            .iter()
            .any(|(u, k)| u == user_id && k == key);
        if referenced {
            drop_row(&mut self.state.lock().unwrap());
            return Ok(Discarded::StillReferenced);
        }
        let now_s = self.clock.now_secs();
        let before = self
            .state
            .lock()
            .unwrap()
            .attempted
            .iter()
            .find(|(u, k, _)| u == user_id && k == key)
            .map(|(_, _, at)| *at);
        if before.is_some_and(|at| at > now_s - DELETE_SETTLE_SECS) {
            return Ok(Discarded::Unsettled);
        }
        // The mark is written, as the real store does, before the request is sent.
        {
            let mut s = self.state.lock().unwrap();
            s.attempted.retain(|(u, k, _)| !(u == user_id && k == key));
            s.attempted.push((user_id.into(), key.into(), now_s));
        }
        // The lock is held across the delete: `_held` lives to the end of the function.
        match objects.try_delete_object(key, now).await {
            Ok(()) => {}
            Err(DeleteFailure::Refused(e)) => {
                if before.is_none() {
                    let mut s = self.state.lock().unwrap();
                    s.attempted.retain(|(u, k, _)| !(u == user_id && k == key));
                }
                return Err(SharedError::Backend(e));
            }
            Err(DeleteFailure::Unclear(e)) => return Err(SharedError::Backend(e)),
        }
        drop_row(&mut self.state.lock().unwrap());
        Ok(Discarded::Deleted)
    }
}

/// An object store of one-byte objects. `fail` makes every delete fail; with `gate`, a delete
/// announces itself and waits to be let go.
#[derive(Default)]
struct Bucket {
    objects: Mutex<HashSet<String>>,
    deleted: Mutex<Vec<String>>,
    fail: Mutex<bool>,
    /// Deletes of these keys fail (500) while the others work.
    fail_keys: Mutex<HashSet<String>>,
    /// Every delete is refused for good (a 403), not left unclear.
    refuse: Mutex<bool>,
    gate: Option<(Arc<Notify>, Arc<Notify>)>,
    /// What `bucket_versioning` answers; `None` is an unversioned bucket.
    versioning: Option<BucketVersioning>,
    /// Makes `bucket_versioning` fail, as a store that denies `s3:GetBucketVersioning` does.
    versioning_fails: bool,
}

impl Bucket {
    fn with(keys: &[String]) -> Self {
        Self {
            objects: Mutex::new(keys.iter().cloned().collect()),
            ..Self::default()
        }
    }

    fn has(&self, key: &str) -> bool {
        self.objects.lock().unwrap().contains(key)
    }
}

#[async_trait]
impl ObjectStore for Bucket {
    fn put_url(&self, _: &str, _: &str, _: i64, _: i64) -> Result<String, String> {
        Err("unused".into())
    }
    fn get_url(&self, key: &str, _: i64) -> String {
        key.into()
    }
    async fn size(&self, key: &str, _: i64) -> Result<Option<i64>, String> {
        Ok(self.has(key).then_some(1))
    }
    async fn try_delete_object(&self, key: &str, now: i64) -> Result<(), DeleteFailure> {
        if *self.refuse.lock().unwrap() {
            return Err(DeleteFailure::Refused("object store answered 403".into()));
        }
        self.delete_object(key, now)
            .await
            .map_err(DeleteFailure::Unclear)
    }

    async fn bucket_versioning(&self, _: i64) -> Result<BucketVersioning, String> {
        if self.versioning_fails {
            return Err("object store answered 403 Forbidden".into());
        }
        Ok(self.versioning.unwrap_or(BucketVersioning::Unversioned))
    }
    async fn delete_object(&self, key: &str, _: i64) -> Result<(), String> {
        if let Some((entered, go)) = &self.gate {
            entered.notify_one();
            go.notified().await;
        }
        if *self.fail.lock().unwrap() || self.fail_keys.lock().unwrap().contains(key) {
            return Err("object store answered 500".into());
        }
        self.objects.lock().unwrap().remove(key);
        self.deleted.lock().unwrap().push(key.into());
        Ok(())
    }
}

fn setup() -> (Arc<FakeClock>, Arc<MemRelease>) {
    let clock = Arc::new(FakeClock::new(T0));
    (clock.clone(), Arc::new(MemRelease::new(clock)))
}

async fn run(store: &MemRelease, bucket: &Bucket, clock: &FakeClock) -> SweepReport {
    sweep_releases(store, bucket, clock, SweepLimits::default())
        .await
        .unwrap()
}

/// A store that has an object due for deletion, and a bucket answering as `bucket` is set up.
async fn sweep_with(bucket: Bucket) -> (Result<SweepReport, SharedError>, Bucket, Arc<MemRelease>) {
    let (clock, store) = setup();
    bucket.objects.lock().unwrap().insert(key(1));
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);
    let out = sweep_releases(
        store.as_ref(),
        &bucket,
        clock.as_ref(),
        SweepLimits::default(),
    )
    .await;
    (out, bucket, store)
}

#[tokio::test]
async fn a_versioned_or_suspended_bucket_refuses_the_run_and_deletes_nothing() {
    for state in [BucketVersioning::Enabled, BucketVersioning::Suspended] {
        let bucket = Bucket {
            versioning: Some(state),
            ..Bucket::default()
        };
        let (out, bucket, store) = sweep_with(bucket).await;
        let err = out.expect_err("the run must be refused");
        assert!(matches!(err, SharedError::Backend(_)), "{err}");
        assert!(bucket.has(&key(1)), "{state:?}: the object stays");
        assert!(bucket.deleted.lock().unwrap().is_empty());
        assert_eq!(
            store.releases_of(USER),
            vec![key(1)],
            "{state:?}: the row stays"
        );
        assert_eq!(store.discards.load(Ordering::SeqCst), 0, "{state:?}");
    }
}

#[tokio::test]
async fn a_failed_versioning_check_refuses_the_run_and_deletes_nothing() {
    let bucket = Bucket {
        versioning_fails: true,
        ..Bucket::default()
    };
    let (out, bucket, store) = sweep_with(bucket).await;
    let err = out.expect_err("the run must be refused");
    // The message names neither the failure of the store nor any key.
    assert_eq!(
        err.to_string(),
        "shared files backend: sweep refused: bucket versioning could not be checked"
    );
    assert!(bucket.has(&key(1)));
    assert_eq!(store.releases_of(USER), vec![key(1)]);
    assert_eq!(store.discards.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn an_unversioned_bucket_is_swept() {
    let (out, bucket, _) = sweep_with(Bucket::default()).await;
    assert_eq!(out.unwrap().deleted, 1);
    assert!(!bucket.has(&key(1)));
}

#[tokio::test]
async fn a_store_that_does_not_support_the_check_refuses_the_run() {
    struct NoCheck;
    #[async_trait]
    impl ObjectStore for NoCheck {
        fn put_url(&self, _: &str, _: &str, _: i64, _: i64) -> Result<String, String> {
            Err("unused".into())
        }
        fn get_url(&self, key: &str, _: i64) -> String {
            key.into()
        }
        async fn size(&self, _: &str, _: i64) -> Result<Option<i64>, String> {
            Ok(Some(1))
        }
    }
    let (clock, store) = setup();
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);
    let out = sweep_releases(
        store.as_ref(),
        &NoCheck,
        clock.as_ref(),
        SweepLimits::default(),
    )
    .await;
    assert!(out.is_err());
    assert_eq!(store.releases_of(USER), vec![key(1)]);
}

#[test]
fn the_window_is_seven_days() {
    assert_eq!(RELEASE_WINDOW_SECS, 604_800);
}

#[test]
fn a_key_belongs_to_its_own_user_only() {
    let own = [
        format!("shared/{USER}/agent/abc"),
        format!("shared/{USER}/01ARZ3NDEKTSV4RRFFQ69G5FAX"),
        format!("{USER}/01ARZ3NDEKTSV4RRFFQ69G5FAX"),
    ];
    for k in &own {
        assert!(key_belongs_to(USER, k), "{k}");
        assert!(!key_belongs_to(OTHER, k), "{k}");
    }
    let refused = [
        String::new(),
        USER.to_string(),
        format!("{USER}/"),
        format!("shared/{USER}/"),
        format!("shared/{USER}"),
        format!("{USER}x/a"),
        format!("{OTHER}/{USER}/a"),
        format!("shared/{OTHER}/a"),
        format!("step-checkpoints/{USER}/a"),
        format!("{USER}/../{OTHER}/a"),
        format!("shared/{USER}/./a"),
        format!("shared/{USER}/a//b"),
        format!("/shared/{USER}/a"),
        format!("shared/{USER}/a/.."),
    ];
    for k in &refused {
        assert!(!key_belongs_to(USER, k), "{k:?}");
    }
    assert!(!key_belongs_to("", "/a"));
    assert!(!key_belongs_to("a/b", "a/b/c"), "a user id is one segment");
}

#[tokio::test]
async fn an_object_goes_after_the_window_and_not_before() {
    let (clock, store) = setup();
    let bucket = Bucket::with(&[key(1)]);
    store.release(USER, &key(1));

    clock.advance(RELEASE_WINDOW_SECS - 1);
    let early = run(&store, &bucket, &clock).await;
    assert_eq!(early, SweepReport::default());
    assert!(bucket.has(&key(1)), "one second before the window");
    assert_eq!(store.releases_of(USER), vec![key(1)]);

    clock.advance(2);
    let late = run(&store, &bucket, &clock).await;
    assert_eq!((late.users, late.deleted), (1, 1));
    assert!(!bucket.has(&key(1)), "one second after the window");
    assert_eq!(store.releases_of(USER), Vec::<String>::new());
}

#[tokio::test]
async fn a_second_release_restarts_the_window() {
    let (clock, store) = setup();
    let bucket = Bucket::with(&[key(1)]);
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS - 10);
    store.release(USER, &key(1));
    clock.advance(20);
    assert_eq!(run(&store, &bucket, &clock).await.deleted, 0);
    assert!(bucket.has(&key(1)));
    clock.advance(RELEASE_WINDOW_SECS);
    assert_eq!(run(&store, &bucket, &clock).await.deleted, 1);
}

#[tokio::test]
async fn a_key_referenced_again_keeps_its_object_and_loses_its_release_row() {
    let (clock, store) = setup();
    let bucket = Bucket::with(&[key(1), key(2)]);
    store.release(USER, &key(1));
    store.release(USER, &key(2));
    store.reference(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);

    let report = run(&store, &bucket, &clock).await;
    assert_eq!((report.kept, report.deleted), (1, 1));
    assert!(bucket.has(&key(1)), "still referenced");
    assert!(!bucket.has(&key(2)));
    assert_eq!(store.releases_of(USER), Vec::<String>::new());
    assert_eq!(*bucket.deleted.lock().unwrap(), vec![key(2)]);
}

#[tokio::test]
async fn a_delete_error_keeps_the_row_and_the_next_run_deletes() {
    let (clock, store) = setup();
    let bucket = Bucket::with(&[key(1), key(2)]);
    store.release(USER, &key(1));
    store.release(USER, &key(2));
    clock.advance(RELEASE_WINDOW_SECS + 1);

    *bucket.fail.lock().unwrap() = true;
    let failed = run(&store, &bucket, &clock).await;
    // Both keys are tried: one failure does not stop the user's other keys (F3).
    assert_eq!((failed.failed, failed.deleted), (2, 0));
    assert!(bucket.has(&key(1)) && bucket.has(&key(2)));
    assert_eq!(
        store.releases_of(USER).len(),
        2,
        "no row is dropped on an error"
    );

    *bucket.fail.lock().unwrap() = false;
    clock.advance(DELETE_SETTLE_SECS + 1);
    let retried = run(&store, &bucket, &clock).await;
    assert_eq!(retried.deleted, 2);
    assert!(!bucket.has(&key(1)) && !bucket.has(&key(2)));
    assert_eq!(store.releases_of(USER), Vec::<String>::new());
}

#[tokio::test]
async fn an_object_already_gone_still_loses_its_release_row() {
    let (clock, store) = setup();
    let bucket = Bucket::default();
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);
    assert_eq!(run(&store, &bucket, &clock).await.deleted, 1);
    assert_eq!(store.releases_of(USER), Vec::<String>::new());
}

#[tokio::test]
async fn a_key_outside_the_users_prefix_is_refused_before_any_store_or_object_call() {
    let (clock, store) = setup();
    let foreign = format!("shared/{OTHER}/agent/aa");
    let bucket = Bucket::with(&[foreign.clone(), key(1)]);
    // What the database constraint makes impossible: a row of USER naming another tenant's key.
    store.release(USER, &foreign);
    store.release(USER, "step-checkpoints/aa");
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);

    let report = run(&store, &bucket, &clock).await;
    assert_eq!((report.refused, report.deleted), (2, 1));
    assert_eq!(
        store.discards.load(Ordering::SeqCst),
        1,
        "only the own key reached the store"
    );
    assert!(bucket.has(&foreign), "another tenant's object is untouched");
    assert_eq!(*bucket.deleted.lock().unwrap(), vec![key(1)]);

    // The store refuses on its own too, whatever its caller checked.
    let err = store
        .discard_release(USER, &foreign, &bucket, 0)
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::Invalid("key_outside_prefix"));
    assert!(bucket.has(&foreign));
}

#[tokio::test]
async fn a_busy_user_is_skipped_without_waiting() {
    let (clock, store) = setup();
    let bucket = Bucket::with(&[key(1)]);
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);

    let lock = store.lock_of(USER);
    let _writer = lock.lock().await;
    let report = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        run(&store, &bucket, &clock),
    )
    .await
    .expect("the sweep must not queue behind a writer");
    assert_eq!((report.busy, report.deleted), (1, 0));
    assert!(bucket.has(&key(1)));
    assert_eq!(store.releases_of(USER), vec![key(1)]);
}

#[tokio::test]
async fn a_commit_racing_a_delete_never_leaves_a_row_on_a_missing_object() {
    let (clock, store) = setup();
    let (entered, go) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let bucket = Arc::new(Bucket {
        gate: Some((entered.clone(), go.clone())),
        ..Bucket::with(&[key(1)])
    });
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);

    let sweep = tokio::spawn({
        let (store, bucket, clock) = (store.clone(), bucket.clone(), clock.clone());
        async move { run(&store, &bucket, &clock).await }
    });
    entered.notified().await; // the sweep is inside delete_object, holding the lock
    let commit = tokio::spawn({
        let (store, bucket) = (store.clone(), bucket.clone());
        async move { store.commit(USER, &key(1), bucket.as_ref()).await }
    });
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    assert!(
        !commit.is_finished(),
        "the commit waits for the lock the sweep holds"
    );

    go.notify_one();
    assert_eq!(sweep.await.unwrap().deleted, 1);
    // The commit now takes the lock, finds the object gone and writes no row.
    assert_eq!(commit.await.unwrap(), Err(SharedError::ObjectMissing));
    assert_eq!(
        store.state.lock().unwrap().refs,
        Vec::<(String, String)>::new()
    );
    assert!(!bucket.has(&key(1)));
}

#[tokio::test]
async fn a_commit_that_lands_first_makes_the_sweep_keep_the_object() {
    let (clock, store) = setup();
    let bucket = Bucket::with(&[key(1)]);
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);

    store.commit(USER, &key(1), &bucket).await.unwrap();
    let report = run(&store, &bucket, &clock).await;
    assert_eq!((report.kept, report.deleted), (1, 0));
    assert!(bucket.has(&key(1)));
}

#[tokio::test]
async fn users_are_swept_one_at_a_time_within_their_limits() {
    let (clock, store) = setup();
    let other_key = format!("shared/{OTHER}/agent/aa");
    let mut all: Vec<String> = (0..5).map(key).collect();
    all.push(other_key.clone());
    let bucket = Bucket::with(&all);
    for n in 0..5 {
        store.release(USER, &key(n));
    }
    store.release(OTHER, &other_key);
    clock.advance(RELEASE_WINDOW_SECS + 1);

    let limits = SweepLimits {
        max_keys_per_user: 2,
        ..SweepLimits::default()
    };
    let first = sweep_releases(store.as_ref(), &bucket, clock.as_ref(), limits)
        .await
        .unwrap();
    assert_eq!(
        (first.users, first.deleted),
        (2, 3),
        "two of USER's keys and OTHER's one"
    );
    assert_eq!(store.releases_of(USER).len(), 3);

    let none = SweepLimits {
        deadline: std::time::Duration::ZERO,
        ..SweepLimits::default()
    };
    let idle = sweep_releases(store.as_ref(), &bucket, clock.as_ref(), none)
        .await
        .unwrap();
    assert_eq!(
        (idle.users, idle.deleted),
        (0, 0),
        "an exhausted budget starts nothing"
    );
}

#[tokio::test]
async fn an_unclear_delete_marks_the_row_and_a_commit_treats_the_key_as_missing() {
    let (clock, store) = setup();
    let bucket = Bucket::with(&[key(1)]);
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);

    *bucket.fail.lock().unwrap() = true;
    assert_eq!(run(&store, &bucket, &clock).await.failed, 1);
    assert!(bucket.has(&key(1)), "the object is still there");
    // The object exists, but a late DELETE may still remove it: the commit must not trust it.
    assert_eq!(
        store.commit(USER, &key(1), &bucket).await,
        Err(SharedError::ObjectMissing)
    );
    assert_eq!(store.state.lock().unwrap().refs.len(), 0);

    // A later run gets a clear result: the row and the mark go, and the key can be uploaded again.
    *bucket.fail.lock().unwrap() = false;
    clock.advance(DELETE_SETTLE_SECS + 1);
    assert_eq!(run(&store, &bucket, &clock).await.deleted, 1);
    assert_eq!(store.state.lock().unwrap().attempted.len(), 0);
    *bucket.objects.lock().unwrap() = HashSet::from([key(1)]);
    store.commit(USER, &key(1), &bucket).await.unwrap();
}

#[tokio::test]
async fn a_clear_refusal_marks_nothing_and_the_commit_still_works() {
    let (clock, store) = setup();
    let bucket = Bucket::with(&[key(1)]);
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);

    *bucket.refuse.lock().unwrap() = true;
    assert_eq!(run(&store, &bucket, &clock).await.failed, 1);
    assert_eq!(store.state.lock().unwrap().attempted.len(), 0);
    store.commit(USER, &key(1), &bucket).await.unwrap();
}

#[tokio::test]
async fn a_marked_key_that_is_referenced_again_loses_row_and_mark() {
    let (clock, store) = setup();
    let bucket = Bucket::with(&[key(1)]);
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);
    *bucket.fail.lock().unwrap() = true;
    run(&store, &bucket, &clock).await;

    store.reference(USER, &key(1));
    *bucket.fail.lock().unwrap() = false;
    clock.advance(DELETE_SETTLE_SECS + 1);
    assert_eq!(run(&store, &bucket, &clock).await.kept, 1);
    assert!(bucket.has(&key(1)));
    assert_eq!(store.state.lock().unwrap().attempted.len(), 0);
    assert_eq!(store.releases_of(USER).len(), 0);
}

/// F2 of the #1451 review: a clear result right after an unclear one must not drop the mark, as the
/// earlier DELETE may still arrive within its presign life.
#[tokio::test]
async fn a_clear_result_does_not_clear_a_young_mark() {
    let (clock, store) = setup();
    let bucket = Bucket::with(&[key(1)]);
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);
    *bucket.fail.lock().unwrap() = true;
    assert_eq!(run(&store, &bucket, &clock).await.failed, 1);

    *bucket.fail.lock().unwrap() = false;
    clock.advance(DELETE_SETTLE_SECS - 1);
    let early = run(&store, &bucket, &clock).await;
    assert_eq!((early.unsettled, early.deleted), (1, 0));
    assert!(bucket.has(&key(1)), "nothing was sent");
    assert_eq!(store.releases_of(USER).len(), 1);
    assert_eq!(
        store.commit(USER, &key(1), &bucket).await,
        Err(SharedError::ObjectMissing)
    );

    clock.advance(2);
    assert_eq!(run(&store, &bucket, &clock).await.deleted, 1);
    assert_eq!(store.releases_of(USER), Vec::<String>::new());
}

/// F3: a key the store keeps failing does not hold back the user's other keys.
#[tokio::test]
async fn a_failed_key_does_not_stop_the_users_other_keys() {
    let (clock, store) = setup();
    let bucket = Bucket {
        fail_keys: Mutex::new(HashSet::from([key(1)])),
        ..Bucket::with(&[key(1), key(2), key(3)])
    };
    for n in 1..=3 {
        store.release(USER, &key(n));
    }
    clock.advance(RELEASE_WINDOW_SECS + 1);
    let report = run(&store, &bucket, &clock).await;
    assert_eq!((report.failed, report.deleted), (1, 2));
    assert!(bucket.has(&key(1)) && !bucket.has(&key(2)) && !bucket.has(&key(3)));
}

/// F3: several failures in a row (a store that is down) end the user's run.
#[tokio::test]
async fn a_run_gives_up_on_a_user_after_several_failures_in_a_row() {
    let (clock, store) = setup();
    let keys: Vec<String> = (1..=6).map(key).collect();
    let bucket = Bucket::with(&keys);
    for k in &keys {
        store.release(USER, k);
    }
    clock.advance(RELEASE_WINDOW_SECS + 1);
    *bucket.fail.lock().unwrap() = true;
    assert_eq!(run(&store, &bucket, &clock).await.failed, 3);
}

/// What a test subscriber writes, one text for all lines.
#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Captured {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Captured {
    /// Installs a subscriber for the current thread that ends with the returned guard.
    fn capture(&self) -> tracing::subscriber::DefaultGuard {
        let lines = self.clone();
        let sub = tracing_subscriber::fmt()
            .with_writer(move || lines.clone())
            .with_ansi(false)
            .with_max_level(tracing::Level::INFO);
        tracing::subscriber::set_default(sub.finish())
    }

    fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }
}

/// An S3 client whose endpoint refuses connections: every request fails inside `reqwest`, whose
/// error text names the request URL, a presigned one with the key and the signature.
fn refusing_s3() -> crate::shared::S3Objects {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    crate::shared::S3Objects::new(&crate::presign::S3Config {
        endpoint: format!("http://127.0.0.1:{port}"),
        public_endpoint: None,
        bucket: "bucket-name".into(),
        region: "us-east-1".into(),
        access_key: "ACCESSKEYID".into(),
        secret_key: "SECRETACCESSKEY".into(),
    })
    .unwrap()
}

/// What no log line or error of the sweep may carry: a key (or any part of its path), and what a
/// presigned URL holds.
fn assert_no_key_or_url(text: &str, keys: &[String]) {
    let lower = text.to_lowercase();
    for part in keys.iter().map(String::as_str).chain([
        "shared/",
        "x-amz",
        "signature",
        "accesskeyid",
        "bucket-name",
        "127.0.0.1",
    ]) {
        assert!(!lower.contains(&part.to_lowercase()), "{part:?} in {text}");
    }
}

/// An unversioned bucket whose deletes fail at transport: the version check passes, the delete
/// goes to a real `S3Objects` that cannot connect.
struct UnversionedUnreachable(crate::shared::S3Objects);

#[async_trait]
impl ObjectStore for UnversionedUnreachable {
    fn put_url(&self, _: &str, _: &str, _: i64, _: i64) -> Result<String, String> {
        Err("unused".into())
    }
    fn get_url(&self, key: &str, _: i64) -> String {
        key.into()
    }
    async fn size(&self, _: &str, _: i64) -> Result<Option<i64>, String> {
        Ok(None)
    }
    async fn delete_object(&self, key: &str, now: i64) -> Result<(), String> {
        self.0.delete_object(key, now).await
    }
    async fn try_delete_object(&self, key: &str, now: i64) -> Result<(), DeleteFailure> {
        self.0.try_delete_object(key, now).await
    }
    async fn bucket_versioning(&self, _: i64) -> Result<BucketVersioning, String> {
        Ok(BucketVersioning::Unversioned)
    }
}

#[tokio::test]
async fn a_refused_run_logs_and_returns_no_url() {
    let (clock, store) = setup();
    let keys = [key(1), key(2)];
    for k in &keys {
        store.release(USER, k);
    }
    clock.advance(RELEASE_WINDOW_SECS + 1);

    let logs = Captured::default();
    let guard = logs.capture();
    let s3 = refusing_s3();
    let err = sweep_releases(store.as_ref(), &s3, clock.as_ref(), SweepLimits::default())
        .await
        .unwrap_err();
    drop(guard);

    let err = err.to_string();
    assert!(err.contains("could not be checked"), "{err}");
    assert_no_key_or_url(&err, &keys);
    let text = logs.text();
    assert!(text.contains(" WARN "), "the refusal is logged: {text}");
    assert!(text.contains("bucket versioning unknown"), "{text}");
    assert_no_key_or_url(&text, &keys);
    assert_eq!(store.releases_of(USER).len(), 2, "nothing was touched");
}

#[tokio::test]
async fn a_failed_delete_logs_and_reports_no_key_and_no_url() {
    let (clock, store) = setup();
    let keys = [key(1), key(2)];
    for k in &keys {
        store.release(USER, k);
    }
    clock.advance(RELEASE_WINDOW_SECS + 1);

    let logs = Captured::default();
    let guard = logs.capture();
    let objects = UnversionedUnreachable(refusing_s3());
    let direct = objects.delete_object(&keys[0], clock.now_secs()).await;
    let report = sweep_releases(
        store.as_ref(),
        &objects,
        clock.as_ref(),
        SweepLimits::default(),
    )
    .await
    .unwrap();
    drop(guard);

    let err = direct.unwrap_err();
    assert_no_key_or_url(&err, &keys);
    assert_eq!((report.failed, report.deleted), (2, 0));
    let text = logs.text();
    assert!(text.contains(" WARN "), "the failure is logged: {text}");
    assert!(
        text.contains("discarding a released object failed"),
        "{text}"
    );
    assert_no_key_or_url(&text, &keys);
    assert_eq!(
        store.releases_of(USER).len(),
        2,
        "the rows stay for a retry"
    );
}

#[tokio::test]
async fn the_other_object_calls_fail_without_the_key_or_url_too() {
    let s3 = refusing_s3();
    let k = key(3);
    let keys = [k.clone()];
    assert_no_key_or_url(&s3.size(&k, T0).await.unwrap_err(), &keys);
    assert_no_key_or_url(&s3.get_object(&k, 10, T0).await.unwrap_err(), &keys);
    let put = s3
        .put_object(&k, b"content".to_vec(), "text/plain", T0)
        .await;
    assert_no_key_or_url(&put.unwrap_err(), &keys);
    assert_no_key_or_url(&s3.bucket_versioning(T0).await.unwrap_err(), &keys);
    match s3.try_delete_object(&k, T0).await.unwrap_err() {
        DeleteFailure::Refused(e) | DeleteFailure::Unclear(e) => assert_no_key_or_url(&e, &keys),
    }
}

#[tokio::test]
async fn a_refused_key_and_the_summary_log_no_key() {
    let (clock, store) = setup();
    let foreign = format!("shared/{OTHER}/agent/aa");
    let bucket = Bucket::with(&[foreign.clone(), key(1)]);
    store.release(USER, &foreign);
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);

    let logs = Captured::default();
    let guard = logs.capture();
    let report = run(&store, &bucket, &clock).await;
    drop(guard);

    assert_eq!((report.refused, report.deleted), (1, 1));
    let text = logs.text();
    assert!(
        text.contains("release row outside the user's prefix refused"),
        "{text}"
    );
    assert!(text.contains("shared object sweep finished"), "{text}");
    assert_no_key_or_url(&text, &[foreign, key(1)]);
}

fn health(stale: i64, overdue: i64) -> ReleaseHealth {
    ReleaseHealth {
        release_rows: 7,
        marks_total: 3,
        marks_stale: stale,
        oldest_mark_age_secs: if stale > 0 { MARK_ALERT_SECS + 5 } else { 60 },
        oldest_overdue_age_secs: overdue,
    }
}

/// Runs a sweep with `answer` as the store's health and returns the report and the log text.
async fn run_with_health(
    answer: Option<Result<ReleaseHealth, ()>>,
) -> (Result<SweepReport, SharedError>, String) {
    let (clock, store) = setup();
    *store.health.lock().unwrap() = answer;
    let bucket = Bucket::default();
    let logs = Captured::default();
    let guard = logs.capture();
    let got = sweep_releases(
        store.as_ref(),
        &bucket,
        clock.as_ref(),
        SweepLimits::default(),
    )
    .await;
    drop(guard);
    (got, logs.text())
}

#[tokio::test]
async fn a_healthy_table_is_logged_as_numbers_without_a_warning() {
    let (got, text) = run_with_health(Some(Ok(health(0, 60)))).await;
    assert_eq!(got.unwrap().health, Some(health(0, 60)));
    assert!(text.contains("shared release health"), "{text}");
    assert!(text.contains("release_rows=7"), "{text}");
    assert!(!text.contains(" WARN "), "{text}");
}

#[tokio::test]
async fn a_mark_older_than_a_day_warns_with_counts_only() {
    let (got, text) = run_with_health(Some(Ok(health(2, 60)))).await;
    got.unwrap();
    let warn: Vec<_> = text.lines().filter(|l| l.contains(" WARN ")).collect();
    assert_eq!(warn.len(), 1, "{text}");
    assert!(
        warn[0].contains("shared release mark not cleared"),
        "{text}"
    );
    assert!(warn[0].contains("marks_stale=2"), "{text}");
    assert!(!text.contains("sweep stalled"), "{text}");
    assert_no_key_or_url(&text, &[USER.to_string(), key(1)]);
}

#[tokio::test]
async fn a_release_overdue_for_more_than_two_days_warns_that_the_sweep_stalled() {
    let (_, at_limit) = run_with_health(Some(Ok(health(0, STALL_ALERT_SECS)))).await;
    assert!(
        !at_limit.contains(" WARN "),
        "exactly two days is not yet a stall: {at_limit}"
    );
    let (_, text) = run_with_health(Some(Ok(health(0, STALL_ALERT_SECS + 1)))).await;
    assert!(text.contains("shared release sweep stalled"), "{text}");
    assert!(!text.contains("mark not cleared"), "{text}");
    let (_, both) = run_with_health(Some(Ok(health(1, STALL_ALERT_SECS + 1)))).await;
    assert_eq!(
        both.lines().filter(|l| l.contains(" WARN ")).count(),
        2,
        "{both}"
    );
}

#[tokio::test]
async fn an_unreadable_or_unknown_health_does_not_stop_the_sweep() {
    let (got, text) = run_with_health(Some(Err(()))).await;
    assert_eq!(got.unwrap().health, None);
    assert!(text.contains("shared release health not read"), "{text}");
    let (got, _) = run_with_health(None).await;
    assert_eq!(got.unwrap().health, None);
}

#[tokio::test]
async fn a_sweep_that_refuses_to_run_still_reports_the_health() {
    let (clock, store) = setup();
    *store.health.lock().unwrap() = Some(Ok(health(1, STALL_ALERT_SECS + 1)));
    let bucket = Bucket {
        versioning: Some(BucketVersioning::Enabled),
        ..Bucket::default()
    };
    let logs = Captured::default();
    let guard = logs.capture();
    let got = sweep_releases(
        store.as_ref(),
        &bucket,
        clock.as_ref(),
        SweepLimits::default(),
    )
    .await;
    drop(guard);
    assert!(got.is_err());
    let text = logs.text();
    assert!(
        text.contains("mark not cleared") && text.contains("sweep stalled"),
        "{text}"
    );
    assert!(text.contains("bucket is versioned"), "{text}");
}

/// A store with one object due for deletion, and the bucket that holds it.
fn due_object() -> (Arc<FakeClock>, Arc<MemRelease>, Bucket) {
    let (clock, store) = setup();
    let bucket = Bucket::with(&[key(1)]);
    store.release(USER, &key(1));
    clock.advance(RELEASE_WINDOW_SECS + 1);
    (clock, store, bucket)
}

#[tokio::test]
async fn the_sweep_loop_mode_defaults_to_off_and_names_three_values() {
    assert_eq!(ReleaseSweepMode::default(), ReleaseSweepMode::Off);
    assert_eq!(ReleaseSweepMode::parse("off"), Some(ReleaseSweepMode::Off));
    assert_eq!(ReleaseSweepMode::parse("log"), Some(ReleaseSweepMode::Log));
    assert_eq!(
        ReleaseSweepMode::parse("delete"),
        Some(ReleaseSweepMode::Delete)
    );
    assert_eq!(ReleaseSweepMode::parse("Delete"), None);
    assert_eq!(ReleaseSweepMode::parse(""), None);
}

#[tokio::test]
async fn a_pass_in_mode_off_or_log_deletes_nothing_and_never_touches_the_object_store() {
    for mode in [ReleaseSweepMode::Off, ReleaseSweepMode::Log] {
        let (clock, store, bucket) = due_object();
        *store.health.lock().unwrap() = Some(Ok(ReleaseHealth::default()));
        // Even handed a bucket, nothing may be deleted and no key may be looked at.
        let out = sweep_pass(
            mode,
            store.as_ref(),
            Some(&bucket as &dyn ObjectStore),
            clock.as_ref(),
            SweepLimits::default(),
        )
        .await;
        assert!(out.is_none(), "{mode:?}");
        assert_eq!(store.discards.load(Ordering::SeqCst), 0, "{mode:?}");
        assert!(bucket.has(&key(1)), "{mode:?}");
        assert_eq!(store.releases_of(USER), vec![key(1)], "{mode:?}");
    }
}

#[tokio::test]
async fn a_pass_in_mode_delete_sweeps_what_is_due() {
    let (clock, store, bucket) = due_object();
    let report = sweep_pass(
        ReleaseSweepMode::Delete,
        store.as_ref(),
        Some(&bucket as &dyn ObjectStore),
        clock.as_ref(),
        SweepLimits::default(),
    )
    .await
    .expect("a report");
    assert_eq!(report.deleted, 1);
    assert!(!bucket.has(&key(1)));
    assert_eq!(store.releases_of(USER), Vec::<String>::new());
}

#[tokio::test]
async fn a_pass_in_mode_delete_still_refuses_a_versioned_bucket_and_without_a_store() {
    let (clock, store, _) = due_object();
    let versioned = Bucket {
        versioning: Some(BucketVersioning::Enabled),
        ..Bucket::with(&[key(1)])
    };
    let out = sweep_pass(
        ReleaseSweepMode::Delete,
        store.as_ref(),
        Some(&versioned as &dyn ObjectStore),
        clock.as_ref(),
        SweepLimits::default(),
    )
    .await;
    assert!(out.is_none());
    assert!(versioned.has(&key(1)));
    assert_eq!(store.releases_of(USER), vec![key(1)]);

    let none = sweep_pass(
        ReleaseSweepMode::Delete,
        store.as_ref(),
        None,
        clock.as_ref(),
        SweepLimits::default(),
    )
    .await;
    assert!(none.is_none());
    assert_eq!(store.discards.load(Ordering::SeqCst), 0);
}

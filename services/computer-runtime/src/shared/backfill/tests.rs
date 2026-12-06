//! The backfill against in-memory fakes of the bucket and of the store. The real store's SQL is
//! covered by `tests/shared/backfill.rs` against Postgres.

use std::sync::{Arc, Mutex};

use super::*;
use crate::clock::FakeClock;
use crate::shared::{BucketVersioning, ListPage};

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const ULID_A: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const T0: i64 = 2_000_000_000;

fn sha(n: u8) -> String {
    format!("{n:02x}").repeat(32)
}

fn vm_key(user: &str, n: u8) -> String {
    format!("shared/{user}/{ULID_A}/{}", sha(n))
}

fn old(key: &str) -> ListedObject {
    ListedObject {
        key: key.into(),
        last_modified: T0 - BACKFILL_MIN_AGE_SECS - 1,
        size: 10,
    }
}

/// A bucket that answers listing pages from a sorted list.
#[derive(Default)]
struct Bucket {
    objects: Vec<ListedObject>,
    versioning: Option<BucketVersioning>,
    /// Fails the listing call with this index (0 based), once.
    fail_call: Option<usize>,
    calls: Mutex<usize>,
}

impl Bucket {
    fn with(mut objects: Vec<ListedObject>) -> Self {
        objects.sort_by(|a, b| a.key.cmp(&b.key));
        Self {
            objects,
            ..Self::default()
        }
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
    async fn size(&self, _: &str, _: i64) -> Result<Option<i64>, String> {
        Ok(None)
    }
    async fn bucket_versioning(&self, _: i64) -> Result<BucketVersioning, String> {
        Ok(self.versioning.unwrap_or(BucketVersioning::Unversioned))
    }
    async fn list_objects(
        &self,
        start_after: Option<&str>,
        max_keys: usize,
        _: i64,
    ) -> Result<ListPage, String> {
        let call = {
            let mut c = self.calls.lock().unwrap();
            *c += 1;
            *c - 1
        };
        if self.fail_call == Some(call) {
            return Err("object store answered 500".into());
        }
        let rest: Vec<_> = self
            .objects
            .iter()
            .filter(|o| start_after.is_none_or(|s| o.key.as_str() > s))
            .cloned()
            .collect();
        let truncated = rest.len() > max_keys;
        Ok(ListPage {
            objects: rest.into_iter().take(max_keys).collect(),
            truncated,
        })
    }
}

/// `(user, keys, dry_run, min_age)` of one store call.
type Call = (String, Vec<String>, bool, i64);

/// Records what the backfill asks the store; judges nothing (the SQL does that).
#[derive(Default)]
struct Store {
    /// `(user, keys, dry_run, min_age)` per call.
    calls: Mutex<Vec<Call>>,
    fail_on_call: Option<usize>,
}

#[async_trait]
impl OrphanStore for Store {
    async fn record_orphans(
        &self,
        user_id: &str,
        objects: &[ListedObject],
        min_age_secs: i64,
        dry_run: bool,
    ) -> Result<OrphanCounts, SharedError> {
        if objects.iter().any(|o| !key_belongs_to(user_id, &o.key)) {
            return Err(SharedError::Invalid("key_outside_prefix"));
        }
        let n = {
            let mut calls = self.calls.lock().unwrap();
            calls.push((
                user_id.into(),
                objects.iter().map(|o| o.key.clone()).collect(),
                dry_run,
                min_age_secs,
            ));
            calls.len() - 1
        };
        if self.fail_on_call == Some(n) {
            return Err(SharedError::Backend("database down".into()));
        }
        let count = objects.len() as u64;
        Ok(OrphanCounts {
            seen: count,
            candidates: count,
            candidate_bytes: objects.iter().map(|o| u64::try_from(o.size).unwrap()).sum(),
            inserted: if dry_run { 0 } else { count },
            ..OrphanCounts::default()
        })
    }
}

fn clock() -> FakeClock {
    FakeClock::new(T0)
}

fn live() -> BackfillLimits {
    BackfillLimits {
        dry_run: false,
        ..BackfillLimits::default()
    }
}

#[test]
fn only_the_three_writer_shapes_with_ulid_users_are_candidates() {
    let web = format!("{USER}/{ULID_A}");
    let tool = format!("shared/{USER}/{ULID_A}");
    let vm = vm_key(USER, 1);
    let cand = |user: &str, shape| KeyDisposition::Candidate {
        user: user.into(),
        shape,
    };
    assert_eq!(classify_key(&web), cand(USER, KeyShape::Web));
    assert_eq!(classify_key(&tool), cand(USER, KeyShape::FilesTool));
    assert_eq!(classify_key(&vm), cand(USER, KeyShape::VmSync));
    assert_eq!(
        classify_key("step-checkpoints/abc/def"),
        KeyDisposition::StepCheckpoint
    );
    let unknown = [
        String::new(),
        "/".into(),
        USER.into(),
        format!("{USER}/"),
        format!("{USER}/{ULID_A}/"),
        format!("{USER}/{ULID_A}/x"),
        format!("{USER}/not-a-ulid"),
        format!("{USER}/.."),
        format!("{USER}/."),
        format!("{USER}//{ULID_A}"),
        format!("shared/{USER}/{ULID_A}/{ULID_A}"),
        format!("shared/{USER}/{ULID_A}/{}", sha(0xab).to_uppercase()),
        format!("shared/{USER}/{ULID_A}/{}", &sha(1)[..63]),
        format!("shared/{USER}/{ULID_A}/{}/x", sha(1)),
        format!("shared/{USER}/../{ULID_A}"),
        format!("shared/{USER}/{ULID_A}/.."),
        format!("shared/nobody/{ULID_A}"),
        format!("nobody/{ULID_A}"),
        // Lower-case ULIDs, and the letters Crockford leaves out (I, L, O, U), are not ULIDs.
        format!("{}/{ULID_A}", USER.to_lowercase()),
        format!("{}/{ULID_A}", USER.replace('V', "U")),
        format!("other/{USER}/{ULID_A}"),
        format!("step-checkpoints{USER}/{ULID_A}"),
        format!("/{USER}/{ULID_A}"),
    ];
    for key in unknown {
        assert_eq!(classify_key(&key), KeyDisposition::Unknown, "{key:?}");
    }
}

#[tokio::test]
async fn a_dry_run_is_the_default_and_asks_the_store_to_write_nothing() {
    assert!(BackfillLimits::default().dry_run);
    let bucket = Bucket::with(vec![old(&vm_key(USER, 1)), old(&vm_key(OTHER, 2))]);
    let store = Store::default();
    let report = backfill_orphans(&store, &bucket, &clock(), BackfillLimits::default(), None)
        .await
        .unwrap();
    assert!(report.dry_run);
    assert_eq!(report.stop, BackfillStop::Complete);
    assert_eq!(report.counts.inserted, 0);
    assert_eq!(
        (report.counts.candidates, report.counts.candidate_bytes),
        (2, 20)
    );
    let calls = store.calls.lock().unwrap();
    assert_eq!(calls.len(), 2, "one transaction per user");
    assert!(calls
        .iter()
        .all(|(_, _, dry, age)| *dry && *age == BACKFILL_MIN_AGE_SECS));
}

#[tokio::test]
async fn a_live_run_records_each_users_keys_in_a_transaction_of_that_user() {
    let web = format!("{USER}/{ULID_A}");
    let bucket = Bucket::with(vec![
        old(&vm_key(USER, 1)),
        old(&web),
        old(&vm_key(OTHER, 2)),
    ]);
    let store = Store::default();
    let report = backfill_orphans(&store, &bucket, &clock(), live(), None)
        .await
        .unwrap();
    assert_eq!(report.counts.inserted, 3);
    assert_eq!(report.shapes, [1, 0, 2]);
    assert_eq!(report.users, 2);
    for (user, keys, dry, _) in store.calls.lock().unwrap().iter() {
        assert!(!dry);
        assert!(keys.iter().all(|k| key_belongs_to(user, k)), "{user}");
    }
}

#[tokio::test]
async fn step_checkpoints_and_unknown_keys_are_counted_and_never_sent_to_the_store() {
    let bucket = Bucket::with(vec![
        old("step-checkpoints/a/b"),
        old("random.txt"),
        old(&format!("{USER}/..")),
        old(&format!("shared/{USER}/{ULID_A}/x")),
        old(&vm_key(USER, 1)),
    ]);
    let store = Store::default();
    let report = backfill_orphans(&store, &bucket, &clock(), live(), None)
        .await
        .unwrap();
    assert_eq!(
        (report.listed, report.step_checkpoints, report.unknown_shape),
        (5, 1, 3)
    );
    let calls = store.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].1, vec![vm_key(USER, 1)]);
}

#[tokio::test]
async fn pages_are_followed_to_the_end_and_the_cursor_is_the_last_key() {
    let objects: Vec<_> = (0..7).map(|n| old(&vm_key(USER, n))).collect();
    let bucket = Bucket::with(objects.clone());
    let store = Store::default();
    let limits = BackfillLimits {
        page_size: 3,
        ..live()
    };
    let report = backfill_orphans(&store, &bucket, &clock(), limits, None)
        .await
        .unwrap();
    assert_eq!((report.pages, report.listed), (3, 7));
    assert_eq!(report.stop, BackfillStop::Complete);
    let last = &bucket.objects.last().unwrap().key;
    assert_eq!(report.cursor.as_ref().unwrap().as_key(), last);
}

#[tokio::test]
async fn a_listing_error_on_page_two_records_nothing_from_it_and_resumes_there() {
    let objects: Vec<_> = (0..6).map(|n| old(&vm_key(USER, n))).collect();
    let mut bucket = Bucket::with(objects);
    bucket.fail_call = Some(1);
    let store = Store::default();
    let limits = BackfillLimits {
        page_size: 3,
        ..live()
    };
    let first = backfill_orphans(&store, &bucket, &clock(), limits, None)
        .await
        .unwrap();
    assert_eq!(first.stop, BackfillStop::ListingFailed);
    assert_eq!((first.pages, first.counts.inserted), (1, 3));
    let cursor = first.cursor.clone().unwrap();
    assert_eq!(cursor.as_key(), bucket.objects[2].key);

    // The next run, from the cursor, lists the rest: the bucket no longer fails.
    let second = backfill_orphans(&store, &bucket, &clock(), limits, Some(cursor))
        .await
        .unwrap();
    assert_eq!(second.stop, BackfillStop::Complete);
    assert_eq!(second.counts.inserted, 3);
    let recorded: Vec<String> = store
        .calls
        .lock()
        .unwrap()
        .iter()
        .flat_map(|c| c.1.clone())
        .collect();
    let mut want: Vec<String> = bucket.objects.iter().map(|o| o.key.clone()).collect();
    want.sort();
    assert_eq!(recorded, want, "every key once, none twice");
}

#[tokio::test]
async fn a_store_failure_ends_the_run_before_the_page_is_counted() {
    let bucket = Bucket::with(vec![old(&vm_key(USER, 1)), old(&vm_key(OTHER, 2))]);
    let store = Store {
        fail_on_call: Some(1),
        ..Store::default()
    };
    let report = backfill_orphans(&store, &bucket, &clock(), live(), None)
        .await
        .unwrap();
    assert_eq!(report.stop, BackfillStop::StoreFailed);
    assert_eq!(report.pages, 0);
    assert!(
        report.cursor.is_none(),
        "the page is retried from its start"
    );
}

#[tokio::test]
async fn the_key_limit_and_the_deadline_end_a_run_with_a_cursor() {
    let objects: Vec<_> = (0..9).map(|n| old(&vm_key(USER, n))).collect();
    let bucket = Bucket::with(objects);
    let store = Store::default();
    let limits = BackfillLimits {
        page_size: 3,
        max_keys: 6,
        ..live()
    };
    let report = backfill_orphans(&store, &bucket, &clock(), limits, None)
        .await
        .unwrap();
    assert_eq!((report.stop, report.listed), (BackfillStop::KeyLimit, 6));
    assert!(report.cursor.is_some());

    let none = BackfillLimits {
        deadline: Duration::ZERO,
        ..live()
    };
    let report = backfill_orphans(&store, &bucket, &clock(), none, None)
        .await
        .unwrap();
    assert_eq!((report.stop, report.listed), (BackfillStop::Deadline, 0));
}

/// An object store that cannot report versioning (the trait default).
struct Blind;

#[async_trait]
impl ObjectStore for Blind {
    fn put_url(&self, _: &str, _: &str, _: i64, _: i64) -> Result<String, String> {
        Err("unused".into())
    }
    fn get_url(&self, key: &str, _: i64) -> String {
        key.into()
    }
    async fn size(&self, _: &str, _: i64) -> Result<Option<i64>, String> {
        Ok(None)
    }
}

#[tokio::test]
async fn a_versioned_or_unknown_bucket_refuses_the_run_before_listing() {
    for state in [BucketVersioning::Enabled, BucketVersioning::Suspended] {
        let mut bucket = Bucket::with(vec![old(&vm_key(USER, 1))]);
        bucket.versioning = Some(state);
        let store = Store::default();
        let err = backfill_orphans(&store, &bucket, &clock(), live(), None)
            .await
            .unwrap_err();
        assert!(matches!(err, SharedError::Backend(_)), "{state:?}");
        assert_eq!(*bucket.calls.lock().unwrap(), 0, "no listing");
        assert!(store.calls.lock().unwrap().is_empty());
    }
    // A store that cannot report versioning at all (the trait default) refuses too.
    let store = Store::default();
    assert!(backfill_orphans(&store, &Blind, &clock(), live(), None)
        .await
        .is_err());
}

/// Counts how often the versioning guard is asked.
struct Counting(Bucket, Arc<Mutex<u32>>);

#[async_trait]
impl ObjectStore for Counting {
    fn put_url(&self, _: &str, _: &str, _: i64, _: i64) -> Result<String, String> {
        Err("unused".into())
    }
    fn get_url(&self, key: &str, _: i64) -> String {
        key.into()
    }
    async fn size(&self, _: &str, _: i64) -> Result<Option<i64>, String> {
        Ok(None)
    }
    async fn bucket_versioning(&self, now: i64) -> Result<BucketVersioning, String> {
        *self.1.lock().unwrap() += 1;
        self.0.bucket_versioning(now).await
    }
    async fn list_objects(&self, a: Option<&str>, m: usize, n: i64) -> Result<ListPage, String> {
        self.0.list_objects(a, m, n).await
    }
}

#[tokio::test]
async fn the_guard_runs_on_every_run_not_only_the_first() {
    let store = Store::default();
    let counter = Arc::new(Mutex::new(0));
    let counting = Counting(Bucket::with(vec![]), counter.clone());
    for _ in 0..2 {
        backfill_orphans(&store, &counting, &clock(), live(), None)
            .await
            .unwrap();
    }
    assert_eq!(*counter.lock().unwrap(), 2);
}

#[test]
fn the_cursor_never_prints_its_key() {
    let cursor = ListCursor::new(vm_key(USER, 1));
    assert!(!format!("{cursor:?}").contains(USER));
}

/// R9: every log line of a run, whatever the keys look like, is free of keys, users and cursors.
#[tokio::test]
async fn no_log_line_of_a_run_carries_a_key_a_user_or_the_cursor() {
    use std::io;
    use std::sync::Mutex as StdMutex;

    #[derive(Clone, Default)]
    struct Lines(Arc<StdMutex<Vec<u8>>>);
    impl io::Write for Lines {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let lines = Lines::default();
    let writer = lines.clone();
    let sub = tracing_subscriber::fmt()
        .with_writer(move || writer.clone())
        .with_ansi(false)
        .with_max_level(tracing::Level::TRACE)
        .finish();
    let _guard = tracing::subscriber::set_default(sub);

    let mut bucket = Bucket::with(vec![
        old(&vm_key(USER, 1)),
        old("secret-unknown/path.txt"),
        old("step-checkpoints/x"),
    ]);
    bucket.fail_call = Some(1);
    let store = Store::default();
    let limits = BackfillLimits {
        page_size: 2,
        ..live()
    };
    backfill_orphans(&store, &bucket, &clock(), limits, None)
        .await
        .unwrap();
    let failing = Store {
        fail_on_call: Some(0),
        ..Store::default()
    };
    backfill_orphans(
        &failing,
        &Bucket::with(vec![old(&vm_key(USER, 1))]),
        &clock(),
        live(),
        None,
    )
    .await
    .unwrap();

    let text = String::from_utf8(lines.0.lock().unwrap().clone()).unwrap();
    assert!(text.contains("orphan backfill finished"), "{text}");
    for secret in [
        ULID_A,
        "secret-unknown",
        "path.txt",
        "step-checkpoints",
        &sha(1),
    ] {
        assert!(!text.contains(secret), "{secret}: {text}");
    }
    // The user id is the one thing a failing batch names, as the sweep's own warnings do.
    assert!(text
        .lines()
        .filter(|l| l.contains(USER))
        .all(|l| l.contains("batch failed")));
}

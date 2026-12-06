//! The orphan backfill (#1430, R6) and the release-health counts against a real database: the
//! insert is `ON CONFLICT DO NOTHING` under row-level security, a key is judged against
//! `computer.shared_file` and the database clock, and the sweep stays the only deleter.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use computer_runtime::pg::PgStore;
use computer_runtime::shared::{
    backfill_orphans, BackfillLimits, BackfillStop, BucketVersioning, Caller, DeleteFailure,
    ListPage, ListedObject, OrphanStore, ReleaseStore, SharedError, SharedFiles, SweepLimits,
    BACKFILL_MIN_AGE_SECS, DELETE_SETTLE_SECS, MARK_ALERT_SECS, RELEASE_WINDOW_SECS,
};

use super::writes::released;
use super::*;

fn now_secs() -> i64 {
    i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs(),
    )
    .unwrap()
}

/// A listing of fixed objects that also deletes (the sweep of the race tests shares it).
struct Lister {
    objects: Mutex<Vec<ListedObject>>,
    deletes: AtomicUsize,
}

impl Lister {
    fn new(objects: Vec<ListedObject>) -> Arc<Self> {
        let mut objects = objects;
        objects.sort_by(|a, b| a.key.cmp(&b.key));
        Arc::new(Self {
            objects: Mutex::new(objects),
            deletes: AtomicUsize::new(0),
        })
    }

    fn has(&self, key: &str) -> bool {
        self.objects.lock().unwrap().iter().any(|o| o.key == key)
    }
}

#[async_trait]
impl ObjectStore for Lister {
    fn put_url(&self, key: &str, _: &str, _: i64, _: i64) -> Result<String, String> {
        Ok(format!("put:{key}"))
    }
    fn get_url(&self, key: &str, _: i64) -> String {
        format!("get:{key}")
    }
    async fn size(&self, key: &str, _: i64) -> Result<Option<i64>, String> {
        Ok(self.has(key).then_some(10))
    }
    async fn bucket_versioning(&self, _: i64) -> Result<BucketVersioning, String> {
        Ok(BucketVersioning::Unversioned)
    }
    async fn delete_object(&self, key: &str, _: i64) -> Result<(), String> {
        self.deletes.fetch_add(1, Ordering::SeqCst);
        self.objects.lock().unwrap().retain(|o| o.key != key);
        Ok(())
    }
    async fn try_delete_object(&self, key: &str, now: i64) -> Result<(), DeleteFailure> {
        self.delete_object(key, now)
            .await
            .map_err(DeleteFailure::Unclear)
    }
    async fn list_objects(
        &self,
        start_after: Option<&str>,
        max_keys: usize,
        _: i64,
    ) -> Result<ListPage, String> {
        let rest: Vec<_> = self
            .objects
            .lock()
            .unwrap()
            .iter()
            .filter(|o| start_after.is_none_or(|s| o.key.as_str() > s))
            .cloned()
            .collect();
        Ok(ListPage {
            truncated: rest.len() > max_keys,
            objects: rest.into_iter().take(max_keys).collect(),
        })
    }
}

fn object(key: String, age_secs: i64) -> ListedObject {
    ListedObject {
        key,
        last_modified: now_secs() - age_secs,
        size: 10,
    }
}

const OLD: i64 = BACKFILL_MIN_AGE_SECS + 3_600;

fn vm_key(c: &Caller, n: u8) -> String {
    format!("shared/{}/{}/{}", c.user_id, c.agent_id, sha(n))
}

fn tool_key(user: &str) -> String {
    format!("shared/{user}/{}", ulid())
}

fn web_key(user: &str) -> String {
    format!("{user}/{}", ulid())
}

fn live() -> BackfillLimits {
    BackfillLimits {
        dry_run: false,
        ..BackfillLimits::default()
    }
}

fn files(e: &Env, bucket: &Arc<Lister>) -> SharedFiles {
    SharedFiles::new(
        e.store.clone(),
        e.store.clone(),
        Some(bucket.clone() as Arc<dyn ObjectStore>),
        e.clock.clone(),
        1_000,
    )
}

/// `(delete_after, delete_attempted_at set)` of one release row, as epoch seconds.
async fn row(e: &Env, user: &str, key: &str) -> Option<(i64, bool)> {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    let got = sqlx::query_as(
        "SELECT extract(epoch FROM delete_after)::bigint, delete_attempted_at IS NOT NULL \
         FROM computer.shared_object_release WHERE user_id = $1::text AND object_key = $2",
    )
    .bind(user)
    .bind(key)
    .fetch_optional(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    got
}

async fn run(
    e: &Env,
    bucket: &Lister,
    limits: BackfillLimits,
) -> computer_runtime::shared::BackfillReport {
    backfill_orphans(e.store.as_ref(), bucket, e.clock.as_ref(), limits, None)
        .await
        .unwrap()
}

#[tokio::test]
async fn an_old_unreferenced_object_gets_a_release_row_with_the_normal_window_and_a_young_one_does_not(
) {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let (old, young) = (tool_key(&c.user_id), web_key(&c.user_id));
    let bucket = Lister::new(vec![
        object(old.clone(), OLD),
        object(young.clone(), BACKFILL_MIN_AGE_SECS - 600),
    ]);
    let report = run(&e, &bucket, live()).await;
    assert_eq!(report.stop, BackfillStop::Complete);
    assert_eq!((report.counts.candidates, report.counts.too_young), (1, 1));
    assert_eq!(report.counts.inserted, 1);
    assert_eq!(released(&e, &c.user_id).await, vec![old.clone()]);

    // delete_after is the database clock plus the 7-day window, no mark.
    let (after, marked) = row(&e, &c.user_id, &old).await.unwrap();
    assert!(!marked);
    let wait = after - now_secs();
    assert!(
        (RELEASE_WINDOW_SECS - 30..=RELEASE_WINDOW_SECS + 30).contains(&wait),
        "{wait}"
    );
    assert!(row(&e, &c.user_id, &young).await.is_none());
    assert_eq!(
        bucket.deletes.load(Ordering::SeqCst),
        0,
        "the backfill never deletes"
    );
}

#[tokio::test]
async fn a_dry_run_writes_nothing_and_counts_what_a_live_run_would_insert() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Lister::new(vec![
        object(tool_key(&c.user_id), OLD),
        object(web_key(&c.user_id), OLD),
        object(vm_key(&c, 1), BACKFILL_MIN_AGE_SECS - 600),
        object("step-checkpoints/x".into(), OLD),
        object(format!("{}/not-a-ulid", c.user_id), OLD),
    ]);
    let dry = run(&e, &bucket, BackfillLimits::default()).await;
    assert!(dry.dry_run);
    assert_eq!(dry.counts.inserted, 0);
    assert_eq!(released(&e, &c.user_id).await, Vec::<String>::new());
    assert_eq!(
        (
            dry.counts.candidates,
            dry.counts.candidate_bytes,
            dry.counts.too_young
        ),
        (2, 20, 1)
    );
    assert_eq!((dry.step_checkpoints, dry.unknown_shape), (1, 1));
    assert_eq!(dry.shapes, [1, 1, 1]);

    let real = run(&e, &bucket, live()).await;
    assert_eq!(real.counts.inserted, dry.counts.candidates);
    assert_eq!(released(&e, &c.user_id).await.len(), 2);
}

#[tokio::test]
async fn a_referenced_object_gets_no_row() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Lister::new(vec![]);
    let svc = files(&e, &bucket);
    let key = vm_key(&c, 1);
    bucket
        .objects
        .lock()
        .unwrap()
        .push(object(key.clone(), OLD));
    svc.commit(&c, "a.txt", &sha(1), 10, "", Some(0))
        .await
        .unwrap();

    let report = run(&e, &bucket, live()).await;
    assert_eq!((report.counts.referenced, report.counts.inserted), (1, 0));
    assert_eq!(released(&e, &c.user_id).await, Vec::<String>::new());
    assert!(bucket.has(&key));
}

#[tokio::test]
async fn an_existing_release_row_keeps_its_time_and_its_mark() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Lister::new(vec![]);
    let svc = files(&e, &bucket);
    let key = vm_key(&c, 1);
    bucket
        .objects
        .lock()
        .unwrap()
        .push(object(key.clone(), OLD));
    svc.commit(&c, "a.txt", &sha(1), 10, "", Some(0))
        .await
        .unwrap();
    svc.delete(&c, "a.txt", Some(1)).await.unwrap();
    // Earlier than any default, with a mark: an upsert would move the first and clear the second.
    let mut tx = scoped(&e.admin, "platform_api_files", &c.user_id).await;
    sqlx::query(
        "UPDATE computer.shared_object_release SET delete_after = delete_after - interval '6 days', \
         delete_attempted_at = clock_timestamp() - interval '3 hours' WHERE user_id = $1::text",
    )
    .bind(&c.user_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let before = row(&e, &c.user_id, &key).await.unwrap();
    assert!(before.1);

    let report = run(&e, &bucket, live()).await;
    assert_eq!(
        (report.counts.already_released, report.counts.inserted),
        (1, 0)
    );
    assert_eq!(row(&e, &c.user_id, &key).await, Some(before));
}

#[tokio::test]
async fn a_key_of_another_tenant_is_refused_before_any_write_and_the_table_check_agrees() {
    let Some(e) = env().await else { return };
    let (a, b) = (caller(&e).await, caller(&e).await);
    let foreign = object(tool_key(&b.user_id), OLD);
    let mine = object(tool_key(&a.user_id), OLD);
    // The store call itself refuses a batch holding another user's key: nothing of it is written.
    let err = e
        .store
        .record_orphans(
            &a.user_id,
            &[mine.clone(), foreign.clone()],
            BACKFILL_MIN_AGE_SECS,
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::Invalid("key_outside_prefix"));
    assert_eq!(released(&e, &a.user_id).await, Vec::<String>::new());
    assert_eq!(released(&e, &b.user_id).await, Vec::<String>::new());
    // Even with the code guard gone, the CHECK of migration 0305 refuses the insert.
    let mut tx = scoped(&e.admin, "platform_api_files", &a.user_id).await;
    let direct = sqlx::query(
        "INSERT INTO computer.shared_object_release (user_id, object_key) VALUES ($1::text, $2)",
    )
    .bind(&a.user_id)
    .bind(&foreign.key)
    .execute(&mut *tx)
    .await;
    assert!(direct.is_err(), "the table accepted another tenant's key");
    tx.rollback().await.unwrap();

    // Through the whole backfill, a key goes to the user it names and to nobody else.
    let bucket = Lister::new(vec![mine.clone(), foreign.clone()]);
    run(&e, &bucket, live()).await;
    assert_eq!(released(&e, &a.user_id).await, vec![mine.key]);
    assert_eq!(released(&e, &b.user_id).await, vec![foreign.key]);
}

#[tokio::test]
async fn a_commit_after_the_backfill_keeps_the_object_when_the_sweep_runs() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Lister::new(vec![]);
    let svc = files(&e, &bucket);
    let key = vm_key(&c, 1);
    bucket
        .objects
        .lock()
        .unwrap()
        .push(object(key.clone(), OLD));

    run(&e, &bucket, live()).await;
    assert_eq!(released(&e, &c.user_id).await, vec![key.clone()]);
    // The VM now commits the very same content-addressed object: the row is unmarked, so it works.
    svc.commit(&c, "a.txt", &sha(1), 10, "", Some(0))
        .await
        .unwrap();

    let mut tx = scoped(&e.admin, "platform_api_files", &c.user_id).await;
    sqlx::query(
        "UPDATE computer.shared_object_release SET delete_after = clock_timestamp() - interval '1 minute' \
         WHERE user_id = $1::text",
    )
    .bind(&c.user_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let outcome = e
        .store
        .discard_release(&c.user_id, &key, bucket.as_ref(), now_secs())
        .await
        .unwrap();
    assert_eq!(
        outcome,
        computer_runtime::shared::Discarded::StillReferenced
    );
    assert!(bucket.has(&key), "the object survived");
    assert_eq!(bucket.deletes.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn an_orphan_is_removed_only_by_the_sweep_after_the_window() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let key = web_key(&c.user_id);
    let bucket = Lister::new(vec![object(key.clone(), OLD)]);
    run(&e, &bucket, live()).await;
    assert!(bucket.has(&key));
    let mut tx = scoped(&e.admin, "platform_api_files", &c.user_id).await;
    sqlx::query(
        "UPDATE computer.shared_object_release SET delete_after = clock_timestamp() - interval '1 minute' \
         WHERE user_id = $1::text",
    )
    .bind(&c.user_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let outcome = e
        .store
        .discard_release(&c.user_id, &key, bucket.as_ref(), now_secs())
        .await
        .unwrap();
    assert_eq!(outcome, computer_runtime::shared::Discarded::Deleted);
    assert!(!bucket.has(&key));
}

#[tokio::test]
async fn a_second_run_inserts_nothing_new() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let bucket = Lister::new(vec![
        object(tool_key(&c.user_id), OLD),
        object(web_key(&c.user_id), OLD),
    ]);
    assert_eq!(run(&e, &bucket, live()).await.counts.inserted, 2);
    let again = run(&e, &bucket, live()).await;
    assert_eq!(
        (again.counts.inserted, again.counts.already_released),
        (0, 2)
    );
}

/// Marks of one user: `(count, age of the mark in seconds)`; sets them through the table.
async fn mark_rows(e: &Env, c: &Caller, keys: &[String], mark_age_secs: i64) {
    let mut tx = scoped(&e.admin, "platform_api_files", &c.user_id).await;
    for key in keys {
        sqlx::query(
            "INSERT INTO computer.shared_object_release (user_id, object_key, delete_attempted_at) \
             VALUES ($1::text, $2, clock_timestamp() - $3 * interval '1 second')",
        )
        .bind(&c.user_id)
        .bind(key)
        .bind(mark_age_secs)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn the_health_counts_see_every_tenant_and_count_only_marks_older_than_the_alert_age() {
    let Some(e) = env().await else { return };
    let (a, b) = (caller(&e).await, caller(&e).await);
    let before = e
        .store
        .release_health(MARK_ALERT_SECS)
        .await
        .unwrap()
        .unwrap();
    // A mark younger than the settle time and one just under a day are not stale; two days old is.
    mark_rows(&e, &a, &[tool_key(&a.user_id)], DELETE_SETTLE_SECS - 100).await;
    mark_rows(&e, &a, &[web_key(&a.user_id)], MARK_ALERT_SECS - 300).await;
    mark_rows(&e, &b, &[tool_key(&b.user_id)], 2 * MARK_ALERT_SECS).await;
    let after = e
        .store
        .release_health(MARK_ALERT_SECS)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        after.marks_stale - before.marks_stale,
        1,
        "{before:?} {after:?}"
    );
    // The counts are global and other tests add and remove rows while this one runs, so a
    // difference to `before` could be hit by their deletes: only this test's own three rows are
    // certain to be there, as a lower bound.
    assert!(after.marks_total >= 3, "{after:?}");
    assert!(after.release_rows >= 3, "{after:?}");
    assert!(
        after.oldest_mark_age_secs >= 2 * MARK_ALERT_SECS,
        "{after:?}"
    );

    // A longer alert age counts fewer; the age is clamped, never an error.
    let long = e
        .store
        .release_health(3 * MARK_ALERT_SECS)
        .await
        .unwrap()
        .unwrap();
    assert!(long.marks_stale <= after.marks_stale);
    assert!(e.store.release_health(-5).await.unwrap().is_some());
}

#[tokio::test]
async fn the_health_function_returns_numbers_only_and_only_the_runtime_may_call_it() {
    let Some(e) = env().await else { return };
    let signature: String = sqlx::query_scalar(
        "SELECT pg_get_function_result('computer.shared_release_health(integer)'::regprocedure)",
    )
    .fetch_one(&e.admin)
    .await
    .unwrap();
    assert_eq!(
        signature,
        "TABLE(release_rows bigint, marks_total bigint, marks_stale bigint, \
         oldest_mark_age_secs bigint, oldest_overdue_age_secs bigint)"
    );
    for (role, allowed) in [
        ("computer_service", true),
        ("platform_api_files", false),
        ("platform_api_reader", false),
        ("memory_engine_reader", false),
        ("public", false),
    ] {
        let got: bool = sqlx::query_scalar(
            "SELECT has_function_privilege($1, 'computer.shared_release_health(integer)', 'EXECUTE')",
        )
        .bind(role)
        .fetch_one(&e.admin)
        .await
        .unwrap();
        assert_eq!(got, allowed, "{role}");
    }
    let (secdef, owner): (bool, String) = sqlx::query_as(
        "SELECT prosecdef, pg_get_userbyid(proowner) FROM pg_proc \
         WHERE oid = 'computer.shared_release_health(integer)'::regprocedure",
    )
    .fetch_one(&e.admin)
    .await
    .unwrap();
    assert!(secdef);
    assert_eq!(owner, "computer_owner");
}

#[tokio::test]
async fn a_sweep_reports_the_health_it_read() {
    let Some(e) = env().await else { return };
    let bucket = Lister::new(vec![]);
    let report = computer_runtime::shared::sweep_releases(
        &NoUsers(e.store.as_ref()),
        bucket.as_ref(),
        e.clock.as_ref(),
        SweepLimits::default(),
    )
    .await
    .unwrap();
    assert!(report.health.is_some());
}

/// The real store with no due users, so a sweep here touches no other test's rows.
struct NoUsers<'a>(&'a PgStore);

#[async_trait]
impl ReleaseStore for NoUsers<'_> {
    async fn users_with_due_releases(&self, _: i64) -> Result<Vec<String>, SharedError> {
        Ok(vec![])
    }
    async fn due_releases(&self, _: &str, _: i64) -> Result<Vec<String>, SharedError> {
        Ok(vec![])
    }
    async fn discard_release(
        &self,
        user_id: &str,
        key: &str,
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<computer_runtime::shared::Discarded, SharedError> {
        self.0.discard_release(user_id, key, objects, now).await
    }
    async fn release_health(
        &self,
        mark_age_secs: i64,
    ) -> Result<Option<computer_runtime::shared::ReleaseHealth>, SharedError> {
        self.0.release_health(mark_age_secs).await
    }
}

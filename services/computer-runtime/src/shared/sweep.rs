//! The retention sweep of released shared-folder objects (#1430): it deletes an object once its
//! `computer.shared_object_release` row is older than the retention window and no shared file of
//! the same user references the key.
//!
//! A release row says only that a key was released. The decision to delete is made again, per key,
//! under the user's `lock_user` lock, and that lock is kept until `delete_object` has returned
//! (see [`ReleaseStore::discard_release`]). VM `commit` checks the object under the same lock, so
//! a commit that re-references a key either lands before the sweep's re-check (the sweep keeps the
//! object) or after the delete (its check fails and the VM uploads again). A live row therefore
//! never points at a deleted object.

use std::time::{Duration, Instant};

use async_trait::async_trait;

use super::{BucketVersioning, ObjectStore, SharedError};
use crate::clock::Clock;
use crate::presign::EXPIRES_SECS;

/// The retention window: an object is deleted this long after the last release of its key. The
/// authoritative value is the default of `computer.shared_object_release.delete_after`
/// (migration 0306), which the writers leave to the database clock; a Postgres test pins the two
/// together. Seven days.
pub const RELEASE_WINDOW_SECS: i64 = 7 * 24 * 60 * 60;

/// How long a release row's `delete_attempted_at` mark must have been there before a later clear
/// result may remove the row (#1451, F2). A DELETE of an earlier, unclear attempt is signed for
/// [`EXPIRES_SECS`] and the store rejects it once the signature has expired, so after twice that
/// time it can no longer be carried out.
pub const DELETE_SETTLE_SECS: i64 = 600;
const _: () = assert!(DELETE_SETTLE_SECS >= 2 * EXPIRES_SECS);

/// A `delete_attempted_at` mark older than this is an unclear delete the sweep has not cleared in
/// a day: it keeps VM commits of that key refused (`ObjectMissing`) until it is cleared, so it
/// raises the warning "shared release mark not cleared". 24 hours (#1430, infosec R6 section 5).
pub const MARK_ALERT_SECS: i64 = 24 * 60 * 60;
/// A release that has been due longer than this means the sweep is not running or not keeping up
/// (it should clear anything due within one run, a run being minutes): the warning "shared release
/// sweep stalled". Two days.
pub const STALL_ALERT_SECS: i64 = 2 * 24 * 60 * 60;

/// Failed keys in a row after which a run gives up on the user (a store outage would otherwise
/// cost one delete timeout per key).
const MAX_CONSECUTIVE_FAILURES: usize = 3;

/// What [`ReleaseStore::discard_release`] did with one release row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Discarded {
    /// The object was deleted (or was already gone) and the release row removed.
    Deleted,
    /// A shared file of the user references the key again: the object was kept and the release
    /// row removed.
    StillReferenced,
    /// The row is gone or its window has not elapsed (a writer released the key again since the
    /// scan): nothing was changed.
    NotDue,
    /// Another writer of this user holds the lock: nothing was changed.
    Busy,
    /// An earlier delete of the key had no clear result less than [`DELETE_SETTLE_SECS`] ago: it
    /// may still be on its way to the store, so nothing was sent and the row stays.
    Unsettled,
}

/// Persistence seam of the sweep, implemented by `PgStore`.
#[async_trait]
pub trait ReleaseStore: Send + Sync {
    /// Up to `limit` users that have a release due now, the longest overdue first.
    async fn users_with_due_releases(&self, limit: i64) -> Result<Vec<String>, SharedError>;

    /// Up to `limit` keys of `user_id` whose release is due now, the longest overdue first. Only
    /// candidates: [`discard_release`](Self::discard_release) decides.
    async fn due_releases(&self, user_id: &str, limit: i64) -> Result<Vec<String>, SharedError>;

    /// For one key, in a single transaction for `user_id`:
    /// 1. take the user's `lock_user` lock without waiting (`Busy` when it is held);
    /// 2. re-read the release row: gone or not due is `NotDue`;
    /// 3. look for a shared file of the user with this key: if there is one, delete the release
    ///    row and return `StillReferenced` without touching the object;
    /// 4. refuse a key outside the user's own prefix ([`key_belongs_to`]);
    /// 5. if the row carries a `delete_attempted_at` mark younger than [`DELETE_SETTLE_SECS`],
    ///    return `Unsettled` and send nothing;
    /// 6. set the mark in a transaction of its own and commit it **before** the request is sent;
    /// 7. `objects.try_delete_object(key)`, **holding the lock until it has returned**;
    /// 8. delete the release row (the mark goes with it) and commit: `Deleted`.
    ///
    /// Any error rolls the main transaction back: the release row stays and a later run retries.
    /// The mark of step 6 is already committed (#1450): a delete with no clear result
    /// (`DeleteFailure::Unclear`, no answer within the sweep's timeout) or a crash may leave a
    /// DELETE the store carries out after the lock is free, and `SharedStore::commit` refuses the
    /// key as missing while the row is marked and no file references it. A clear refusal
    /// (`DeleteFailure::Refused`) removes the mark this attempt set (one from an earlier attempt
    /// stays: a refusal says nothing about that request).
    async fn discard_release(
        &self,
        user_id: &str,
        key: &str,
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<Discarded, SharedError>;

    /// Counts over every tenant's release rows (`computer.shared_release_health`): numbers only,
    /// never a key or a user id. `Ok(None)` for a store that cannot tell (the default). A failure
    /// is logged by [`sweep_releases`] and never stops a run.
    async fn release_health(
        &self,
        _mark_age_secs: i64,
    ) -> Result<Option<ReleaseHealth>, SharedError> {
        Ok(None)
    }
}

/// Counts and ages over all release rows, for the alert on marks that are never cleared. See
/// migration 0309.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ReleaseHealth {
    /// Rows in `computer.shared_object_release`.
    pub release_rows: i64,
    /// Rows with `delete_attempted_at` set.
    pub marks_total: i64,
    /// Marks older than [`MARK_ALERT_SECS`].
    pub marks_stale: i64,
    /// Age of the oldest mark in seconds; 0 when there is none.
    pub oldest_mark_age_secs: i64,
    /// How long the longest-overdue row has been due, in seconds; 0 when none is due.
    pub oldest_overdue_age_secs: i64,
}

/// Whether `key` lies under `user_id`'s own prefix: `shared/<user_id>/…` or `<user_id>/…`, with at
/// least one segment after it and no empty, `.` or `..` segment. The sweep checks this before
/// every delete, whatever the database constraint says.
#[must_use]
pub fn key_belongs_to(user_id: &str, key: &str) -> bool {
    fn own<'a>(user_id: &str, rest: &'a str) -> Option<&'a str> {
        rest.strip_prefix(user_id)
            .and_then(|r| r.strip_prefix('/'))
            .filter(|tail| !tail.is_empty())
    }
    if user_id.is_empty() || !user_id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return false;
    }
    let tail = key
        .strip_prefix("shared/")
        .and_then(|rest| own(user_id, rest))
        .or_else(|| own(user_id, key));
    tail.is_some_and(|t| t.split('/').all(|s| !s.is_empty() && s != "." && s != ".."))
}

/// How much one run may do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SweepLimits {
    /// Most users per run.
    pub max_users: i64,
    /// Most keys per user per run. The user's lock is taken once per key, never across keys.
    pub max_keys_per_user: i64,
    /// Total time budget: no new key is started after it.
    pub deadline: Duration,
}

impl Default for SweepLimits {
    fn default() -> Self {
        Self {
            max_users: 100,
            max_keys_per_user: 50,
            deadline: Duration::from_secs(120),
        }
    }
}

/// Counts of one run (no keys, no paths).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SweepReport {
    /// Users looked at.
    pub users: usize,
    /// Objects deleted.
    pub deleted: usize,
    /// Keys referenced again: object kept, release row removed.
    pub kept: usize,
    /// Rows gone or not yet due when re-read.
    pub not_due: usize,
    /// Users skipped because their lock was held.
    pub busy: usize,
    /// Keys refused because they lie outside the user's prefix.
    pub refused: usize,
    /// Keys whose discard failed (store or object delete); their rows stay for the next run.
    pub failed: usize,
    /// Keys left alone because an earlier unclear delete is younger than [`DELETE_SETTLE_SECS`].
    pub unsettled: usize,
    /// The release table's health read before the run; `None` when it could not be read.
    pub health: Option<ReleaseHealth>,
}

/// Deletes the objects whose release is due, one user at a time and one key per transaction. See
/// the module documentation.
///
/// **Refuses to run, deleting nothing, unless the bucket reports that versioning was never enabled**
/// ([`ensure_unversioned`]; R8 of #1430): on a versioned bucket `DeleteObject` leaves the bytes
/// as a noncurrent version and a "deleted" file would still exist. Also fails when the users
/// cannot be listed.
pub async fn sweep_releases(
    store: &dyn ReleaseStore,
    objects: &dyn ObjectStore,
    clock: &dyn Clock,
    limits: SweepLimits,
) -> Result<SweepReport, SharedError> {
    // Before the guard, so a sweep that refuses to run still reports that its rows are piling up.
    let health = read_health(store).await;
    ensure_unversioned(objects, clock.now_secs()).await?;
    let started = Instant::now();
    let mut report = SweepReport {
        health,
        ..SweepReport::default()
    };
    for user in store.users_with_due_releases(limits.max_users).await? {
        if started.elapsed() >= limits.deadline {
            break;
        }
        report.users += 1;
        sweep_user(store, objects, clock, limits, started, &user, &mut report).await;
    }
    tracing::info!(
        users = report.users,
        deleted = report.deleted,
        kept = report.kept,
        busy = report.busy,
        refused = report.refused,
        failed = report.failed,
        unsettled = report.unsettled,
        "shared object sweep finished"
    );
    Ok(report)
}

/// Reads [`ReleaseStore::release_health`] and logs it once: the numbers at info, and one warning
/// for each alert condition. Alerts are log based (no metrics exporter exists in
/// computer-runtime); match the two warning messages, which are stable. Logs counts only.
async fn read_health(store: &dyn ReleaseStore) -> Option<ReleaseHealth> {
    let health = match store.release_health(MARK_ALERT_SECS).await {
        Ok(Some(h)) => h,
        Ok(None) => return None,
        Err(e) => {
            tracing::warn!(error = %e, "shared release health not read");
            return None;
        }
    };
    tracing::info!(
        release_rows = health.release_rows,
        marks_total = health.marks_total,
        marks_stale = health.marks_stale,
        oldest_mark_age_secs = health.oldest_mark_age_secs,
        oldest_overdue_age_secs = health.oldest_overdue_age_secs,
        "shared release health"
    );
    if health.marks_stale > 0 {
        tracing::warn!(
            marks_stale = health.marks_stale,
            oldest_mark_age_secs = health.oldest_mark_age_secs,
            "shared release mark not cleared"
        );
    }
    if health.oldest_overdue_age_secs > STALL_ALERT_SECS {
        tracing::warn!(
            oldest_overdue_age_secs = health.oldest_overdue_age_secs,
            "shared release sweep stalled"
        );
    }
    Some(health)
}

/// The bucket check of every run: `GetBucketVersioning` must answer, and must say versioning was
/// never enabled. `Enabled`, `Suspended` (older versions may remain), an error or an answer not
/// understood (a missing `s3:GetBucketVersioning` right included) all refuse the run with
/// [`SharedError::Backend`]. Only the state is logged, never a bucket, key or path.
pub(super) async fn ensure_unversioned(
    objects: &dyn ObjectStore,
    now: i64,
) -> Result<(), SharedError> {
    let state = match objects.bucket_versioning(now).await {
        Ok(BucketVersioning::Unversioned) => return Ok(()),
        Ok(BucketVersioning::Enabled) => "enabled",
        Ok(BucketVersioning::Suspended) => "suspended",
        Err(e) => {
            tracing::warn!(error = %e, "shared object sweep refused: bucket versioning unknown");
            return Err(SharedError::Backend(
                "sweep refused: bucket versioning could not be checked".into(),
            ));
        }
    };
    tracing::warn!(
        versioning = state,
        "shared object sweep refused: bucket is versioned"
    );
    Err(SharedError::Backend(format!(
        "sweep refused: bucket versioning is {state}"
    )))
}

async fn sweep_user(
    store: &dyn ReleaseStore,
    objects: &dyn ObjectStore,
    clock: &dyn Clock,
    limits: SweepLimits,
    started: Instant,
    user: &str,
    report: &mut SweepReport,
) {
    let keys = match store.due_releases(user, limits.max_keys_per_user).await {
        Ok(keys) => keys,
        Err(e) => {
            tracing::warn!(user_id = user, error = %e, "listing due releases failed");
            report.failed += 1;
            return;
        }
    };
    let mut failures = 0;
    for key in keys {
        if started.elapsed() >= limits.deadline {
            return;
        }
        if !key_belongs_to(user, &key) {
            tracing::warn!(
                user_id = user,
                "release row outside the user's prefix refused"
            );
            report.refused += 1;
            continue;
        }
        let outcome = store
            .discard_release(user, &key, objects, clock.now_secs())
            .await;
        match outcome {
            Ok(Discarded::Busy) => {
                report.busy += 1;
                return;
            }
            Err(e) => {
                // Go on with the next key (#1451, F3): one key the store keeps refusing must not
                // hold back the user's others. Several in a row mean the store is down.
                tracing::warn!(user_id = user, error = %e, "discarding a released object failed");
                report.failed += 1;
                failures += 1;
                if failures >= MAX_CONSECUTIVE_FAILURES {
                    return;
                }
            }
            Ok(done) => {
                failures = 0;
                match done {
                    Discarded::Deleted => report.deleted += 1,
                    Discarded::StillReferenced => report.kept += 1,
                    Discarded::NotDue => report.not_due += 1,
                    Discarded::Unsettled => report.unsettled += 1,
                    Discarded::Busy => {}
                }
            }
        }
    }
}

mod schedule;
#[cfg(test)]
mod tests;

pub use schedule::{run_release_sweep_loop, sweep_pass, ReleaseSweepMode, RELEASE_SWEEP_INTERVAL};

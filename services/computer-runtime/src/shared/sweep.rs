use std::time::{Duration, Instant};

use async_trait::async_trait;

use super::{BucketVersioning, ObjectStore, SharedError};
use crate::clock::Clock;
use crate::presign::EXPIRES_SECS;

pub const RELEASE_WINDOW_SECS: i64 = 7 * 24 * 60 * 60;

pub const DELETE_SETTLE_SECS: i64 = 600;
const _: () = assert!(DELETE_SETTLE_SECS >= 2 * EXPIRES_SECS);

pub const MARK_ALERT_SECS: i64 = 24 * 60 * 60;
pub const STALL_ALERT_SECS: i64 = 2 * 24 * 60 * 60;

const MAX_CONSECUTIVE_FAILURES: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Discarded {
    Deleted,
    StillReferenced,
    NotDue,
    Busy,
    Unsettled,
}

#[async_trait]
pub trait ReleaseStore: Send + Sync {
    async fn users_with_due_releases(&self, limit: i64) -> Result<Vec<String>, SharedError>;

    async fn due_releases(&self, user_id: &str, limit: i64) -> Result<Vec<String>, SharedError>;

    async fn discard_release(
        &self,
        user_id: &str,
        key: &str,
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<Discarded, SharedError>;

    async fn release_health(
        &self,
        _mark_age_secs: i64,
    ) -> Result<Option<ReleaseHealth>, SharedError> {
        Ok(None)
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ReleaseHealth {
    pub release_rows: i64,
    pub marks_total: i64,
    pub marks_stale: i64,
    pub oldest_mark_age_secs: i64,
    pub oldest_overdue_age_secs: i64,
}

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SweepLimits {
    pub max_users: i64,
    pub max_keys_per_user: i64,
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

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SweepReport {
    pub users: usize,
    pub deleted: usize,
    pub kept: usize,
    pub not_due: usize,
    pub busy: usize,
    pub refused: usize,
    pub failed: usize,
    pub unsettled: usize,
    pub health: Option<ReleaseHealth>,
}

pub async fn sweep_releases(
    store: &dyn ReleaseStore,
    objects: &dyn ObjectStore,
    clock: &dyn Clock,
    limits: SweepLimits,
) -> Result<SweepReport, SharedError> {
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

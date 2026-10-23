//! The per-change failure budget of the pull: a change that keeps failing is skipped so it
//! cannot stall the feed.

use std::time::Duration;

use guard_proto::computer::v1::SharedFileChange;
use tokio::time::Instant;

use crate::sync::state::Known;
use crate::sync::{SyncError, Syncer};

/// Failed applies of one server version after which the pull skips it.
const MAX_APPLY_ATTEMPTS: u32 = 10;
/// How long one server version may keep failing transiently (an outage, a slow or failing
/// store) before the pull skips it. A time, not a count: pulls run every interval, on wake and
/// before conflicting pushes, so a count would expire at a rate set by local activity.
const MAX_TRANSIENT_FAILURE: Duration = Duration::from_hours(1);

/// The failed applies of one server version since start.
#[derive(Debug, Clone, Copy)]
pub(in crate::sync) struct Failing {
    /// Failures of the change itself.
    tries: u32,
    /// When the first failure of any kind was seen.
    since: Instant,
}

impl Syncer {
    /// Applies one change. A failure of the change itself is counted per (path, version): below
    /// the budget it is returned (progress so far is saved, the next pull lists the page again
    /// with fresh URLs); at the budget the version is kept as diverged and the pull goes on. A
    /// transient failure (an outage) is not counted, so an outage shorter than
    /// [`MAX_TRANSIENT_FAILURE`] never skips a change; a version still failing after it is
    /// skipped the same way, so one object cannot stall the feed forever.
    pub(super) async fn apply_counted(
        &mut self,
        change: SharedFileChange,
    ) -> Result<bool, SyncError> {
        let deleted = change.deleted;
        let key = change
            .file
            .as_ref()
            .map(|f| (f.path.clone(), f.version, f.sha256.clone()));
        let err = match self.apply_change(change).await {
            Ok(applied) => {
                if let Some((path, version, _)) = key {
                    self.apply_failures.remove(&(path, version));
                }
                return Ok(applied);
            }
            Err(err) => err,
        };
        let Some((path, version, sha256)) = key else {
            return Err(err);
        };
        let Some(why) = self.count_failure(&path, version, &err) else {
            self.persist().await?;
            return Err(err);
        };
        self.apply_failures.remove(&(path.clone(), version));
        if deleted {
            // No server version to protect: the local file and what is known stay as they are.
            tracing::warn!(path, version, why, "server delete skipped");
            return Ok(false);
        }
        Ok(self.skip_remote(path, Known { version, sha256 }, &why))
    }

    /// Records a failed apply of (`path`, `version`); returns why it is skipped once it used up
    /// its budget, `None` while it is to be tried again.
    fn count_failure(&mut self, path: &str, version: i32, err: &SyncError) -> Option<String> {
        let now = Instant::now();
        let failing = self
            .apply_failures
            .entry((path.to_string(), version))
            .or_insert(Failing {
                tries: 0,
                since: now,
            });
        if err.is_transient() {
            let failed_for = now.duration_since(failing.since);
            return (failed_for >= MAX_TRANSIENT_FAILURE)
                .then(|| format!("failing for {} min: {err}", failed_for.as_secs() / 60));
        }
        failing.tries += 1;
        (failing.tries >= MAX_APPLY_ATTEMPTS)
            .then(|| format!("failed {MAX_APPLY_ATTEMPTS} times: {err}"))
    }
}

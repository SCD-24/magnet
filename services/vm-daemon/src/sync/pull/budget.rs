use std::time::Duration;

use guard_proto::computer::v1::SharedFileChange;
use tokio::time::Instant;

use crate::sync::state::Known;
use crate::sync::{SyncError, Syncer};

const MAX_APPLY_ATTEMPTS: u32 = 10;
const MAX_TRANSIENT_FAILURE: Duration = Duration::from_hours(1);

#[derive(Debug, Clone, Copy)]
pub(in crate::sync) struct Failing {
    tries: u32,
    since: Instant,
}

impl Syncer {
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
            tracing::warn!(path, version, why, "server delete skipped");
            return Ok(false);
        }
        Ok(self.skip_remote(path, Known { version, sha256 }, &why))
    }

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

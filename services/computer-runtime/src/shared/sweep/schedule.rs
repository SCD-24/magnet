//! Who runs the retention sweep (#1430, D-R2): a loop in computer-runtime, hourly, behind
//! `SHARED_RELEASE_SWEEP`. It is **off by default**; `log` only reads and logs the release
//! table's health (no object store call, nothing deleted), so the first production pass can be
//! read before `delete` is turned on. The orphan backfill is not scheduled here: it stays a manual
//! dry run until its first report has been read.

use std::sync::Arc;
use std::time::Duration;

use super::{read_health, sweep_releases, ReleaseStore, SweepLimits, SweepReport};
use crate::clock::Clock;
use crate::shared::ObjectStore;

/// How often the loop runs a pass (its first pass is at once, at startup).
pub const RELEASE_SWEEP_INTERVAL: Duration = Duration::from_hours(1);

/// What a pass of the sweep loop does, from `SHARED_RELEASE_SWEEP`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ReleaseSweepMode {
    /// No loop is started.
    #[default]
    Off,
    /// Reads and logs the release table's health, and the two alert warnings; calls no object
    /// store and deletes nothing.
    Log,
    /// Runs [`sweep_releases`]: deletes the objects whose release is due.
    Delete,
}

impl ReleaseSweepMode {
    /// The mode named `raw` (`off`, `log` or `delete`); `None` for anything else.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "off" => Some(Self::Off),
            "log" => Some(Self::Log),
            "delete" => Some(Self::Delete),
            _ => None,
        }
    }
}

/// One pass of the loop. `None` for [`ReleaseSweepMode::Off`], for [`ReleaseSweepMode::Log`]
/// (which only logs), when `delete` has no object store, and when the sweep refused or failed
/// (the reason is logged by the sweep).
pub async fn sweep_pass(
    mode: ReleaseSweepMode,
    store: &dyn ReleaseStore,
    objects: Option<&dyn ObjectStore>,
    clock: &dyn Clock,
    limits: SweepLimits,
) -> Option<SweepReport> {
    match mode {
        ReleaseSweepMode::Off => None,
        ReleaseSweepMode::Log => {
            read_health(store).await;
            None
        }
        ReleaseSweepMode::Delete => {
            let Some(objects) = objects else {
                tracing::warn!("shared release sweep skipped: no object store is configured");
                return None;
            };
            match sweep_releases(store, objects, clock, limits).await {
                Ok(report) => Some(report),
                Err(e) => {
                    tracing::warn!(error = %e, "shared release sweep did not run");
                    None
                }
            }
        }
    }
}

/// Runs [`sweep_pass`] at once, then every `interval`, until the task is dropped.
pub async fn run_release_sweep_loop(
    mode: ReleaseSweepMode,
    store: Arc<dyn ReleaseStore>,
    objects: Option<Arc<dyn ObjectStore>>,
    clock: Arc<dyn Clock>,
    interval: Duration,
) {
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        // The first tick completes at once: the startup pass.
        ticker.tick().await;
        sweep_pass(
            mode,
            store.as_ref(),
            objects.as_deref(),
            clock.as_ref(),
            SweepLimits::default(),
        )
        .await;
    }
}

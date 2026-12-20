use std::sync::Arc;
use std::time::Duration;

use super::{read_health, sweep_releases, ReleaseStore, SweepLimits, SweepReport};
use crate::clock::Clock;
use crate::shared::ObjectStore;

pub const RELEASE_SWEEP_INTERVAL: Duration = Duration::from_hours(1);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ReleaseSweepMode {
    #[default]
    Off,
    Log,
    Delete,
}

impl ReleaseSweepMode {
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

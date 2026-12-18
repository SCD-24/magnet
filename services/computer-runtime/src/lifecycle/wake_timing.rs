//! Timing of one bring-up ([`super::ready`]): each phase that ran, recorded into the
//! lifecycle's [`Metrics`] and logged once, keyed by vm id, when the bring-up ends.

use std::time::Duration;

use tokio::time::Instant;

use super::ready::BringUp;
use crate::driver::Restored;
use crate::metrics::{How, Metrics, Outcome, Phase, Series};

/// Message of the one info line each finished bring-up logs.
pub const WAKE_FINISHED: &str = "wake finished";

impl From<BringUp> for How {
    fn from(how: BringUp) -> Self {
        match how {
            BringUp::Start => Self::Start,
            BringUp::Reset { .. } => Self::Reset,
            BringUp::Resume => Self::Resume,
            BringUp::Restore => Self::Restore,
            BringUp::RestoreArchived => Self::RestoreArchived,
        }
    }
}

/// The phases of one bring-up so far; a phase that never ended (not reached, or dropped at the
/// lease deadline) stays `None` and is neither observed nor given a time in the log.
pub(super) struct WakeTiming {
    started: Instant,
    how: How,
    driver: Option<(Duration, Outcome)>,
    daemon_ready: Option<(Duration, Outcome)>,
    set_clock: Option<Duration>,
}

impl WakeTiming {
    /// Starts timing a bring-up of kind `how` now.
    pub(super) fn start(how: BringUp) -> Self {
        Self {
            started: Instant::now(),
            how: how.into(),
            driver: None,
            daemon_ready: None,
            set_clock: None,
        }
    }

    /// The driver call that began at `since` ended with `r`.
    pub(super) fn driver<T, E>(&mut self, since: Instant, r: &Result<T, E>) {
        self.driver = Some((since.elapsed(), Outcome::of(r)));
    }

    /// The wait for the daemon's first answer that began at `since` ended with `r`.
    pub(super) fn daemon_ready<T, E>(&mut self, since: Instant, r: &Result<T, E>) {
        self.daemon_ready = Some((since.elapsed(), Outcome::of(r)));
    }

    /// The guest clock set (or the post-restore hook that replaces it) that began at `since` ended
    /// (it logs its own failures).
    pub(super) fn set_clock(&mut self, since: Instant) {
        self.set_clock = Some(since.elapsed());
    }

    /// Records every phase that ended and the whole bring-up (`outcome`, `cold` boot) into
    /// `metrics`, and logs [`WAKE_FINISHED`] with the vm id and the times in milliseconds
    /// (`-1` for a phase that never ended). For a restore (`restored` is `Some`) the line also
    /// says how the VM came up: `restored="guest"`, or `restored="cold_boot"` with
    /// `cold_boot_reason` (a closed set, [`crate::driver::ColdBootReason::as_str`]).
    pub(super) fn finish(
        self,
        metrics: &Metrics,
        vm_id: &str,
        outcome: Outcome,
        cold: bool,
        restored: Option<Restored>,
    ) {
        let total = self.started.elapsed();
        let step = |phase| Series::new(phase).how(self.how);
        if let Some((took, ok)) = self.driver {
            metrics.observe(step(Phase::Driver).outcome(ok), took);
        }
        if let Some((took, ok)) = self.daemon_ready {
            metrics.observe(step(Phase::DaemonReady).outcome(ok), took);
        }
        if let Some(took) = self.set_clock {
            metrics.observe(step(Phase::SetClock), took);
        }
        let wake = step(Phase::Wake).outcome(outcome).cold_boot(cold);
        metrics.observe(wake, total);
        let ms = |d: Option<Duration>| {
            d.map_or(-1, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        };
        let (restored, reason) = match restored {
            Some(Restored::Guest) => (Some("guest"), None),
            Some(Restored::ColdBoot(r)) => (Some("cold_boot"), Some(r.as_str())),
            None => (None, None),
        };
        tracing::info!(
            vm_id = %vm_id,
            how = self.how.as_str(),
            outcome = outcome.as_str(),
            cold_boot = cold,
            total_ms = ms(Some(total)),
            driver_ms = ms(self.driver.map(|p| p.0)),
            daemon_ready_ms = ms(self.daemon_ready.map(|p| p.0)),
            set_clock_ms = ms(self.set_clock),
            restored,
            cold_boot_reason = reason,
            "{WAKE_FINISHED}"
        );
    }
}

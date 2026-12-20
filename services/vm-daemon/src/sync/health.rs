use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

pub const PULL_STALE_AFTER: Duration = Duration::from_secs(300);
pub const WATCHER_DOWN_AFTER: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Default)]
pub struct SyncHealth(Arc<Mutex<State>>);

#[derive(Debug, Default)]
struct State {
    running: bool,
    failed: Option<String>,
    last_pull_ok: Option<Instant>,
    watcher_down_since: Option<Instant>,
    stale_logged: bool,
}

#[must_use]
pub fn sync_health() -> SyncHealth {
    static HEALTH: OnceLock<SyncHealth> = OnceLock::new();
    HEALTH.get_or_init(SyncHealth::default).clone()
}

impl SyncHealth {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn running(&self, now: Instant) {
        let mut st = self.state();
        st.running = true;
        st.last_pull_ok = Some(now);
    }

    pub fn pull_ok(&self, now: Instant) {
        self.progress(now);
    }

    pub fn progress(&self, now: Instant) {
        let mut st = self.state();
        st.last_pull_ok = Some(now);
        if std::mem::take(&mut st.stale_logged) {
            tracing::info!("shared sync pulls again: health is back to ok");
        }
    }

    pub fn watcher_down(&self, now: Instant) {
        self.state().watcher_down_since.get_or_insert(now);
    }

    pub fn watcher_up(&self) {
        self.state().watcher_down_since = None;
    }

    pub fn failed(&self, reason: &'static str) {
        tracing::error!(reason, "shared sync stopped: health reports it");
        self.state().failed = Some(reason.to_owned());
    }

    pub fn finished(&self) {
        let mut st = self.state();
        st.running = false;
        st.watcher_down_since = None;
    }

    #[must_use]
    pub fn problem_at(&self, now: Instant) -> Option<String> {
        let mut st = self.state();
        if let Some(reason) = &st.failed {
            return Some(reason.clone());
        }
        if !st.running {
            return None;
        }
        if let Some(since) = st.watcher_down_since {
            let down = now.saturating_duration_since(since);
            if down >= WATCHER_DOWN_AFTER {
                return Some(format!(
                    "/shared watcher down for {}s: local changes are not uploaded",
                    down.as_secs()
                ));
            }
        }
        let last = st.last_pull_ok?;
        let idle = now.saturating_duration_since(last);
        if idle < PULL_STALE_AFTER {
            return None;
        }
        if !st.stale_logged {
            st.stale_logged = true;
            tracing::error!(
                idle_secs = idle.as_secs(),
                "shared sync has not pulled successfully: health reports it"
            );
        }
        Some(format!(
            "no successful /shared pull for {}s",
            idle.as_secs()
        ))
    }

    #[must_use]
    pub fn problem(&self) -> Option<String> {
        self.problem_at(Instant::now())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sync_that_never_started_is_healthy() {
        let t0 = Instant::now();
        assert_eq!(
            SyncHealth::default().problem_at(t0 + Duration::from_secs(9999)),
            None
        );
    }

    #[test]
    fn a_pull_that_keeps_succeeding_is_healthy_and_a_silent_one_goes_stale() {
        let health = SyncHealth::default();
        let t0 = Instant::now();
        health.running(t0);
        let later = t0 + PULL_STALE_AFTER - Duration::from_secs(1);
        assert_eq!(health.problem_at(later), None);
        health.pull_ok(later);
        assert_eq!(health.problem_at(later + Duration::from_secs(60)), None);
        let stale = health.problem_at(later + PULL_STALE_AFTER).unwrap();
        assert!(stale.contains("no successful /shared pull"), "{stale}");
        health.pull_ok(later + PULL_STALE_AFTER);
        assert_eq!(health.problem_at(later + PULL_STALE_AFTER), None);
    }

    #[test]
    fn a_watcher_is_reported_only_once_it_stayed_down() {
        let health = SyncHealth::default();
        let t0 = Instant::now();
        health.running(t0);
        health.watcher_down(t0);
        health.pull_ok(t0 + WATCHER_DOWN_AFTER);
        assert_eq!(
            health.problem_at(t0 + WATCHER_DOWN_AFTER - Duration::from_secs(1)),
            None
        );
        let down = health.problem_at(t0 + WATCHER_DOWN_AFTER).unwrap();
        assert!(down.contains("watcher down"), "{down}");
        health.watcher_up();
        assert_eq!(health.problem_at(t0 + WATCHER_DOWN_AFTER), None);
    }

    #[test]
    fn a_pull_that_progresses_is_not_stale_however_long_it_runs() {
        let health = SyncHealth::default();
        let t0 = Instant::now();
        health.running(t0);
        let step = PULL_STALE_AFTER / 3;
        for i in 1..=10 {
            health.progress(t0 + step * i);
            assert_eq!(health.problem_at(t0 + step * i + step), None, "step {i}");
        }
        assert!(health
            .problem_at(t0 + step * 10 + PULL_STALE_AFTER)
            .is_some());
    }

    #[test]
    fn a_failed_sync_is_reported_until_restart_and_a_clean_finish_is_not() {
        let health = SyncHealth::default();
        let t0 = Instant::now();
        health.running(t0);
        health.finished();
        assert_eq!(health.problem_at(t0 + Duration::from_secs(9999)), None);
        health.failed("cannot watch /shared");
        assert_eq!(
            health.problem_at(t0).as_deref(),
            Some("cannot watch /shared")
        );
    }
}

use std::future::Future;
use std::time::{Duration, SystemTime};

use tokio::time::{Instant, MissedTickBehavior};

use super::{woke_up, EventSource, Syncer, WAKE_GAP};

impl Syncer {
    async fn pull_reported(&mut self, why: &str) {
        if self.pull_logged(why).await {
            self.health.pull_ok(Instant::now());
        }
    }

    pub async fn run(mut self, mut source: impl EventSource, shutdown: impl Future<Output = ()>) {
        tokio::pin!(shutdown);
        self.health.running(Instant::now());
        self.load().await;
        if let Err(e) = self.rescan().await {
            tracing::warn!(error = %e, "shared rescan on start failed");
        }
        self.pull_reported("start").await;
        let period = self.cfg.pull_interval;
        let mut pulls = tokio::time::interval_at(Instant::now() + period, period);
        pulls.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut clock = tokio::time::interval(Duration::from_secs(1));
        clock.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut last_wall = SystemTime::now();
        let wakes = self.wakes.clone();
        loop {
            self.relocate_refused(None, Instant::now()).await;
            let due = self.next_due();
            tokio::select! {
                () = &mut shutdown => break,
                ev = source.next() => {
                    let Some(ev) = ev else {
                        self.health.failed("the /shared event source closed: sync stopped");
                        break;
                    };
                    self.ingest(ev, Instant::now());
                }
                () = tokio::time::sleep_until(due.unwrap_or_else(Instant::now)), if due.is_some() => {
                    self.flush_due(Instant::now()).await;
                }
                _ = pulls.tick() => self.pull_reported("interval").await,
                () = wakes.woken() => {
                    self.pull_reported("wake").await;
                    last_wall = SystemTime::now();
                }
                _ = clock.tick() => {
                    let now = SystemTime::now();
                    if woke_up(last_wall, now, WAKE_GAP) {
                        self.pull_reported("wake").await;
                    }
                    last_wall = now;
                }
            }
        }
        self.flush_due(Instant::now() + self.cfg.debounce).await;
        self.health.finished();
    }
}

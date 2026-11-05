//! The mode report against a fake Guard: when it is sent, what it says, and that
//! a failure is retried at the next tick without stopping the loop.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::task::yield_now;
use tokio::time::{advance, sleep};
use tonic::{Code, Status};

use super::report::{reports_mode, run, GateReporter, REPORT_EVERY};
use super::shadow::CHECK_TIMEOUT;
use super::GateMode;

/// Records each reported mode and fails while `failing` is set.
#[derive(Default)]
struct FakeReporter {
    seen: Mutex<Vec<String>>,
    failing: Mutex<bool>,
    hanging: Mutex<bool>,
}

impl FakeReporter {
    fn seen(&self) -> Vec<String> {
        self.seen.lock().unwrap().clone()
    }

    fn failing(&self, on: bool) {
        *self.failing.lock().unwrap() = on;
    }
}

#[tonic::async_trait]
impl GateReporter for FakeReporter {
    async fn report(&self, mode: &str) -> Result<(), Status> {
        self.seen.lock().unwrap().push(mode.to_owned());
        if *self.hanging.lock().unwrap() {
            std::future::pending::<()>().await;
        }
        if *self.failing.lock().unwrap() {
            return Err(Status::new(Code::Unavailable, "down"));
        }
        Ok(())
    }
}

async fn settle() {
    for _ in 0..5 {
        yield_now().await;
    }
}

async fn tick() {
    advance(REPORT_EVERY).await;
    settle().await;
}

fn start(fake: &Arc<FakeReporter>, mode: GateMode) -> tokio::task::JoinHandle<()> {
    tokio::spawn(run(fake.clone(), mode, REPORT_EVERY))
}

#[test]
fn only_shadow_and_enforce_are_reported() {
    assert!(!reports_mode(GateMode::Off));
    assert!(reports_mode(GateMode::Shadow));
    assert!(reports_mode(GateMode::Enforce));
}

#[tokio::test(start_paused = true)]
async fn reports_at_startup_without_waiting_for_a_tick() {
    let fake = Arc::new(FakeReporter::default());
    let task = start(&fake, GateMode::Enforce);
    settle().await;
    assert_eq!(fake.seen(), ["enforce"]);
    task.abort();
}

#[tokio::test(start_paused = true)]
async fn reports_each_mode_as_it_is_spelled_at_every_tick() {
    for (mode, word) in [(GateMode::Shadow, "shadow"), (GateMode::Enforce, "enforce")] {
        let fake = Arc::new(FakeReporter::default());
        let task = start(&fake, mode);
        settle().await;
        tick().await;
        tick().await;
        assert_eq!(fake.seen(), [word; 3]);
        task.abort();
    }
}

#[tokio::test(start_paused = true)]
async fn a_failed_report_is_retried_at_the_next_tick_and_later_success_goes_through() {
    let fake = Arc::new(FakeReporter::default());
    fake.failing(true);
    let task = start(&fake, GateMode::Enforce);
    settle().await;
    tick().await;
    assert_eq!(fake.seen().len(), 2);
    fake.failing(false);
    tick().await;
    assert_eq!(fake.seen().len(), 3);
    assert!(!task.is_finished());
    task.abort();
}

#[tokio::test(start_paused = true)]
async fn a_hanging_guard_is_cut_off_and_the_next_tick_still_reports() {
    let fake = Arc::new(FakeReporter::default());
    *fake.hanging.lock().unwrap() = true;
    let task = start(&fake, GateMode::Enforce);
    settle().await;
    sleep(CHECK_TIMEOUT).await;
    *fake.hanging.lock().unwrap() = false;
    tick().await;
    assert_eq!(fake.seen().len(), 2);
    assert!(!task.is_finished());
    task.abort();
}

#[tokio::test(start_paused = true)]
async fn the_interval_is_injectable() {
    let fake = Arc::new(FakeReporter::default());
    let every = Duration::from_secs(1);
    let task = tokio::spawn(run(fake.clone(), GateMode::Shadow, every));
    settle().await;
    advance(every).await;
    settle().await;
    assert_eq!(fake.seen(), ["shadow", "shadow"]);
    task.abort();
}

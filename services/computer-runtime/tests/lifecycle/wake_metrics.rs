//! Every bring-up records its phase times (driver call, daemon's first answer, clock set) and the
//! whole wake in the lifecycle's metrics, and logs one `wake finished` line keyed by vm id; a
//! desktop records its ensure and stream open. Time is paused, so each value is exact.

use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::common::actions::{timed_env, Env};
use crate::common::{shared, TimedFixture, AGENT, USER};
use crate::row_of;
use computer_runtime::config::DEFAULT_VM_CLAIM_TIMEOUT_SECS as LEASE;
use computer_runtime::driver::ColdBootReason;
use computer_runtime::lifecycle::WAKE_FINISHED;
use computer_runtime::metrics::{Histogram, How, Metrics, Outcome, Phase, Series};

const DRIVER: Duration = Duration::from_secs(2);
const READY: Duration = Duration::from_secs(3);
const CLOCK: Duration = Duration::from_secs(1);

/// A timed env whose lifecycle records into its own registry, with the fake delays set.
fn metered() -> (Env<TimedFixture>, Arc<Metrics>) {
    let mut e = timed_env(LEASE);
    let metrics = Arc::new(Metrics::new());
    e.lifecycle = Arc::new((*e.lifecycle).clone().with_metrics(metrics.clone()));
    e.f.driver.set_delay(DRIVER);
    e.desktops.set_ready_delay(READY);
    e.desktops.set_clock_delay(CLOCK);
    (e, metrics)
}

/// The one observation of `series`: its seconds; fails unless exactly one was recorded.
fn once(m: &Metrics, series: Series) -> f64 {
    let h: Histogram = m
        .get(&series)
        .unwrap_or_else(|| panic!("{series:?}: {:?}", m.series()));
    assert_eq!(h.count, 1, "{series:?}");
    h.sum
}

fn step(phase: Phase, how: How) -> Series {
    Series::new(phase).how(how)
}

#[tokio::test(start_paused = true)]
async fn a_start_records_each_phase_and_the_whole_wake_once() {
    let (e, m) = metered();
    let logs = Captured::default();
    let guard = logs.capture();
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    drop(guard);

    let ok = Outcome::Ok;
    assert_eq!(once(&m, step(Phase::Driver, How::Start).outcome(ok)), 2.0);
    assert_eq!(
        once(&m, step(Phase::DaemonReady, How::Start).outcome(ok)),
        3.0
    );
    assert_eq!(once(&m, step(Phase::SetClock, How::Start)), 1.0);
    let wake = step(Phase::Wake, How::Start).outcome(ok).cold_boot(true);
    assert_eq!(once(&m, wake), 6.0);
    assert_eq!(m.series().len(), 4, "{:?}", m.series());
    // 6 s sits in the le="10" bucket (index 8), never a lower one.
    let h = m.get(&wake).unwrap();
    assert_eq!((h.buckets[7], h.buckets[8]), (0, 1));
    assert!(m.render().contains(
        r#"computer_runtime_wake_seconds_bucket{how="start",outcome="ok",cold_boot="true",le="5"} 0"#
    ));

    let vm = row_of(&e.f.store).id;
    let want = format!(
        "{WAKE_FINISHED} vm_id={vm} how=\"start\" outcome=\"ok\" cold_boot=true total_ms=6000 \
         driver_ms=2000 daemon_ready_ms=3000 set_clock_ms=1000"
    );
    let lines = logs.lines_with(WAKE_FINISHED);
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(
        lines[0].contains(" INFO ") && lines[0].ends_with(&want),
        "{lines:?}\n{want}"
    );
}

#[tokio::test(start_paused = true)]
async fn a_daemon_that_never_answers_records_an_error_wake_without_a_clock_set() {
    let (e, m) = metered();
    e.desktops.fail_on("ready");
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();

    assert_eq!(
        once(&m, step(Phase::Driver, How::Start).outcome(Outcome::Ok)),
        2.0
    );
    let ready = step(Phase::DaemonReady, How::Start).outcome(Outcome::Error);
    assert_eq!(once(&m, ready), 3.0);
    assert!(m.get(&step(Phase::SetClock, How::Start)).is_none());
    let wake = step(Phase::Wake, How::Start)
        .outcome(Outcome::Error)
        .cold_boot(true);
    assert_eq!(once(&m, wake), 5.0);
    assert_eq!(m.series().len(), 3, "{:?}", m.series());
}

#[tokio::test(start_paused = true)]
async fn a_failed_driver_call_records_no_daemon_wait() {
    let (e, m) = metered();
    e.f.driver.fail_on("start");
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap_err();

    assert_eq!(
        once(&m, step(Phase::Driver, How::Start).outcome(Outcome::Error)),
        2.0
    );
    let wake = step(Phase::Wake, How::Start)
        .outcome(Outcome::Error)
        .cold_boot(true);
    assert_eq!(once(&m, wake), 2.0);
    assert_eq!(m.series().len(), 2, "{:?}", m.series());
}

#[tokio::test(start_paused = true)]
async fn each_wake_kind_is_labelled_and_a_snapshot_restore_is_not_cold() {
    let (e, m) = metered();
    let key = shared(USER);
    e.lifecycle.ensure_running(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.lifecycle.ensure_running(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.lifecycle.ensure_running(&key).await.unwrap();

    for how in [How::Resume, How::Restore] {
        assert_eq!(
            once(&m, step(Phase::Driver, how).outcome(Outcome::Ok)),
            2.0,
            "{how:?}"
        );
        let wake = step(Phase::Wake, how).outcome(Outcome::Ok).cold_boot(false);
        assert_eq!(once(&m, wake), 6.0, "{how:?}");
    }
}

/// The `wake finished` line of a restore says how the VM came up: `restored="guest"`, or
/// `restored="cold_boot"` with the reason (a closed set), and for a restore that cold-booted the
/// wake is counted as a cold boot. Other wakes carry neither field.
#[tokio::test(start_paused = true)]
async fn a_restore_logs_how_the_vm_came_up_and_why_it_cold_booted() {
    let (e, m) = metered();
    let key = shared(USER);
    let logs = Captured::default();
    let guard = logs.capture();
    e.lifecycle.ensure_running(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.lifecycle.ensure_running(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    let id = row_of(&e.f.store).id;
    e.f.driver
        .set_snapshot_unusable(&id, ColdBootReason::SnapshotRejected);
    e.lifecycle.ensure_running(&key).await.unwrap();
    drop(guard);

    let lines = logs.lines_with(WAKE_FINISHED);
    assert_eq!(lines.len(), 3, "{lines:?}");
    assert!(
        !lines[0].contains("restored="),
        "a start says nothing: {}",
        lines[0]
    );
    assert!(lines[1].contains(r#"restored="guest""#), "{}", lines[1]);
    assert!(!lines[1].contains("cold_boot_reason"), "{}", lines[1]);
    assert!(
        lines[2].contains(r#"restored="cold_boot""#)
            && lines[2].contains(r#"cold_boot_reason="snapshot_rejected""#)
            && lines[2].contains("cold_boot=true"),
        "{}",
        lines[2]
    );
    let wake = step(Phase::Wake, How::Restore)
        .outcome(Outcome::Ok)
        .cold_boot(true);
    assert_eq!(once(&m, wake), 6.0);
}

#[tokio::test(start_paused = true)]
async fn a_desktop_records_its_ensure_and_its_stream_open() {
    let (e, m) = metered();
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    e.lifecycle.open_stream(&shared(USER), AGENT).await.unwrap();

    let ensured = Series::new(Phase::EnsureDesktop).outcome(Outcome::Ok);
    assert_eq!(once(&m, ensured), 0.0);
    assert_eq!(
        once(&m, Series::new(Phase::StreamOpen).outcome(Outcome::Ok)),
        0.0
    );
}

/// Collects what a test subscriber writes.
#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl io::Write for Captured {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Captured {
    /// Installs a subscriber for the current thread that ends with the returned guard.
    fn capture(&self) -> tracing::subscriber::DefaultGuard {
        let lines = self.clone();
        let sub = tracing_subscriber::fmt()
            .with_writer(move || lines.clone())
            .with_ansi(false)
            .with_max_level(tracing::Level::INFO);
        tracing::subscriber::set_default(sub.finish())
    }

    fn lines_with(&self, part: &str) -> Vec<String> {
        let text = String::from_utf8(self.0.lock().unwrap().clone()).unwrap();
        text.lines()
            .filter(|l| l.contains(part))
            .map(str::to_owned)
            .collect()
    }
}

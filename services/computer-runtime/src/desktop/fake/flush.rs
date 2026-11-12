//! The fake daemon's `/shared` flush seam.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;

use super::super::{FlushDriver, FlushOutcome, FlushReport};
use super::{DesktopCall, FakeDesktopDriver};
use crate::driver::VmSpec;

/// Reads how many calls another fake has seen, at the moment a flush runs.
type FlushMark = Arc<dyn Fn() -> usize + Send + Sync>;

/// What the fake flush answers and what it saw.
#[derive(Default)]
pub(super) struct FakeFlush {
    report: FlushReport,
    failure: Option<FlushOutcome>,
    mark: Option<FlushMark>,
    marks: Vec<usize>,
    delay: Duration,
}

impl fmt::Debug for FakeFlush {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FakeFlush")
            .field("report", &self.report)
            .field("failure", &self.failure)
            .field("marks", &self.marks)
            .field("delay", &self.delay)
            .finish_non_exhaustive()
    }
}

impl FakeDesktopDriver {
    /// Makes every later flush answer `report`.
    pub fn set_flush_report(&self, report: FlushReport) {
        self.flush.lock().unwrap().report = report;
    }

    /// Makes every later flush end as `outcome` (`TimedOut`, `Unreachable` or `Failed`); a
    /// `Report` outcome sets the report instead. Lets a test cover each way a flush fails.
    pub fn set_flush_outcome(&self, outcome: FlushOutcome) {
        let mut flush = self.flush.lock().unwrap();
        match outcome {
            FlushOutcome::Report(report) => (flush.report, flush.failure) = (report, None),
            failure => flush.failure = Some(failure),
        }
    }

    /// Makes every flush record `mark()` when it runs. A test passes a read of the VM driver's
    /// call count, then compares [`Self::flush_marks`] with where that driver's reset or destroy
    /// sits in its own calls to prove the order.
    pub fn on_flush(&self, mark: impl Fn() -> usize + Send + Sync + 'static) {
        self.flush.lock().unwrap().mark = Some(Arc::new(mark));
    }

    /// Makes every later flush take `delay` (on tokio time) after it is recorded, so a test can
    /// let a lease tick or the row move while a flush runs.
    pub fn set_flush_delay(&self, delay: Duration) {
        self.flush.lock().unwrap().delay = delay;
    }

    /// What the [`Self::on_flush`] read gave at each flush so far, in order.
    #[must_use]
    pub fn flush_marks(&self) -> Vec<usize> {
        self.flush.lock().unwrap().marks.clone()
    }
}

#[async_trait]
impl FlushDriver for FakeDesktopDriver {
    /// Records a `flush_shared` call. Ends as `Failed` while `fail_on("flush_shared")` holds,
    /// else as the outcome set with [`FakeDesktopDriver::set_flush_outcome`], else as the report;
    /// answers after the delay set with [`FakeDesktopDriver::set_flush_delay`].
    async fn flush_shared(&self, vm: &VmSpec) -> FlushOutcome {
        let call = DesktopCall {
            op: "flush_shared",
            vm_id: vm.id.clone(),
            agent_id: String::new(),
            shared_enabled: false,
            display: 0,
            held_by_user: false,
        };
        let recorded = self.record(call);
        let (outcome, delay) = {
            let mut flush = self.flush.lock().unwrap();
            if let Some(mark) = flush.mark.clone() {
                let seen = mark();
                flush.marks.push(seen);
            }
            let outcome = match (recorded, flush.failure) {
                (Err(_), _) => FlushOutcome::Failed,
                (Ok(()), Some(failure)) => failure,
                (Ok(()), None) => FlushOutcome::Report(flush.report),
            };
            (outcome, flush.delay)
        };
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        outcome
    }
}

//! `ReportEgressGateMode`: the egress proxy reports its VM gate mode at startup and every 10 s.
//!
//! The computer taint exemption needs the proxy to really enforce, so the Guard grants it only
//! while it holds an `enforce` report no older than [`REPORT_FRESH_FOR`]. No report, a stale one,
//! `off` or `shadow` count as off and a tainted computer write asks.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use guard_proto::guard::v1::{ReportEgressGateModeRequest, ReportEgressGateModeResponse};
use tonic::Status;

use super::Deps;
use crate::config::GateMode;

/// Longest a proxy report counts as the proxy's current mode.
pub const REPORT_FRESH_FOR: Duration = Duration::from_secs(30);
/// Every mode a report may name.
const MODES: [GateMode; 3] = [GateMode::Off, GateMode::Shadow, GateMode::Enforce];

/// The time source that ages a report.
pub type Clock = Arc<dyn Fn() -> Instant + Send + Sync>;

/// The proxy's last reported VM gate mode and when it arrived.
pub struct GateReport {
    last: Mutex<Option<(GateMode, Instant)>>,
    clock: Clock,
    /// Set once the missing or stale report is logged; a fresh report clears it.
    warned: AtomicBool,
}

impl Default for GateReport {
    fn default() -> Self {
        Self::new(Arc::new(Instant::now))
    }
}

impl GateReport {
    /// No report yet, aged by `clock`.
    #[must_use]
    pub fn new(clock: Clock) -> Self {
        Self {
            last: Mutex::new(None),
            clock,
            warned: AtomicBool::new(false),
        }
    }

    /// Stores `raw` as the proxy's mode now. An empty or unknown mode is refused and not stored.
    pub fn record(&self, raw: &str) -> Result<(), Status> {
        let mode = MODES.into_iter().find(|m| m.as_str() == raw);
        let mode = mode.ok_or_else(|| Status::invalid_argument("unknown_gate_mode"))?;
        let now = (self.clock)();
        *self.last.lock().unwrap_or_else(PoisonError::into_inner) = Some((mode, now));
        self.warned.store(false, Ordering::SeqCst);
        Ok(())
    }

    /// The reported mode while it is no older than [`REPORT_FRESH_FOR`]; `None` when there is no
    /// report or it is stale.
    #[must_use]
    pub fn fresh(&self) -> Option<GateMode> {
        let last = *self.last.lock().unwrap_or_else(PoisonError::into_inner);
        let (mode, at) = last?;
        let age = (self.clock)().saturating_duration_since(at);
        (age <= REPORT_FRESH_FOR).then_some(mode)
    }

    /// Logs, once until a fresh report arrives, that the exemption is withheld for want of one.
    fn warn_once(&self) {
        if self.warned.swap(true, Ordering::SeqCst) {
            return;
        }
        let reported = self
            .last
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .is_some();
        tracing::warn!(
            reported,
            fresh_for_secs = REPORT_FRESH_FOR.as_secs(),
            "no fresh egress proxy gate report; tainted computer writes ask"
        );
    }
}

impl Deps {
    /// The VM gate the computer taint exemption reads: this process's `vm_gate_mode` while the
    /// proxy's fresh report is `enforce`, otherwise off.
    #[must_use]
    pub fn effective_vm_gate(&self) -> GateMode {
        match self.vm_gate_report.fresh() {
            Some(GateMode::Enforce) => self.vm_gate_mode,
            Some(_) => GateMode::Off,
            None => {
                if self.vm_gate_mode == GateMode::Enforce {
                    self.vm_gate_report.warn_once();
                }
                GateMode::Off
            }
        }
    }
}

/// Stores the proxy's reported mode. The caller is checked to be the egress proxy.
pub fn handle(
    d: &Deps,
    req: &ReportEgressGateModeRequest,
) -> Result<ReportEgressGateModeResponse, Status> {
    d.vm_gate_report.record(&req.gate_mode)?;
    Ok(ReportEgressGateModeResponse {})
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A report on a clock the test moves by hand.
    fn manual() -> (GateReport, Arc<Mutex<Instant>>) {
        let now = Arc::new(Mutex::new(Instant::now()));
        let read = now.clone();
        (
            GateReport::new(Arc::new(move || *read.lock().unwrap())),
            now,
        )
    }

    fn advance(now: &Mutex<Instant>, by: Duration) {
        *now.lock().unwrap() += by;
    }

    #[test]
    fn a_report_is_fresh_up_to_thirty_seconds_and_stale_after() {
        let (report, now) = manual();
        assert_eq!(report.fresh(), None);
        report.record("enforce").unwrap();
        advance(&now, REPORT_FRESH_FOR);
        assert_eq!(report.fresh(), Some(GateMode::Enforce));
        advance(&now, Duration::from_secs(1));
        assert_eq!(report.fresh(), None);
        report.record("shadow").unwrap();
        assert_eq!(report.fresh(), Some(GateMode::Shadow));
    }

    #[test]
    fn an_empty_or_unknown_mode_is_refused_and_never_stored() {
        let (report, now) = manual();
        for raw in ["", "Enforce", "enforce ", "on"] {
            let err = report.record(raw).unwrap_err();
            assert_eq!(err.code(), tonic::Code::InvalidArgument, "{raw:?}");
            assert_eq!(report.fresh(), None, "{raw:?}");
        }
        report.record("enforce").unwrap();
        advance(&now, REPORT_FRESH_FOR);
        assert!(report.record("bogus").is_err());
        advance(&now, Duration::from_secs(1));
        assert_eq!(report.fresh(), None, "a refused report refreshes nothing");
    }

    #[test]
    fn the_warning_fires_once_and_a_fresh_report_rearms_it() {
        let (report, _) = manual();
        report.warn_once();
        assert!(report.warned.load(Ordering::SeqCst));
        report.warn_once();
        report.record("off").unwrap();
        assert!(!report.warned.load(Ordering::SeqCst));
    }
}

//! Wake and lifecycle timing metrics, rendered in the Prometheus text exposition format.
//!
//! Every series is keyed by a closed [`Series`]: a [`Phase`] and optional [`How`], [`Outcome`]
//! and cold-boot labels, all drawn from fixed sets, so the number of series is bounded. A VM id
//! is never a label: it goes to the structured logs only (`wake finished`, see the README).
//!
//! Emitted families (seconds, fixed [`BUCKETS`]):
//! - `computer_runtime_wake_seconds{how,outcome,cold_boot}`: a whole bring-up, from the claim to
//!   the cold-boot bookkeeping after the guest clock was set.
//! - `computer_runtime_phase_seconds{phase,...}`: one step of it or of a desktop: `driver` (the
//!   driver call: start, reset, resume or snapshot restore), `daemon_ready` (first answer of the
//!   VM daemon over vsock mTLS, the first heartbeat), `set_clock`, `ensure_desktop`,
//!   `stream_open`, `archive_fetch` (the Firecracker driver copying an archive back).
//!
//! Reserved, not emitted: no code exists for them yet, so no value is ever made up. The UFFD
//! page-server phases of the cold-wake design (`handler_ready`, `handler_copy_done`, the guest
//! fault count) need the page server; `first_frame` per desktop needs the first RFB framebuffer
//! update to be parsed (`stream_open` ends when the stream is open, before any frame).
//!
//! Durations are measured on [`tokio::time::Instant`], so tests with paused time see exact values.

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::fmt::Write as _;
use std::future::{ready, Ready};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::task::{Context, Poll};
use std::time::Duration;

/// Path the health server answers the metrics on.
pub const METRICS_PATH: &str = "/metrics";

/// Upper bounds (seconds) of the histogram buckets; `+Inf` follows.
pub const BUCKETS: [f64; 12] = [
    0.01, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 120.0,
];

const WAKE_FAMILY: &str = "computer_runtime_wake_seconds";
const PHASE_FAMILY: &str = "computer_runtime_phase_seconds";

/// A timed step. Declaration order is the rendering order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Phase {
    /// A whole bring-up (its own family, `computer_runtime_wake_seconds`).
    Wake,
    /// The driver call of a bring-up (the restore API for a snapshot restore).
    Driver,
    /// Until the VM daemon first answered after the driver call.
    DaemonReady,
    /// Setting the guest clock (best effort; outcome not labelled, failures are logged).
    SetClock,
    /// The daemon starting or confirming one agent desktop.
    EnsureDesktop,
    /// Opening one desktop stream (ends before its first frame).
    StreamOpen,
    /// Copying an archived VM back from cold storage (the download of a cold wake).
    ArchiveFetch,
}

impl Phase {
    /// The `phase` label value.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Wake => "wake",
            Self::Driver => "driver",
            Self::DaemonReady => "daemon_ready",
            Self::SetClock => "set_clock",
            Self::EnsureDesktop => "ensure_desktop",
            Self::StreamOpen => "stream_open",
            Self::ArchiveFetch => "archive_fetch",
        }
    }
}

/// How a VM was brought up.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum How {
    /// Boot from the image.
    Start,
    /// Rebuild from the image.
    Reset,
    /// Resume from PAUSED.
    Resume,
    /// Restore the HIBERNATED snapshot.
    Restore,
    /// Restore from cold storage (ARCHIVED).
    RestoreArchived,
}

impl How {
    /// The `how` label value.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Reset => "reset",
            Self::Resume => "resume",
            Self::Restore => "restore",
            Self::RestoreArchived => "restore_archived",
        }
    }
}

/// Whether a timed step succeeded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Outcome {
    /// It succeeded.
    Ok,
    /// It failed (or, for a wake, was abandoned).
    Error,
}

impl Outcome {
    /// `Ok` for `Ok(_)`, else `Error`.
    #[must_use]
    pub fn of<T, E>(r: &Result<T, E>) -> Self {
        if r.is_ok() {
            Self::Ok
        } else {
            Self::Error
        }
    }

    /// The `outcome` label value.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Error => "error",
        }
    }
}

/// One series: a phase and its labels; a label left `None` is not rendered.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Series {
    /// The step.
    pub phase: Phase,
    /// The kind of bring-up, for the steps of one.
    pub how: Option<How>,
    /// How the step ended, when it can tell.
    pub outcome: Option<Outcome>,
    /// Whether the bring-up booted from the image (on `Wake` only).
    pub cold_boot: Option<bool>,
}

impl Series {
    /// `phase` with no labels.
    #[must_use]
    pub fn new(phase: Phase) -> Self {
        Self {
            phase,
            how: None,
            outcome: None,
            cold_boot: None,
        }
    }

    /// With the `how` label.
    #[must_use]
    pub fn how(mut self, how: How) -> Self {
        self.how = Some(how);
        self
    }

    /// With the `outcome` label.
    #[must_use]
    pub fn outcome(mut self, outcome: Outcome) -> Self {
        self.outcome = Some(outcome);
        self
    }

    /// With the `cold_boot` label.
    #[must_use]
    pub fn cold_boot(mut self, cold: bool) -> Self {
        self.cold_boot = Some(cold);
        self
    }

    fn family(self) -> &'static str {
        if self.phase == Phase::Wake {
            WAKE_FAMILY
        } else {
            PHASE_FAMILY
        }
    }

    fn labels(self) -> Vec<(&'static str, &'static str)> {
        let mut labels = Vec::new();
        if self.phase != Phase::Wake {
            labels.push(("phase", self.phase.as_str()));
        }
        if let Some(how) = self.how {
            labels.push(("how", how.as_str()));
        }
        if let Some(outcome) = self.outcome {
            labels.push(("outcome", outcome.as_str()));
        }
        if let Some(cold) = self.cold_boot {
            labels.push(("cold_boot", if cold { "true" } else { "false" }));
        }
        labels
    }
}

/// One histogram: a count per bucket (not cumulative), the `+Inf` overflow, sum and count.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Histogram {
    /// Observations that fell in each of [`BUCKETS`] (and no lower one).
    pub buckets: [u64; BUCKETS.len()],
    /// Observations above the last bucket.
    pub overflow: u64,
    /// Sum of the observed seconds.
    pub sum: f64,
    /// Number of observations.
    pub count: u64,
}

impl Histogram {
    fn observe(&mut self, secs: f64) {
        match BUCKETS.iter().position(|le| secs <= *le) {
            Some(i) => self.buckets[i] += 1,
            None => self.overflow += 1,
        }
        self.sum += secs;
        self.count += 1;
    }
}

/// The registry. One mutex over a small map: observations are a few per wake.
#[derive(Debug, Default)]
pub struct Metrics {
    series: Mutex<BTreeMap<Series, Histogram>>,
}

impl Metrics {
    /// An empty registry.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Records `took` in `series`.
    pub fn observe(&self, series: Series, took: Duration) {
        let mut map = self.series.lock().unwrap_or_else(PoisonError::into_inner);
        map.entry(series).or_default().observe(took.as_secs_f64());
    }

    /// The histogram of `series`, if anything was observed in it.
    #[must_use]
    pub fn get(&self, series: &Series) -> Option<Histogram> {
        let map = self.series.lock().unwrap_or_else(PoisonError::into_inner);
        map.get(series).cloned()
    }

    /// Every series observed so far, in rendering order.
    #[must_use]
    pub fn series(&self) -> Vec<Series> {
        let map = self.series.lock().unwrap_or_else(PoisonError::into_inner);
        map.keys().copied().collect()
    }

    /// The registry in the Prometheus text format (0.0.4): each family's HELP and TYPE once,
    /// then per series its cumulative `_bucket` lines (`+Inf` last), `_sum` and `_count`.
    #[must_use]
    pub fn render(&self) -> String {
        let map = self.series.lock().unwrap_or_else(PoisonError::into_inner);
        let mut out = String::new();
        let mut family = "";
        for (series, h) in map.iter() {
            if series.family() != family {
                family = series.family();
                let help = if family == WAKE_FAMILY {
                    "Seconds a VM bring-up took, from its claim to the clock set."
                } else {
                    "Seconds one step of a VM bring-up or of a desktop took."
                };
                let _ = writeln!(out, "# HELP {family} {help}\n# TYPE {family} histogram");
            }
            let labels = series.labels();
            let mut cumulative = 0;
            for (le, n) in BUCKETS.iter().zip(h.buckets) {
                cumulative += n;
                let le = format!("{le}");
                let _ = writeln!(
                    out,
                    "{family}_bucket{} {cumulative}",
                    fmt_labels(&labels, Some(&le))
                );
            }
            let _ = writeln!(
                out,
                "{family}_bucket{} {}",
                fmt_labels(&labels, Some("+Inf")),
                h.count
            );
            let _ = writeln!(out, "{family}_sum{} {}", fmt_labels(&labels, None), h.sum);
            let _ = writeln!(
                out,
                "{family}_count{} {}",
                fmt_labels(&labels, None),
                h.count
            );
        }
        out
    }
}

/// `{a="x",le="1"}`, or nothing for no labels. Values are static and need no escaping.
fn fmt_labels(labels: &[(&str, &str)], le: Option<&str>) -> String {
    let mut parts: Vec<String> = labels.iter().map(|(k, v)| format!("{k}=\"{v}\"")).collect();
    if let Some(le) = le {
        parts.push(format!("le=\"{le}\""));
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!("{{{}}}", parts.join(","))
    }
}

/// The process-wide registry that `/metrics` renders and a [`crate::lifecycle::Lifecycle`]
/// records into unless given its own.
pub fn global() -> &'static Arc<Metrics> {
    static GLOBAL: OnceLock<Arc<Metrics>> = OnceLock::new();
    GLOBAL.get_or_init(|| Arc::new(Metrics::new()))
}

/// A tower service answering any request with [`Metrics::render`] of its registry; mounted at
/// [`METRICS_PATH`] next to the health route.
#[derive(Debug, Clone)]
pub struct MetricsService(Arc<Metrics>);

impl MetricsService {
    /// Serves `metrics`.
    #[must_use]
    pub fn new(metrics: Arc<Metrics>) -> Self {
        Self(metrics)
    }

    /// Serves the [`global`] registry.
    #[must_use]
    pub fn global() -> Self {
        Self(global().clone())
    }
}

impl<R> tower::Service<R> for MetricsService {
    type Response = String;
    type Error = Infallible;
    type Future = Ready<Result<String, Infallible>>;

    fn poll_ready(&mut self, _cx: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, _req: R) -> Self::Future {
        ready(Ok(self.0.render()))
    }
}

/// `router` with [`METRICS_PATH`] answering the [`global`] registry.
pub fn with_route(router: tonic::service::AxumRouter) -> tonic::service::AxumRouter {
    router.route_service(METRICS_PATH, MetricsService::global())
}

#[cfg(test)]
#[path = "metrics_tests.rs"]
mod tests;

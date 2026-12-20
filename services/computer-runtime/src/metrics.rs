use std::collections::BTreeMap;
use std::convert::Infallible;
use std::fmt::Write as _;
use std::future::{ready, Ready};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::task::{Context, Poll};
use std::time::Duration;

pub const METRICS_PATH: &str = "/metrics";

pub const BUCKETS: [f64; 12] = [
    0.01, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 120.0,
];

const WAKE_FAMILY: &str = "computer_runtime_wake_seconds";
const PHASE_FAMILY: &str = "computer_runtime_phase_seconds";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Phase {
    Wake,
    Driver,
    DaemonReady,
    SetClock,
    EnsureDesktop,
    StreamOpen,
    ArchiveFetch,
}

impl Phase {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum How {
    Start,
    Reset,
    Resume,
    Restore,
    RestoreArchived,
}

impl How {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Outcome {
    Ok,
    Error,
}

impl Outcome {
    #[must_use]
    pub fn of<T, E>(r: &Result<T, E>) -> Self {
        if r.is_ok() {
            Self::Ok
        } else {
            Self::Error
        }
    }

    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Error => "error",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Series {
    pub phase: Phase,
    pub how: Option<How>,
    pub outcome: Option<Outcome>,
    pub cold_boot: Option<bool>,
}

impl Series {
    #[must_use]
    pub fn new(phase: Phase) -> Self {
        Self {
            phase,
            how: None,
            outcome: None,
            cold_boot: None,
        }
    }

    #[must_use]
    pub fn how(mut self, how: How) -> Self {
        self.how = Some(how);
        self
    }

    #[must_use]
    pub fn outcome(mut self, outcome: Outcome) -> Self {
        self.outcome = Some(outcome);
        self
    }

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

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Histogram {
    pub buckets: [u64; BUCKETS.len()],
    pub overflow: u64,
    pub sum: f64,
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

#[derive(Debug, Default)]
pub struct Metrics {
    series: Mutex<BTreeMap<Series, Histogram>>,
}

impl Metrics {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn observe(&self, series: Series, took: Duration) {
        let mut map = self.series.lock().unwrap_or_else(PoisonError::into_inner);
        map.entry(series).or_default().observe(took.as_secs_f64());
    }

    #[must_use]
    pub fn get(&self, series: &Series) -> Option<Histogram> {
        let map = self.series.lock().unwrap_or_else(PoisonError::into_inner);
        map.get(series).cloned()
    }

    #[must_use]
    pub fn series(&self) -> Vec<Series> {
        let map = self.series.lock().unwrap_or_else(PoisonError::into_inner);
        map.keys().copied().collect()
    }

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

pub fn global() -> &'static Arc<Metrics> {
    static GLOBAL: OnceLock<Arc<Metrics>> = OnceLock::new();
    GLOBAL.get_or_init(|| Arc::new(Metrics::new()))
}

#[derive(Debug, Clone)]
pub struct MetricsService(Arc<Metrics>);

impl MetricsService {
    #[must_use]
    pub fn new(metrics: Arc<Metrics>) -> Self {
        Self(metrics)
    }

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

pub fn with_route(router: tonic::service::AxumRouter) -> tonic::service::AxumRouter {
    router.route_service(METRICS_PATH, MetricsService::global())
}

#[cfg(test)]
#[path = "metrics_tests.rs"]
mod tests;

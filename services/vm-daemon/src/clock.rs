//! `SetClock`: sets the guest's `CLOCK_REALTIME` from the host's on every wake. A Firecracker
//! guest restored from a snapshot resumes at the snapshot's time, which breaks TLS through the
//! egress proxy, token expiry and guest timestamps until something sets it. The host is
//! authoritative, so the clock may step back. After a forward step longer than the sync's
//! [`WAKE_GAP`] the `/shared` sync is woken at once ([`WakeHandle`]).

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::fmt;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use guard_proto::vmdaemon::v1::{SetClockRequest, SetClockResponse};
use service_kit::mtls::peer_spiffe_id;
use tokio::sync::Notify;
use tonic::{Request, Response, Status};

use crate::api::check_caller;
use crate::host::{Host, HostError};
use crate::sync::WAKE_GAP;

/// Nanoseconds in one second.
pub const NANOS_PER_SEC: i64 = 1_000_000_000;
/// A guest clock this close to the host's (either way) is left alone.
pub const CLOCK_SET_THRESHOLD: Duration = Duration::from_secs(1);
/// The earliest time `SetClock` accepts: 2026-11-01T00:00:00Z. A sanity floor that rejects
/// obviously bogus host times (zero, negatives, a host clock reset to the epoch); it is not the
/// image build time and says nothing about when this daemon was built.
pub const CLOCK_FLOOR_UNIX_NANOS: i64 = 1_793_491_200 * NANOS_PER_SEC;

/// Asks the running `/shared` syncer to pull now, as on a wake from pause or hibernate; cheap to
/// clone. A wake sent while the syncer is busy is kept until it next waits (several count as one).
#[derive(Debug, Clone, Default)]
pub struct WakeHandle(Arc<Notify>);

impl WakeHandle {
    /// Asks for a wake pull.
    pub fn wake(&self) {
        self.0.notify_one();
    }

    /// Resolves at the next wake asked for (at once when one is waiting). Cancel-safe.
    pub async fn woken(&self) {
        self.0.notified().await;
    }
}

/// The process-wide wake of the `/shared` sync: what a syncer listens on unless given another
/// (`Syncer::with_wakes`), and what `SetClock` wakes unless given another.
#[must_use]
pub fn wake_handle() -> WakeHandle {
    static WAKE: OnceLock<WakeHandle> = OnceLock::new();
    WAKE.get_or_init(WakeHandle::default).clone()
}

/// What [`set_clock`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClockSet {
    /// The guest clock before the call, in nanoseconds since the Unix epoch.
    pub previous_unix_nanos: i64,
    /// Whether the clock was set.
    pub applied: bool,
}

/// Why [`set_clock`] did not set the clock.
#[derive(Debug)]
pub enum ClockError {
    /// The time asked for is before [`CLOCK_FLOOR_UNIX_NANOS`] (zero and negatives included).
    BelowFloor,
    /// The host could not set the clock.
    Host(HostError),
}

impl fmt::Display for ClockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BelowFloor => f.write_str("time before the sanity floor"),
            Self::Host(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for ClockError {}

/// Sets `host`'s clock to `unix_nanos` when it is more than [`CLOCK_SET_THRESHOLD`] away, and
/// wakes `wakes` after a forward step longer than [`WAKE_GAP`].
pub fn set_clock(
    host: &dyn Host,
    wakes: &WakeHandle,
    unix_nanos: i64,
) -> Result<ClockSet, ClockError> {
    if unix_nanos < CLOCK_FLOOR_UNIX_NANOS {
        return Err(ClockError::BelowFloor);
    }
    let previous = host.realtime_nanos();
    let step = unix_nanos.saturating_sub(previous);
    if u128::from(step.unsigned_abs()) <= CLOCK_SET_THRESHOLD.as_nanos() {
        return Ok(ClockSet {
            previous_unix_nanos: previous,
            applied: false,
        });
    }
    host.set_realtime_nanos(unix_nanos)
        .map_err(ClockError::Host)?;
    log_step(step);
    if u128::try_from(step).is_ok_and(|s| s > WAKE_GAP.as_nanos()) {
        wakes.wake();
    }
    Ok(ClockSet {
        previous_unix_nanos: previous,
        applied: true,
    })
}

/// Logs a step of `step` nanoseconds: forward at info, backward at warn.
fn log_step(step: i64) {
    let delta_secs = step / NANOS_PER_SEC;
    if step > 0 {
        tracing::info!(delta_secs, "guest clock stepped forward to the host's");
    } else {
        tracing::warn!(delta_secs, "guest clock stepped back to the host's");
    }
}

/// Handles one `SetClock` call: only the Computer Runtime may set the clock.
pub fn set_clock_rpc(
    request: &Request<SetClockRequest>,
    host: &dyn Host,
    wakes: &WakeHandle,
) -> Result<Response<SetClockResponse>, Status> {
    check_caller(&peer_spiffe_id(request)?)?;
    match set_clock(host, wakes, request.get_ref().unix_nanos) {
        Ok(set) => Ok(Response::new(SetClockResponse {
            previous_unix_nanos: set.previous_unix_nanos,
            applied: set.applied,
        })),
        Err(ClockError::BelowFloor) => Err(Status::invalid_argument("unix_nanos_too_early")),
        Err(ClockError::Host(e)) => {
            tracing::error!(error = %e, "guest clock not set");
            Err(Status::internal("clock_not_set"))
        }
    }
}

/// The process's `CLOCK_REALTIME` in nanoseconds since the Unix epoch; 0 before the epoch, and
/// saturated past `i64::MAX` (the year 2262).
#[must_use]
pub fn system_realtime_nanos() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_nanos()).unwrap_or(i64::MAX))
}

/// Sets the process's `CLOCK_REALTIME` to `nanos` since the Unix epoch; needs `CAP_SYS_TIME`.
pub(crate) fn set_system_realtime(nanos: i64) -> Result<(), HostError> {
    let ts = libc::timespec {
        tv_sec: nanos.div_euclid(NANOS_PER_SEC),
        tv_nsec: nanos.rem_euclid(NANOS_PER_SEC),
    };
    // SAFETY: `ts` is a valid timespec that outlives the call; the kernel only reads it.
    if unsafe { libc::clock_settime(libc::CLOCK_REALTIME, &raw const ts) } == 0 {
        Ok(())
    } else {
        let e = std::io::Error::last_os_error();
        Err(HostError(format!("clock_settime: {e}")))
    }
}

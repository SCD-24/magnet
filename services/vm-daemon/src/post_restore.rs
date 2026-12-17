//! `PostRestore`: what a guest restored from a snapshot needs before it is used again. It may have
//! slept for up to 30 days, so the Computer Runtime sends this, instead of `SetClock`, once the
//! daemon of a restored guest answers. In order:
//!
//! 1. The clock is set from the host's, as `SetClock` does ([`set_clock`]). When that fails
//!    nothing else is done.
//! 2. The daemon's own leaf certificate (its SVID, `VM_DAEMON_TLS_CERT`) is checked against the
//!    clock just set: valid, expiring within [`IDENTITY_RENEWAL_MARGIN`], expired, or unreadable.
//!    Only reported, never fatal: the guest holds no CA key and cannot mint a new one; only a cold
//!    boot by the host renews it.
//! 3. Every connection the egress relay was carrying is closed ([`RelayReset`]): their host ends
//!    over vsock died with the snapshot. The relay keeps listening.
//! 4. The `/shared` sync is woken whatever the step was ([`WakeHandle`]), so it pulls at once
//!    and finds out about a dead channel now rather than at its next interval.
//!
//! Nothing here ever logs certificate content, only its state and notAfter.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::path::{Path, PathBuf};
use std::time::Duration;

use guard_proto::vmdaemon::v1::{
    IdentityState as PbIdentityState, PostRestoreRequest, PostRestoreResponse,
};
use service_kit::mtls::peer_spiffe_id;
use tonic::{Request, Response, Status};

use crate::api::check_caller;
use crate::clock::{set_clock, ClockError, ClockSet, WakeHandle, NANOS_PER_SEC};
use crate::host::Host;
use crate::relay::RelayReset;

/// A leaf expiring within this of the guest clock is reported [`IdentityState::Expiring`]. It
/// mirrors the Computer Runtime's `driver::firecracker::renewal::RENEWAL_MARGIN` (the margin
/// within which the host refuses to restore a snapshot and cold-boots it instead); the two must
/// stay equal, which a Computer Runtime test checks (`the_renewal_margins_of_host_and_guest_agree`).
pub const IDENTITY_RENEWAL_MARGIN: Duration = Duration::from_hours(2 * 24);
/// Environment variable naming the daemon's leaf certificate PEM file.
pub const TLS_CERT_ENV: &str = "VM_DAEMON_TLS_CERT";
/// Largest certificate file read; a bigger one is unreadable.
const MAX_CERT_BYTES: u64 = 1024 * 1024;

/// The state of the daemon's leaf certificate against the guest clock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdentityState {
    /// Valid for longer than [`IDENTITY_RENEWAL_MARGIN`].
    Valid,
    /// Valid, but expires within [`IDENTITY_RENEWAL_MARGIN`].
    Expiring,
    /// Past its notAfter, or before its notBefore.
    Expired,
    /// Missing, unreadable or not a certificate.
    Unreadable,
}

/// The daemon's leaf certificate as [`identity_of`] found it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Identity {
    /// Its state.
    pub state: IdentityState,
    /// Its notAfter in seconds since the Unix epoch; 0 when unreadable.
    pub not_after_unix: i64,
}

impl Identity {
    const UNREADABLE: Self = Self {
        state: IdentityState::Unreadable,
        not_after_unix: 0,
    };
}

/// The state of the first certificate of `pem` at `now_unix_nanos`.
#[must_use]
pub fn identity_of(pem: &[u8], now_unix_nanos: i64) -> Identity {
    let Ok((_, block)) = x509_parser::pem::parse_x509_pem(pem) else {
        return Identity::UNREADABLE;
    };
    let Ok(cert) = block.parse_x509() else {
        return Identity::UNREADABLE;
    };
    let validity = cert.validity();
    let (not_before, not_after) = (
        validity.not_before.timestamp(),
        validity.not_after.timestamp(),
    );
    let now = now_unix_nanos.div_euclid(NANOS_PER_SEC);
    let margin = i64::try_from(IDENTITY_RENEWAL_MARGIN.as_secs()).unwrap_or(i64::MAX);
    let state = if now < not_before || now >= not_after {
        IdentityState::Expired
    } else if not_after <= now.saturating_add(margin) {
        IdentityState::Expiring
    } else {
        IdentityState::Valid
    };
    Identity {
        state,
        not_after_unix: not_after,
    }
}

/// The state of the leaf certificate at `path` at `now_unix_nanos`; unreadable without a path.
#[must_use]
pub fn read_identity(path: Option<&Path>, now_unix_nanos: i64) -> Identity {
    let Some(path) = path else {
        return Identity::UNREADABLE;
    };
    let read = std::fs::metadata(path).and_then(|m| {
        if m.len() > MAX_CERT_BYTES {
            Err(std::io::Error::other("certificate file too large"))
        } else {
            std::fs::read(path)
        }
    });
    match read {
        Ok(pem) => identity_of(&pem, now_unix_nanos),
        Err(e) => {
            tracing::warn!(error = %e, "post-restore: leaf certificate not readable");
            Identity::UNREADABLE
        }
    }
}

/// The leaf certificate path of the running daemon (`VM_DAEMON_TLS_CERT`), if set.
#[must_use]
pub fn cert_path_from_env() -> Option<PathBuf> {
    std::env::var_os(TLS_CERT_ENV).map(PathBuf::from)
}

/// What one post-restore run touches.
#[derive(Clone, Copy)]
pub struct Targets<'a> {
    /// The host whose clock is set.
    pub host: &'a dyn Host,
    /// The `/shared` sync wake.
    pub wakes: &'a WakeHandle,
    /// The egress relay's connections.
    pub relay: &'a RelayReset,
    /// The daemon's leaf certificate, if it has one.
    pub cert: Option<&'a Path>,
}

/// What [`post_restore`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Restored {
    /// The clock step.
    pub clock: ClockSet,
    /// The leaf certificate against the clock just set.
    pub identity: Identity,
    /// How many relayed connections were closed.
    pub relay_connections_reset: usize,
    /// Whether the `/shared` sync was woken.
    pub sync_woken: bool,
}

/// Runs the post-restore steps (module docs) at the host time `unix_nanos`. A clock that cannot
/// be set is the only error, and nothing else is done then.
///
/// # Errors
/// As [`set_clock`].
pub fn post_restore(t: Targets<'_>, unix_nanos: i64) -> Result<Restored, ClockError> {
    let clock = set_clock(t.host, t.wakes, unix_nanos)?;
    tracing::info!(
        applied = clock.applied,
        delta_secs = unix_nanos.saturating_sub(clock.previous_unix_nanos) / NANOS_PER_SEC,
        "post-restore: guest clock synced"
    );
    let identity = read_identity(t.cert, unix_nanos);
    log_identity(identity);
    let relay_connections_reset = t.relay.reset();
    tracing::info!(
        relay_connections_reset,
        "post-restore: egress relay connections closed"
    );
    // A forward step past WAKE_GAP already woke the sync; a second wake counts as one.
    t.wakes.wake();
    tracing::info!("post-restore: /shared sync woken");
    Ok(Restored {
        clock,
        identity,
        relay_connections_reset,
        sync_woken: true,
    })
}

/// Logs the identity state: anything but valid at warn.
fn log_identity(identity: Identity) {
    let Identity {
        state,
        not_after_unix,
    } = identity;
    if state == IdentityState::Valid {
        tracing::info!(not_after_unix, "post-restore: leaf certificate valid");
    } else {
        tracing::warn!(
            ?state,
            not_after_unix,
            "post-restore: leaf certificate not valid for long: the host must cold-boot the guest to renew it"
        );
    }
}

fn pb_state(state: IdentityState) -> PbIdentityState {
    match state {
        IdentityState::Valid => PbIdentityState::Valid,
        IdentityState::Expiring => PbIdentityState::Expiring,
        IdentityState::Expired => PbIdentityState::Expired,
        IdentityState::Unreadable => PbIdentityState::Unreadable,
    }
}

/// Handles one `PostRestore` call: only the Computer Runtime may call it.
pub fn post_restore_rpc(
    request: &Request<PostRestoreRequest>,
    t: Targets<'_>,
) -> Result<Response<PostRestoreResponse>, Status> {
    check_caller(&peer_spiffe_id(request)?)?;
    match post_restore(t, request.get_ref().unix_nanos) {
        Ok(r) => Ok(Response::new(PostRestoreResponse {
            previous_unix_nanos: r.clock.previous_unix_nanos,
            clock_applied: r.clock.applied,
            identity: pb_state(r.identity.state).into(),
            identity_not_after_unix: r.identity.not_after_unix,
            relay_connections_reset: u32::try_from(r.relay_connections_reset).unwrap_or(u32::MAX),
            sync_woken: r.sync_woken,
        })),
        Err(ClockError::BelowFloor) => Err(Status::invalid_argument("unix_nanos_too_early")),
        Err(ClockError::Host(e)) => {
            tracing::error!(error = %e, "post-restore: guest clock not set");
            Err(Status::internal("clock_not_set"))
        }
    }
}

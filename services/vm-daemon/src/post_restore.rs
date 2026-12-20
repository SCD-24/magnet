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

pub const IDENTITY_RENEWAL_MARGIN: Duration = Duration::from_hours(2 * 24);
pub const TLS_CERT_ENV: &str = "VM_DAEMON_TLS_CERT";
const MAX_CERT_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdentityState {
    Valid,
    Expiring,
    Expired,
    Unreadable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Identity {
    pub state: IdentityState,
    pub not_after_unix: i64,
}

impl Identity {
    const UNREADABLE: Self = Self {
        state: IdentityState::Unreadable,
        not_after_unix: 0,
    };
}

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

#[must_use]
pub fn cert_path_from_env() -> Option<PathBuf> {
    std::env::var_os(TLS_CERT_ENV).map(PathBuf::from)
}

#[derive(Clone, Copy)]
pub struct Targets<'a> {
    pub host: &'a dyn Host,
    pub wakes: &'a WakeHandle,
    pub relay: &'a RelayReset,
    pub cert: Option<&'a Path>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Restored {
    pub clock: ClockSet,
    pub identity: Identity,
    pub relay_connections_reset: usize,
    pub sync_woken: bool,
}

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
    t.wakes.wake();
    tracing::info!("post-restore: /shared sync woken");
    Ok(Restored {
        clock,
        identity,
        relay_connections_reset,
        sync_woken: true,
    })
}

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

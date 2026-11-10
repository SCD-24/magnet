//! Destination resolution and dialing for VM traffic. The addresses that were
//! checked are the only ones ever dialed (no second lookup, no hostnames).

use std::collections::HashSet;
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use tokio::net::TcpStream;
use tokio::time::Instant;

use crate::addr::{
    is_blocked_ip, is_local_name, is_private_destination, literal_ip, HostLookup, PublicResolver,
};
use crate::decision::{ReasonCode, DESTINATION_PRIVATE, UPSTREAM_TIMEOUT, UPSTREAM_UNREACHABLE};

fn with_port(ips: Vec<IpAddr>, port: u16) -> Vec<SocketAddr> {
    ips.into_iter()
        .map(|ip| SocketAddr::new(ip, port))
        .collect()
}

/// Resolves `host:port` to addresses that are all public.
///
/// IP literals are checked directly; names get `localhost` refused and then
/// exactly one lookup whose every address is checked.
///
/// # Errors
/// `destination_private` for any blocked address or local name,
/// `upstream_unreachable` if the lookup fails or is empty.
pub async fn resolve_target(
    host: &str,
    port: u16,
    resolver: &PublicResolver,
) -> Result<Vec<SocketAddr>, ReasonCode> {
    if let Some(ip) = literal_ip(host) {
        return if is_blocked_ip(ip) {
            Err(DESTINATION_PRIVATE)
        } else {
            Ok(vec![SocketAddr::new(ip, port)])
        };
    }
    if is_local_name(host) {
        return Err(DESTINATION_PRIVATE);
    }
    match resolver.resolve_host(host).await {
        Ok(ips) => Ok(with_port(ips, port)),
        Err(e) if is_private_destination(e.as_ref()) => Err(DESTINATION_PRIVATE),
        Err(_) => Err(UPSTREAM_UNREACHABLE),
    }
}

/// True when exactly `host:port` (host lower-cased) is in `allow`; no wildcard,
/// suffix or IP-for-name matching.
#[must_use]
#[allow(clippy::implicit_hasher)]
pub fn is_private_listed(allow: &HashSet<String>, host: &str, port: u16) -> bool {
    allow.contains(&format!("{}:{port}", host.to_ascii_lowercase()))
}

/// Resolves a `host:port` listed in the VM private allowlist, with no address
/// filtering: exactly one lookup, and only its addresses are dialed.
///
/// # Errors
/// `upstream_unreachable` if the lookup fails or is empty.
pub async fn resolve_listed_target(
    host: &str,
    port: u16,
    lookup: &dyn HostLookup,
) -> Result<Vec<SocketAddr>, ReasonCode> {
    if let Some(ip) = literal_ip(host) {
        return Ok(vec![SocketAddr::new(ip, port)]);
    }
    match lookup.lookup(host).await {
        Ok(ips) if !ips.is_empty() => Ok(with_port(ips, port)),
        _ => Err(UPSTREAM_UNREACHABLE),
    }
}

/// Connects to the first reachable of `addrs`, in order, under one overall
/// deadline of `timeout`.
///
/// # Errors
/// `TimedOut` when the deadline passes; otherwise the last connect error.
pub async fn dial(addrs: &[SocketAddr], timeout: Duration) -> std::io::Result<TcpStream> {
    let deadline = Instant::now() + timeout;
    let mut last = std::io::Error::new(std::io::ErrorKind::NotFound, "no addresses");
    for addr in addrs {
        match tokio::time::timeout_at(deadline, TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(e)) => last = e,
            Err(_) => return Err(std::io::ErrorKind::TimedOut.into()),
        }
    }
    Err(last)
}

/// Maps a [`dial`] error to its refusal reason.
#[must_use]
pub fn dial_reason(err: &std::io::Error) -> ReasonCode {
    if err.kind() == std::io::ErrorKind::TimedOut {
        UPSTREAM_TIMEOUT
    } else {
        UPSTREAM_UNREACHABLE
    }
}

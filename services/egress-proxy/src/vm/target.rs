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

#[must_use]
#[allow(clippy::implicit_hasher)]
pub fn is_private_listed(allow: &HashSet<String>, host: &str, port: u16) -> bool {
    allow.contains(&format!("{}:{port}", host.to_ascii_lowercase()))
}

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

#[must_use]
pub fn dial_reason(err: &std::io::Error) -> ReasonCode {
    if err.kind() == std::io::ErrorKind::TimedOut {
        UPSTREAM_TIMEOUT
    } else {
        UPSTREAM_UNREACHABLE
    }
}

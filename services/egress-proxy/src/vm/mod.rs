//! Guest-VM listener building blocks: configuration, host policy, preamble
//! parsing and destination resolution. Pure pieces; serving is wired elsewhere.

pub mod ca;
pub mod policy;
pub mod preamble;
pub mod quota;
pub mod target;

#[cfg(test)]
pub(crate) mod ca_tests;
#[cfg(test)]
mod quota_tests;
#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::time::Duration;

use crate::decision::ReasonCode;
use crate::proxy::CONNECT_TIMEOUT_ENV;
use ca::VmCa;
use policy::HostList;

/// Env var with the VM listener port; unset disables the listener.
pub const VM_PORT_ENV: &str = "EGRESS_VM_PROXY_PORT";
/// Env var with the denylist.
pub const VM_DENYLIST_ENV: &str = "EGRESS_VM_DENYLIST";
/// Env var with the allowlist.
pub const VM_ALLOWLIST_ENV: &str = "EGRESS_VM_ALLOWLIST";
/// Env var with the tunnel idle timeout in milliseconds.
pub const VM_TUNNEL_IDLE_ENV: &str = "EGRESS_VM_TUNNEL_IDLE_MS";
/// Env var with the maximum concurrent tunnels.
pub const VM_MAX_TUNNELS_ENV: &str = "EGRESS_VM_MAX_TUNNELS";
/// Env var with the optional maximum relayed plain-HTTP response size in bytes.
pub const VM_MAX_RESPONSE_ENV: &str = "EGRESS_VM_MAX_RESPONSE_BYTES";
/// Env var with the maximum concurrent connections per VM.
pub const VM_MAX_CONNS_PER_VM_ENV: &str = "EGRESS_VM_MAX_CONNS_PER_VM";
/// Env var with the bytes per VM in a rolling 24 h window.
pub const VM_DAILY_BYTES_ENV: &str = "EGRESS_VM_DAILY_BYTES_PER_VM";
/// Env var with the path of the interception CA certificate (PEM).
pub const VM_CA_CERT_ENV: &str = "EGRESS_VM_CA_CERT";
/// Env var with the path of the interception CA private key (PEM).
pub const VM_CA_KEY_ENV: &str = "EGRESS_VM_CA_KEY";
/// Env var with the largest request body forwarded on an intercepted connection.
pub const VM_MAX_REQUEST_ENV: &str = "EGRESS_VM_MAX_REQUEST_BYTES";
/// Default intercepted request body cap (1 GiB).
pub const DEFAULT_MAX_REQUEST_BYTES: u64 = 1_073_741_824;
/// Default tunnel idle timeout (5 minutes).
pub const DEFAULT_TUNNEL_IDLE_MS: u64 = 300_000;
/// Default concurrent tunnel cap.
pub const DEFAULT_MAX_TUNNELS: usize = 512;
/// Default concurrent connections per VM.
pub const DEFAULT_MAX_CONNS_PER_VM: usize = 64;
/// Default bytes per VM per rolling 24 h window (20 GiB).
pub const DEFAULT_DAILY_BYTES_PER_VM: u64 = 20 * 1024 * 1024 * 1024;
/// Default connect timeout; same value as the service-side default in `proxy`.
pub const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 5_000;

/// Settings for the guest-VM listener.
#[derive(Debug, Clone)]
pub struct VmConfig {
    /// Listener port; `None` leaves the listener off.
    pub port: Option<u16>,
    /// Hosts always refused.
    pub denylist: HostList,
    /// Hosts allowed; empty means every public host.
    pub allowlist: HostList,
    /// Idle time after which a tunnel is closed.
    pub tunnel_idle: Duration,
    /// Maximum concurrent tunnels.
    pub max_tunnels: usize,
    /// Upstream connect deadline.
    pub connect_timeout: Duration,
    /// Largest plain-HTTP response body relayed; `None` means no cap.
    pub max_response_bytes: Option<u64>,
    /// Maximum concurrent tunnels plus in-flight plain requests per VM.
    pub max_conns_per_vm: usize,
    /// Bytes per VM (both directions) in a rolling 24 h window.
    pub daily_bytes_per_vm: u64,
    /// CA for TLS interception; `None` leaves every CONNECT an opaque tunnel.
    pub ca: Option<Arc<VmCa>>,
    /// Largest request body forwarded on an intercepted connection.
    pub max_request_bytes: u64,
}

fn positive(get: &dyn Fn(&str) -> Option<String>, key: &str, default: u64) -> Result<u64, String> {
    match get(key) {
        None => Ok(default),
        Some(raw) => match raw.trim().parse::<u64>() {
            Ok(v) if v > 0 => Ok(v),
            _ => Err(format!("{key} must be a positive integer")),
        },
    }
}

fn parse_max_response(get: &dyn Fn(&str) -> Option<String>) -> Result<Option<u64>, String> {
    get(VM_MAX_RESPONSE_ENV)
        .map(|_| positive(get, VM_MAX_RESPONSE_ENV, 0))
        .transpose()
}

fn parse_port(get: &dyn Fn(&str) -> Option<String>) -> Result<Option<u16>, String> {
    match get(VM_PORT_ENV) {
        None => Ok(None),
        Some(raw) => match raw.trim().parse::<u16>() {
            Ok(p) if p > 0 => Ok(Some(p)),
            _ => Err(format!("{VM_PORT_ENV} must be a port number")),
        },
    }
}

fn parse_list(get: &dyn Fn(&str) -> Option<String>, key: &str) -> Result<HostList, String> {
    HostList::parse(&get(key).unwrap_or_default()).map_err(|e| format!("{key}: {e}"))
}

impl VmConfig {
    /// Reads the configuration through `lookup`.
    ///
    /// # Errors
    /// Fails on a malformed value; the service must not start.
    pub fn from_vars(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let get: &dyn Fn(&str) -> Option<String> = &lookup;
        let idle = positive(get, VM_TUNNEL_IDLE_ENV, DEFAULT_TUNNEL_IDLE_MS)?;
        let max = positive(get, VM_MAX_TUNNELS_ENV, DEFAULT_MAX_TUNNELS as u64)?;
        let connect = positive(get, CONNECT_TIMEOUT_ENV, DEFAULT_CONNECT_TIMEOUT_MS)?;
        let conns = positive(
            get,
            VM_MAX_CONNS_PER_VM_ENV,
            DEFAULT_MAX_CONNS_PER_VM as u64,
        )?;
        Ok(Self {
            port: parse_port(get)?,
            denylist: parse_list(get, VM_DENYLIST_ENV)?,
            allowlist: parse_list(get, VM_ALLOWLIST_ENV)?,
            tunnel_idle: Duration::from_millis(idle),
            max_tunnels: usize::try_from(max)
                .map_err(|_| format!("{VM_MAX_TUNNELS_ENV} too large"))?,
            connect_timeout: Duration::from_millis(connect),
            max_response_bytes: parse_max_response(get)?,
            max_conns_per_vm: usize::try_from(conns)
                .map_err(|_| format!("{VM_MAX_CONNS_PER_VM_ENV} too large"))?,
            daily_bytes_per_vm: positive(get, VM_DAILY_BYTES_ENV, DEFAULT_DAILY_BYTES_PER_VM)?,
            ca: VmCa::from_vars(get)?.map(Arc::new),
            max_request_bytes: positive(get, VM_MAX_REQUEST_ENV, DEFAULT_MAX_REQUEST_BYTES)?,
        })
    }

    /// Applies the deny/allow lists to `host`.
    ///
    /// # Errors
    /// `destination_denied` or `destination_not_allowed`.
    pub fn check_host(&self, host: &str) -> Result<(), ReasonCode> {
        policy::check_host(&self.denylist, &self.allowlist, host)
    }
}

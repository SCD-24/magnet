//! Which ports a VM CONNECT may reach, how the Guard is asked about them and how
//! long their tunnels may idle.
//!
//! With `EGRESS_VM_ALLOW_NON_WEB_PORTS` unset (the default) CONNECT reaches 443
//! only, as before. With it on, any port 1-65535 may be tunnelled, but a port
//! other than 80/443 only for an agent behind an enforcing gate: the Guard keys
//! those approvals by `host:port`, so an allow for the bare host never opens
//! them; only a row or grant for that `host:port`, or the Guard's skip-all
//! (the user's or the agent's), does. Off and shadow have no per-port allow to
//! rely on, and the system allowlist is not port-scoped, so both stay web-only.

use std::time::Duration;

use super::policy::{check_connect_port, HTTPS_PORT, HTTP_PORT};
use super::{positive, GateMode, VmConfig};
use crate::decision::{ReasonCode, PORT_NOT_ALLOWED};

/// Env switch that lets VM CONNECT reach ports other than 443; off when unset.
pub const VM_ALLOW_NON_WEB_PORTS_ENV: &str = "EGRESS_VM_ALLOW_NON_WEB_PORTS";
/// Env var with the idle timeout in seconds of tunnels to ports other than 80/443.
pub const VM_NON_WEB_IDLE_ENV: &str = "EGRESS_VM_NON_WEB_IDLE_SECS";
/// Default idle timeout of a non-web tunnel (1 hour).
pub const DEFAULT_NON_WEB_IDLE_SECS: u64 = 3600;
/// Default concurrent connections per VM while the switch is on.
pub const DEFAULT_MAX_CONNS_PER_VM_NON_WEB: usize = 256;

/// The non-web port switch and what it brings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PortPolicy {
    /// CONNECT may reach ports other than 443.
    pub non_web: bool,
    /// Idle time after which a tunnel to a non-web port is closed.
    pub non_web_idle: Duration,
}

impl PortPolicy {
    /// Reads the switch; the idle timeout is read only while it is on.
    ///
    /// # Errors
    /// A switch value other than `1`, `true`, `0` or `false`, or a bad timeout.
    pub(super) fn from_vars(get: &dyn Fn(&str) -> Option<String>) -> Result<Self, String> {
        let non_web = match get(VM_ALLOW_NON_WEB_PORTS_ENV).as_deref() {
            None | Some("0" | "false") => false,
            Some("1" | "true") => true,
            Some(_) => return Err(format!("{VM_ALLOW_NON_WEB_PORTS_ENV} must be 1 or 0")),
        };
        let secs = if non_web {
            positive(get, VM_NON_WEB_IDLE_ENV, DEFAULT_NON_WEB_IDLE_SECS)?
        } else {
            DEFAULT_NON_WEB_IDLE_SECS
        };
        let non_web_idle = Duration::from_secs(secs);
        Ok(Self {
            non_web,
            non_web_idle,
        })
    }

    /// Idle timeout for a tunnel to `port`: `web` for 80/443.
    #[must_use]
    pub fn idle_for(self, web: Duration, port: u16) -> Duration {
        if is_web(port) {
            web
        } else {
            self.non_web_idle
        }
    }
}

/// Ports 80 and 443, which the Guard keys by the bare host.
#[must_use]
pub const fn is_web(port: u16) -> bool {
    port == HTTP_PORT || port == HTTPS_PORT
}

/// The port the Guard is asked about: 0 (unspecified, keyed by the bare host,
/// as before ports were sent) for 80/443, the port itself otherwise. The gate
/// caches under the same value, so an allow never covers a differently keyed port.
#[must_use]
pub const fn guard_port(port: u16) -> u16 {
    if is_web(port) {
        0
    } else {
        port
    }
}

/// Non-web ports only for an agent behind an enforcing gate.
///
/// # Errors
/// `port_not_allowed`.
pub fn check_gated(mode: GateMode, system: bool, port: u16) -> Result<(), ReasonCode> {
    if is_web(port) || (mode == GateMode::Enforce && !system) {
        Ok(())
    } else {
        Err(PORT_NOT_ALLOWED)
    }
}

/// The port rule for a CONNECT: 443 only with the switch off.
///
/// # Errors
/// `port_not_allowed`.
pub fn check_connect(cfg: &VmConfig, system: bool, port: u16) -> Result<(), ReasonCode> {
    if !cfg.ports.non_web {
        return check_connect_port(port);
    }
    if port == 0 {
        return Err(PORT_NOT_ALLOWED);
    }
    check_gated(cfg.gate_mode, system, port)
}

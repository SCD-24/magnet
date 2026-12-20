use std::time::Duration;

use super::policy::{check_connect_port, HTTPS_PORT, HTTP_PORT};
use super::{positive, GateMode, VmConfig};
use crate::decision::{ReasonCode, PORT_NOT_ALLOWED};

pub const VM_ALLOW_NON_WEB_PORTS_ENV: &str = "EGRESS_VM_ALLOW_NON_WEB_PORTS";
pub const VM_NON_WEB_IDLE_ENV: &str = "EGRESS_VM_NON_WEB_IDLE_SECS";
pub const DEFAULT_NON_WEB_IDLE_SECS: u64 = 3600;
pub const DEFAULT_MAX_CONNS_PER_VM_NON_WEB: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PortPolicy {
    pub non_web: bool,
    pub non_web_idle: Duration,
}

impl PortPolicy {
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

    #[must_use]
    pub fn idle_for(self, web: Duration, port: u16) -> Duration {
        if is_web(port) {
            web
        } else {
            self.non_web_idle
        }
    }
}

#[must_use]
pub const fn is_web(port: u16) -> bool {
    port == HTTP_PORT || port == HTTPS_PORT
}

#[must_use]
pub const fn guard_port(port: u16) -> u16 {
    if is_web(port) {
        0
    } else {
        port
    }
}

pub fn check_gated(mode: GateMode, system: bool, port: u16) -> Result<(), ReasonCode> {
    if is_web(port) || (mode == GateMode::Enforce && !system) {
        Ok(())
    } else {
        Err(PORT_NOT_ALLOWED)
    }
}

pub fn check_connect(cfg: &VmConfig, system: bool, port: u16) -> Result<(), ReasonCode> {
    if !cfg.ports.non_web {
        return check_connect_port(port);
    }
    if port == 0 {
        return Err(PORT_NOT_ALLOWED);
    }
    check_gated(cfg.gate_mode, system, port)
}

pub mod ca;
pub mod dev_gate;
pub mod gate;
pub mod placement;
pub mod policy;
pub mod ports;
pub mod preamble;
pub mod quota;
pub mod registry_hosts;
pub mod report;
pub mod route_select;
pub mod shadow;
pub mod target;
pub mod ttl_cache;
pub mod windows;

#[cfg(test)]
pub(crate) mod ca_tests;
#[cfg(test)]
pub(crate) mod dev_gate_tests;
#[cfg(test)]
#[path = "dev_rules_config_tests.rs"]
mod dev_rules_config_tests;
#[cfg(test)]
pub(crate) mod gate_tests;
#[cfg(test)]
mod gate_watch_tests;
#[cfg(test)]
pub(crate) mod placement_tests;
#[cfg(test)]
pub(crate) mod ports_tests;
#[cfg(test)]
mod quota_tests;
#[cfg(test)]
mod registry_hosts_tests;
#[cfg(test)]
mod report_tests;
#[cfg(test)]
mod route_select_tests;
#[cfg(test)]
mod shadow_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) mod windows_tests;

use std::sync::Arc;
use std::time::Duration;

use crate::decision::ReasonCode;
use crate::proxy::CONNECT_TIMEOUT_ENV;
use ca::VmCa;
use dev_gate::DevGate;
use gate::EnforceGate;
use placement::PlacementGate;
use policy::HostList;
use ports::{PortPolicy, DEFAULT_MAX_CONNS_PER_VM_NON_WEB};
use shadow::{ShadowChecker, GUARD_URL_ENV};
use windows::SecretWindows;

pub const VM_PORT_ENV: &str = "EGRESS_VM_PROXY_PORT";
pub const VM_DENYLIST_ENV: &str = "EGRESS_VM_DENYLIST";
pub const VM_ALLOWLIST_ENV: &str = "EGRESS_VM_ALLOWLIST";
pub const VM_TUNNEL_IDLE_ENV: &str = "EGRESS_VM_TUNNEL_IDLE_MS";
pub const VM_MAX_TUNNELS_ENV: &str = "EGRESS_VM_MAX_TUNNELS";
pub const VM_MAX_RESPONSE_ENV: &str = "EGRESS_VM_MAX_RESPONSE_BYTES";
pub const VM_MAX_CONNS_PER_VM_ENV: &str = "EGRESS_VM_MAX_CONNS_PER_VM";
pub const VM_DAILY_BYTES_ENV: &str = "EGRESS_VM_DAILY_BYTES_PER_VM";
pub const VM_CA_CERT_ENV: &str = "EGRESS_VM_CA_CERT";
pub const VM_CA_KEY_ENV: &str = "EGRESS_VM_CA_KEY";
pub const VM_MAX_REQUEST_ENV: &str = "EGRESS_VM_MAX_REQUEST_BYTES";
pub const VM_GATE_MODE_ENV: &str = "EGRESS_VM_GATE_MODE";
pub const VM_GATE_ALLOW_OFF_ENV: &str = "EGRESS_VM_GATE_ALLOW_OFF";
const NODE_ENV: &str = "NODE_ENV";
pub const VM_SYSTEM_ALLOWLIST_ENV: &str = "EGRESS_VM_SYSTEM_ALLOWLIST";
pub const VM_REGISTRY_ALLOWLIST_ENV: &str = "EGRESS_VM_REGISTRY_ALLOWLIST";
pub const DEFAULT_REGISTRY_ALLOWLIST: &str = "registry.npmjs.org,registry.yarnpkg.com,crates.io,index.crates.io,static.crates.io,pypi.org,files.pythonhosted.org,proxy.golang.org,sum.golang.org";
pub const DEFAULT_MAX_REQUEST_BYTES: u64 = 1_073_741_824;
pub const DEFAULT_TUNNEL_IDLE_MS: u64 = 300_000;
pub const DEFAULT_MAX_TUNNELS: usize = 512;
pub const DEFAULT_MAX_CONNS_PER_VM: usize = 64;
pub const DEFAULT_DAILY_BYTES_PER_VM: u64 = 20 * 1024 * 1024 * 1024;
pub const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 5_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateMode {
    Off,
    Shadow,
    Enforce,
}

impl GateMode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Shadow => "shadow",
            Self::Enforce => "enforce",
        }
    }

    fn parse(get: &dyn Fn(&str) -> Option<String>) -> Result<Self, String> {
        let mode = match get(VM_GATE_MODE_ENV).as_deref() {
            None | Some("off") => Self::Off,
            Some("shadow") => Self::Shadow,
            Some("enforce") => Self::Enforce,
            Some(_) => {
                return Err(format!(
                    "{VM_GATE_MODE_ENV} must be one of off, shadow, enforce"
                ));
            }
        };
        refuse_off_with_guard_in_production(get, mode)?;
        refuse_off_in_production(get, mode)?;
        Ok(mode)
    }
}

fn refuse_off_with_guard_in_production(
    get: &dyn Fn(&str) -> Option<String>,
    mode: GateMode,
) -> Result<(), String> {
    let production = get(NODE_ENV).as_deref() == Some("production");
    let guard_url = get(GUARD_URL_ENV).is_some_and(|u| !u.trim().is_empty());
    if mode == GateMode::Off && production && guard_url {
        return Err(format!(
            "{VM_GATE_MODE_ENV} is off while {NODE_ENV}=production and {GUARD_URL_ENV} is set, so the development rules are off; set {VM_GATE_MODE_ENV} to shadow or enforce, or remove {GUARD_URL_ENV} (this proxy then has no development rules)"
        ));
    }
    Ok(())
}

fn refuse_off_in_production(
    get: &dyn Fn(&str) -> Option<String>,
    mode: GateMode,
) -> Result<(), String> {
    let production = get(NODE_ENV).as_deref() == Some("production");
    let allow_off = get(VM_GATE_ALLOW_OFF_ENV).as_deref() == Some("1");
    if mode == GateMode::Off && production && !allow_off {
        return Err(format!(
            "{VM_GATE_MODE_ENV} is off while {NODE_ENV}=production; set shadow or enforce, or {VM_GATE_ALLOW_OFF_ENV}=1"
        ));
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct VmConfig {
    pub port: Option<u16>,
    pub denylist: HostList,
    pub allowlist: HostList,
    pub tunnel_idle: Duration,
    pub max_tunnels: usize,
    pub connect_timeout: Duration,
    pub max_response_bytes: Option<u64>,
    pub max_conns_per_vm: usize,
    pub daily_bytes_per_vm: u64,
    pub ca: Option<Arc<VmCa>>,
    pub max_request_bytes: u64,
    pub gate_mode: GateMode,
    pub shadow: Option<Arc<ShadowChecker>>,
    pub system_allowlist: HostList,
    pub gate: Option<Arc<EnforceGate>>,
    pub ports: PortPolicy,
    pub registry_allowlist: HostList,
    pub dev_rules: bool,
    pub dev_gate: Option<Arc<dyn DevGate>>,
    pub placement: Option<Arc<PlacementGate>>,
    pub windows: Option<Arc<SecretWindows>>,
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

fn parse_registry_list(get: &dyn Fn(&str) -> Option<String>) -> Result<HostList, String> {
    let raw = get(VM_REGISTRY_ALLOWLIST_ENV);
    HostList::parse(raw.as_deref().unwrap_or(DEFAULT_REGISTRY_ALLOWLIST))
        .map_err(|e| format!("{VM_REGISTRY_ALLOWLIST_ENV}: {e}"))
}

impl VmConfig {
    pub fn from_vars(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let get: &dyn Fn(&str) -> Option<String> = &lookup;
        let idle = positive(get, VM_TUNNEL_IDLE_ENV, DEFAULT_TUNNEL_IDLE_MS)?;
        let max = positive(get, VM_MAX_TUNNELS_ENV, DEFAULT_MAX_TUNNELS as u64)?;
        let connect = positive(get, CONNECT_TIMEOUT_ENV, DEFAULT_CONNECT_TIMEOUT_MS)?;
        let ports = PortPolicy::from_vars(get)?;
        let conns = if ports.non_web {
            DEFAULT_MAX_CONNS_PER_VM_NON_WEB
        } else {
            DEFAULT_MAX_CONNS_PER_VM
        };
        let conns = positive(get, VM_MAX_CONNS_PER_VM_ENV, conns as u64)?;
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
            gate_mode: GateMode::parse(get)?,
            shadow: None,
            system_allowlist: parse_list(get, VM_SYSTEM_ALLOWLIST_ENV)?,
            gate: None,
            ports,
            registry_allowlist: parse_registry_list(get)?,
            dev_rules: false,
            dev_gate: None,
            placement: None,
            windows: None,
        })
    }

    pub fn attach_dev_gate(&mut self, gate: Arc<dyn DevGate>) {
        let kept = (self.gate_mode != GateMode::Off).then_some(gate);
        self.dev_rules = kept.is_some();
        self.dev_gate = kept;
    }

    pub fn attach_placement(&mut self, gate: Arc<PlacementGate>) {
        self.placement = (self.gate_mode != GateMode::Off).then_some(gate);
    }

    pub fn attach_windows(&mut self, windows: Arc<SecretWindows>) {
        self.windows = (self.gate_mode != GateMode::Off).then_some(windows);
    }

    #[must_use]
    pub fn dev_rules_off_reason(&self) -> Option<&'static str> {
        if self.dev_rules {
            None
        } else if self.gate_mode == GateMode::Off {
            Some("gate mode off")
        } else {
            Some("no guard")
        }
    }

    pub fn check_host(&self, host: &str) -> Result<(), ReasonCode> {
        policy::check_host(&self.denylist, &self.allowlist, host)
    }
}

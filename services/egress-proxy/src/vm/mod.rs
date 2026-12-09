//! Guest-VM listener building blocks: configuration, host policy, preamble
//! parsing and destination resolution. Pure pieces; serving is wired elsewhere.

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
/// Env var with the Guard egress-check mode: `off` (default), `shadow` or `enforce`.
pub const VM_GATE_MODE_ENV: &str = "EGRESS_VM_GATE_MODE";
/// Opt-out that lets `off` start when `NODE_ENV=production`.
pub const VM_GATE_ALLOW_OFF_ENV: &str = "EGRESS_VM_GATE_ALLOW_OFF";
/// Production marker. An off gate refuses to start when this is `production`.
const NODE_ENV: &str = "NODE_ENV";
/// Env var with the only hosts root system traffic may reach while the gate enforces.
pub const VM_SYSTEM_ALLOWLIST_ENV: &str = "EGRESS_VM_SYSTEM_ALLOWLIST";
/// Env var with the only hosts a `nocred` connection may reach; unset means
/// [`DEFAULT_REGISTRY_ALLOWLIST`], set (also to the empty string) replaces it.
pub const VM_REGISTRY_ALLOWLIST_ENV: &str = "EGRESS_VM_REGISTRY_ALLOWLIST";
/// Package registries a `nocred` connection may reach when the variable is unset.
pub const DEFAULT_REGISTRY_ALLOWLIST: &str = "registry.npmjs.org,registry.yarnpkg.com,crates.io,index.crates.io,static.crates.io,pypi.org,files.pythonhosted.org,proxy.golang.org,sum.golang.org";
/// Default intercepted request body cap (1 GiB).
pub const DEFAULT_MAX_REQUEST_BYTES: u64 = 1_073_741_824;
/// Default tunnel idle timeout (5 minutes).
pub const DEFAULT_TUNNEL_IDLE_MS: u64 = 300_000;
/// Default concurrent tunnel cap.
pub const DEFAULT_MAX_TUNNELS: usize = 512;
/// Default concurrent connections per VM; see `ports` for the non-web default.
pub const DEFAULT_MAX_CONNS_PER_VM: usize = 64;
/// Default bytes per VM per rolling 24 h window (20 GiB).
pub const DEFAULT_DAILY_BYTES_PER_VM: u64 = 20 * 1024 * 1024 * 1024;
/// Default connect timeout; same value as the service-side default in `proxy`.
pub const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 5_000;

/// How the proxy uses the Guard's `CheckEgress` answer for VM requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateMode {
    /// No Guard call, no client.
    Off,
    /// Ask the Guard off the connection's path and log the answer; refuse nothing.
    Shadow,
    /// Refuse a host the Guard does not allow, and cut tunnels whose grant ended.
    Enforce,
}

impl GateMode {
    /// The mode as the env var and the Guard's report spell it.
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

/// A Guard URL with `off` in production means development rules nobody gets:
/// refused whatever [`VM_GATE_ALLOW_OFF_ENV`] says.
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

/// Off is the dev default. Production must name shadow or enforce, or opt out explicitly.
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
    /// Guard egress-check mode.
    pub gate_mode: GateMode,
    /// The Guard checker; set by the binary only when `gate_mode` is not `Off`.
    pub shadow: Option<Arc<ShadowChecker>>,
    /// Hosts system traffic may reach in `enforce`; read in no other mode.
    pub system_allowlist: HostList,
    /// The enforcing gate; set by the binary only in `enforce`. Unset there refuses all.
    pub gate: Option<Arc<EnforceGate>>,
    /// Whether CONNECT may reach ports other than 443, and their idle timeout.
    pub ports: PortPolicy,
    /// The only hosts a `nocred` connection may reach; empty allows nothing.
    pub registry_allowlist: HostList,
    /// Development rules; set only by [`VmConfig::attach_dev_gate`]. While on, a system
    /// caller is meant to get no stored credential on an intercepted host; the route
    /// lookup reads this.
    pub dev_rules: bool,
    /// The development gate; set only by [`VmConfig::attach_dev_gate`].
    pub dev_gate: Option<Arc<dyn DevGate>>,
    /// Confirms with the Guard that the agent a connection names is placed on its VM; set only by
    /// [`VmConfig::attach_placement`]. Unset, the guest's claim is taken as written.
    pub placement: Option<Arc<PlacementGate>>,
    /// Asks the Guard, per request, which secret windows are open for a placed agent; set only by
    /// [`VmConfig::attach_windows`]. Unset, no window is ever open.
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

/// The registry list: the default when the variable is unset, otherwise exactly
/// what it says (the empty string allows nothing).
fn parse_registry_list(get: &dyn Fn(&str) -> Option<String>) -> Result<HostList, String> {
    let raw = get(VM_REGISTRY_ALLOWLIST_ENV);
    HostList::parse(raw.as_deref().unwrap_or(DEFAULT_REGISTRY_ALLOWLIST))
        .map_err(|e| format!("{VM_REGISTRY_ALLOWLIST_ENV}: {e}"))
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

    /// Hands the VM path its Policy Guard client for the development rules: the
    /// one place `dev_rules` is set. On exactly when the gate mode is `shadow` or
    /// `enforce`; mode `off` keeps no Guard client, so the gate is dropped.
    pub fn attach_dev_gate(&mut self, gate: Arc<dyn DevGate>) {
        let kept = (self.gate_mode != GateMode::Off).then_some(gate);
        self.dev_rules = kept.is_some();
        self.dev_gate = kept;
    }

    /// Hands the VM path its placement check: on exactly when the gate mode is `shadow` or
    /// `enforce`, like the development gate; mode `off` keeps no Guard client, so it is dropped.
    pub fn attach_placement(&mut self, gate: Arc<PlacementGate>) {
        self.placement = (self.gate_mode != GateMode::Off).then_some(gate);
    }

    /// Hands the VM path its secret windows: on exactly when the gate mode is `shadow` or
    /// `enforce`, like the placement check; mode `off` keeps no Guard client, so they are dropped.
    pub fn attach_windows(&mut self, windows: Arc<SecretWindows>) {
        self.windows = (self.gate_mode != GateMode::Off).then_some(windows);
    }

    /// Why the development rules are off (`gate mode off` or `no guard`);
    /// `None` while they are on.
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

    /// Applies the deny/allow lists to `host`.
    ///
    /// # Errors
    /// `destination_denied` or `destination_not_allowed`.
    pub fn check_host(&self, host: &str) -> Result<(), ReasonCode> {
        policy::check_host(&self.denylist, &self.allowlist, host)
    }
}

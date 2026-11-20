//! The registries path of the VM listener, for a connection whose agent line
//! ends in `nocred`: CONNECT to port 443 of a host in the registry list, always
//! TLS-intercepted, never with a credential and never put to the destination
//! gate. A host off the list is reached only when the development rules are on
//! and the Guard's `CheckRegistryHost` allows it for the calling agent (a host
//! the user added, in an attended run). `EGRESS_VM_ALLOWLIST`, the system
//! allowlist and the VM private allowlist are not consulted.

use std::sync::Arc;

use http::{Method, Request, Response};
use hyper::body::Incoming;
use service_kit::host::normalize_host;

use super::vm_serve::{refuse, VmState};
use super::vm_tunnel::Tunnel;
use super::{vm_intercept, ProxyState};
use crate::decision::{
    ReasonCode, DESTINATION_DENIED, PORT_NOT_ALLOWED, REGISTRY_NOT_ALLOWED, REGISTRY_UNAVAILABLE,
    TUNNEL_CAP,
};
use crate::forward::ProxyBody;
use crate::vm::dev_gate::DevGate;
use crate::vm::gate::Who;
use crate::vm::policy::HTTPS_PORT;
use crate::vm::target::resolve_target;
use crate::vm::VmConfig;

/// The normalized host of a CONNECT to port 443 that is not denied, and
/// whether it is on the fixed registry list. Asks no one.
fn registry_host(vm: &VmState, req: &Request<Incoming>) -> Result<(String, bool), ReasonCode> {
    if req.method() != Method::CONNECT {
        return Err(REGISTRY_NOT_ALLOWED);
    }
    let authority = req.uri().authority().ok_or(PORT_NOT_ALLOWED)?;
    if authority.port_u16() != Some(HTTPS_PORT) {
        return Err(PORT_NOT_ALLOWED);
    }
    let host = normalize_host(authority.host());
    if vm.config.denylist.matches(&host) {
        return Err(DESTINATION_DENIED);
    }
    let listed = vm.config.registry_allowlist.matches(&host);
    Ok((host, listed))
}

/// The development gate to ask about a host off the list: only while the
/// development rules are on, and only for an agent caller (a user and an agent,
/// not the system marker). The Guard alone judges whether the run is attended.
fn added_host_gate<'a>(config: &'a VmConfig, who: &Who<'_>) -> Option<&'a Arc<dyn DevGate>> {
    let (true, Some(gate)) = (config.dev_rules, &config.dev_gate) else {
        return None;
    };
    let agent = !who.system && who.user.is_some() && who.agent.is_some();
    agent.then_some(gate)
}

/// Checks the request (a host off the list is put to the Guard, within the
/// VM's call bound), takes its per-VM slot and its global permit, then resolves
/// the host with the public resolver only. No destination gate is asked, so the
/// tunnel has no watch.
async fn admit(
    vm: &VmState,
    vm_id: &str,
    who: &Who<'_>,
    req: &Request<Incoming>,
) -> Result<Tunnel, ReasonCode> {
    let (host, listed) = registry_host(vm, req)?;
    if !listed {
        let gate = added_host_gate(&vm.config, who).ok_or(REGISTRY_NOT_ALLOWED)?;
        if !gate.check_registry_host(vm_id, who, &host).await {
            return Err(REGISTRY_NOT_ALLOWED);
        }
    }
    // Without a CA the connection could only be a blind tunnel: refused instead.
    if vm.intercept.is_none() {
        return Err(REGISTRY_UNAVAILABLE);
    }
    let slot = vm.quota.try_acquire(vm_id)?;
    let permit = vm.tunnels.clone().try_acquire_owned();
    let permit = permit.map_err(|_| TUNNEL_CAP)?;
    resolve_target(&host, HTTPS_PORT, &vm.resolver).await?;
    Ok(Tunnel {
        host,
        port: HTTPS_PORT,
        permit,
        slot,
        watch: None,
    })
}

/// Handles one request of a `nocred` guest connection. Anything but an
/// admitted CONNECT is refused; an admitted one is handed to the registry
/// interceptor, which reads no credential and needs no user id.
pub(super) async fn handle_registry(
    state: Arc<ProxyState>,
    vm_id: &str,
    who: Who<'_>,
    req: Request<Incoming>,
) -> Response<ProxyBody> {
    match admit(&state.vm, vm_id, &who, &req).await {
        Ok(tunnel) => vm_intercept::begin_registry(&state, req, tunnel, (vm_id, who)),
        Err(reason) => refuse(reason),
    }
}

#[cfg(test)]
#[path = "vm_registry_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "vm_registry_added_tests.rs"]
mod added_tests;

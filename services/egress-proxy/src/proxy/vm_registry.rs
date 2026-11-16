//! The registries path of the VM listener, for a connection whose agent line
//! ends in `nocred`: CONNECT to port 443 of a host in the registry list, always
//! TLS-intercepted, never with a credential and never put to the Policy Guard.
//! The list is the whole policy; `EGRESS_VM_ALLOWLIST`, the system allowlist
//! and the VM private allowlist are not consulted.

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
use crate::vm::gate::Who;
use crate::vm::policy::HTTPS_PORT;
use crate::vm::target::resolve_target;

/// The normalized host of a request the registries path may serve: a CONNECT
/// to port 443 of a listed host that is not denied, with a CA to intercept it.
fn registry_host(vm: &VmState, req: &Request<Incoming>) -> Result<String, ReasonCode> {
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
    if !vm.config.registry_allowlist.matches(&host) {
        return Err(REGISTRY_NOT_ALLOWED);
    }
    // Without a CA the connection could only be a blind tunnel: refused instead.
    if vm.intercept.is_none() {
        return Err(REGISTRY_UNAVAILABLE);
    }
    Ok(host)
}

/// Checks the request, takes its per-VM slot and its global permit, then
/// resolves the host with the public resolver only. No gate is asked, so the
/// tunnel has no watch.
async fn admit(vm: &VmState, vm_id: &str, req: &Request<Incoming>) -> Result<Tunnel, ReasonCode> {
    let host = registry_host(vm, req)?;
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
    match admit(&state.vm, vm_id, &req).await {
        Ok(tunnel) => vm_intercept::begin_registry(&state, req, tunnel, (vm_id, who)),
        Err(reason) => refuse(reason),
    }
}

#[cfg(test)]
#[path = "vm_registry_tests.rs"]
mod tests;

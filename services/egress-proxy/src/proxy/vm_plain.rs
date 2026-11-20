//! The credential-free plain-HTTP path of the VM listener.

use bytes::Bytes;
use http::{Request, Response, StatusCode};
use hyper::body::Incoming;
use service_kit::host::normalize_host;

use super::vm_intercept::dev_mode;
use super::vm_serve::{refuse, VmState};
use super::ProxyState;
use crate::forward::{forward, json_reason, ProxyBody};
use crate::vm::gate::{enforce_at_listed, Who};
use crate::vm::policy::check_plain;
use crate::vm::policy::{HTTPS_PORT, HTTP_PORT};

/// The normalized host and port of a plain request that passes the shape and list rules.
fn plain_host(
    vm: &VmState,
    req: &Request<Incoming>,
) -> Result<(String, u16), Box<Response<ProxyBody>>> {
    let uri = req.uri();
    let (Some(scheme), Some(host)) = (uri.scheme_str(), uri.host()) else {
        let refusal = json_reason(StatusCode::BAD_REQUEST, "absolute_uri_required");
        return Err(Box::new(refusal));
    };
    let default = if scheme == "https" {
        HTTPS_PORT
    } else {
        HTTP_PORT
    };
    let port = uri.port_u16().unwrap_or(default);
    let host = normalize_host(host);
    check_plain(req.method().as_str(), scheme, port)
        .and_then(|()| vm.config.check_host(&host))
        .map_err(|reason| Box::new(refuse(reason)))?;
    Ok((host, port))
}

/// The credential-free GET/HEAD path of a guest VM: shape and list rules, the
/// per-VM slot, the gate, then a body-less forward.
pub(super) async fn plain(
    state: &ProxyState,
    vm_id: &str,
    who: Who<'_>,
    req: Request<Incoming>,
) -> Response<ProxyBody> {
    let (host, port) = match plain_host(&state.vm, &req) {
        Ok(target) => target,
        Err(refusal) => return *refusal,
    };
    let slot = match state.vm.quota.try_acquire(vm_id) {
        Ok(slot) => slot,
        Err(reason) => return refuse(reason),
    };
    let listed = state.vm.listed(&host, port);
    if let Err(reason) = enforce_at_listed(&state.vm.config, who, &host, HTTPS_PORT, listed).await {
        return refuse(reason);
    }
    if let Err(reason) = dev_mode(&state.vm, who, &host).await {
        return refuse(reason);
    }
    // GET/HEAD only: any request body is dropped, never forwarded.
    let (parts, _body) = req.into_parts();
    let meter = Some(Box::new(move |n| slot.charge(n)) as _);
    forward(&state.vm.egress, parts, Bytes::new(), None, true, 0, meter).await
}

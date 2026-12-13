//! Connection serving for both listeners (caller attribution, header/idle
//! timeout, one decision log line per request) and the guest-VM path:
//! preamble, CONNECT tunnels to port 443 (other ports per `vm::ports`) and
//! credential-free GET/HEAD forwarding. `EGRESS_PRIVATE_HOST_ALLOWLIST` never applies to the VM path.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;

use http::{Method, Request, Response, StatusCode, Uri};
use http_body_util::{BodyExt, Empty};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
#[cfg(test)]
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use service_kit::host::normalize_host;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;

use super::caller::{logged, Caller};
use super::vm_intercept::Found;
use super::vm_plain::plain;
use super::vm_tunnel::{spawn_tunnel, Tunnel};
use super::{cred_failure, vm_intercept, ProxyConfig, ProxyState, ACCEPT_BACKOFF};
use crate::addr::{HostLookup, PublicResolver};
use crate::credentials::CredError;
use crate::decision::{
    ReasonCode, PORT_NOT_ALLOWED, TUNNEL_CAP, UPSTREAM_TIMEOUT, UPSTREAM_UNREACHABLE,
    VM_BYTE_BUDGET, VM_CONNECTION_CAP,
};
use crate::forward::{json_reason, Egress, ProxyBody};
use crate::vm::dev_gate::DevMode;
use crate::vm::gate::{enforce_at_listed, Who};
use crate::vm::placement::Placement;
use crate::vm::ports::check_connect;
use crate::vm::preamble::{read_vm_head, PreambleError, VmHead};
use crate::vm::quota::{monotonic, VmQuota};
use crate::vm::shadow::observe_request;
use crate::vm::target::{
    dial, dial_reason, is_private_listed, resolve_listed_target, resolve_target,
};
use crate::vm::VmConfig;

/// VM-path state: policy, its own egress clients, the tunnel cap and the
/// per-VM limits.
pub(super) struct VmState {
    pub(super) config: VmConfig,
    pub(super) egress: Egress,
    pub(super) resolver: PublicResolver,
    lookup: Arc<dyn HostLookup>,
    pub(super) tunnels: Arc<Semaphore>,
    pub(super) quota: Arc<VmQuota>,
    /// Present only with a configured CA.
    pub(super) intercept: Option<vm_intercept::Interceptor>,
    #[cfg(test)]
    route: Option<(String, SocketAddr)>,
}

impl VmState {
    pub(super) fn new(config: &ProxyConfig, egress: Egress) -> Self {
        Self {
            config: config.vm.clone(),
            egress,
            resolver: PublicResolver::new(config.lookup.clone()),
            lookup: config.lookup.clone(),
            tunnels: Arc::new(Semaphore::new(config.vm.max_tunnels)),
            quota: Arc::new(VmQuota::new(
                config.vm.max_conns_per_vm,
                config.vm.daily_bytes_per_vm,
                monotonic(),
            )),
            intercept: config.vm.ca.clone().map(vm_intercept::Interceptor::new),
            #[cfg(test)]
            route: config.vm_test_route.clone(),
        }
    }

    /// True when exactly `host:port` is in the VM private allowlist.
    pub(super) fn listed(&self, host: &str, port: u16) -> bool {
        is_private_listed(&self.egress.private_allowlist, host, port)
    }

    /// Checked addresses of a CONNECT target: a listed `host:port` may be
    /// private (unfiltered lookup), anything else must be public.
    async fn resolve(&self, host: &str, port: u16) -> Result<Vec<SocketAddr>, ReasonCode> {
        if self.listed(host, port) {
            return resolve_listed_target(host, port, self.lookup.as_ref()).await;
        }
        resolve_target(host, port, &self.resolver).await
    }
}

/// Test seam: the extra root (PEM) the VM egress clients trust for the local
/// TLS upstream. Compiled out of production builds.
#[cfg(test)]
pub(super) fn test_root(config: &ProxyConfig) -> Option<CertificateDer<'static>> {
    let pem = config.vm_test_upstream_root.as_deref()?;
    Some(CertificateDer::from_pem_slice(pem).unwrap())
}

#[cfg(not(test))]
pub(super) fn test_root(_config: &ProxyConfig) -> Option<CertificateDer<'static>> {
    None
}

/// Test seam: points the VM egress client's lookup of the test name at the
/// loopback upstream. Compiled out of production builds.
#[cfg(test)]
pub(super) fn test_route(
    config: &ProxyConfig,
    builder: reqwest::ClientBuilder,
) -> reqwest::ClientBuilder {
    match &config.vm_test_route {
        Some((name, addr)) => builder.resolve(name, *addr),
        None => builder,
    }
}

#[cfg(not(test))]
pub(super) fn test_route(
    _config: &ProxyConfig,
    builder: reqwest::ClientBuilder,
) -> reqwest::ClientBuilder {
    builder
}

/// Test seam: addresses to dial for a checked CONNECT target.
#[cfg(test)]
fn dial_addrs(vm: &VmState, host: &str, checked: Vec<SocketAddr>) -> Vec<SocketAddr> {
    match &vm.route {
        Some((name, addr)) if name == host => vec![*addr],
        _ => checked,
    }
}

#[cfg(not(test))]
fn dial_addrs(_vm: &VmState, _host: &str, checked: Vec<SocketAddr>) -> Vec<SocketAddr> {
    checked
}

/// Test seam: the VM path over plain TCP, past the peer check. Each connection
/// must start with a `MAGNET-VM` preamble. Compiled out of production builds,
/// where `vm_tls` is the only way in.
#[cfg(test)]
pub async fn serve_vm(listener: TcpListener, state: Arc<ProxyState>) {
    accept_loop(listener, |stream| {
        tokio::spawn(vm_conn(state.clone(), stream));
    })
    .await;
}

/// Accepts service connections on `listener` forever.
pub(super) async fn serve_service(listener: TcpListener, state: Arc<ProxyState>) {
    accept_loop(listener, |stream| {
        tokio::spawn(serve_conn(
            state.clone(),
            stream,
            Caller::Service,
            state.idle_timeout,
        ));
    })
    .await;
}

/// Reads the preamble and the optional agent line, then serves HTTP/1; a bad
/// preamble or agent line closes the socket.
pub(super) async fn vm_conn<S>(state: Arc<ProxyState>, stream: S)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    match read_vm_head(stream, state.idle_timeout).await {
        Ok((head, stream)) => {
            // The header timer started when the preamble ended; hyper gets what is left.
            let left = state.idle_timeout.saturating_sub(stream.waited());
            let head = confirm_agent(&state.vm.config, head).await;
            serve_conn(state, stream, head.into(), left).await;
        }
        // A silent client ends as hyper's header timeout would end it: no log
        // above debug, nothing written.
        Err(PreambleError::Silent) => {
            tracing::debug!(
                error = "read header from client timeout",
                "proxy connection ended with error"
            );
        }
        Err(e) => tracing::warn!(reason = e.reason().0, error = ?e, "egress.vm_preamble"),
    }
}

/// The head with its agent claim kept only when the Guard confirms the agent is placed on the
/// connection's VM. The VM and the owner come from the host relay; the agent comes from the guest,
/// where a root agent can name any agent of its user. A claim without an owner cannot be checked
/// and is dropped. A claim the Guard answers is not placed is dropped. A claim the Guard cannot
/// answer for (an error, a timeout, a full check queue) is dropped and marked, so the gate and the
/// development rules refuse it as a Guard outage, never serve it as a connection without an agent.
/// A placed agent whose VM the Guard says may not carry attached secrets (root can act as a sibling
/// there, #900 part 2) keeps the agent for approvals but loses them. With no placement check
/// configured (gate mode `off`) the claim is kept as written.
pub(super) async fn confirm_agent(config: &VmConfig, head: VmHead) -> VmHead {
    let (Some(gate), Some(agent)) = (&config.placement, head.agent_id.as_deref()) else {
        return head;
    };
    let placement = match head.user_id.as_deref() {
        Some(user) => gate.check(user, agent, &head.vm_id).await,
        None => Ok(Placement::default()),
    };
    let placement = match placement {
        Ok(placement) => placement,
        Err(reason) => return head.with_placement_failure(reason),
    };
    match placement {
        Placement { placed: false, .. } => head.without_agent(),
        Placement {
            attached_secrets: false,
            shared_root,
            ..
        } => head.without_attached_secrets(shared_root),
        _ => head,
    }
}

pub(super) fn refuse(reason: ReasonCode) -> Response<ProxyBody> {
    let status = match reason {
        UPSTREAM_TIMEOUT => StatusCode::GATEWAY_TIMEOUT,
        UPSTREAM_UNREACHABLE => StatusCode::BAD_GATEWAY,
        TUNNEL_CAP | VM_CONNECTION_CAP => StatusCode::SERVICE_UNAVAILABLE,
        VM_BYTE_BUDGET => StatusCode::TOO_MANY_REQUESTS,
        _ => StatusCode::FORBIDDEN,
    };
    json_reason(status, reason.0)
}

/// Handles one request from a guest VM. Never verifies tokens; credentials
/// are only ever read for a CONNECT that `vm_intercept` takes over. Every
/// request holds one of `vm_id`'s connection slots while it is in flight.
pub(super) async fn handle_vm(
    state: Arc<ProxyState>,
    vm_id: &str,
    who: Who<'_>,
    req: Request<Incoming>,
) -> Response<ProxyBody> {
    if req.method() == Method::CONNECT {
        return connect(&state, vm_id, who, req).await;
    }
    plain(&state, vm_id, who, req).await
}

/// Validated CONNECT target: normalized host and a port `check_connect` allows.
fn connect_target(vm: &VmState, system: bool, uri: &Uri) -> Result<(String, u16), ReasonCode> {
    let authority = uri.authority().ok_or(PORT_NOT_ALLOWED)?;
    let port = authority.port_u16().ok_or(PORT_NOT_ALLOWED)?;
    check_connect(&vm.config, system, port)?;
    let host = normalize_host(authority.host());
    vm.config.check_host(&host)?;
    Ok((host, port))
}

/// Checks a CONNECT, takes its per-VM slot and its global permit, then asks the gate.
async fn admit(vm: &VmState, vm_id: &str, who: Who<'_>, uri: &Uri) -> Result<Tunnel, ReasonCode> {
    let (host, port) = connect_target(vm, who.system, uri)?;
    let slot = vm.quota.try_acquire(vm_id)?;
    let permit = vm.tunnels.clone().try_acquire_owned();
    let permit = permit.map_err(|_| TUNNEL_CAP)?;
    let listed = vm.listed(&host, port);
    let watch = enforce_at_listed(&vm.config, who, &host, port, listed).await?;
    Ok(Tunnel {
        host,
        port,
        permit,
        slot,
        watch,
    })
}

async fn connect(
    state: &Arc<ProxyState>,
    vm_id: &str,
    who: Who<'_>,
    req: Request<Incoming>,
) -> Response<ProxyBody> {
    let vm = &state.vm;
    let tunnel = match admit(vm, vm_id, who, req.uri()).await {
        Ok(t) => t,
        Err(reason) => return refuse(reason),
    };
    // A development refusal comes after the destination gate and is never lifted by it.
    let target = (tunnel.host.as_str(), tunnel.port);
    let mode = match vm_intercept::connect_mode(vm, who, target).await {
        Ok(mode) => mode,
        Err(reason) => return refuse(reason),
    };
    let checked = match vm.resolve(&tunnel.host, tunnel.port).await {
        Ok(addrs) => addrs,
        Err(reason) => return refuse(reason),
    };
    let found = match routes(state, who, vm_id, (&tunnel.host, tunnel.port)).await {
        Ok(found) => found,
        Err(e) => return cred_failure(e),
    };
    let withheld = found.withheld;
    let mut resp = match (found.routes, mode) {
        (None, DevMode::None) => open_tunnel(vm, req, tunnel, checked).await,
        (routes, mode) => {
            let routes = routes.unwrap_or_default();
            vm_intercept::begin(state, req, tunnel, (vm_id, who), routes, mode)
        }
    };
    if let Some(withheld) = withheld {
        resp.extensions_mut().insert(withheld);
    }
    resp
}

/// The routes to intercept `host` with, as `routes_for` finds them; none for a
/// system caller while the development rules are on (its host index is not read).
async fn routes(
    state: &ProxyState,
    who: Who<'_>,
    vm_id: &str,
    target: (&str, u16),
) -> Result<Found, CredError> {
    if who.system && state.vm.config.dev_rules {
        return Ok(Found::default());
    }
    vm_intercept::routes_for(state, who, vm_id, target).await
}

async fn open_tunnel(
    vm: &VmState,
    req: Request<Incoming>,
    tunnel: Tunnel,
    checked: Vec<SocketAddr>,
) -> Response<ProxyBody> {
    let addrs = dial_addrs(vm, &tunnel.host, checked);
    let upstream = match dial(&addrs, vm.config.connect_timeout).await {
        Ok(s) => s,
        Err(e) => return refuse(dial_reason(&e)),
    };
    let idle = vm.config.ports.idle_for(vm.config.tunnel_idle, tunnel.port);
    spawn_tunnel(req, upstream, tunnel, idle);
    connect_ok()
}

/// The empty 200 that answers an accepted CONNECT.
pub(super) fn connect_ok() -> Response<ProxyBody> {
    let mut resp = Response::new(Empty::new().map_err(|never| match never {}).boxed_unsync());
    *resp.status_mut() = StatusCode::OK;
    resp
}

/// Shadow-gate hook: the Guard is asked in the background and the request is
/// never touched, refused or delayed by it. A `nocred` caller is never put to
/// the destination gate or this observer; its registry step may ask the
/// Guard's `CheckRegistryHost` for a host off the list.
fn gate_observe(state: &ProxyState, caller: &Caller, req: &Request<Incoming>) {
    let Caller::Vm {
        user_id,
        agent_id,
        system,
        nocred: false,
        ..
    } = caller
    else {
        return;
    };
    if let Some(host) = req.uri().host() {
        let (user, agent) = (user_id.as_deref(), agent_id.as_deref());
        observe_request(&state.vm.config, user, agent, *system, host);
    }
}

async fn serve_conn<S>(
    state: Arc<ProxyState>,
    stream: S,
    caller: Caller,
    header_timeout: std::time::Duration,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut builder = http1::Builder::new();
    builder
        .timer(TokioTimer::new())
        .header_read_timeout(header_timeout);
    let upgrades = matches!(caller, Caller::Vm { .. });
    let svc = service_fn(move |req| {
        let (state, caller) = (state.clone(), caller.clone());
        async move {
            gate_observe(&state, &caller, &req);
            Ok::<_, Infallible>(logged(state, caller, req).await)
        }
    });
    let conn = builder.serve_connection(TokioIo::new(stream), svc);
    let result = if upgrades {
        conn.with_upgrades().await
    } else {
        conn.await
    };
    if let Err(e) = result {
        tracing::debug!(error = %e, "proxy connection ended with error");
    }
}

pub(super) async fn accept_loop(listener: TcpListener, on_accept: impl Fn(TcpStream)) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => on_accept(stream),
            Err(e) => {
                tracing::warn!(error = %e, "proxy accept failed");
                tokio::time::sleep(ACCEPT_BACKOFF).await;
            }
        }
    }
}

#[cfg(test)]
#[path = "vm_ports_tests.rs"]
mod vm_ports_tests;

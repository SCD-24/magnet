//! Connection serving for both listeners (caller attribution, header/idle
//! timeout, one decision log line per request) and the guest-VM path:
//! preamble, CONNECT tunnels to port 443 and credential-free GET/HEAD
//! forwarding. `EGRESS_PRIVATE_HOST_ALLOWLIST` never applies to the VM path.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use http::{Method, Request, Response, StatusCode, Uri};
use http_body_util::{BodyExt, Empty};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use service_kit::pump::{pump, PumpCause};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::{handle, ProxyConfig, ProxyState, ACCEPT_BACKOFF};
use crate::addr::PublicResolver;
use crate::decision::{
    self, emit_tunnel_closed, CallerKind, Decision, ReasonCode, Verdict, PORT_NOT_ALLOWED,
    TUNNEL_CAP, UPSTREAM_TIMEOUT, UPSTREAM_UNREACHABLE, VM_BYTE_BUDGET, VM_CONNECTION_CAP,
};
use crate::forward::{forward, json_reason, Egress, ProxyBody};
use crate::vm::policy::{check_connect_port, check_plain, normalize_host};
use crate::vm::policy::{HTTPS_PORT, HTTP_PORT};
use crate::vm::preamble::read_preamble;
use crate::vm::quota::{monotonic, Metered, TunnelMeter, VmQuota, VmSlot};
use crate::vm::target::{dial, dial_reason, resolve_target};
use crate::vm::VmConfig;

/// VM-path state: policy, its own egress clients, the tunnel cap and the
/// per-VM limits.
pub(super) struct VmState {
    config: VmConfig,
    egress: Egress,
    resolver: PublicResolver,
    tunnels: Arc<Semaphore>,
    quota: Arc<VmQuota>,
    #[cfg(test)]
    route: Option<(String, SocketAddr)>,
}

impl VmState {
    pub(super) fn new(config: &ProxyConfig, egress: Egress) -> Self {
        Self {
            config: config.vm.clone(),
            egress,
            resolver: PublicResolver::new(config.lookup.clone()),
            tunnels: Arc::new(Semaphore::new(config.vm.max_tunnels)),
            quota: Arc::new(VmQuota::new(
                config.vm.max_conns_per_vm,
                config.vm.daily_bytes_per_vm,
                monotonic(),
            )),
            #[cfg(test)]
            route: config.vm_test_route.clone(),
        }
    }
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

/// Accepts guest-VM connections on `listener` forever. Each must start with
/// the `MAGNET-VM 1 <vm_id>` preamble; never expose this port publicly.
pub async fn serve_vm(listener: TcpListener, state: Arc<ProxyState>) {
    accept_loop(listener, state, true).await;
}

/// Reads the preamble, then serves HTTP/1; a bad preamble closes the socket.
pub(super) async fn vm_conn(state: Arc<ProxyState>, mut stream: TcpStream) {
    match read_preamble(&mut stream).await {
        Ok(vm_id) => serve_conn(state, stream, Caller::Vm { vm_id }).await,
        Err(e) => tracing::warn!(reason = e.reason().0, error = ?e, "egress.vm_preamble"),
    }
}

fn refuse(reason: ReasonCode) -> Response<ProxyBody> {
    let status = match reason {
        UPSTREAM_TIMEOUT => StatusCode::GATEWAY_TIMEOUT,
        UPSTREAM_UNREACHABLE => StatusCode::BAD_GATEWAY,
        TUNNEL_CAP | VM_CONNECTION_CAP => StatusCode::SERVICE_UNAVAILABLE,
        VM_BYTE_BUDGET => StatusCode::TOO_MANY_REQUESTS,
        _ => StatusCode::FORBIDDEN,
    };
    json_reason(status, reason.0)
}

/// Handles one request from a guest VM. Never verifies tokens or reads
/// credentials: the VM path carries no `Authorization` upstream. Every
/// request holds one of `vm_id`'s connection slots while it is in flight.
pub(super) async fn handle_vm(
    state: Arc<ProxyState>,
    vm_id: &str,
    req: Request<Incoming>,
) -> Response<ProxyBody> {
    if req.method() == Method::CONNECT {
        return connect(&state, vm_id, req).await;
    }
    plain(&state, vm_id, req).await
}

async fn plain(state: &ProxyState, vm_id: &str, req: Request<Incoming>) -> Response<ProxyBody> {
    let uri = req.uri();
    let (Some(scheme), Some(host)) = (uri.scheme_str(), uri.host()) else {
        return json_reason(StatusCode::BAD_REQUEST, "absolute_uri_required");
    };
    let default = if scheme == "https" {
        HTTPS_PORT
    } else {
        HTTP_PORT
    };
    let port = uri.port_u16().unwrap_or(default);
    let checked = check_plain(req.method().as_str(), scheme, port)
        .and_then(|()| state.vm.config.check_host(&normalize_host(host)));
    let slot = match checked.and_then(|()| state.vm.quota.try_acquire(vm_id)) {
        Ok(slot) => slot,
        Err(reason) => return refuse(reason),
    };
    // GET/HEAD only: any request body is dropped, never forwarded.
    let (parts, _body) = req.into_parts();
    let meter = Some(Box::new(move |n| slot.charge(n)) as _);
    forward(&state.vm.egress, parts, Bytes::new(), None, true, 0, meter).await
}

/// Validated CONNECT target: normalized host and port 443.
fn connect_target(vm: &VmState, uri: &Uri) -> Result<(String, u16), ReasonCode> {
    let authority = uri.authority().ok_or(PORT_NOT_ALLOWED)?;
    let port = authority.port_u16().ok_or(PORT_NOT_ALLOWED)?;
    check_connect_port(port)?;
    let host = normalize_host(authority.host());
    vm.config.check_host(&host)?;
    Ok((host, port))
}

/// Checks a CONNECT, then takes its per-VM slot and its global permit.
fn admit(vm: &VmState, vm_id: &str, uri: &Uri) -> Result<Tunnel, ReasonCode> {
    let (host, port) = connect_target(vm, uri)?;
    let slot = vm.quota.try_acquire(vm_id)?;
    let permit = vm.tunnels.clone().try_acquire_owned();
    Ok(Tunnel {
        host,
        port,
        permit: permit.map_err(|_| TUNNEL_CAP)?,
        slot,
    })
}

async fn connect(state: &ProxyState, vm_id: &str, req: Request<Incoming>) -> Response<ProxyBody> {
    let vm = &state.vm;
    let tunnel = match admit(vm, vm_id, req.uri()) {
        Ok(t) => t,
        Err(reason) => return refuse(reason),
    };
    let checked = match resolve_target(&tunnel.host, tunnel.port, &vm.resolver).await {
        Ok(addrs) => addrs,
        Err(reason) => return refuse(reason),
    };
    let addrs = dial_addrs(vm, &tunnel.host, checked);
    let upstream = match dial(&addrs, vm.config.connect_timeout).await {
        Ok(s) => s,
        Err(e) => return refuse(dial_reason(&e)),
    };
    spawn_tunnel(req, upstream, tunnel, vm.config.tunnel_idle);
    let mut resp = Response::new(Empty::new().map_err(|never| match never {}).boxed_unsync());
    *resp.status_mut() = StatusCode::OK;
    resp
}

/// A tunnel's log identity, its slot under the cap and its per-VM slot.
struct Tunnel {
    host: String,
    port: u16,
    permit: OwnedSemaphorePermit,
    slot: VmSlot,
}

/// `egress.tunnel_closed` cause for a tunnel cut by the per-VM byte budget.
const BUDGET_CAUSE: &str = "byte_budget";

fn cause_name(meter: &TunnelMeter, cause: PumpCause) -> &'static str {
    if meter.was_cut() {
        return BUDGET_CAUSE;
    }
    match cause {
        PumpCause::AEof => "client_eof",
        PumpCause::BEof => "upstream_eof",
        PumpCause::Error => "error",
        PumpCause::Idle => "idle",
    }
}

fn spawn_tunnel(
    req: Request<Incoming>,
    upstream: TcpStream,
    tunnel: Tunnel,
    idle: std::time::Duration,
) {
    let upgrade = hyper::upgrade::on(req);
    tokio::spawn(async move {
        let started = Instant::now();
        let Ok(upgraded) = upgrade.await else {
            tracing::debug!(host = %tunnel.host, "egress.tunnel_upgrade_failed");
            return;
        };
        let meter = Arc::new(TunnelMeter::new(tunnel.slot));
        let client = Metered::new(TokioIo::new(upgraded), meter.clone());
        let end = pump(client, Metered::new(upstream, meter.clone()), Some(idle)).await;
        drop(tunnel.permit);
        let ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let cause = cause_name(&meter, end.cause);
        emit_tunnel_closed(&tunnel.host, tunnel.port, end.up, end.down, ms, cause);
    });
}

/// Who is on the other end of a connection.
#[derive(Clone, Debug)]
pub enum Caller {
    /// A service on the 4212 listener.
    Service,
    /// A guest VM; `vm_id` comes from its preamble and is attribution only.
    Vm {
        /// Guest VM id.
        vm_id: String,
    },
}

/// Method, host and port of a request target (absolute or authority form).
fn target_of(req: &Request<Incoming>) -> (String, String, u16) {
    let uri = req.uri();
    let default = if uri.scheme_str() == Some("https") || req.method() == Method::CONNECT {
        HTTPS_PORT
    } else {
        HTTP_PORT
    };
    let host = uri.host().unwrap_or_default().to_ascii_lowercase();
    (
        req.method().to_string(),
        host,
        uri.port_u16().unwrap_or(default),
    )
}

/// Serves one request and logs exactly one `egress.decision` line for it.
async fn logged(
    state: Arc<ProxyState>,
    caller: Caller,
    req: Request<Incoming>,
) -> Response<ProxyBody> {
    let (method, host, port) = target_of(&req);
    let (kind, vm_id, resp) = match caller {
        Caller::Service => (CallerKind::Service, None, handle(state, req).await),
        Caller::Vm { vm_id } => {
            let resp = handle_vm(state, &vm_id, req).await;
            (CallerKind::Vm, Some(vm_id), resp)
        }
    };
    let reason = resp.extensions().get::<ReasonCode>().copied();
    let verdict = reason.map_or(Verdict::Allow, |_| Verdict::Refuse);
    decision::emit(&Decision {
        decision: verdict,
        reason: reason.map_or("ok", |r| r.0),
        method,
        host,
        port,
        status: resp.status().as_u16(),
        caller: kind,
        vm_id,
    });
    resp
}

async fn serve_conn(state: Arc<ProxyState>, stream: TcpStream, caller: Caller) {
    let mut builder = http1::Builder::new();
    builder
        .timer(TokioTimer::new())
        .header_read_timeout(state.idle_timeout);
    let upgrades = matches!(caller, Caller::Vm { .. });
    let svc = service_fn(move |req| {
        let (state, caller) = (state.clone(), caller.clone());
        async move { Ok::<_, Infallible>(logged(state, caller, req).await) }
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

pub(super) async fn accept_loop(listener: TcpListener, state: Arc<ProxyState>, vm: bool) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) if vm => {
                tokio::spawn(vm_conn(state.clone(), stream));
            }
            Ok((stream, _)) => {
                tokio::spawn(serve_conn(state.clone(), stream, Caller::Service));
            }
            Err(e) => {
                tracing::warn!(error = %e, "proxy accept failed");
                tokio::time::sleep(ACCEPT_BACKOFF).await;
            }
        }
    }
}

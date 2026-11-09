//! TLS interception for a VM user's hosts that have a secret: answers the
//! CONNECT, terminates TLS with a minted leaf and forwards each HTTP/1.1
//! request to the CONNECT host with the user's credential. Only that host is
//! ever reached: the request's own target authority and `Host` are ignored.

use std::convert::Infallible;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use bytes::Bytes;
use futures_util::StreamExt;
use http::header::{CONTENT_LENGTH, EXPECT};
use http::{HeaderMap, Method, Request, Response, StatusCode, Uri};
use http_body_util::BodyExt;
use hyper::body::{Body, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::{TokioIo, TokioTimer};
use rustls::ServerConfig;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::OwnedSemaphorePermit;
use tokio::time::{timeout, timeout_at, Instant};
use tokio_rustls::TlsAcceptor;

use super::vm_serve::{connect_ok, refuse};
use super::vm_tunnel::Tunnel;
use super::{cred_failure, pin_mismatch, ProxyState};
use crate::addr::{check_destination, Route};
use crate::credentials::{CredError, Credential, HostIndexCache};
use crate::decision::{self, CallerKind, Decision, ReasonCode, Verdict, VM_BYTE_BUDGET};
use crate::forward::{
    inject, json_reason, relay, strip_request_headers, upstream_error, BodyMeter, BoxError, Egress,
    ProxyBody,
};
use crate::vm::ca::VmCa;
use crate::vm::policy::HTTPS_PORT;
use crate::vm::quota::VmSlot;

/// Interception state; exists only with a configured CA.
pub(super) struct Interceptor {
    ca: Arc<VmCa>,
    index: HostIndexCache,
}

impl Interceptor {
    pub(super) fn new(ca: Arc<VmCa>) -> Self {
        Self {
            ca,
            index: HostIndexCache::default(),
        }
    }
}

/// The handle to intercept `host` with; `None` means an opaque tunnel, always off 443.
///
/// # Errors
/// The index could not be read: the caller refuses rather than tunnels.
pub(super) async fn handle_for(
    state: &ProxyState,
    user_id: Option<&str>,
    (host, port): (&str, u16),
) -> Result<Option<String>, CredError> {
    let (Some(uid), Some(interceptor), HTTPS_PORT) = (user_id, &state.vm.intercept, port) else {
        return Ok(None);
    };
    let creds = state.creds.as_ref();
    interceptor.index.lookup(creds, uid, host).await
}

/// One intercepted connection: who it is for and what it holds.
struct Session {
    state: Arc<ProxyState>,
    vm_id: String,
    uid: String,
    handle: String,
    host: String,
    slot: Arc<VmSlot>,
}

/// Mints the leaf, answers the CONNECT and serves the connection in the
/// background. A leaf that cannot be minted refuses: never a blind tunnel.
pub(super) fn begin(
    state: &Arc<ProxyState>,
    req: Request<Incoming>,
    tunnel: Tunnel,
    (vm_id, user_id): (&str, Option<&str>),
    handle: String,
) -> Response<ProxyBody> {
    let (Some(interceptor), Some(uid)) = (&state.vm.intercept, user_id) else {
        return cred_failure(CredError::Unavailable);
    };
    let Ok(tls) = interceptor.ca.server_config(&tunnel.host) else {
        tracing::warn!(host = %tunnel.host, "egress.intercept_leaf_failed");
        return cred_failure(CredError::Unavailable);
    };
    let session = Session {
        state: state.clone(),
        vm_id: vm_id.to_owned(),
        uid: uid.to_owned(),
        handle,
        host: tunnel.host,
        slot: Arc::new(tunnel.slot),
    };
    let served = run(session, hyper::upgrade::on(req), tls, tunnel.permit);
    tokio::spawn(crate::vm::gate::until_cut(tunnel.watch, served));
    connect_ok()
}

/// Terminates TLS and serves requests; the permit and slot last as long.
async fn run(
    session: Session,
    upgrade: OnUpgrade,
    tls: Arc<ServerConfig>,
    _permit: OwnedSemaphorePermit,
) {
    let Ok(upgraded) = upgrade.await else {
        tracing::debug!(host = %session.host, "egress.tunnel_upgrade_failed");
        return;
    };
    let idle = session.state.idle_timeout;
    let accept = TlsAcceptor::from(tls).accept(TokioIo::new(upgraded));
    if let Ok(Ok(stream)) = timeout(idle, accept).await {
        serve_requests(session, stream, idle).await;
    } else {
        tracing::debug!(host = %session.host, "egress.intercept_handshake_failed");
    }
}

async fn serve_requests<S>(session: Session, stream: S, idle: Duration)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let session = Arc::new(session);
    let svc = service_fn(move |req| {
        let session = session.clone();
        async move { Ok::<_, Infallible>(logged(&session, req).await) }
    });
    let mut builder = http1::Builder::new();
    builder.timer(TokioTimer::new()).header_read_timeout(idle);
    if let Err(e) = builder.serve_connection(TokioIo::new(stream), svc).await {
        tracing::debug!(error = %e, "intercepted connection ended with error");
    }
}

/// Serves one request and logs its `egress.decision` line (handle only).
async fn logged(session: &Session, req: Request<Incoming>) -> Response<ProxyBody> {
    let method = req.method().to_string();
    let resp = respond(session, req).await;
    let reason = resp.extensions().get::<ReasonCode>().copied();
    decision::emit(&Decision {
        decision: reason.map_or(Verdict::Allow, |_| Verdict::Refuse),
        reason: reason.map_or("ok", |r| r.0),
        method,
        host: session.host.clone(),
        port: HTTPS_PORT,
        status: resp.status().as_u16(),
        caller: CallerKind::Vm,
        vm_id: Some(session.vm_id.clone()),
        cred: Some(session.handle.clone()),
    });
    resp
}

async fn respond(session: &Session, req: Request<Incoming>) -> Response<ProxyBody> {
    if !session.slot.charge(0) {
        return over_budget();
    }
    let cap = session.state.vm.config.max_request_bytes;
    if declared_length(req.headers()).is_some_and(|len| len > cap) {
        return too_large();
    }
    let url = match target_url(&session.host, req.method(), req.uri()) {
        Ok(url) => url,
        Err(refusal) => return *refusal,
    };
    match pinned_credential(session).await {
        Ok(cred) => send(session, url, req, &cred).await,
        Err(e) => cred_failure(e),
    }
}

/// `https://<CONNECT host><path>`; the request's own authority is ignored.
fn target_url(
    host: &str,
    method: &Method,
    uri: &Uri,
) -> Result<reqwest::Url, Box<Response<ProxyBody>>> {
    if *method == Method::CONNECT {
        let refusal = json_reason(StatusCode::METHOD_NOT_ALLOWED, "connect_not_supported");
        return Err(Box::new(refusal));
    }
    let bad_target = || {
        Box::new(json_reason(
            StatusCode::BAD_REQUEST,
            "invalid_request_target",
        ))
    };
    let path = uri.path_and_query().ok_or_else(bad_target)?.as_str();
    if !path.starts_with('/') {
        return Err(bad_target());
    }
    reqwest::Url::parse(&format!("https://{host}{path}")).map_err(|_| bad_target())
}

/// The session's credential, only if pinned to exactly this host: the record
/// must name it, and `EGRESS_CRED_HOST_PINS` is honoured as on the service path.
async fn pinned_credential(session: &Session) -> Result<Credential, CredError> {
    let (state, handle, host) = (&session.state, &session.handle, &session.host);
    if pin_mismatch(state, handle, host) {
        return Err(CredError::HostMismatch);
    }
    let record = state.creds.resolve_record(&session.uid, handle).await?;
    if record.host.is_none() || !record.allows(host) {
        return Err(CredError::HostMismatch);
    }
    Ok(record.cred)
}

fn too_large() -> Response<ProxyBody> {
    json_reason(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large")
}

fn over_budget() -> Response<ProxyBody> {
    refuse(VM_BYTE_BUDGET)
}

struct UploadProgress {
    seen: u64,
    last: Instant,
    /// The refusal to answer with, once the upload was cut.
    stop: Option<fn() -> Response<ProxyBody>>,
}

/// Counts a request body against the cap and the VM's byte budget, and
/// remembers when a chunk last moved.
struct Upload {
    cap: u64,
    slot: Arc<VmSlot>,
    progress: Mutex<UploadProgress>,
}

impl Upload {
    fn new(cap: u64, slot: Arc<VmSlot>) -> Self {
        let progress = UploadProgress {
            seen: 0,
            last: Instant::now(),
            stop: None,
        };
        Self {
            cap,
            slot,
            progress: Mutex::new(progress),
        }
    }

    fn lock(&self) -> MutexGuard<'_, UploadProgress> {
        self.progress.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn last(&self) -> Instant {
        self.lock().last
    }

    fn admit(&self, len: usize) -> Result<(), BoxError> {
        let n = u64::try_from(len).unwrap_or(u64::MAX);
        let mut progress = self.lock();
        progress.last = Instant::now();
        progress.seen = progress.seen.saturating_add(n);
        if progress.seen > self.cap {
            progress.stop = Some(too_large);
            return Err("request body over the cap".into());
        }
        if !self.slot.charge(n) {
            progress.stop = Some(over_budget);
            return Err("byte budget spent".into());
        }
        Ok(())
    }
}

fn upload_body(body: Incoming, upload: Arc<Upload>) -> reqwest::Body {
    if body.is_end_stream() {
        return reqwest::Body::from(Bytes::new());
    }
    let stream = body.into_data_stream().map(move |chunk| {
        let bytes = chunk.map_err(|e| Box::new(e) as BoxError)?;
        upload.admit(bytes.len())?;
        Ok::<Bytes, BoxError>(bytes)
    });
    reqwest::Body::wrap_stream(stream)
}

/// Waits for the response head while the upload may take long: `None` once
/// `idle` passes with neither a request chunk moving nor a response.
async fn wait_for_head<F>(
    send: F,
    upload: &Upload,
    idle: Duration,
) -> Option<reqwest::Result<reqwest::Response>>
where
    F: Future<Output = reqwest::Result<reqwest::Response>>,
{
    tokio::pin!(send);
    loop {
        if let Ok(result) = timeout_at(upload.last() + idle, &mut send).await {
            return Some(result);
        }
        if Instant::now() >= upload.last() + idle {
            return None;
        }
    }
}

fn declared_length(headers: &HeaderMap) -> Option<u64> {
    headers.get(CONTENT_LENGTH)?.to_str().ok()?.parse().ok()
}

/// Outbound headers: the VM's own, minus what never goes upstream, plus the
/// credential. `Content-Length` survives so a sized body is not sent chunked.
fn outbound_headers(mut headers: HeaderMap, cred: &Credential) -> Result<HeaderMap, ()> {
    let length = headers.get(CONTENT_LENGTH).cloned();
    strip_request_headers(&mut headers, false);
    headers.remove(EXPECT);
    if let Some(length) = length {
        headers.insert(CONTENT_LENGTH, length);
    }
    inject(&mut headers, cred)?;
    Ok(headers)
}

fn client_for<'a>(egress: &'a Egress, url: &reqwest::Url) -> Option<&'a reqwest::Client> {
    match check_destination(url, &egress.private_allowlist).ok()? {
        Route::Public => Some(&egress.public),
        Route::Allowlisted => Some(&egress.private),
    }
}

async fn send(
    session: &Session,
    url: reqwest::Url,
    req: Request<Incoming>,
    cred: &Credential,
) -> Response<ProxyBody> {
    let vm = &session.state.vm;
    let (parts, body) = req.into_parts();
    let Ok(headers) = outbound_headers(parts.headers, cred) else {
        return cred_failure(CredError::Unavailable);
    };
    let Some(client) = client_for(&vm.egress, &url) else {
        return json_reason(StatusCode::FORBIDDEN, "destination_private");
    };
    let cap = vm.config.max_request_bytes;
    let upload = Arc::new(Upload::new(cap, session.slot.clone()));
    let body = upload_body(body, upload.clone());
    let outbound = client
        .request(parts.method, url)
        .headers(headers)
        .body(body);
    finish(session, outbound, &upload, cred).await
}

async fn finish(
    session: &Session,
    outbound: reqwest::RequestBuilder,
    upload: &Upload,
    cred: &Credential,
) -> Response<ProxyBody> {
    let idle = session.state.vm.config.tunnel_idle;
    match wait_for_head(outbound.send(), upload, idle).await {
        None => json_reason(StatusCode::GATEWAY_TIMEOUT, "upstream_timeout"),
        Some(Ok(resp)) => relay_response(session, resp, cred),
        Some(Err(e)) => upload
            .lock()
            .stop
            .map_or_else(|| upstream_error(&e), |stop| stop()),
    }
}

/// Relays unchanged but for the size cap and the scrubbed secret; never
/// follows a redirect.
fn relay_response(
    session: &Session,
    resp: reqwest::Response,
    cred: &Credential,
) -> Response<ProxyBody> {
    let egress = &session.state.vm.egress;
    let limit = (Instant::now() + egress.total_timeout, egress.body_idle);
    let slot = session.slot.clone();
    let meter: BodyMeter = Box::new(move |n| slot.charge(n));
    relay(
        resp,
        Some(&cred.value),
        egress.max_response_bytes,
        None,
        limit,
        Some(meter),
    )
}

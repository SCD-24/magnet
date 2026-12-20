use std::convert::Infallible;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use http::header::{AUTHORIZATION, CONTENT_LENGTH, EXPECT};
use http::{HeaderMap, Method, Request, Response, StatusCode, Uri};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::{TokioIo, TokioTimer};
use rustls::ServerConfig;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::OwnedSemaphorePermit;
use tokio::time::{timeout, Instant};
use tokio_rustls::TlsAcceptor;

use super::vm_cred_cache::CredCache;
use super::vm_serve::connect_ok;
use super::vm_tunnel::Tunnel;
use super::{cred_failure, ProxyState};
use crate::addr::{check_destination, Route};
use crate::credentials::{CredError, HostIndexCache};
use crate::decision::{self, CallerKind, CredMatch, Decision, ReasonCode, SecretWithheld, Verdict};
use crate::forward::{
    inject_record, json_reason, relay, strip_request_headers, upstream_error, BodyMeter, Egress,
    ProxyBody,
};
use crate::vm::ca::VmCa;
use crate::vm::dev_gate::DevMode;
use crate::vm::gate::Who;
use crate::vm::policy::HTTPS_PORT;
use crate::vm::quota::VmSlot;
#[cfg(test)]
pub(in crate::proxy) use routing::attached_for_request;
use routing::Auth;
use upload::{over_budget, too_large, upload_body, upload_body_after, wait_for_head, Upload};

mod dev_rules;
mod registry;
mod routing;
mod upload;

pub(super) use dev_rules::{connect_mode, dev_mode};
pub(super) use registry::begin as begin_registry;
pub(super) use routing::{routes_for, Found};

pub(super) struct Interceptor {
    ca: Arc<VmCa>,
    index: HostIndexCache,
    creds: Arc<CredCache>,
}

impl Interceptor {
    pub(super) fn new(ca: Arc<VmCa>) -> Self {
        Self {
            ca,
            index: HostIndexCache::default(),
            creds: Arc::default(),
        }
    }
}

struct Session {
    state: Arc<ProxyState>,
    vm_id: String,
    uid: String,
    agent: Option<String>,
    attached_secrets: bool,
    shared_root: bool,
    system: bool,
    host: String,
    slot: Arc<VmSlot>,
    creds: Arc<CredCache>,
    mode: DevMode,
}

pub(super) fn begin(
    state: &Arc<ProxyState>,
    req: Request<Incoming>,
    tunnel: Tunnel,
    (vm_id, who): (&str, Who<'_>),
    mode: DevMode,
) -> Response<ProxyBody> {
    let uid = who.user.or(who.system.then_some(""));
    let (Some(interceptor), Some(uid)) = (&state.vm.intercept, uid) else {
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
        agent: who.agent.map(str::to_owned),
        attached_secrets: who.attached_secrets,
        shared_root: who.shared_root,
        system: who.system,
        host: tunnel.host,
        slot: Arc::new(tunnel.slot),
        creds: interceptor.creds.clone(),
        mode,
    };
    let served = run(session, hyper::upgrade::on(req), tls, tunnel.permit);
    tokio::spawn(crate::vm::gate::until_cut(tunnel.watch, served));
    connect_ok()
}

async fn run(
    session: Session,
    upgrade: OnUpgrade,
    tls: Arc<ServerConfig>,
    permit: OwnedSemaphorePermit,
) {
    let (host, idle) = (session.host.clone(), session.state.idle_timeout);
    let session = Arc::new(session);
    let handler = move |req: Request<Incoming>| {
        let session = session.clone();
        async move { logged(&session, req).await }
    };
    terminate((host, idle), upgrade, tls, permit, handler).await;
}

async fn terminate<H, F>(
    (host, idle): (String, Duration),
    upgrade: OnUpgrade,
    tls: Arc<ServerConfig>,
    _permit: OwnedSemaphorePermit,
    handler: H,
) where
    H: Fn(Request<Incoming>) -> F + Send + 'static,
    F: Future<Output = Response<ProxyBody>> + Send + 'static,
{
    let Ok(upgraded) = upgrade.await else {
        tracing::debug!(%host, "egress.tunnel_upgrade_failed");
        return;
    };
    let accept = TlsAcceptor::from(tls).accept(TokioIo::new(upgraded));
    if let Ok(Ok(stream)) = timeout(idle, accept).await {
        serve_requests(handler, stream, idle).await;
    } else {
        tracing::debug!(%host, "egress.intercept_handshake_failed");
    }
}

async fn serve_requests<S, H, F>(handler: H, stream: S, idle: Duration)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    H: Fn(Request<Incoming>) -> F,
    F: Future<Output = Response<ProxyBody>>,
{
    let svc = service_fn(move |req| {
        let answer = handler(req);
        async move { Ok::<_, Infallible>(answer.await) }
    });
    let mut builder = http1::Builder::new();
    builder.timer(TokioTimer::new()).header_read_timeout(idle);
    if let Err(e) = builder.serve_connection(TokioIo::new(stream), svc).await {
        tracing::debug!(error = %e, "intercepted connection ended with error");
    }
}

async fn logged(session: &Session, req: Request<Incoming>) -> Response<ProxyBody> {
    let method = req.method().to_string();
    let attached = routing::attached_now(session).await;
    let (resp, cred, matched) = respond(session, req, attached).await;
    let withheld = resp.extensions().get::<SecretWithheld>().copied();
    let reason = resp.extensions().get::<ReasonCode>().copied();
    let d = Decision {
        decision: reason.map_or(Verdict::Allow, |_| Verdict::Refuse),
        reason: reason.map_or("ok", |r| r.0),
        method,
        host: session.host.clone(),
        port: HTTPS_PORT,
        status: resp.status().as_u16(),
        caller: CallerKind::Vm,
        vm_id: Some(session.vm_id.clone()),
        cred,
    };
    decision::emit_intercepted(
        &d,
        session.agent.as_deref(),
        session.system,
        (matched, withheld),
        session.shared_root,
    );
    resp
}

async fn respond(
    session: &Session,
    req: Request<Incoming>,
    attached: bool,
) -> (Response<ProxyBody>, Option<String>, CredMatch) {
    if !session.slot.charge(0) {
        return (over_budget(), None, CredMatch::NoRoute);
    }
    let cap = session.state.vm.config.max_request_bytes;
    if declared_length(req.headers()).is_some_and(|len| len > cap) {
        return (too_large(), None, CredMatch::NoRoute);
    }
    let url = match target_url(&session.host, req.method(), req.uri()) {
        Ok(url) => url,
        Err(refusal) => return (*refusal, None, CredMatch::NoRoute),
    };
    let req = match dev_rules::screen(session, attached, req).await {
        Ok(req) => req,
        Err(reason) => return (dev_rules::refusal(reason), None, CredMatch::NoRoute),
    };
    let routes = match routing::routes_now(session).await {
        Ok(routes) => routes,
        Err(e) => return (cred_failure(e), None, CredMatch::NoRoute),
    };
    let open = match routing::open_now(session, &routes, attached).await {
        Ok(open) => open,
        Err(e) => return (cred_failure(e), None, CredMatch::NoRoute),
    };
    let selection = routing::choose(session, &routes, (attached, &open), req.uri().path());
    let withheld = routing::withheld_now(
        session,
        &routes,
        (attached, &open),
        req.uri().path(),
        selection,
    );
    let mut resp = match selection {
        Some(selection) => routing::with_route(session, url, req, selection).await,
        None => send(session, url, req, &Auth::Passthrough).await,
    };
    if let Some(withheld) = withheld {
        resp.extensions_mut().insert(withheld);
    }
    let cred = selection.map(|s| s.route.handle.clone());
    let matched = routing::cred_match(selection, &resp);
    (resp, cred, matched)
}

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

fn declared_length(headers: &HeaderMap) -> Option<u64> {
    headers.get(CONTENT_LENGTH)?.to_str().ok()?.parse().ok()
}

fn outbound_headers(mut headers: HeaderMap, auth: &Auth<'_>) -> Result<HeaderMap, ()> {
    let length = headers.get(CONTENT_LENGTH).cloned();
    let kept = auth.kept(&headers);
    strip_request_headers(&mut headers, false);
    headers.remove(EXPECT);
    if let Some(length) = length {
        headers.insert(CONTENT_LENGTH, length);
    }
    for value in kept {
        headers.append(AUTHORIZATION, value);
    }
    if let Some(record) = auth.injected() {
        inject_record(&mut headers, record)?;
    }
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
    auth: &Auth<'_>,
) -> Response<ProxyBody> {
    let vm = &session.state.vm;
    let (mut parts, body) = req.into_parts();
    let replay = parts.extensions.remove::<dev_rules::Replay>();
    let Ok(headers) = outbound_headers(parts.headers, auth) else {
        return cred_failure(CredError::Unavailable);
    };
    let Some(client) = client_for(&vm.egress, &url) else {
        return json_reason(StatusCode::FORBIDDEN, "destination_private");
    };
    let cap = vm.config.max_request_bytes;
    let upload = Arc::new(Upload::new(cap, session.slot.clone()));
    let body = match replay {
        Some(replay) => upload_body_after(replay.0, body, upload.clone()),
        None => upload_body(body, upload.clone()),
    };
    let outbound = client
        .request(parts.method, url)
        .headers(headers)
        .body(body);
    finish(session, outbound, &upload, auth).await
}

async fn finish(
    session: &Session,
    outbound: reqwest::RequestBuilder,
    upload: &Upload,
    auth: &Auth<'_>,
) -> Response<ProxyBody> {
    let idle = session.state.vm.config.tunnel_idle;
    match wait_for_head(outbound.send(), upload, idle).await {
        None => json_reason(StatusCode::GATEWAY_TIMEOUT, "upstream_timeout"),
        Some(Ok(resp)) => {
            let secrets = auth.secrets();
            relay_response(&session.state, &session.slot, resp, Some(&secrets))
        }
        Some(Err(e)) => upload
            .lock()
            .stop
            .map_or_else(|| upstream_error(&e), |stop| stop()),
    }
}

fn relay_response(
    state: &ProxyState,
    slot: &Arc<VmSlot>,
    resp: reqwest::Response,
    secrets: Option<&[&str]>,
) -> Response<ProxyBody> {
    let egress = &state.vm.egress;
    let limit = (Instant::now() + egress.total_timeout, egress.body_idle);
    let slot = slot.clone();
    let meter: BodyMeter = Box::new(move |n| slot.charge(n));
    relay(
        resp,
        secrets.unwrap_or_default(),
        false,
        egress.max_response_bytes,
        None,
        limit,
        Some(meter),
    )
}

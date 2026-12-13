//! TLS interception for a `nocred` connection to a package registry: the leaf
//! is minted as for any intercepted host, but each request is a body-less GET
//! or HEAD that carries no credential, the client's own included. Nothing is
//! read from the credential store and no user id is needed.

use std::sync::Arc;

use http::header::{HeaderValue, TRANSFER_ENCODING};
use http::header::{AUTHORIZATION, CONTENT_LENGTH, COOKIE, EXPECT, PROXY_AUTHORIZATION};
use http::{HeaderMap, Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use tokio::time::timeout;

use super::upload::over_budget;
use super::{relay_response, target_url, terminate};
use crate::decision::{
    self, CallerKind, CredMatch, Decision, ReasonCode, Verdict, METHOD_NOT_ALLOWED,
    REGISTRY_BODY_NOT_ALLOWED, REGISTRY_UNAVAILABLE,
};
use crate::forward::{json_reason, strip_request_headers, upstream_error, ProxyBody};
use crate::proxy::vm_serve::{connect_ok, refuse};
use crate::proxy::vm_tunnel::Tunnel;
use crate::proxy::ProxyState;
use crate::vm::gate::{until_cut, Who};
use crate::vm::policy::HTTPS_PORT;
use crate::vm::quota::VmSlot;

/// One registry connection: who it is for and what it holds. It has no user
/// id, no routes and no credential cache by construction.
struct Registry {
    state: Arc<ProxyState>,
    vm_id: String,
    agent: Option<String>,
    host: String,
    slot: Arc<VmSlot>,
}

/// Mints the leaf, answers the CONNECT and serves the connection in the
/// background. No CA, or a leaf that cannot be minted, refuses: never a blind
/// tunnel.
pub(in crate::proxy) fn begin(
    state: &Arc<ProxyState>,
    req: Request<Incoming>,
    tunnel: Tunnel,
    (vm_id, who): (&str, Who<'_>),
) -> Response<ProxyBody> {
    let Some(interceptor) = &state.vm.intercept else {
        return refuse(REGISTRY_UNAVAILABLE);
    };
    let Ok(tls) = interceptor.ca.server_config(&tunnel.host) else {
        tracing::warn!(host = %tunnel.host, "egress.intercept_leaf_failed");
        return refuse(REGISTRY_UNAVAILABLE);
    };
    let target = (tunnel.host.clone(), state.idle_timeout);
    let session = Arc::new(Registry {
        state: state.clone(),
        vm_id: vm_id.to_owned(),
        agent: who.agent.map(str::to_owned),
        host: tunnel.host,
        slot: Arc::new(tunnel.slot),
    });
    let handler = move |req: Request<Incoming>| {
        let session = session.clone();
        async move { logged(&session, req).await }
    };
    let upgrade = hyper::upgrade::on(req);
    let served = terminate(target, upgrade, tls, tunnel.permit, handler);
    tokio::spawn(until_cut(tunnel.watch, served));
    connect_ok()
}

/// Serves one request and logs its `egress.decision` line: never a credential
/// handle, and the `cred_match` of a request with no route.
async fn logged(session: &Registry, req: Request<Incoming>) -> Response<ProxyBody> {
    let method = req.method().to_string();
    let resp = respond(session, req).await;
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
        cred: None,
    };
    decision::emit_intercepted(
        &d,
        session.agent.as_deref(),
        false,
        (CredMatch::NoRoute, None),
        false,
    );
    resp
}

/// True unless `value` is a `Content-Length` of exactly zero.
fn nonzero_length(value: &HeaderValue) -> bool {
    let length = value
        .to_str()
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok());
    length != Some(0)
}

/// True when the request declares a body: any `Transfer-Encoding`, or a
/// `Content-Length` that is not zero (an unreadable one counts as a body).
fn declares_body(headers: &HeaderMap) -> bool {
    let sized = headers.get_all(CONTENT_LENGTH).iter().any(nonzero_length);
    sized || headers.contains_key(TRANSFER_ENCODING)
}

/// Why a request may not go to a registry: only a body-less GET or HEAD may.
fn refusal(req: &Request<Incoming>) -> Option<ReasonCode> {
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return Some(METHOD_NOT_ALLOWED);
    }
    declares_body(req.headers()).then_some(REGISTRY_BODY_NOT_ALLOWED)
}

/// Outbound headers: the client's own minus the hop-by-hop ones and every
/// header that can carry a credential. Nothing is added.
fn outbound_headers(mut headers: HeaderMap) -> HeaderMap {
    strip_request_headers(&mut headers, true);
    headers.remove(EXPECT);
    // Named here too, so this path does not depend on what the shared strip covers.
    for name in [AUTHORIZATION, COOKIE, PROXY_AUTHORIZATION] {
        headers.remove(name);
    }
    headers
}

/// Sends a body-less request to `https://<CONNECT host><path>` with the public
/// client and relays the answer, a redirect included: none is ever followed.
async fn respond(session: &Registry, req: Request<Incoming>) -> Response<ProxyBody> {
    if let Some(reason) = refusal(&req) {
        return refuse(reason);
    }
    if !session.slot.charge(0) {
        return over_budget();
    }
    let url = match target_url(&session.host, req.method(), req.uri()) {
        Ok(url) => url,
        Err(refusal) => return *refusal,
    };
    let vm = &session.state.vm;
    // The request body, if the client sends one anyway, is dropped unread.
    let (parts, _body) = req.into_parts();
    let outbound = vm.egress.public.request(parts.method, url);
    let outbound = outbound.headers(outbound_headers(parts.headers));
    match timeout(vm.config.tunnel_idle, outbound.send()).await {
        Err(_) => json_reason(StatusCode::GATEWAY_TIMEOUT, "upstream_timeout"),
        Ok(Err(e)) => upstream_error(&e),
        Ok(Ok(resp)) => relay_response(&session.state, &session.slot, resp, None),
    }
}

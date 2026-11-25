//! Which routed secret, if any, an intercepted connection and each of its
//! requests carry, and what of the client's own credentials goes upstream.

use http::header::{HeaderName, HeaderValue, AUTHORIZATION};
use http::{HeaderMap, Request, Response};
use hyper::body::Incoming;

use super::{send, Session};
use crate::credentials::{CredError, Credential};
use crate::decision::CredMatch;
use crate::forward::{connection_nominated, ProxyBody, HOP_BY_HOP, STRIPPED};
use crate::proxy::vm_cred_cache::pinned_credential;
use crate::proxy::{cred_failure, ProxyState};
use crate::vm::gate::Who;
use crate::vm::placement::PlacementGate;
use crate::vm::policy::HTTPS_PORT;
use crate::vm::route_select::{eligible, select, Route, Selection};

/// The routes to intercept `host` with; `None` means an opaque tunnel: always
/// off 443, and when no route is eligible for the caller.
///
/// # Errors
/// The index could not be read: the caller refuses rather than tunnels.
pub(in crate::proxy) async fn routes_for(
    state: &ProxyState,
    who: Who<'_>,
    (host, port): (&str, u16),
) -> Result<Option<Vec<Route>>, CredError> {
    let (Some(uid), Some(interceptor), HTTPS_PORT) = (who.user, &state.vm.intercept, port) else {
        return Ok(None);
    };
    let creds = state.creds.as_ref();
    let routes = interceptor.index.lookup_routes(creds, uid, host).await?;
    let eligible = |r: &Route| eligible(r, who.route_agent(), who.system);
    Ok(routes.iter().any(eligible).then_some(routes))
}

/// Whether the client's own `name` (lower-case) may go upstream as sent: never a
/// hop-by-hop or `Connection`-nominated header, nor a stripped one but `Authorization`.
fn keepable(name: &str, sent: &HeaderMap) -> bool {
    let stripped = STRIPPED.contains(&name) && name != AUTHORIZATION.as_str();
    let hop = HOP_BY_HOP.contains(&name) || connection_nominated(sent).iter().any(|n| n == name);
    !stripped && !hop
}

/// Whether routes attached only to the connection's agent may be used for the request now.
///
/// A connection that opened without that right never gets it. One that has it asks the Guard
/// again for every request (the placement gate reuses a definite answer only briefly), so root
/// that turns on, or taints the VM, after the connection opened cannot keep using it: root can take
/// over a sibling's open socket (#900 part B). A failed check, a timeout and a full queue say no:
/// only all-agents routes. With no placement check configured (gate mode `off`) the connection's
/// own value stands.
pub(super) async fn attached_now(session: &Session) -> bool {
    let gate = session.state.vm.config.placement.as_deref();
    let (uid, vm) = (&session.uid, &session.vm_id);
    attached_for_request(
        gate,
        session.attached_secrets,
        (uid, vm),
        session.agent.as_deref(),
    )
    .await
}

/// [`attached_now`] with its inputs: the connection's value, its user and VM, and its agent.
pub(in crate::proxy) async fn attached_for_request(
    gate: Option<&PlacementGate>,
    at_open: bool,
    (uid, vm): (&str, &str),
    agent: Option<&str>,
) -> bool {
    let (true, Some(agent), Some(gate)) = (at_open, agent, gate) else {
        return at_open;
    };
    let now = gate.placement(uid, agent, vm).await;
    now.placed && now.attached_secrets
}

/// The route the request for `path` selects on this connection, if any; `attached` is
/// [`attached_now`] for this request.
pub(super) fn choose<'a>(
    session: &'a Session,
    attached: bool,
    path: &str,
) -> Option<Selection<'a>> {
    let agent = session.agent.as_deref().filter(|_| attached);
    select(&session.routes, agent, session.system, &session.host, path)
}

/// Sends with the selected route's credential, pinned to the CONNECT host.
pub(super) async fn with_route(
    session: &Session,
    url: reqwest::Url,
    req: Request<Incoming>,
    selection: Selection<'_>,
) -> Response<ProxyBody> {
    let (state, uid, handle) = (&session.state, &session.uid, &selection.route.handle);
    match pinned_credential(state, &session.creds, (uid, handle, &session.host)).await {
        Ok(record) => {
            let auth = Auth::for_route(selection.route, &record.cred, req.headers());
            auth.mark(send(session, url, req, &auth).await)
        }
        Err(e) => cred_failure(e),
    }
}

/// What goes upstream for the credential of one request.
pub(super) enum Auth<'a> {
    /// No route: nothing injected; the client's own `Authorization` is kept.
    Passthrough,
    /// The route keeps the header the client sent for this credential; nothing injected.
    Respected(&'a Credential),
    /// The credential replaces whatever the client sent.
    Inject(&'a Credential),
}

impl<'a> Auth<'a> {
    /// `Respected` when `route` keeps a header the client already sent for `cred`.
    /// A header the stripping always removes (proxy credentials, the execution token,
    /// hop-by-hop) is never respected: the credential is injected over it instead.
    pub(super) fn for_route(route: &Route, cred: &'a Credential, sent: &HeaderMap) -> Self {
        let name = HeaderName::from_bytes(cred.header.as_bytes()).ok();
        let present = name.is_some_and(|n| sent.contains_key(&n) && keepable(n.as_str(), sent));
        if route.respect_existing_auth && present {
            Self::Respected(cred)
        } else {
            Self::Inject(cred)
        }
    }

    /// The client's own `Authorization` values forwarded as sent; read before stripping.
    pub(super) fn kept(&self, sent: &HeaderMap) -> Vec<HeaderValue> {
        let keeps = match self {
            Self::Passthrough => true,
            Self::Respected(cred) => cred.header.eq_ignore_ascii_case(AUTHORIZATION.as_str()),
            Self::Inject(_) => false,
        };
        if !keeps || !keepable(AUTHORIZATION.as_str(), sent) {
            return Vec::new();
        }
        sent.get_all(AUTHORIZATION).iter().cloned().collect()
    }

    /// The credential to inject.
    pub(super) fn injected(&self) -> Option<&'a Credential> {
        match self {
            Self::Inject(cred) => Some(cred),
            Self::Passthrough | Self::Respected(_) => None,
        }
    }

    /// The secret scrubbed from response headers.
    pub(super) fn secret(&self) -> Option<&'a str> {
        match self {
            Self::Passthrough => None,
            Self::Respected(cred) | Self::Inject(cred) => Some(&cred.value),
        }
    }

    /// Marks `resp` for the decision log when the client's own header was kept.
    pub(super) fn mark<B>(&self, mut resp: Response<B>) -> Response<B> {
        if let Self::Respected(_) = self {
            resp.extensions_mut().insert(CredMatch::ClientAuth);
        }
        resp
    }
}

/// The `cred_match` of a request answered with `resp`.
pub(super) fn cred_match<B>(selection: Option<Selection<'_>>, resp: &Response<B>) -> CredMatch {
    let marked = resp.extensions().get::<CredMatch>().copied();
    let chosen = selection.map_or(CredMatch::NoRoute, |s| CredMatch::Route(s.tier));
    marked.unwrap_or(chosen)
}

#[cfg(test)]
#[path = "../vm_route_tests.rs"]
mod vm_route_tests;

#[cfg(test)]
#[path = "../vm_acceptance_tests.rs"]
mod vm_acceptance_tests;

//! Which routed secret, if any, an intercepted connection and each of its
//! requests carry, and what of the client's own credentials goes upstream.

use http::header::{HeaderName, HeaderValue, AUTHORIZATION};
use http::{HeaderMap, Request, Response};
use hyper::body::Incoming;

use super::{send, Session};
use crate::credentials::{CredError, CredentialRecord};
use crate::decision::{CredMatch, SecretWithheld};
use crate::forward::{
    connection_nominated, record_headers, secret_values, ProxyBody, HOP_BY_HOP, STRIPPED,
};
use crate::proxy::vm_cred_cache::pinned_credential;
use crate::proxy::{cred_failure, ProxyState};
use crate::vm::gate::Who;
use crate::vm::placement::PlacementGate;
use crate::vm::policy::HTTPS_PORT;
use crate::vm::route_select::{
    eligible, needs_windows, select_open, usable_plain, window_grants, Route, Selection,
};

/// What the host index says for one VM CONNECT.
#[derive(Debug, Default)]
pub(in crate::proxy) struct Found {
    /// The routes to intercept with; `None` means an opaque tunnel: always off 443, and when no
    /// route is eligible for the caller.
    pub(in crate::proxy) routes: Option<Vec<Route>>,
    /// Why the host's routes were all withheld; set only when it has routes and none is eligible.
    pub(in crate::proxy) withheld: Option<SecretWithheld>,
}

/// The routes to intercept `host` with, and why the stored secrets of the host were withheld when
/// none is eligible. Reads the host index only for a user on port 443 with a CA configured.
///
/// A host whose routes are all withheld is still intercepted when an open secret window of the
/// caller's agent on `vm_id` grants one of them ([`window_open`]).
///
/// # Errors
/// The index could not be read, or the Guard could not say which windows are open: the caller
/// refuses rather than tunnels.
pub(in crate::proxy) async fn routes_for(
    state: &ProxyState,
    who: Who<'_>,
    vm_id: &str,
    (host, port): (&str, u16),
) -> Result<Found, CredError> {
    let (Some(uid), Some(interceptor), HTTPS_PORT) = (who.user, &state.vm.intercept, port) else {
        return Ok(Found::default());
    };
    let creds = state.creds.as_ref();
    let routes = interceptor.index.lookup_routes(creds, uid, host).await?;
    let eligible = |r: &Route| usable_plain(r, who.route_agent(), who.system);
    if routes.iter().any(eligible) || window_open(state, who, vm_id, &routes).await? {
        return Ok(Found {
            routes: Some(routes),
            withheld: None,
        });
    }
    Ok(Found {
        routes: None,
        withheld: withheld_reason(&routes, who),
    })
}

/// Whether an open secret window of `who`'s agent on `vm_id` grants one of `routes`. Asks the Guard
/// only for a window candidate (an agent, not `system`, placement answered) and only when
/// [`needs_windows`]: attached secrets are withheld and a route lists the agent, or a route is
/// `ask_each_time` and could apply to it (G1). Never cached.
///
/// # Errors
/// [`CredError::WindowUnavailable`]: the Guard could not say which windows are open.
async fn window_open(
    state: &ProxyState,
    who: Who<'_>,
    vm_id: &str,
    routes: &[Route],
) -> Result<bool, CredError> {
    let candidate = !who.system && who.placement_failure.is_none();
    let (true, Some(uid), Some(agent), Some(windows)) = (
        candidate,
        who.user,
        who.agent,
        state.vm.config.windows.as_deref(),
    ) else {
        return Ok(false);
    };
    if !needs_windows(routes, agent, who.attached_secrets) {
        return Ok(false);
    }
    let open = windows
        .open_for(uid, agent, vm_id)
        .await
        .map_err(|_| CredError::WindowUnavailable)?;
    Ok(routes
        .iter()
        .any(|r| window_grants(r, Some(agent), false, &open)))
}

/// Why none of `routes` is eligible for `who`; `None` when `routes` is empty (no secret is stored
/// for the host). Mirrors the agent gate of `select` (`route_select::eligible`): with routes and
/// no eligible one, the caller is `system`, or has no usable agent, or its agent is on none of the
/// lists. Reads only the caller's own facts, never a handle or a value.
pub(in crate::proxy) fn withheld_reason(routes: &[Route], who: Who<'_>) -> Option<SecretWithheld> {
    if routes.is_empty() {
        return None;
    }
    Some(if who.system {
        SecretWithheld::SystemCaller
    } else if who.placement_failure.is_some() {
        SecretWithheld::PlacementUnavailable
    } else if who.agent.is_none() {
        SecretWithheld::NoAgentIdentity
    } else if routes.iter().any(|r| eligible(r, who.agent, false)) {
        // Only a route that needs a window can be eligible here, because the caller found no route
        // usable without one: it is "ask me each time", or it is attached to the agent on a VM that
        // attaches nothing directly (the shared one, whether or not root is on).
        SecretWithheld::NeedsWindow
    } else {
        SecretWithheld::NotAttachedToAgent
    })
}

/// Whether the client's own `name` (lower-case) may go upstream as sent: never a
/// hop-by-hop or `Connection`-nominated header, nor a stripped one but `Authorization`.
fn keepable(name: &str, sent: &HeaderMap) -> bool {
    let stripped = STRIPPED.contains(&name) && name != AUTHORIZATION.as_str();
    let hop = HOP_BY_HOP.contains(&name) || connection_nominated(sent).iter().any(|n| n == name);
    !stripped && !hop
}

/// Whether the client sent, keepable, a header under any of `record`'s names.
fn sends_any(record: &CredentialRecord, sent: &HeaderMap) -> bool {
    record_headers(record).any(|(cred, _)| {
        let name = HeaderName::from_bytes(cred.header.as_bytes()).ok();
        name.is_some_and(|n| sent.contains_key(&n) && keepable(n.as_str(), sent))
    })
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

/// Current routes for the session's host, refreshed through [`HostIndexCache`] so changes to
/// `ask_each_time`, attached agents or path prefixes take effect on open keep-alive connections
/// once [`INDEX_TTL`](crate::credentials::INDEX_TTL) elapses. System callers without a user or
/// under development rules never read the host index.
///
/// # Errors
/// The host index could not be read; the caller refuses the request rather than sending it with
/// stale routes or without credentials.
pub(super) async fn routes_now(session: &Session) -> Result<Vec<Route>, CredError> {
    if session.uid.is_empty() || (session.system && session.state.vm.config.dev_rules) {
        return Ok(Vec::new());
    }
    let Some(interceptor) = &session.state.vm.intercept else {
        return Ok(Vec::new());
    };
    interceptor
        .index
        .lookup_routes(session.state.creds.as_ref(), &session.uid, &session.host)
        .await
}

/// The handles of the open secret windows of the connection's agent for this request. Asked of
/// the Guard on every request (never cached) but only when the caller is an agent and not `system`
/// and [`needs_windows`]: attached secrets are not allowed ([`attached_now`] said no) and a route
/// lists the agent, or a route of the host is `ask_each_time` and could apply to it (G1); otherwise
/// none.
///
/// # Errors
/// [`CredError::WindowUnavailable`]: the Guard could not say which windows are open. The caller
/// refuses the request; it neither sends it without the secret nor with it.
pub(super) async fn open_now(
    session: &Session,
    routes: &[Route],
    attached: bool,
) -> Result<Vec<String>, CredError> {
    let windows = session.state.vm.config.windows.as_deref();
    let agent = session.agent.as_deref().filter(|_| !session.system);
    let (Some(agent), Some(windows)) = (agent, windows) else {
        return Ok(Vec::new());
    };
    if !needs_windows(routes, agent, attached) {
        return Ok(Vec::new());
    }
    windows
        .open_for(&session.uid, agent, &session.vm_id)
        .await
        .map_err(|_| CredError::WindowUnavailable)
}

/// The route the request for `path` selects on this connection, if any; `attached` is
/// [`attached_now`] and `open` is [`open_now`] for this request.
pub(super) fn choose<'a>(
    session: &Session,
    routes: &'a [Route],
    (attached, open): (bool, &[String]),
    path: &str,
) -> Option<Selection<'a>> {
    let agent = session.agent.as_deref();
    select_open(
        routes,
        agent,
        session.system,
        attached,
        &session.host,
        path,
        open,
    )
}

/// Why a secret attached to the connection's agent was left out of the request for `path`, when it
/// was (#24): attached secrets are off for this request ([`attached_now`] said no) and the route
/// the request would have selected with them on differs from the one it got. `None` when nothing
/// attached would have been used, so a request no attached secret could serve says nothing. The
/// label is fixed: never a handle, a value or a path.
pub(super) fn withheld_now(
    session: &Session,
    routes: &[Route],
    (attached, open): (bool, &[String]),
    path: &str,
    selection: Option<Selection<'_>>,
) -> Option<SecretWithheld> {
    let agent = session
        .agent
        .as_deref()
        .filter(|_| !attached && !session.system)?;
    let would = select_open(routes, Some(agent), false, true, &session.host, path, open)?;
    if selection.is_some_and(|s| s.route.handle == would.route.handle) {
        return None;
    }
    Some(if session.attached_secrets {
        SecretWithheld::AttachedRecheckDenied
    } else {
        SecretWithheld::NeedsWindow
    })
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
            let auth = Auth::for_route(selection.route, &record, req.headers());
            auth.mark(send(session, url, req, &auth).await)
        }
        Err(e) => cred_failure(e),
    }
}

/// What goes upstream for the credential of one request.
pub(super) enum Auth<'a> {
    /// No route: nothing injected; the client's own `Authorization` is kept.
    Passthrough,
    /// The route keeps the headers the client sent for this record; nothing injected.
    Respected(&'a CredentialRecord),
    /// Every header of the record replaces whatever the client sent.
    Inject(&'a CredentialRecord),
}

impl<'a> Auth<'a> {
    /// `Respected` when `route` keeps headers and the client already sent one under any
    /// of `record`'s names. A header the stripping always removes (proxy credentials,
    /// the execution token, hop-by-hop) is never respected: the record is injected over it.
    pub(super) fn for_route(route: &Route, record: &'a CredentialRecord, sent: &HeaderMap) -> Self {
        if route.respect_existing_auth && sends_any(record, sent) {
            Self::Respected(record)
        } else {
            Self::Inject(record)
        }
    }

    /// The client's own `Authorization` values forwarded as sent; read before stripping.
    pub(super) fn kept(&self, sent: &HeaderMap) -> Vec<HeaderValue> {
        let names_authorization = |record: &CredentialRecord| {
            let auth = AUTHORIZATION.as_str();
            record_headers(record).any(|(cred, _)| cred.header.eq_ignore_ascii_case(auth))
        };
        let keeps = match self {
            Self::Passthrough => true,
            Self::Respected(record) => names_authorization(record),
            Self::Inject(_) => false,
        };
        if !keeps || !keepable(AUTHORIZATION.as_str(), sent) {
            return Vec::new();
        }
        sent.get_all(AUTHORIZATION).iter().cloned().collect()
    }

    /// The record whose headers are injected.
    pub(super) fn injected(&self) -> Option<&'a CredentialRecord> {
        match self {
            Self::Inject(record) => Some(record),
            Self::Passthrough | Self::Respected(_) => None,
        }
    }

    /// The secret values scrubbed from response headers, also when nothing was injected.
    pub(super) fn secrets(&self) -> Vec<&'a str> {
        match self {
            Self::Passthrough => Vec::new(),
            Self::Respected(record) | Self::Inject(record) => secret_values(record),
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

#[cfg(test)]
#[path = "../multi_header_tests.rs"]
mod multi_header_tests;

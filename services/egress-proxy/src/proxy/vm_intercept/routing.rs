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

#[derive(Debug, Default)]
pub(in crate::proxy) struct Found {
    pub(in crate::proxy) routes: Option<Vec<Route>>,
    pub(in crate::proxy) withheld: Option<SecretWithheld>,
}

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
        SecretWithheld::NeedsWindow
    } else {
        SecretWithheld::NotAttachedToAgent
    })
}

fn keepable(name: &str, sent: &HeaderMap) -> bool {
    let stripped = STRIPPED.contains(&name) && name != AUTHORIZATION.as_str();
    let hop = HOP_BY_HOP.contains(&name) || connection_nominated(sent).iter().any(|n| n == name);
    !stripped && !hop
}

fn sends_any(record: &CredentialRecord, sent: &HeaderMap) -> bool {
    record_headers(record).any(|(cred, _)| {
        let name = HeaderName::from_bytes(cred.header.as_bytes()).ok();
        name.is_some_and(|n| sent.contains_key(&n) && keepable(n.as_str(), sent))
    })
}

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

pub(super) enum Auth<'a> {
    Passthrough,
    Respected(&'a CredentialRecord),
    Inject(&'a CredentialRecord),
}

impl<'a> Auth<'a> {
    pub(super) fn for_route(route: &Route, record: &'a CredentialRecord, sent: &HeaderMap) -> Self {
        if route.respect_existing_auth && sends_any(record, sent) {
            Self::Respected(record)
        } else {
            Self::Inject(record)
        }
    }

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

    pub(super) fn injected(&self) -> Option<&'a CredentialRecord> {
        match self {
            Self::Inject(record) => Some(record),
            Self::Passthrough | Self::Respected(_) => None,
        }
    }

    pub(super) fn secrets(&self) -> Vec<&'a str> {
        match self {
            Self::Passthrough => Vec::new(),
            Self::Respected(record) | Self::Inject(record) => secret_values(record),
        }
    }

    pub(super) fn mark<B>(&self, mut resp: Response<B>) -> Response<B> {
        if let Self::Respected(_) = self {
            resp.extensions_mut().insert(CredMatch::ClientAuth);
        }
        resp
    }
}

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

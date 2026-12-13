//! Development rules of the VM path: which rule a connection gets, and what an
//! intercepted request may do under it. An API host of a code host takes reads
//! only; a git host is closed by default: reads, fetches and checked pushes
//! pass, nothing else. Every refusal happens before any upstream I/O. Nothing
//! here logs a ref, a path or a body.

use std::time::Duration;

use bytes::{Bytes, BytesMut};
use guard_proto::guard::v1::RefUpdate as ProtoRefUpdate;
use http::header::{CONNECTION, CONTENT_ENCODING, CONTENT_TYPE};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Response};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use tokio::time::timeout;

use super::Session;
use crate::decision::{
    ReasonCode, DEV_GATE_UNAVAILABLE, DEV_IP_LITERAL, NO_AGENT_IDENTITY, PUSH_UNREADABLE,
    USE_CONNECTOR,
};
use crate::forward::ProxyBody;
use crate::proxy::git_push::{self, GitRequest, Parsed, RefUpdate, MAX_LIST_BYTES};
use crate::proxy::vm_serve::{refuse, VmState};
use crate::vm::dev_gate::DevMode;
use crate::vm::gate::Who;
use crate::vm::policy::HTTPS_PORT;

/// Longest wait for the next body frame while a push's command list is read.
pub(super) const PUSH_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// Longest the whole read of a push's command list may take, however the
/// frames are spaced: a sender dripping a frame inside every
/// [`PUSH_READ_TIMEOUT`] is cut here, and the connection is closed.
pub(super) const PUSH_READ_TOTAL_TIMEOUT: Duration = Duration::from_secs(120);

/// Headers that make a server treat a request as another method.
const METHOD_OVERRIDES: [HeaderName; 3] = [
    HeaderName::from_static("x-http-method-override"),
    HeaderName::from_static("x-http-method"),
    HeaderName::from_static("x-method-override"),
];

/// Body bytes already read from a push, sent upstream ahead of the rest.
#[derive(Clone)]
pub(super) struct Replay(pub(super) Bytes);

/// The development rule for `who` on `host`; `DevMode::None` without a call
/// while the rules are off. While they are on, a caller that is neither a
/// system caller nor a confirmed agent of a named user is refused
/// `no_agent_identity` without a call. A system caller gets its user's rule
/// (the code hosts' rule without a user), and on a git host its pushes are
/// refused `no_agent_identity` unasked. An IP literal (`Refuse`) is refused
/// `dev_ip_literal`.
///
/// # Errors
/// `no_agent_identity`, `dev_ip_literal`, or the gate's own reason when it gives no answer.
pub(in crate::proxy) async fn dev_mode(
    vm: &VmState,
    who: Who<'_>,
    host: &str,
) -> Result<DevMode, ReasonCode> {
    let (true, Some(gate)) = (vm.config.dev_rules, &vm.config.dev_gate) else {
        return Ok(DevMode::None);
    };
    // The Guard could not say whether the named agent is here: answered as its outage is, never as
    // a connection without an agent.
    if who.placement_failure.is_some() {
        return Err(DEV_GATE_UNAVAILABLE);
    }
    if !who.system && (who.user.is_none() || who.agent.is_none()) {
        return Err(NO_AGENT_IDENTITY);
    }
    match gate.mode(&who, host).await? {
        DevMode::Refuse => Err(DEV_IP_LITERAL),
        mode => Ok(mode),
    }
}

/// The rule for a CONNECT to `host:port`. Off 443 an API host is refused and a
/// git host passes as before; on 443 a ruled host needs the CA, since it is
/// always intercepted and never a blind tunnel.
///
/// # Errors
/// As [`dev_mode`], `use_connector`, or `dev_gate_unavailable` without a CA.
pub(in crate::proxy) async fn connect_mode(
    vm: &VmState,
    who: Who<'_>,
    (host, port): (&str, u16),
) -> Result<DevMode, ReasonCode> {
    let mode = dev_mode(vm, who, host).await?;
    if mode == DevMode::None {
        return Ok(mode);
    }
    if port != HTTPS_PORT {
        return match mode {
            DevMode::ApiReadOnly => Err(USE_CONNECTOR),
            _ => Ok(DevMode::None),
        };
    }
    if vm.intercept.is_none() {
        return Err(DEV_GATE_UNAVAILABLE);
    }
    Ok(mode)
}

/// Applies the session's rule to one request: the request to forward (a
/// checked push carries its read bytes as a [`Replay`]), or why it is refused.
pub(super) async fn screen(
    session: &Session,
    attached: bool,
    req: Request<Incoming>,
) -> Result<Request<Incoming>, ReasonCode> {
    let reads = req.method() == Method::GET || req.method() == Method::HEAD;
    let ruled = matches!(session.mode, DevMode::ApiReadOnly | DevMode::GitPushRule);
    if ruled && overrides_method(req.headers()) {
        return Err(USE_CONNECTOR);
    }
    match session.mode {
        DevMode::ApiReadOnly if !reads => Err(USE_CONNECTOR),
        DevMode::GitPushRule => git(session, attached, req).await,
        _ => Ok(req),
    }
}

/// True when any method-override header is present, whatever its value.
fn overrides_method(headers: &HeaderMap) -> bool {
    METHOD_OVERRIDES
        .iter()
        .any(|name| headers.contains_key(name))
}

/// The refusal for `reason`. A push refused unreadable may leave its body
/// unread, so that answer also ends the connection.
pub(super) fn refusal(reason: ReasonCode) -> Response<ProxyBody> {
    let mut resp = refuse(reason);
    if reason == PUSH_UNREADABLE {
        resp.headers_mut()
            .insert(CONNECTION, HeaderValue::from_static("close"));
    }
    resp
}

/// A git host: reads and fetches pass, a push is checked, the rest is refused.
async fn git(
    session: &Session,
    attached: bool,
    req: Request<Incoming>,
) -> Result<Request<Incoming>, ReasonCode> {
    match kind(&req) {
        GitRequest::Read | GitRequest::UploadPack => Ok(req),
        GitRequest::Other => Err(USE_CONNECTOR),
        GitRequest::Unreadable => Err(PUSH_UNREADABLE),
        GitRequest::Push => push(session, attached, req).await,
    }
}

/// The request's kind; any `Content-Type` naming a push makes it one, and an
/// unreadable one makes it unreadable.
fn kind(req: &Request<Incoming>) -> GitRequest {
    let (method, path) = (req.method().as_str(), req.uri().path());
    let mut kind = git_push::classify(method, path, None);
    for value in req.headers().get_all(CONTENT_TYPE) {
        let Ok(content_type) = value.to_str() else {
            return GitRequest::Unreadable;
        };
        if git_push::classify(method, path, Some(content_type)) == GitRequest::Push {
            kind = GitRequest::Push;
        }
    }
    kind
}

/// True when every `Content-Encoding` is `identity` (or there is none).
fn identity_only(headers: &HeaderMap) -> bool {
    let identity = |s: &str| s.trim().eq_ignore_ascii_case("identity");
    let values = headers.get_all(CONTENT_ENCODING);
    values.iter().all(|v| v.to_str().is_ok_and(identity))
}

/// Reads a push's command list and lets it pass only as a bare probe or with
/// the Guard's consent; the bytes read are replayed upstream.
async fn push(
    session: &Session,
    attached: bool,
    req: Request<Incoming>,
) -> Result<Request<Incoming>, ReasonCode> {
    if !identity_only(req.headers()) {
        return Err(PUSH_UNREADABLE);
    }
    let (mut parts, mut body) = req.into_parts();
    let (buf, parsed) = read_list(&mut body).await?;
    match parsed {
        Parsed::Probe { consumed } => probe(buf.len() == consumed, &mut body).await?,
        Parsed::Commands { updates, .. } => {
            check(session, attached, parts.uri.path(), updates).await?;
        }
        Parsed::Incomplete | Parsed::Refused(_) => return Err(PUSH_UNREADABLE),
    }
    parts.extensions.insert(Replay(buf.freeze()));
    Ok(Request::from_parts(parts, body))
}

/// A probe passes unchecked only when the body ends right after it.
async fn probe(alone: bool, body: &mut Incoming) -> Result<(), ReasonCode> {
    if alone && ends_here(body).await? {
        Ok(())
    } else {
        Err(PUSH_UNREADABLE)
    }
}

/// Asks the Guard about `updates` pushed to `path` (query already dropped).
async fn check(
    session: &Session,
    attached: bool,
    path: &str,
    updates: Vec<RefUpdate>,
) -> Result<(), ReasonCode> {
    let config = &session.state.vm.config;
    let gate = config.dev_gate.as_ref().ok_or(DEV_GATE_UNAVAILABLE)?;
    let who = Who {
        user: Some(&session.uid),
        agent: session.agent.as_deref(),
        system: session.system,
        attached_secrets: attached,
        shared_root: session.shared_root,
        placement_failure: None,
    };
    let updates: Vec<ProtoRefUpdate> = updates
        .into_iter()
        .map(|u| ProtoRefUpdate {
            r#ref: u.name,
            old_sha: u.old_sha,
            new_sha: u.new_sha,
        })
        .collect();
    gate.check_push(&who, &session.host, path, &updates).await
}

/// Reads body frames until the command list can be judged: a complete list,
/// a probe or a refusal. A body ending first, or a list past
/// [`MAX_LIST_BYTES`], is unreadable, as is a read still going after
/// [`PUSH_READ_TOTAL_TIMEOUT`].
async fn read_list(body: &mut Incoming) -> Result<(BytesMut, Parsed), ReasonCode> {
    timeout(PUSH_READ_TOTAL_TIMEOUT, read_frames(body))
        .await
        .map_err(|_| PUSH_UNREADABLE)?
}

/// The frame loop of [`read_list`], without the total deadline.
async fn read_frames(body: &mut Incoming) -> Result<(BytesMut, Parsed), ReasonCode> {
    let mut buf = BytesMut::new();
    loop {
        let parsed = git_push::parse(&buf);
        if parsed != Parsed::Incomplete {
            return Ok((buf, parsed));
        }
        if buf.len() > MAX_LIST_BYTES {
            return Err(PUSH_UNREADABLE);
        }
        match next_data(body).await? {
            Some(data) => buf.extend_from_slice(&data),
            None => return Err(PUSH_UNREADABLE),
        }
    }
}

/// True when the body has no more data.
async fn ends_here(body: &mut Incoming) -> Result<bool, ReasonCode> {
    loop {
        match next_data(body).await? {
            None => return Ok(true),
            Some(data) if data.is_empty() => {}
            Some(_) => return Ok(false),
        }
    }
}

/// The next data frame, `None` at the end of the body (trailers are skipped).
/// A body error, or no frame within [`PUSH_READ_TIMEOUT`], is unreadable.
async fn next_data(body: &mut Incoming) -> Result<Option<Bytes>, ReasonCode> {
    loop {
        let frame = timeout(PUSH_READ_TIMEOUT, body.frame()).await;
        match frame.map_err(|_| PUSH_UNREADABLE)? {
            None => return Ok(None),
            Some(Err(_)) => return Err(PUSH_UNREADABLE),
            Some(Ok(frame)) => {
                if let Ok(data) = frame.into_data() {
                    return Ok(Some(data));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::convert::Infallible;
    use std::sync::{Arc, Mutex};

    use http_body_util::Full;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;
    use tokio::io::{duplex, AsyncWriteExt, DuplexStream};
    use tokio::sync::oneshot;
    use tokio::time::{sleep, Instant};

    use super::*;

    /// A frame spacing inside [`PUSH_READ_TIMEOUT`].
    const GAP: Duration = Duration::from_secs(29);

    /// What reading the command list made of a body, and when it was done.
    type Outcome = (Result<Parsed, ReasonCode>, Duration);

    /// One command pushing `refs/heads/f`, then a flush and a stand-in pack.
    fn body() -> String {
        let line = format!(
            "{} {} refs/heads/f\0report-status\n",
            "1".repeat(40),
            "2".repeat(40)
        );
        format!("{:04x}{line}0000{}", line.len() + 4, "p".repeat(40))
    }

    /// Serves one request over memory; reports the outcome of [`read_list`].
    fn serve(stream: DuplexStream) -> oneshot::Receiver<Outcome> {
        let (tx, rx) = oneshot::channel();
        let (tx, start) = (Arc::new(Mutex::new(Some(tx))), Instant::now());
        let svc = service_fn(move |req: Request<Incoming>| {
            let tx = tx.clone();
            async move {
                let result = read_list(&mut req.into_body()).await.map(|(_, p)| p);
                let _ = tx
                    .lock()
                    .unwrap()
                    .take()
                    .unwrap()
                    .send((result, start.elapsed()));
                Ok::<_, Infallible>(Response::new(Full::new(Bytes::new())))
            }
        });
        tokio::spawn(http1::Builder::new().serve_connection(TokioIo::new(stream), svc));
        rx
    }

    /// Sends the push body in `frames` chunks, one every [`GAP`].
    async fn drip(frames: usize) -> Outcome {
        let (mut client, server) = duplex(64 * 1024);
        let rx = serve(server);
        let head = "POST /r.git/git-receive-pack HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n";
        client.write_all(head.as_bytes()).await.unwrap();
        let body = body();
        for part in body.as_bytes().chunks(body.len().div_ceil(frames)) {
            sleep(GAP).await;
            let chunk = format!(
                "{:x}\r\n{}\r\n",
                part.len(),
                std::str::from_utf8(part).unwrap()
            );
            let _ = client.write_all(chunk.as_bytes()).await;
        }
        let _ = client.write_all(b"0\r\n\r\n").await;
        rx.await.unwrap()
    }

    #[tokio::test(start_paused = true)]
    async fn a_drip_inside_every_frame_timeout_is_cut_at_the_total_deadline() {
        let (result, took) = drip(6).await;
        assert_eq!(result, Err(PUSH_UNREADABLE));
        assert_eq!(took, PUSH_READ_TOTAL_TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn a_list_read_inside_the_total_deadline_is_judged() {
        let (result, took) = drip(3).await;
        assert!(matches!(result, Ok(Parsed::Commands { .. })), "{result:?}");
        assert!(took < PUSH_READ_TOTAL_TIMEOUT, "{took:?}");
    }

    #[test]
    fn only_an_unreadable_push_refusal_closes_the_connection() {
        let closes = |reason| refusal(reason).headers().get(CONNECTION).is_some();
        assert!(closes(PUSH_UNREADABLE));
        assert!(!closes(USE_CONNECTOR));
    }
}

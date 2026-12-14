//! Routed secrets on intercepted connections: the CONNECT agent gate, a route
//! selected per request, what reaches upstream and the decision's `cred_match`.

use std::sync::atomic::Ordering;

use crate::proxy::vm_intercept_tests::{
    assert_has, assert_lacks, assert_opaque, assert_status, default_reply, intercepted, rig,
    rig_with, seen, store_pinned_to, through, Rig, FAKE_SECRET_LOWER, HANDLE, UP, V2,
};
use crate::proxy::vm_tests::{capture_logs, captured};
use crate::vm::gate_tests::AGENT;
use crate::vm::route_select::Route;

const DOCS: &str = "user.docs";
const OTHER_AGENT: &str = "01BX5ZZKBKACTAV9WEVGEMMVRZ";
const CLIENT_AUTH: &str = "authorization: bearer client-supplied";

fn agent_preamble(agent: &str) -> String {
    format!("{V2}MAGNET-AGENT {agent}\r\n")
}

fn route(handle: &str, prefixes: &[&str], agents: &[&str], respect: bool) -> Route {
    Route {
        handle: handle.into(),
        prefixes: prefixes.iter().map(|p| (*p).to_owned()).collect(),
        agents: agents.iter().map(|a| (*a).to_owned()).collect(),
        unscoped_default: false,
        respect_existing_auth: respect,
        ask_each_time: false,
    }
}

/// `user.gh` for [`AGENT`] under `/repo.git`; `user.docs` the default of
/// [`AGENT`], keeping a client's own `Authorization`.
fn routed() -> Vec<Route> {
    vec![
        route(HANDLE, &["/repo.git"], &[AGENT], false),
        route(DOCS, &[], &[AGENT], true),
    ]
}

async fn rig_routed(routes: Vec<Route>) -> Rig {
    let store = store_pinned_to(Some(UP));
    store.routes.lock().unwrap().insert(UP.into(), routes);
    rig_with(default_reply(), store, |_| {}).await
}

fn get(path: &str, auth: bool, last: bool) -> String {
    let auth = if auth {
        "Authorization: Bearer client-supplied\r\n"
    } else {
        ""
    };
    let close = if last { "Connection: close\r\n" } else { "" };
    format!("GET {path} HTTP/1.1\r\nHost: {UP}\r\n{auth}{close}\r\n")
}

fn decision_lines(logs: &str) -> Vec<&str> {
    let is_line = |l: &&str| l.contains("egress.decision") && l.contains("method=GET");
    logs.lines().filter(is_line).collect()
}

#[tokio::test]
async fn each_request_on_one_connection_selects_its_own_route() {
    capture_logs();
    let r = rig_routed(routed()).await;
    let requests = [
        get("/repo.git/info/refs?service=upload", true, false),
        get("/Docs/page", false, false),
        get("/docs/page", true, true),
    ]
    .concat();
    let preamble = agent_preamble(AGENT);
    let text = through(r.vm, &preamble, &r.proxy_root, &requests).await;
    assert_status(&text, 200);
    let up = seen(&r.log);
    assert_eq!(up.len(), 3, "{up:?}");
    assert_has(&up[0], format!("authorization: {FAKE_SECRET_LOWER}"));
    assert_lacks(&up[0], &["client-supplied"]);
    assert_has(&up[1], "authorization: bearer fake-user.docs");
    assert_has(&up[2], CLIENT_AUTH);
    assert_lacks(&up[2], &["fake-"]);
    assert_eq!(
        r.store.record_reads.load(Ordering::SeqCst),
        2,
        "one per handle"
    );
    let logs = captured();
    let lines = decision_lines(&logs);
    let expected = [
        (HANDLE, "prefix"),
        (DOCS, "agent_default"),
        (DOCS, "client_auth"),
    ];
    for (line, (cred, matched)) in lines.iter().zip(expected) {
        assert_has(line, format!("cred=\"{cred}\""));
        assert_has(line, format!("cred_match=\"{matched}\""));
        assert_has(line, format!("agent_id=\"{AGENT}\""));
    }
    assert_eq!(lines.len(), 3, "{logs}");
    assert_lacks(
        &logs,
        &["repo.git", "/docs", "page", "client-supplied", "fake-"],
    );
}

#[tokio::test]
async fn no_selected_route_injects_nothing_and_keeps_the_client_authorization() {
    capture_logs();
    let r = rig_routed(vec![route(HANDLE, &["/repo.git"], &[AGENT], false)]).await;
    let text = intercepted(&r, &get("/other", true, true)).await;
    assert_status(&text, 200);
    let up = &seen(&r.log)[0];
    assert_has(up, CLIENT_AUTH);
    assert_lacks(up, &["fake-"]);
    assert_eq!(r.store.record_reads.load(Ordering::SeqCst), 0);
    let logs = captured();
    let lines = decision_lines(&logs);
    assert_eq!(lines.len(), 1, "{logs}");
    assert_has(lines[0], "cred=\"\"");
    assert_has(lines[0], "cred_match=\"none\"");
}

#[tokio::test]
async fn a_legacy_secret_is_the_default_of_the_agent_the_index_names() {
    capture_logs();
    let r = rig().await;
    assert_status(&intercepted(&r, &get("/anything", true, true)).await, 200);
    let logs = captured();
    let lines = decision_lines(&logs);
    assert_eq!(lines.len(), 1, "{logs}");
    assert_has(lines[0], format!("cred=\"{HANDLE}\""));
    assert_has(lines[0], "cred_match=\"agent_default\"");
}

#[tokio::test]
async fn connect_tunnels_when_no_route_is_eligible_for_the_caller() {
    let attached = vec![route(DOCS, &[], &[AGENT], false)];
    let system = format!("{V2}MAGNET-AGENT system\r\n");
    for preamble in [V2.to_owned(), agent_preamble(OTHER_AGENT), system] {
        let r = rig_routed(attached.clone()).await;
        assert_opaque(&r, &preamble).await;
    }
    let r = rig_routed(attached).await;
    let text = through(
        r.vm,
        &agent_preamble(AGENT),
        &r.proxy_root,
        &get("/", false, true),
    )
    .await;
    assert_status(&text, 200);
    assert_has(&seen(&r.log)[0], "authorization: bearer fake-user.docs");
}

/// A record naming a proxy-control header never lets the client's own value
/// of it upstream, even on a route that keeps the client's credential.
#[tokio::test]
async fn respect_existing_auth_never_keeps_a_proxy_control_header() {
    for header in ["Proxy-Authorization", "X-Execution-Token"] {
        let mut store = store_pinned_to(Some(UP));
        store.record_header = header;
        let routes = vec![route(DOCS, &[], &[AGENT], true)];
        store.routes.lock().unwrap().insert(UP.into(), routes);
        let r = rig_with(default_reply(), store, |_| {}).await;
        let request = format!(
            "GET / HTTP/1.1\r\nHost: {UP}\r\nProxy-Authorization: Basic client-proxy\r\n\
             X-Execution-Token: client-token\r\nConnection: close\r\n\r\n"
        );
        assert_status(&intercepted(&r, &request).await, 200);
        let up = &seen(&r.log)[0];
        assert_lacks(up, &["client-proxy", "client-token"]);
        let injected = format!("{}: bearer fake-user.docs", header.to_ascii_lowercase());
        assert_has(up, injected);
    }
}

/// Enabling `ask_each_time`, detaching the agent, or losing Vault access takes effect on an
/// already-open keep-alive connection once `INDEX_TTL` expires.
#[tokio::test(start_paused = true)]
async fn keep_alive_connection_refreshes_routes_after_index_ttl_and_fails_closed() {
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use crate::credentials::{CredError, INDEX_TTL};
    use crate::proxy::vm_intercept_tests::{connect, tls_over};

    async fn read_one(tls: &mut tokio_rustls::client::TlsStream<tokio::net::TcpStream>) -> String {
        let mut got = Vec::new();
        while !got.ends_with(b"\r\n\r\nok") && !got.ends_with(b"}") {
            let mut buf = [0u8; 512];
            let n = tls.read(&mut buf).await.unwrap();
            assert!(
                n > 0,
                "connection closed early: {}",
                String::from_utf8_lossy(&got)
            );
            got.extend_from_slice(&buf[..n]);
        }
        String::from_utf8(got).unwrap()
    }

    let r = rig_routed(vec![route(DOCS, &[], &[AGENT], false)]).await;
    let (s, head) = connect(r.vm, &agent_preamble(AGENT)).await;
    assert_status(&head, 200);
    let mut tls = tls_over(s, &r.proxy_root).await;
    let keep_alive = format!("GET / HTTP/1.1\r\nHost: {UP}\r\n\r\n");

    // 1. Initial request injects the attached secret.
    tls.write_all(keep_alive.as_bytes()).await.unwrap();
    assert_status(&read_one(&mut tls).await, 200);
    assert_has(&seen(&r.log)[0], "authorization: bearer fake-user.docs");

    // 2. Flip ask_each_time on and expire the host-index TTL: next request sends no secret.
    let mut ask = route(DOCS, &[], &[AGENT], false);
    ask.ask_each_time = true;
    r.store.routes.lock().unwrap().insert(UP.into(), vec![ask]);
    tokio::time::advance(INDEX_TTL + Duration::from_millis(1)).await;
    tls.write_all(keep_alive.as_bytes()).await.unwrap();
    assert_status(&read_one(&mut tls).await, 200);
    assert_lacks(&seen(&r.log)[1], &["fake-user.docs", "authorization"]);

    // 3. Vault index failure after TTL expires fails closed with 502 instead of using stale routes.
    r.store.routes.lock().unwrap().remove(UP);
    r.store
        .index
        .lock()
        .unwrap()
        .insert(UP.into(), Err(CredError::Unavailable));
    tokio::time::advance(INDEX_TTL + Duration::from_millis(1)).await;
    tls.write_all(keep_alive.as_bytes()).await.unwrap();
    let resp = read_one(&mut tls).await;
    assert_status(&resp, 502);
    assert_has(&resp, "credential_unavailable");
}

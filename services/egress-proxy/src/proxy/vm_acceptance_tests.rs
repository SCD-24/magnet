//! Routed secrets end to end on the forward paths: which secret value reaches
//! upstream, the logged `cred`/`cred_match`, and what never leaks.

use crate::proxy::vm_intercept_tests::{
    assert_has, assert_lacks, assert_opaque, assert_status, default_reply, rig, rig_with, seen,
    store_pinned_to, through, Rig, FAKE_SECRET_LOWER, HANDLE, MISMATCH, UP, V2,
};
use crate::proxy::vm_tests::{capture_logs, captured};
use crate::test_util::http_response;
use crate::vm::gate_tests::AGENT;
use crate::vm::route_select::Route;

const OTHER_AGENT: &str = "01BX5ZZKBKACTAV9WEVGEMMVRZ";
const A: &str = "user.a";
const B: &str = "user.b";
const MAGNET: &str = "/repos/SCD-24/magnet";
/// Headers a client sends that must never reach upstream.
const CLIENT_ONLY: [&str; 4] = [
    "client-proxy",
    "client-token",
    "keep-alive",
    "proxy-authorization",
];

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

fn preamble(agent: &str) -> String {
    format!("{V2}MAGNET-AGENT {agent}\r\n")
}

async fn rig_routes(routes: Vec<Route>) -> Rig {
    let store = store_pinned_to(Some(UP));
    store.routes.lock().unwrap().insert(UP.into(), routes);
    let reply = http_response("200 OK", "X-Ok: yes\r\n", "ok");
    rig_with(reply, store, |_| {}).await
}

/// A request carrying the client's own credentials and hop-by-hop headers.
fn req(method: &str, path: &str, auth: bool, last: bool) -> String {
    let auth = if auth {
        "Authorization: Bearer client-supplied\r\n"
    } else {
        ""
    };
    let close = if last { "Connection: close\r\n" } else { "" };
    let length = if method == "POST" {
        "Content-Length: 0\r\n"
    } else {
        ""
    };
    format!(
        "{method} {path} HTTP/1.1\r\nHost: {UP}\r\n{auth}{length}{close}\
         Proxy-Authorization: Basic client-proxy\r\nX-Execution-Token: client-token\r\n\
         Keep-Alive: 5\r\n\r\n"
    )
}

/// What reached upstream for each request, then each request's `(cred, cred_match)`.
fn run_checks(r: &Rig, expect: &[(&str, &str, &str)]) {
    let up = seen(&r.log);
    let logs = captured();
    let lines: Vec<&str> = logs
        .lines()
        .filter(|l| l.contains("egress.decision") && l.contains("method="))
        .filter(|l| !l.contains("method=CONNECT"))
        .collect();
    assert_eq!(up.len(), expect.len(), "{up:?}");
    // The thread's log accumulates over rigs: this rig's lines are the last.
    let lines = &lines[lines.len().saturating_sub(expect.len())..];
    assert_eq!(lines.len(), expect.len(), "{logs}");
    for (i, (auth, cred, matched)) in expect.iter().enumerate() {
        assert_has(&up[i], format!("authorization: {auth}"));
        assert_lacks(&up[i], &CLIENT_ONLY);
        assert_has(lines[i], format!("cred=\"{cred}\""));
        assert_has(lines[i], format!("cred_match=\"{matched}\""));
    }
    assert_lacks(&logs, &["fake-", "client-supplied", "magnet", "graphql"]);
}

#[tokio::test]
async fn prefix_route_beats_the_default_only_on_whole_literal_segments() {
    capture_logs();
    let r = rig_routes(vec![
        route(A, &[MAGNET], &[AGENT], false),
        route(B, &[], &[AGENT], false),
    ])
    .await;
    let paths = [
        MAGNET,
        "/repos/SCD-24/forestree",
        // up.test is not a folded host: path case matters.
        "/repos/scd-24/MAGNET/pulls",
        "/repos/SCD-24/magnet/../forestree",
        "/repos/SCD-24/magnet-evil",
        "/repos/SCD-24/magnet/pulls?x=1",
    ];
    let last = paths.len() - 1;
    let all: String = paths
        .iter()
        .enumerate()
        .map(|(i, p)| req("GET", p, true, i == last))
        .collect();
    let text = through(r.vm, &preamble(AGENT), &r.proxy_root, &all).await;
    assert_status(&text, 200);
    let (a, b) = ("bearer fake-user.a", "bearer fake-user.b");
    let host = "agent_default";
    let expect = [
        (a, A, "prefix"),
        (b, B, host),
        (b, B, host),
        (b, B, host),
        (b, B, host),
        (a, A, "prefix"),
    ];
    run_checks(&r, &expect);
    assert_lacks(&text, &["fake-"]);
}

#[tokio::test]
async fn each_agent_gets_only_its_own_default_and_system_gets_none() {
    capture_logs();
    let routes = vec![
        route(A, &[], &[AGENT], false),
        route(B, &[], &[OTHER_AGENT], false),
    ];
    let cases = [
        (preamble(AGENT), "bearer fake-user.a", A, "agent_default"),
        (
            preamble(OTHER_AGENT),
            "bearer fake-user.b",
            B,
            "agent_default",
        ),
    ];
    for (pre, auth, cred, matched) in cases {
        let r = rig_routes(routes.clone()).await;
        let text = through(
            r.vm,
            &pre,
            &r.proxy_root,
            &req("POST", "/graphql", true, true),
        )
        .await;
        assert_status(&text, 200);
        run_checks(&r, &[(auth, cred, matched)]);
        assert_lacks(&text, &["fake-"]);
    }
    // No route lists `system` (#45 W8), so nothing is intercepted: the guest sees the upstream's
    // own certificate through an opaque tunnel and its own credentials go upstream untouched.
    let store = store_pinned_to(Some(UP));
    store.routes.lock().unwrap().insert(UP.into(), routes);
    let r = rig_with(default_reply(), store, |_| {}).await;
    assert_opaque(&r, &preamble("system")).await;
}

#[tokio::test]
async fn respect_existing_auth_keeps_the_client_credential_per_route() {
    capture_logs();
    let r = rig_routes(vec![
        route(A, &["/keep"], &[AGENT], true),
        route(B, &[], &[AGENT], false),
    ])
    .await;
    let all = [
        req("GET", "/keep/x", true, false),
        req("GET", "/keep/x", false, false),
        req("GET", "/other", true, true),
    ]
    .concat();
    let text = through(r.vm, &preamble(AGENT), &r.proxy_root, &all).await;
    assert_status(&text, 200);
    let up = seen(&r.log);
    assert_has(&up[0], "authorization: bearer client-supplied");
    assert_lacks(&up[0], &["fake-"]);
    let expect = [
        ("bearer client-supplied", A, "client_auth"),
        ("bearer fake-user.a", A, "prefix"),
        ("bearer fake-user.b", B, "agent_default"),
    ];
    let logs = captured();
    assert_lacks(&logs, &["fake-", "client-supplied"]);
    let lines: Vec<&str> = logs.lines().filter(|l| l.contains("method=GET")).collect();
    for (i, (auth, cred, matched)) in expect.iter().enumerate() {
        assert_has(&up[i], format!("authorization: {auth}"));
        assert_lacks(&up[i], &CLIENT_ONLY);
        assert_has(lines[i], format!("cred=\"{cred}\""));
        assert_has(lines[i], format!("cred_match=\"{matched}\""));
    }
    assert_eq!(lines.len(), 3, "{logs}");
}

#[tokio::test]
async fn no_route_for_the_path_forwards_the_client_headers_but_never_proxy_credentials() {
    capture_logs();
    let r = rig_routes(vec![route(A, &["/only"], &[AGENT], false)]).await;
    let text = through(
        r.vm,
        &preamble(AGENT),
        &r.proxy_root,
        &req("GET", "/other", true, true),
    )
    .await;
    assert_status(&text, 200);
    run_checks(&r, &[("bearer client-supplied", "", "none")]);
}

#[tokio::test]
async fn a_legacy_secret_is_injected_for_every_path_and_nothing_proxy_side_leaks() {
    capture_logs();
    let r = rig().await;
    let all = [
        req("GET", "/a/b", true, false),
        req("POST", "/c", true, true),
    ]
    .concat();
    assert_status(
        &through(r.vm, &preamble(AGENT), &r.proxy_root, &all).await,
        200,
    );
    let expect = [
        (FAKE_SECRET_LOWER, HANDLE, "agent_default"),
        (FAKE_SECRET_LOWER, HANDLE, "agent_default"),
    ];
    run_checks(&r, &expect);
}

#[tokio::test]
async fn a_refusal_body_and_the_logs_hold_no_secret_value() {
    capture_logs();
    let store = store_pinned_to(Some("other.test"));
    store
        .routes
        .lock()
        .unwrap()
        .insert(UP.into(), vec![route(A, &[], &[AGENT], false)]);
    let r = rig_with(http_response("200 OK", "", "ok"), store, |_| {}).await;
    let text = through(
        r.vm,
        &preamble(AGENT),
        &r.proxy_root,
        &req("GET", "/x", true, true),
    )
    .await;
    assert_status(&text, 403);
    assert_has(&text, MISMATCH);
    assert_eq!(seen(&r.log).len(), 0);
    assert_lacks(&text, &["fake-", "client-supplied"]);
    assert_lacks(&captured(), &["fake-", "client-supplied"]);
}

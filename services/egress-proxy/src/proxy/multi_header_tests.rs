//! Multi-header (`injections`) records on both forward paths: every header is
//! injected, only secret values are scrubbed from response headers, and
//! `respect_existing_auth` answers to any of the record's names.

use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use exec_token::{KeySet, SigningKey};
use guard_proto::guard::v1::KeySet as ProtoKeySet;
use token_verify::keys::KeyState;
use tokio::net::TcpListener;

use crate::credentials::{CredError, Credential, CredentialRecord, CredentialStore, Injection};
use crate::credentials_tests::FakeStore;
use crate::proxy::vm_intercept_tests::{
    assert_has, assert_lacks, assert_status, intercepted, rig_with, seen, Rig, FAKE_SECRET, HANDLE,
    SPOOFY_GET, UP,
};
use crate::proxy::vm_tests::{capture_logs, captured};
use crate::proxy::{serve, ProxyState};
use crate::test_util::{fake_server, http_response, now, raw, test_config, Calls, Harness, Log};
use crate::vm::route_select::Route;

/// The record's own header; [`FAKE_SECRET`] is its value.
const KEY: &str = "X-Api-Key";
const SECOND_SECRET: &str = "second-secret-value";
const PUBLIC_ID: &str = "app-id-public";

type Extra = Vec<(&'static str, &'static str, bool)>;

/// One public header besides the record's own: two headers in all.
fn two() -> Extra {
    vec![("X-App-Id", PUBLIC_ID, false)]
}

/// Three more, `Authorization` among them: four headers in all.
fn four() -> Extra {
    vec![
        ("X-Api-Secret", SECOND_SECRET, true),
        ("X-App-Id", PUBLIC_ID, false),
        ("Authorization", "Bearer third-secret-value", true),
    ]
}

/// [`FakeStore`] whose records inject [`KEY`] and also carry `extra`, as a
/// decoded `injections` record does.
struct Multi {
    inner: FakeStore,
    extra: Extra,
}

fn multi(indexed_host: &str, pin: Option<&str>, extra: Extra) -> Multi {
    let mut inner = FakeStore::new(indexed_host, HANDLE, FAKE_SECRET, pin);
    inner.record_header = KEY;
    Multi { inner, extra }
}

#[tonic::async_trait]
impl CredentialStore for Multi {
    async fn resolve(&self, uid: &str, handle: &str) -> Result<Credential, CredError> {
        Ok(self.resolve_record(uid, handle).await?.cred)
    }

    async fn resolve_record(&self, uid: &str, handle: &str) -> Result<CredentialRecord, CredError> {
        let mut record = self.inner.resolve_record(uid, handle).await?;
        let injection = |&(name, value, secret): &(&str, &str, bool)| {
            let (header, value) = (name.into(), value.into());
            let cred = Credential { header, value };
            Injection { cred, secret }
        };
        record.extra = self.extra.iter().map(injection).collect();
        Ok(record)
    }

    async fn host_handle(&self, uid: &str, host: &str) -> Result<Option<String>, CredError> {
        self.inner.host_handle(uid, host).await
    }

    async fn host_routes(&self, uid: &str, host: &str) -> Result<Vec<Route>, CredError> {
        self.inner.host_routes(uid, host).await
    }
}

/// Echoes a secret extra value and a public one back in response headers.
fn echo_reply() -> String {
    let headers = format!(
        "X-Leak: {FAKE_SECRET}\r\nX-Echo-Secret: {SECOND_SECRET}\r\nX-Echo-Public: {PUBLIC_ID}\r\n"
    );
    http_response("200 OK", &headers, "ok")
}

/// Every header of the record, lower-cased as the upstream log is.
fn wanted(extra: &Extra) -> Vec<String> {
    let own = format!("{KEY}: {FAKE_SECRET}");
    let rest = extra.iter().map(|(n, v, _)| format!("{n}: {v}"));
    std::iter::once(own)
        .chain(rest)
        .map(|h| h.to_ascii_lowercase())
        .collect()
}

fn assert_all_injected(up: &str, extra: &Extra) {
    for header in wanted(extra) {
        assert_has(up, header);
    }
}

/// Echoes of the record's secret values are dropped, the echo of its public
/// value kept. [`SECOND_SECRET`] is scrubbed only when `extra` marks it secret.
fn assert_scrubbed(text: &str, extra: &Extra) {
    let lower = text.to_ascii_lowercase();
    assert_lacks(&lower, &["fake-secret-value", "x-leak"]);
    let second_is_secret = extra.contains(&("X-Api-Secret", SECOND_SECRET, true));
    let echo = format!("x-echo-secret: {SECOND_SECRET}");
    assert_eq!(lower.contains(&echo), !second_is_secret, "{text}");
    assert_has(&lower, format!("x-echo-public: {PUBLIC_ID}"));
}

async fn vm_rig(extra: Extra) -> Rig<Multi> {
    rig_with(echo_reply(), multi(UP, Some(UP), extra), |_| {}).await
}

#[tokio::test]
async fn vm_path_injects_two_and_four_headers_and_scrubs_only_secret_values() {
    for extra in [two(), four()] {
        let r = vm_rig(extra.clone()).await;
        let text = intercepted(&r, SPOOFY_GET).await;
        assert_status(&text, 200);
        let up = &seen(&r.log)[0];
        assert_all_injected(up, &extra);
        assert_lacks(up, &["client-supplied", "client-proxy", "client-token"]);
        assert_scrubbed(&text, &extra);
    }
}

#[tokio::test]
async fn a_cache_hit_still_injects_every_header() {
    let r = vm_rig(four()).await;
    for _ in 0..2 {
        assert_status(&intercepted(&r, SPOOFY_GET).await, 200);
    }
    assert_eq!(r.store.inner.record_reads.load(Ordering::SeqCst), 1);
    let up = seen(&r.log);
    assert_eq!(up.len(), 2, "{up:?}");
    for req in &up {
        assert_all_injected(req, &four());
    }
}

fn respecting(records: &FakeStore) {
    let route = Route {
        handle: HANDLE.into(),
        prefixes: Vec::new(),
        agents: vec![crate::credentials_tests::TEST_AGENT.into(), "agent".into()],
        unscoped_default: false,
        respect_existing_auth: true,
        ask_each_time: false,
    };
    records
        .routes
        .lock()
        .unwrap()
        .insert(UP.into(), vec![route]);
}

fn get_with(header: &str) -> String {
    format!("GET / HTTP/1.1\r\nHost: {UP}\r\n{header}Connection: close\r\n\r\n")
}

/// The client sends one of the record's two names: nothing is injected, the
/// client's header is kept, secrets are still scrubbed and `cred_match` is
/// `client_auth`. Sending neither injects both.
#[tokio::test]
async fn respect_existing_auth_keeps_the_client_header_when_one_of_two_names_is_sent() {
    capture_logs();
    let cases = [
        ("X-App-Id: client-app\r\n", "x-app-id: client-app", two()),
        (
            "Authorization: Bearer client-supplied\r\n",
            "authorization: bearer client-supplied",
            vec![("Authorization", "Bearer other-secret", true)],
        ),
    ];
    for (sent, kept, extra) in cases {
        let store = multi(UP, Some(UP), extra.clone());
        respecting(&store.inner);
        let r = rig_with(echo_reply(), store, |_| {}).await;
        let text = intercepted(&r, &get_with(sent)).await;
        assert_status(&text, 200);
        assert_scrubbed(&text, &extra);
        let up = &seen(&r.log)[0];
        assert_has(up, kept);
        assert_lacks(
            up,
            &["x-api-key", PUBLIC_ID, "fake-secret-value", "other-secret"],
        );
    }
    let logs = captured();
    let lines = logs
        .lines()
        .filter(|l| l.contains("egress.decision") && l.contains("method=GET"));
    let matched: Vec<&str> = lines.collect();
    assert_eq!(matched.len(), 2, "{logs}");
    for line in matched {
        assert_has(line, "cred_match=\"client_auth\"");
    }
    assert_lacks(
        &logs,
        &[
            "fake-secret-value",
            PUBLIC_ID,
            "client-app",
            "client-supplied",
        ],
    );

    let store = multi(UP, Some(UP), two());
    respecting(&store.inner);
    let r = rig_with(echo_reply(), store, |_| {}).await;
    assert_status(&intercepted(&r, &get_with("")).await, 200);
    assert_all_injected(&seen(&r.log)[0], &two());
}

/// A token-path proxy over `store` in front of an upstream answering `reply`.
async fn service_over(store: Multi, reply: String) -> Harness {
    let (upstream, log) = fake_server(move |_| reply.clone()).await;
    let sk = SigningKey::generate("k1");
    let keys = Arc::new(KeyState::new());
    let mut set = KeySet::new();
    set.insert("k1", &sk.public_key_bytes(), 0, now() + 3600);
    keys.replace(set, ProtoKeySet::default());
    let config = test_config(upstream);
    let state = ProxyState::with_config(keys, Arc::new(store), HashSet::new(), config);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = listener.local_addr().unwrap();
    tokio::spawn(serve(listener, Arc::new(state)));
    let calls = Calls::default();
    Harness {
        proxy,
        vm: proxy,
        upstream,
        log,
        calls,
        sk,
    }
}

#[tokio::test]
async fn service_path_injects_two_and_four_headers_and_scrubs_only_secret_values() {
    for extra in [two(), four()] {
        let store = multi("127.0.0.1", Some("127.0.0.1"), extra.clone());
        let h = service_over(store, echo_reply()).await;
        let token = h.token_with("m1", "u1", 1, |c| c.cred = HANDLE.into());
        let (status, text) = raw(h.proxy, &h.get(Some(&token))).await;
        assert_eq!(status, 200, "{text}");
        let up = h.log.lock().unwrap()[0].to_ascii_lowercase();
        assert_all_injected(&up, &extra);
        assert_lacks(&up, &["caller-auth", "x-execution-token"]);
        assert_scrubbed(&text, &extra);
    }
}

/// Echoes every secret and the public value in the body and one secret in a header.
fn body_echo_reply() -> String {
    let body = format!(
        "bad credential {FAKE_SECRET}; key {key}; second {SECOND_SECRET}; app {PUBLIC_ID}; \
         third Bearer third-secret-value",
        key = FAKE_SECRET.trim_start_matches("Bearer "),
    );
    http_response("200 OK", &format!("X-Leak: {FAKE_SECRET}\r\n"), &body)
}

/// The body of a raw HTTP/1.1 response with its chunk framing removed.
fn dechunked(text: &str) -> String {
    let (head, mut rest) = text.split_once("\r\n\r\n").unwrap_or((text, ""));
    let mut body = String::new();
    while let Some((size, tail)) = rest.split_once("\r\n") {
        let n = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
        if n == 0 {
            break;
        }
        body.push_str(&tail[..n]);
        rest = &tail[n + 2..];
    }
    format!("{head}\r\n\r\n{body}")
}

/// T7 (M11): on the token path no secret value of the record is in the body or a header of
/// the response; a `secret: false` value is kept, and the upstream was asked for no coding.
#[tokio::test]
async fn service_path_scrubs_secret_values_from_the_response_body() {
    for extra in [two(), four()] {
        let store = multi("127.0.0.1", Some("127.0.0.1"), extra.clone());
        let h = service_over(store, body_echo_reply()).await;
        let token = h.token_with("m1", "u1", 1, |c| c.cred = HANDLE.into());
        let req = h
            .get(Some(&token))
            .replace("\r\n\r\n", "\r\nAccept-Encoding: gzip\r\n\r\n");
        let (status, text) = raw(h.proxy, &req).await;
        assert_eq!(status, 200, "{text}");
        let text = dechunked(&text);
        assert_lacks(&text, &["fake-secret-value", "x-leak", "X-Leak"]);
        let third_is_secret = extra == four();
        let third = text.contains("third-secret-value");
        assert_eq!(third, !third_is_secret, "{text}");
        assert_has(&text, "[REDACTED]");
        assert_has(&text, format!("app {PUBLIC_ID}"));
        let second_is_secret = extra.contains(&("X-Api-Secret", SECOND_SECRET, true));
        assert_eq!(text.contains(SECOND_SECRET), !second_is_secret, "{text}");
        let up = h.log.lock().unwrap()[0].to_ascii_lowercase();
        assert_has(&up, "accept-encoding: identity");
        assert_lacks(&up, &["gzip"]);
    }
}

/// F1 (Low): a response header echoing only the bare token (no `Bearer `) is dropped too: the
/// header check uses the same derived forms as the body scrubber. The body still reaches the caller.
#[tokio::test]
async fn service_path_drops_a_response_header_that_echoes_the_bare_token() {
    for extra in [two(), four()] {
        let store = multi("127.0.0.1", Some("127.0.0.1"), extra.clone());
        let bare = FAKE_SECRET.trim_start_matches("Bearer ");
        let headers = format!(
            "X-Echo-Bare: {bare}\r\nX-Echo-Wrapped: id={bare}.\r\nX-Echo-Third: third-secret-value\r\n\
             X-Echo-Public: {PUBLIC_ID}\r\n"
        );
        let h = service_over(store, http_response("200 OK", &headers, "fine")).await;
        let token = h.token_with("m1", "u1", 1, |c| c.cred = HANDLE.into());
        let (status, text) = raw(h.proxy, &h.get(Some(&token))).await;
        assert_eq!(status, 200, "{text}");
        let lower = text.to_ascii_lowercase();
        assert_lacks(&text, &[bare, "x-echo-bare", "x-echo-wrapped"]);
        let third_is_secret = extra == four();
        assert_eq!(lower.contains("x-echo-third"), !third_is_secret, "{text}");
        assert_has(&lower, format!("x-echo-public: {PUBLIC_ID}"));
        assert_has(&text, "fine");
    }
}

/// A body in a content coding cannot be scrubbed, so it is refused, not relayed.
#[tokio::test]
async fn service_path_refuses_an_encoded_body_it_cannot_scrub() {
    let store = multi("127.0.0.1", Some("127.0.0.1"), two());
    let reply = http_response("200 OK", "Content-Encoding: gzip\r\n", "not-really-gzip");
    let h = service_over(store, reply).await;
    let token = h.token_with("m1", "u1", 1, |c| c.cred = HANDLE.into());
    let (status, text) = raw(h.proxy, &h.get(Some(&token))).await;
    assert_eq!(status, 502, "{text}");
    assert_has(&text, "response_encoding_unsupported");
    assert_lacks(&text, &["not-really-gzip"]);
}

/// Without a credential the body is relayed as is, `Content-Length` and coding included.
#[tokio::test]
async fn without_a_credential_the_body_is_relayed_untouched() {
    let reply = http_response(
        "200 OK",
        "Content-Encoding: gzip\r\n",
        "plain Bearer sekret",
    );
    let (upstream, _) = fake_server(move |_| reply.clone()).await;
    let h = crate::test_util::launch(upstream, Log::default(), true, |_| {}).await;
    let (status, text) = raw(h.proxy, &h.get(None)).await;
    assert_eq!(status, 200, "{text}");
    assert_has(&text, "plain Bearer sekret");
    assert_has(&text.to_ascii_lowercase(), "content-length: 19");
}

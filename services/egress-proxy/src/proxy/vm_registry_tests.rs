//! The registries path end to end: a `nocred` guest connection through the
//! proxy to a local TLS upstream, with a stored credential route for the same
//! host and a fake Guard that must never be asked.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use crate::decision::GateEvent;
use crate::proxy::vm_intercept_tests::{
    assert_has, assert_lacks, assert_status, rig, rig_cfg, rig_with, seen, store_pinned_to,
    through, Rig, FAKE_SECRET_LOWER, SPOOFY_GET, UP, V2,
};
use crate::proxy::vm_tests::{capture_logs, captured};
use crate::proxy::ProxyConfig;
use crate::test_util::{http_response, raw};
use crate::vm::ca_tests::guest_connect;
use crate::vm::gate_tests::{FakeGuard, Reply, AGENT, ASK};
use crate::vm::policy::HostList;
use crate::vm::shadow::ShadowChecker;
use crate::vm::{GateMode, VmConfig, DEFAULT_REGISTRY_ALLOWLIST, VM_REGISTRY_ALLOWLIST_ENV};

/// Headers a client may send that must never reach a registry.
const CREDENTIAL_HEADERS: [&str; 5] = [
    "authorization",
    "cookie",
    "proxy-authorization",
    "client-supplied",
    "fake-secret-value",
];

/// Connection head of a `nocred` agent with a user id.
fn nocred() -> String {
    format!("{V2}MAGNET-AGENT {AGENT} nocred\r\n")
}

/// Connection head of the same agent without the suffix.
fn plain_agent() -> String {
    format!("{V2}MAGNET-AGENT {AGENT}\r\n")
}

/// Lists [`UP`] as the only registry.
fn listed(c: &mut ProxyConfig) {
    c.vm.registry_allowlist = HostList::parse(UP).unwrap();
}

/// One request on a fresh `nocred` connection to [`UP`].
async fn fetch(r: &Rig, request: &str) -> String {
    through(r.vm, &nocred(), &r.proxy_root, request).await
}

/// A request to `/x` with `method` and extra header lines, then `body`.
fn request(method: &str, extra: &str, body: &str) -> String {
    format!("{method} /x HTTP/1.1\r\nHost: {UP}\r\nConnection: close\r\n{extra}\r\n{body}")
}

/// A raw request on a `nocred` connection that never gets past the first line.
fn first_line(line: &str) -> String {
    format!(
        "{}{line} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
        nocred()
    )
}

async fn assert_refused(r: &Rig, line: &str, reason: &str) {
    let (status, text) = raw(r.vm, &first_line(line)).await;
    assert_eq!(status, 403, "{line}: {text}");
    assert_has(&text, format!(r#"{{"reason":"{reason}"}}"#));
}

fn store_reads(r: &Rig) -> (usize, usize) {
    let count = |c: &AtomicUsize| c.load(Ordering::SeqCst);
    (count(&r.store.index_reads), count(&r.store.record_reads))
}

#[tokio::test]
async fn listed_host_is_fetched_without_any_credential_and_logged_as_no_route() {
    capture_logs();
    let r = rig_cfg(listed).await;
    assert_status(&fetch(&r, SPOOFY_GET).await, 200);
    let v1 = format!("MAGNET-VM 1 VM01\r\nMAGNET-AGENT {AGENT} nocred\r\n");
    let head = request("HEAD", "Authorization: Bearer client-supplied\r\n", "");
    assert_status(&through(r.vm, &v1, &r.proxy_root, &head).await, 200);
    let up = seen(&r.log);
    assert_eq!(up.len(), 2, "{up:?}");
    assert_has(&up[0], "get /repo.git/info/refs?service=upload http/1.1");
    assert_has(&up[0], format!("host: {UP}"));
    assert!(up[1].starts_with("head /x http/1.1"), "{}", up[1]);
    for sent in &up {
        assert_lacks(sent, &CREDENTIAL_HEADERS);
        assert_lacks(sent, &["client-token", "evil.test"]);
    }
    assert_eq!(store_reads(&r), (0, 0), "the store is never read");
    let logs = captured();
    let is_get = |l: &&str| l.contains("egress.decision") && l.contains("method=GET");
    let lines: Vec<&str> = logs.lines().filter(is_get).collect();
    assert_eq!(lines.len(), 1, "{logs}");
    for field in ["cred=\"\"", "cred_match=\"none\"", "reason=\"ok\"", AGENT] {
        assert_has(lines[0], field);
    }
}

#[tokio::test]
async fn connection_without_nocred_is_served_as_before() {
    let r = rig().await;
    let text = through(r.vm, &plain_agent(), &r.proxy_root, SPOOFY_GET).await;
    assert_status(&text, 200);
    let up = seen(&r.log);
    assert_has(&up[0], format!("authorization: {FAKE_SECRET_LOWER}"));
    assert_has(&up[0], "cookie: vm=1");
    assert_eq!(store_reads(&r), (1, 1));
    // The same host is outside the default registry list for a `nocred` caller.
    assert_refused(&r, &format!("CONNECT {UP}:443"), "registry_not_allowed").await;
}

#[tokio::test]
async fn only_bodyless_get_and_head_reach_the_registry() {
    let r = rig_cfg(listed).await;
    let cases = [
        (request("POST", "", ""), "method_not_allowed"),
        (
            request("POST", "Content-Length: 0\r\n", ""),
            "method_not_allowed",
        ),
        // Head only: the declared size alone refuses, no body byte is awaited.
        (
            request("GET", "Content-Length: 5\r\n", ""),
            "registry_body_not_allowed",
        ),
        (
            request(
                "GET",
                "Transfer-Encoding: chunked\r\n",
                "5\r\n12345\r\n0\r\n\r\n",
            ),
            "registry_body_not_allowed",
        ),
    ];
    for (req, reason) in cases {
        let text = fetch(&r, &req).await;
        assert_status(&text, 403);
        assert_has(&text, format!(r#"{{"reason":"{reason}"}}"#));
    }
    assert!(seen(&r.log).is_empty(), "{:?}", seen(&r.log));
    assert_status(
        &fetch(&r, &request("GET", "Content-Length: 0\r\n", "")).await,
        200,
    );
}

#[tokio::test]
async fn plain_http_other_ports_and_unlisted_or_denied_hosts_are_refused() {
    let r = rig_cfg(|c| {
        c.vm.registry_allowlist = HostList::parse("up.test,bad.test").unwrap();
        c.vm.denylist = HostList::parse("bad.test").unwrap();
        // Neither of these opens anything for a `nocred` caller.
        c.vm.allowlist = HostList::parse("other.test,up.test,bad.test").unwrap();
        c.vm.system_allowlist = HostList::parse("other.test").unwrap();
    })
    .await;
    let cases = [
        (format!("GET http://{UP}/x"), "registry_not_allowed"),
        (format!("GET https://{UP}/x"), "registry_not_allowed"),
        (format!("CONNECT {UP}:80"), "port_not_allowed"),
        (format!("CONNECT {UP}:8443"), "port_not_allowed"),
        ("CONNECT other.test:443".to_owned(), "registry_not_allowed"),
        ("CONNECT BAD.test.:443".to_owned(), "destination_denied"),
    ];
    for (line, reason) in cases {
        assert_refused(&r, &line, reason).await;
    }
    assert_eq!(seen(&r.log), Vec::<String>::new());
    assert_eq!(store_reads(&r), (0, 0));
}

#[tokio::test]
async fn without_a_ca_the_registry_is_unavailable_and_never_tunnelled() {
    let r = rig_cfg(|c| {
        listed(c);
        c.vm.ca = None;
    })
    .await;
    assert_refused(&r, &format!("CONNECT {UP}:443"), "registry_unavailable").await;
    assert_eq!(seen(&r.log), Vec::<String>::new());
}

#[tokio::test]
async fn private_registry_address_is_refused_even_when_privately_listed() {
    let r = rig_cfg(|c| {
        c.vm.registry_allowlist = HostList::parse("10.0.0.1").unwrap();
        c.vm_private_allowlist.insert("10.0.0.1:443".into());
    })
    .await;
    assert_refused(&r, "CONNECT 10.0.0.1:443", "destination_private").await;
}

#[tokio::test]
async fn enforcing_gate_is_never_asked_for_a_nocred_connection() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    let gate = guard.gate();
    let r = rig_cfg(move |c| {
        listed(c);
        c.vm.gate_mode = GateMode::Enforce;
        c.vm.gate = Some(gate);
    })
    .await;
    assert_status(&fetch(&r, &request("GET", "", "")).await, 200);
    assert_refused(&r, "CONNECT other.test:443", "registry_not_allowed").await;
    assert_eq!(FakeGuard::count(&guard.checks), 0);
    assert_eq!(FakeGuard::count(&guard.raises), 0);
    // The same agent without the suffix is put to the Guard and refused.
    let gated = format!(
        "{}CONNECT {UP}:443 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
        plain_agent()
    );
    let (status, text) = raw(r.vm, &gated).await;
    assert_eq!(status, 403, "{text}");
    assert_has(&text, "approval_required");
    assert_eq!(FakeGuard::count(&guard.checks), 1);
}

#[tokio::test]
async fn shadow_observer_is_never_called_for_a_nocred_connection() {
    let guard = FakeGuard::new(Reply::Say(ASK));
    let seen_events = Arc::new(AtomicUsize::new(0));
    let events = seen_events.clone();
    let sink = move |_: &GateEvent| {
        events.fetch_add(1, Ordering::SeqCst);
    };
    let shadow = Arc::new(ShadowChecker::with_sink(guard, Arc::new(sink)));
    let r = rig_cfg(move |c| {
        listed(c);
        c.vm.gate_mode = GateMode::Shadow;
        c.vm.shadow = Some(shadow);
    })
    .await;
    assert_status(&fetch(&r, &request("GET", "", "")).await, 200);
    // Without a user id an observation would be reported before the answer.
    let v1 = format!("MAGNET-VM 1 VM01\r\nMAGNET-AGENT {AGENT} nocred\r\n");
    let (_s, head) = guest_connect(r.vm, &v1, UP).await;
    assert_status(&head, 200);
    for _ in 0..32 {
        tokio::task::yield_now().await;
    }
    assert_eq!(seen_events.load(Ordering::SeqCst), 0);
    // The observer is wired: the same agent without the suffix is observed.
    let (_s, head) = guest_connect(r.vm, &plain_agent(), UP).await;
    assert_status(&head, 200);
    for _ in 0..32 {
        tokio::task::yield_now().await;
    }
    assert_eq!(seen_events.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn redirect_is_relayed_and_not_followed() {
    let reply = http_response("302 Found", "Location: https://elsewhere.test/x\r\n", "");
    let r = rig_with(reply, store_pinned_to(Some(UP)), listed).await;
    let text = fetch(&r, &request("GET", "", "")).await;
    assert_status(&text, 302);
    assert_has(&text, "https://elsewhere.test/x");
    assert_eq!(seen(&r.log).len(), 1);
    // The client's next CONNECT is checked against the list again.
    assert_refused(&r, "CONNECT elsewhere.test:443", "registry_not_allowed").await;
}

#[tokio::test]
async fn registry_bytes_spend_the_per_vm_budget_and_the_response_cap_applies() {
    let reply = http_response("200 OK", "", "0123456789");
    let spent = rig_with(reply.clone(), store_pinned_to(Some(UP)), |c| {
        listed(c);
        c.vm.daily_bytes_per_vm = 10;
    })
    .await;
    assert_status(&fetch(&spent, &request("GET", "", "")).await, 200);
    let (status, text) = raw(spent.vm, &first_line(&format!("CONNECT {UP}:443"))).await;
    assert_eq!(status, 429, "{text}");
    assert_has(&text, "vm_byte_budget");

    let capped = rig_with(reply, store_pinned_to(Some(UP)), |c| {
        listed(c);
        c.vm.max_response_bytes = Some(5);
    })
    .await;
    let text = fetch(&capped, &request("GET", "", "")).await;
    assert_status(&text, 502);
    assert_has(&text, "response_too_large");
}

#[test]
fn registry_list_defaults_when_unset_and_is_replaced_when_set() {
    let with = |v: Option<&'static str>| {
        VmConfig::from_vars(move |k| {
            (k == VM_REGISTRY_ALLOWLIST_ENV)
                .then(|| v.map(str::to_owned))
                .flatten()
        })
    };
    let default = with(None).unwrap().registry_allowlist;
    for host in DEFAULT_REGISTRY_ALLOWLIST.split(',') {
        assert!(default.matches(host), "{host}");
    }
    assert!(!default.matches("example.com") && !default.matches("npmjs.org"));
    let empty = with(Some("")).unwrap().registry_allowlist;
    assert!(empty.is_empty() && !empty.matches("registry.npmjs.org"));
    let own = with(Some("mirror.test")).unwrap().registry_allowlist;
    assert!(own.matches("mirror.test") && !own.matches("registry.npmjs.org"));
    let err = with(Some("bad host")).unwrap_err();
    assert!(err.contains(VM_REGISTRY_ALLOWLIST_ENV), "{err}");
}

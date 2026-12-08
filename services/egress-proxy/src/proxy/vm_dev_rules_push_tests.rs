//! A git host under the development rules: closed by default, reads and
//! fetches pass, a push passes only as a bare probe or with the gate's consent,
//! and an allowed push reaches the upstream byte for byte.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use guard_proto::guard::v1::DevEgressMode;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::vm_dev_rules_tests::{
    assert_refused, dev_rig, dev_rig_with, gated, guard_rig, request, system, upstream_count,
    FakeDevGate, GATED, V1_SYSTEM,
};
use super::vm_intercept_tests::{
    assert_has, assert_lacks, assert_status, connect, rig_cfg, through, Rig, UP,
};
use super::vm_tests::{capture_logs, captured};
use crate::decision::{DEV_GATE_UNAVAILABLE, PUSH_BASE_BRANCH, PUSH_NO_PLAN, PUSH_REF_NOT_ALLOWED};
use crate::test_util::raw;
use crate::vm::ca_tests::guest_tls;
use crate::vm::dev_gate::{DevGate, DevMode};
use crate::vm::policy::HostList;
use crate::vm::shadow::GUARD_URL_ENV;
use crate::vm::{GateMode, VmConfig, VM_GATE_MODE_ENV};

const OLD: &str = "1111111111111111111111111111111111111111";
const NEW: &str = "2222222222222222222222222222222222222222";
const PUSH_PATH: &str = "/org/repo.git/git-receive-pack";
const PUSH_TYPE: &str = "Content-Type: application/x-git-receive-pack-request\r\n";

fn pkt(line: &str) -> String {
    format!("{:04x}{line}", line.len() + 4)
}

/// One command updating `refs/heads/feature`, with `caps`, then the flush.
fn commands(caps: &str) -> String {
    let line = format!("{OLD} {NEW} refs/heads/feature\0report-status{caps}\n");
    format!("{}0000", pkt(&line))
}

/// `n` bytes standing in for a pack.
fn pack(n: usize) -> String {
    let letters = b"abcdefghijklmnopqrstuvwxyz".iter().cycle();
    letters.take(n).map(|&b| char::from(b)).collect()
}

fn push(body: &str) -> String {
    request("POST", PUSH_PATH, PUSH_TYPE, body)
}

/// A chunked push, one chunk per part.
fn chunked_push(parts: &[&str]) -> String {
    let framed = |part: &&str| format!("{:x}\r\n{part}\r\n", part.len());
    let body: String = parts.iter().map(framed).collect();
    format!(
        "POST {PUSH_PATH} HTTP/1.1\r\nHost: up.test\r\nConnection: close\r\n{PUSH_TYPE}Transfer-Encoding: chunked\r\n\r\n{body}0\r\n\r\n"
    )
}

/// The body the upstream received last, with any chunked framing removed.
fn upstream_body(r: &Rig) -> String {
    let log = r.log.lock().unwrap();
    let text = log.last().expect("upstream request");
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    if !head
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked")
    {
        return body.to_owned();
    }
    let (mut out, mut rest) = (String::new(), body);
    loop {
        let (size, after) = rest.split_once("\r\n").unwrap();
        let size = usize::from_str_radix(size.trim(), 16).unwrap();
        if size == 0 {
            return out;
        }
        out.push_str(&after[..size]);
        rest = &after[size + 2..];
    }
}

fn assert_asked_once_more(gate: &FakeDevGate, before: usize) {
    assert_eq!(gate.push_count(), before + 1);
    let pushes = gate.pushes.lock().unwrap();
    let (path, updates) = pushes.last().unwrap();
    assert_eq!(path, PUSH_PATH);
    assert_eq!(updates.len(), 1);
    let update = &updates[0];
    assert_eq!(
        (
            update.r#ref.as_str(),
            update.old_sha.as_str(),
            update.new_sha.as_str()
        ),
        ("refs/heads/feature", OLD, NEW)
    );
}

#[tokio::test]
async fn reads_and_fetches_pass_untouched() {
    let (r, gate) = dev_rig(DevMode::GitPushRule).await;
    let get = request(
        "GET",
        "/org/repo.git/info/refs?service=git-receive-pack",
        "",
        "",
    );
    assert_status(&gated(&r, &get).await, 200);
    let want = format!("{}00000009done\n", pkt(&format!("want {OLD}\n")));
    let fetch = request("POST", "/org/repo.git/git-upload-pack", "", &want);
    assert_status(&gated(&r, &fetch).await, 200);
    assert_eq!(upstream_body(&r), want);
    assert_eq!(upstream_count(&r), 2);
    assert_eq!(gate.push_count(), 0);
}

#[tokio::test]
async fn a_system_callers_push_is_refused_unasked_and_its_fetches_pass_in_shadow_and_enforce() {
    for enforce in [false, true] {
        let (r, fake) = guard_rig(Ok(DevEgressMode::GitPushRule), |c| {
            if enforce {
                c.vm.gate_mode = GateMode::Enforce;
                c.vm.system_allowlist = HostList::parse(UP).unwrap();
            }
        })
        .await;
        let get = request(
            "GET",
            "/org/repo.git/info/refs?service=git-upload-pack",
            "",
            "",
        );
        assert_status(&system(&r, &get).await, 200);
        let want = format!("{}00000009done\n", pkt(&format!("want {OLD}\n")));
        let fetch = request("POST", "/org/repo.git/git-upload-pack", "", &want);
        assert_status(&system(&r, &fetch).await, 200);
        let body = format!("{}{}", commands(""), pack(1024));
        assert_refused(&system(&r, &push(&body)).await, "no_agent_identity");
        let other = request("POST", "/org/repo.git/other", "", "{}");
        assert_refused(&system(&r, &other).await, "use_connector");
        assert_eq!(fake.pushes.load(Ordering::SeqCst), 0, "enforce: {enforce}");
        assert_eq!(upstream_count(&r), 2, "enforce: {enforce}");
    }
}

#[tokio::test]
async fn a_version_1_system_callers_push_to_a_git_host_is_refused_unasked() {
    let (r, fake) = guard_rig(Ok(DevEgressMode::GitPushRule), |_| {}).await;
    let fetch = request("GET", "/org/repo.git/info/refs", "", "");
    assert_status(&through(r.vm, V1_SYSTEM, &r.proxy_root, &fetch).await, 200);
    let body = format!("{}{}", commands(""), pack(1024));
    let text = through(r.vm, V1_SYSTEM, &r.proxy_root, &push(&body)).await;
    assert_refused(&text, "no_agent_identity");
    assert_eq!(fake.pushes.load(Ordering::SeqCst), 0);
    assert_eq!(upstream_count(&r), 1);
    let asked = fake.system_asked.lock().unwrap().clone();
    assert_eq!(asked, [(String::new(), UP.to_owned())]);
}

#[tokio::test]
async fn allowed_push_reaches_the_upstream_byte_for_byte() {
    let (r, gate) = dev_rig(DevMode::GitPushRule).await;
    let list = commands("");
    let body = format!("{list}{}", pack(200 * 1024));
    assert_status(&gated(&r, &push(&body)).await, 200);
    assert_eq!(upstream_body(&r), body);
    assert_asked_once_more(&gate, 0);
    let (first, second) = list.split_at(30);
    let pack = pack(200 * 1024);
    let text = gated(&r, &chunked_push(&[first, second, &pack])).await;
    assert_status(&text, 200);
    assert_eq!(upstream_body(&r), format!("{list}{pack}"));
    assert_asked_once_more(&gate, 1);
}

#[tokio::test]
async fn refused_push_and_gate_error_reach_nothing() {
    capture_logs();
    for (answer, reason) in [
        (PUSH_REF_NOT_ALLOWED, "push_ref_not_allowed"),
        (DEV_GATE_UNAVAILABLE, "dev_gate_unavailable"),
    ] {
        let (r, gate) = dev_rig(DevMode::GitPushRule).await;
        gate.answer_push(Err(answer));
        let body = format!("{}{}", commands(""), pack(64));
        assert_refused(&gated(&r, &push(&body)).await, reason);
        assert_eq!(upstream_count(&r), 0);
        assert_eq!(gate.push_count(), 1);
    }
    let logs = captured();
    assert_has(&logs, r#"reason="push_ref_not_allowed""#);
    assert_lacks(&logs, &["refs/heads", "org/repo", "receive-pack", OLD]);
}

#[tokio::test]
async fn unreadable_pushes_are_refused_without_asking() {
    let (r, gate) = dev_rig(DevMode::GitPushRule).await;
    let list = commands("");
    let gzip = "Content-Encoding: gzip\r\n".to_owned() + PUSH_TYPE;
    let cases = [
        request("POST", PUSH_PATH, &gzip, &list),
        push(&commands(" push-options")),
        push("00000000"),
        push(&list[..20]),
    ];
    for case in cases {
        assert_refused(&gated(&r, &case).await, "push_unreadable");
    }
    assert_eq!(upstream_count(&r), 0);
    assert_eq!(gate.push_count(), 0);
}

#[tokio::test]
async fn anything_else_on_the_git_host_is_refused() {
    let (r, gate) = dev_rig(DevMode::GitPushRule).await;
    let cases = [
        request("POST", "/org/repo.git/other", "", "x"),
        request("PUT", "/org/repo.git/info/refs", "", "x"),
        request("DELETE", "/org/repo.git", "", ""),
    ];
    for case in cases {
        assert_refused(&gated(&r, &case).await, "use_connector");
    }
    assert_eq!(upstream_count(&r), 0);
    assert_eq!(gate.push_count(), 0);
}

#[tokio::test]
async fn encoded_path_and_push_content_type_elsewhere_are_pushes() {
    let (r, gate) = dev_rig(DevMode::GitPushRule).await;
    gate.answer_push(Err(PUSH_NO_PLAN));
    let list = commands("");
    let cases = [
        request("POST", "/org/repo.git/git%2Dreceive%2Dpack", "", &list),
        request("POST", "/org/repo.git/other", PUSH_TYPE, &list),
    ];
    for case in cases {
        assert_refused(&gated(&r, &case).await, "push_no_plan");
    }
    assert_eq!(gate.push_count(), 2);
    assert_eq!(upstream_count(&r), 0);
}

#[tokio::test]
async fn probe_passes_unchecked_then_a_large_chunked_push_is_checked_once() {
    let (r, gate) = dev_rig(DevMode::GitPushRule).await;
    assert_status(&gated(&r, &push("0000")).await, 200);
    assert_eq!(upstream_body(&r), "0000");
    assert_status(&gated(&r, &chunked_push(&["0000"])).await, 200);
    assert_eq!(upstream_body(&r), "0000");
    assert_eq!(gate.push_count(), 0);
    let list = commands("");
    let pack = pack(2 * 1024 * 1024);
    let parts: Vec<&str> = pack
        .as_bytes()
        .chunks(64 * 1024)
        .map(|c| std::str::from_utf8(c).unwrap())
        .collect();
    let mut all = vec![list.as_str()];
    all.extend(parts);
    assert_status(&gated(&r, &chunked_push(&all)).await, 200);
    assert_eq!(upstream_body(&r), format!("{list}{pack}"));
    assert_asked_once_more(&gate, 0);
}

#[tokio::test]
async fn the_byte_budget_counts_a_checked_push_once() {
    let body = format!("{}{}", commands(""), pack(1000));
    let len = body.len() as u64;
    let rules = |budget: u64| move |c: &mut super::ProxyConfig| c.vm.daily_bytes_per_vm = budget;
    let (r, _) = dev_rig_with(true, Ok(DevMode::GitPushRule), rules(len + 10)).await;
    assert_status(&gated(&r, &push(&body)).await, 200);
    assert_eq!(upstream_body(&r), body);
    let (r, _) = dev_rig_with(true, Ok(DevMode::GitPushRule), rules(len - 1)).await;
    assert_status(&gated(&r, &push(&body)).await, 429);
}

#[tokio::test]
async fn refused_unreadable_push_ends_the_keep_alive_connection() {
    let (r, gate) = dev_rig(DevMode::GitPushRule).await;
    let (s, head) = connect(r.vm, GATED).await;
    assert_status(&head, 200);
    let mut tls = guest_tls(s, &r.proxy_root, UP).await.unwrap();
    let gzip = format!("Content-Encoding: gzip\r\n{PUSH_TYPE}");
    let head =
        format!("POST {PUSH_PATH} HTTP/1.1\r\nHost: {UP}\r\n{gzip}Content-Length: 4\r\n\r\n0000");
    tls.write_all(head.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let read = tokio::time::timeout(Duration::from_secs(5), tls.read_to_end(&mut buf)).await;
    let text = String::from_utf8_lossy(&buf).to_string();
    assert!(read.is_ok(), "connection kept open: {text}");
    assert_refused(&text, "push_unreadable");
    assert_has(&text.to_ascii_lowercase(), "connection: close");
    assert_eq!(upstream_count(&r) + gate.push_count(), 0);
}

/// The rig with its gate mode read from an environment holding a Guard URL and
/// `NATIVE_DEVELOPMENT=false`, and the fake gate attached as the binary does.
async fn env_rig(mode: DevMode) -> (Rig, Arc<FakeDevGate>) {
    let env = VmConfig::from_vars(|k| match k {
        "NATIVE_DEVELOPMENT" => Some("false".to_owned()),
        VM_GATE_MODE_ENV => Some("shadow".to_owned()),
        GUARD_URL_ENV => Some("https://guard.example.org:4201".to_owned()),
        _ => None,
    })
    .unwrap();
    let gate = FakeDevGate::new(Ok(mode));
    let dev: Arc<dyn DevGate> = gate.clone();
    let r = rig_cfg(move |c| {
        c.vm.gate_mode = env.gate_mode;
        c.vm.attach_dev_gate(dev);
    })
    .await;
    (r, gate)
}

#[tokio::test]
async fn native_development_false_with_a_guard_client_still_rules() {
    let (r, gate) = env_rig(DevMode::GitPushRule).await;
    gate.answer_push(Err(PUSH_BASE_BRANCH));
    let body = format!("{}{}", commands(""), pack(64));
    assert_refused(&gated(&r, &push(&body)).await, "push_base_branch");
    assert_eq!(gate.push_count(), 1);
    let (api, _) = env_rig(DevMode::ApiReadOnly).await;
    let post = request("POST", "/repos/x", "", "{}");
    assert_refused(&gated(&api, &post).await, "use_connector");
    let (lit, _) = env_rig(DevMode::Refuse).await;
    let target = "93.184.216.34:443";
    let req =
        format!("{GATED}CONNECT {target} HTTP/1.1\r\nHost: {target}\r\nConnection: close\r\n\r\n");
    assert_refused(&raw(lit.vm, &req).await.1, "dev_ip_literal");
    assert_eq!(
        upstream_count(&r) + upstream_count(&api) + upstream_count(&lit),
        0
    );
}

#[tokio::test]
async fn no_guard_client_asks_nothing_and_observes_no_push() {
    let (r, gate) = dev_rig_with(false, Ok(DevMode::GitPushRule), |_| {}).await;
    gate.answer_push(Err(PUSH_NO_PLAN));
    let body = format!("{}{}", commands(""), pack(64));
    assert_status(&gated(&r, &push(&body)).await, 200);
    assert_eq!(upstream_body(&r), body);
    assert_eq!(gate.push_count(), 0, "no push is recorded as observed");
}

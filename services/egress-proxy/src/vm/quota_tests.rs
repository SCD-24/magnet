//! Per-VM limits: unit tests on [`VmQuota`] with an injected clock, config
//! parsing, and listener-level tests through the VM proxy.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::quota::{Clock, VmQuota};
use super::{VmConfig, DEFAULT_DAILY_BYTES_PER_VM, DEFAULT_MAX_CONNS_PER_VM};
use super::{VM_DAILY_BYTES_ENV, VM_MAX_CONNS_PER_VM_ENV};
use crate::decision::{VM_BYTE_BUDGET, VM_CONNECTION_CAP};
use crate::proxy::ProxyConfig;
use crate::test_util::{
    default_reply, fake_server, http_response, launch, raw, Harness, MapLookup,
};

/// Test destination name.
const UP: &str = "up.test";
/// Public address the fake DNS returns for [`UP`].
const PUBLIC_IP: &str = "93.184.216.34";
/// One hour of injected clock time.
const HOUR: u64 = 3_600;
/// Upper bound before a cut test fails instead of hanging.
const CUT_GUARD: Duration = Duration::from_secs(10);

/// A clock the test moves by hand, in whole seconds.
fn manual_clock() -> (Clock, Arc<AtomicU64>) {
    let secs = Arc::new(AtomicU64::new(0));
    let read = secs.clone();
    let clock: Clock = Arc::new(move || Duration::from_secs(read.load(Ordering::Relaxed)));
    (clock, secs)
}

fn quota(max_conns: usize, budget: u64) -> (Arc<VmQuota>, Arc<AtomicU64>) {
    let (clock, secs) = manual_clock();
    (Arc::new(VmQuota::new(max_conns, budget, clock)), secs)
}

#[test]
fn connection_cap_is_per_vm_and_slots_release_on_drop() {
    let (q, _) = quota(2, u64::MAX);
    let held = [q.try_acquire("A").unwrap(), q.try_acquire("A").unwrap()];
    assert_eq!(q.try_acquire("A").err(), Some(VM_CONNECTION_CAP));
    assert!(q.try_acquire("B").is_ok());
    drop(held);
    assert!(q.try_acquire("A").is_ok());
}

#[test]
fn spent_budget_refuses_new_slots_for_that_vm_only() {
    let (q, _) = quota(4, 10);
    let slot = q.try_acquire("A").unwrap();
    assert!(slot.charge(10), "reaching the budget is not crossing it");
    assert!(!slot.charge(1), "crossing the budget");
    assert_eq!(q.try_acquire("A").err(), Some(VM_BYTE_BUDGET));
    assert!(q.try_acquire("B").is_ok());
}

#[test]
fn bytes_older_than_the_window_stop_counting() {
    let (q, secs) = quota(4, 10);
    assert!(q.try_acquire("A").unwrap().charge(10));
    secs.store(23 * HOUR, Ordering::Relaxed);
    assert_eq!(q.try_acquire("A").err(), Some(VM_BYTE_BUDGET));
    secs.store(24 * HOUR, Ordering::Relaxed);
    let slot = q.try_acquire("A").unwrap();
    assert!(slot.charge(10));
}

#[test]
fn idle_entries_are_pruned() {
    let (q, secs) = quota(4, 10);
    drop(q.try_acquire("A").unwrap());
    assert_eq!(q.tracked(), 0, "no conns and no bytes");
    let held = q.try_acquire("B").unwrap();
    assert!(q.try_acquire("C").unwrap().charge(1));
    assert_eq!(q.tracked(), 2);
    secs.store(24 * HOUR, Ordering::Relaxed);
    let _other = q.try_acquire("D").unwrap();
    assert_eq!(q.tracked(), 2, "C's bytes expired; B still holds a slot");
    drop(held);
    assert_eq!(q.tracked(), 1);
}

#[test]
fn per_vm_limits_parse_with_defaults_and_reject_malformed() {
    let cfg = VmConfig::from_vars(|_| None).unwrap();
    assert_eq!(cfg.max_conns_per_vm, DEFAULT_MAX_CONNS_PER_VM);
    assert_eq!(cfg.daily_bytes_per_vm, DEFAULT_DAILY_BYTES_PER_VM);
    let set = |k: &str| match k {
        VM_MAX_CONNS_PER_VM_ENV => Some("8".to_owned()),
        VM_DAILY_BYTES_ENV => Some("1024".to_owned()),
        _ => None,
    };
    let cfg = VmConfig::from_vars(set).unwrap();
    assert_eq!((cfg.max_conns_per_vm, cfg.daily_bytes_per_vm), (8, 1024));
    for key in [VM_MAX_CONNS_PER_VM_ENV, VM_DAILY_BYTES_ENV] {
        for bad in ["0", "-1", "abc", ""] {
            let get = |k: &str| (k == key).then(|| bad.to_owned());
            assert!(VmConfig::from_vars(get).is_err(), "{key}={bad:?}");
        }
    }
}

/// Proxy whose VM path dials `route` for [`UP`].
async fn harness(route: SocketAddr, tweak: impl FnOnce(&mut ProxyConfig)) -> Harness {
    let (upstream, log) = fake_server(default_reply).await;
    launch(upstream, log, true, move |c| {
        c.lookup = MapLookup::of(&[(UP, PUBLIC_IP)]);
        c.vm_test_route = Some((UP.into(), route));
        tweak(c);
    })
    .await
}

async fn echo_server() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            tokio::spawn(async move {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    addr
}

/// An address that refuses connections.
async fn dead_addr() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    listener.local_addr().unwrap()
}

fn get_from(vm: &str) -> String {
    format!("MAGNET-VM 1 {vm}\r\nGET http://{UP}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
}

fn connect_from(vm: &str) -> String {
    let t = format!("{UP}:443");
    format!("MAGNET-VM 1 {vm}\r\nCONNECT {t} HTTP/1.1\r\nHost: {t}\r\nConnection: close\r\n\r\n")
}

/// Sends a CONNECT from `vm` and returns the open stream and the response head.
async fn open_tunnel(proxy: SocketAddr, vm: &str) -> (TcpStream, String) {
    let mut s = TcpStream::connect(proxy).await.unwrap();
    let req = format!("MAGNET-VM 1 {vm}\r\nCONNECT {UP}:443 HTTP/1.1\r\nHost: {UP}:443\r\n\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(s.read_u8().await.unwrap());
    }
    (s, String::from_utf8(head).unwrap())
}

#[tokio::test]
async fn connection_cap_refuses_one_vm_with_503_not_others() {
    let h = harness(echo_server().await, |c| c.vm.max_conns_per_vm = 1).await;
    let (_held, head) = open_tunnel(h.vm, "VMA").await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    for req in [connect_from("VMA"), get_from("VMA")] {
        let (status, text) = raw(h.vm, &req).await;
        assert_eq!(status, 503, "{text}");
        assert!(text.contains(r#"{"reason":"vm_connection_cap"}"#), "{text}");
    }
    let (_other, head) = open_tunnel(h.vm, "VMB").await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
}

#[tokio::test]
async fn slots_are_released_after_close_and_errors() {
    let (upstream, _log) = fake_server(default_reply).await;
    let h = harness(upstream, |c| c.vm.max_conns_per_vm = 1).await;
    for _ in 0..2 {
        assert_eq!(raw(h.vm, &get_from("VMA")).await.0, 200);
    }
    let (mut s, head) = open_tunnel(h.vm, "VMA").await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    s.shutdown().await.unwrap();
    let _ = s.read_to_end(&mut Vec::new()).await;
    assert_eq!(raw(h.vm, &get_from("VMA")).await.0, 200);
    let dead = harness(dead_addr().await, |c| c.vm.max_conns_per_vm = 1).await;
    for req in [connect_from("VMA"), get_from("VMA")]
        .iter()
        .cycle()
        .take(4)
    {
        let (status, text) = raw(dead.vm, req).await;
        assert_eq!(status, 502, "{text}");
    }
}

#[tokio::test]
async fn tunnel_crossing_budget_is_cut_then_vm_gets_429() {
    let h = harness(echo_server().await, |c| c.vm.daily_bytes_per_vm = 8).await;
    let (mut s, head) = open_tunnel(h.vm, "VMA").await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    s.write_all(b"ping").await.unwrap();
    let mut back = [0u8; 4];
    s.read_exact(&mut back).await.unwrap();
    s.write_all(b"pong").await.unwrap();
    let mut rest = Vec::new();
    let read = tokio::time::timeout(CUT_GUARD, s.read_to_end(&mut rest)).await;
    assert!(read.is_ok(), "tunnel was not cut");
    assert!(
        rest.is_empty(),
        "bytes past the budget were relayed: {rest:?}"
    );
    for req in [connect_from("VMA"), get_from("VMA")] {
        let (status, text) = raw(h.vm, &req).await;
        assert_eq!(status, 429, "{text}");
        assert!(text.contains(r#"{"reason":"vm_byte_budget"}"#), "{text}");
    }
    let (_other, head) = open_tunnel(h.vm, "VMB").await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
}

#[tokio::test]
async fn plain_body_crossing_budget_is_cut_then_vm_gets_429() {
    let body = "0123456789";
    let (upstream, _log) = fake_server(move |_: &str| http_response("200 OK", "", body)).await;
    let h = harness(upstream, |c| c.vm.daily_bytes_per_vm = 15).await;
    let (status, text) = raw(h.vm, &get_from("VMA")).await;
    assert!(status == 200 && text.ends_with(body), "{text}");
    // 10 more bytes cross the 15-byte budget: the body ends in a body error
    // (hyper may abort before the head is flushed), never a clean relay.
    let (_, text) = raw(h.vm, &get_from("VMA")).await;
    assert!(!text.contains(body) && !text.contains("reason"), "{text}");
    let (status, text) = raw(h.vm, &get_from("VMA")).await;
    assert_eq!(status, 429, "{text}");
    assert!(text.contains(r#"{"reason":"vm_byte_budget"}"#), "{text}");
    let (status, text) = raw(h.vm, &get_from("VMB")).await;
    assert!(status == 200 && text.ends_with(body), "{text}");
}

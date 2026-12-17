//! `post_restore.rs`: the clock resync after an injected skew (forward past the sync's wake gap,
//! small, backward), the leaf certificate's state against the synced clock (valid, expiring,
//! expired, not yet valid, garbage, missing), the relay reset and the sync wake, and
//! `PostRestore` behind the real mTLS listener.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::{IdentityState as PbIdentityState, PostRestoreRequest};
use rcgen::{CertificateParams, KeyPair};
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};

use crate::api::DesktopService;
use crate::clock::{ClockError, WakeHandle, CLOCK_FLOOR_UNIX_NANOS, NANOS_PER_SEC};
use crate::desktop::{DesktopConfig, DesktopManager};
use crate::host::{FakeHost, Host};
use crate::keys::TrustedKeys;
use crate::keys_tests::cfg;
use crate::post_restore::{
    identity_of, post_restore, read_identity, Identity, IdentityState, Targets,
    IDENTITY_RENEWAL_MARGIN,
};
use crate::relay::{serve_with_reset, NoHead, RelayReset, RelayTarget};
use crate::sync::WAKE_GAP;
use crate::token::Ledger;
use crate::vsock::TcpDial;

/// The guest clock as a 30-day-old snapshot left it.
const GUEST: i64 = CLOCK_FLOOR_UNIX_NANOS + 3_600 * NANOS_PER_SEC;
/// The host clock 30 days later.
const HOST: i64 = GUEST + 30 * DAY * NANOS_PER_SEC;
const DAY: i64 = 24 * 3_600;
const RUNTIME: &str = "spiffe://magnet.local/computer-runtime";
/// Guard against a hang; every wait below ends on an event long before it.
const WAIT: Duration = Duration::from_secs(10);

fn secs(nanos: i64) -> i64 {
    nanos / NANOS_PER_SEC
}

fn nanos(d: Duration) -> i64 {
    i64::try_from(d.as_nanos()).unwrap()
}

/// A self-signed leaf valid from `not_before` to `not_after` (seconds since the Unix epoch).
fn leaf(not_before: i64, not_after: i64) -> String {
    let at = |s: i64| rcgen::date_time_ymd(1970, 1, 1) + Duration::from_secs(s.unsigned_abs());
    let mut params = CertificateParams::new(vec![TEST_DNS_NAME.to_string()]).unwrap();
    params.not_before = at(not_before);
    params.not_after = at(not_after);
    let key = KeyPair::generate().unwrap();
    params.self_signed(&key).unwrap().pem()
}

/// A leaf minted 30 days before `HOST` that expires `left` seconds after `HOST` (negative: ago).
fn leaf_expiring_in(left: i64) -> String {
    leaf(secs(HOST) - 30 * DAY, secs(HOST) + left)
}

fn guest() -> FakeHost {
    let host = FakeHost::new();
    host.set_clock(GUEST);
    host
}

/// Whether a wake pull is waiting on `wakes`.
async fn woken(wakes: &WakeHandle) -> bool {
    tokio::time::timeout(Duration::ZERO, wakes.woken())
        .await
        .is_ok()
}

/// `pem` written to a file in `dir`.
fn cert_file(dir: &tempfile::TempDir, pem: &str) -> PathBuf {
    let path = dir.path().join("leaf.pem");
    std::fs::write(&path, pem).unwrap();
    path
}

fn targets<'a>(
    host: &'a FakeHost,
    wakes: &'a WakeHandle,
    relay: &'a RelayReset,
    cert: Option<&'a Path>,
) -> Targets<'a> {
    Targets {
        host,
        wakes,
        relay,
        cert,
    }
}

#[tokio::test]
async fn a_month_forward_skew_sets_the_clock_wakes_the_sync_and_checks_the_leaf() {
    let dir = tempfile::tempdir().unwrap();
    let cert = cert_file(&dir, &leaf_expiring_in(10 * DAY));
    let (host, wakes, relay) = (guest(), WakeHandle::default(), RelayReset::default());
    let out = post_restore(targets(&host, &wakes, &relay, Some(&cert)), HOST).unwrap();
    assert!(out.clock.applied);
    assert_eq!(out.clock.previous_unix_nanos, GUEST);
    assert_eq!(host.clock_sets(), [HOST]);
    assert_eq!(host.realtime_nanos(), HOST);
    assert_eq!(out.identity.state, IdentityState::Valid);
    assert_eq!(out.identity.not_after_unix, secs(HOST) + 10 * DAY);
    assert_eq!(out.relay_connections_reset, 0);
    assert!(out.sync_woken);
    assert!(woken(&wakes).await);
}

/// A step `SetClock` alone would not wake the sync for (small, or backward) still wakes it: the
/// sync's channel crossed the restore too.
#[tokio::test]
async fn a_small_or_backward_skew_still_wakes_the_sync() {
    let small = GUEST + nanos(WAKE_GAP);
    let backward = GUEST - nanos(WAKE_GAP) * 10;
    let unchanged = GUEST;
    for (host_now, applied) in [(small, true), (backward, true), (unchanged, false)] {
        let (host, wakes, relay) = (guest(), WakeHandle::default(), RelayReset::default());
        let out = post_restore(targets(&host, &wakes, &relay, None), host_now).unwrap();
        assert_eq!(out.clock.applied, applied, "{host_now}");
        assert!(out.sync_woken, "{host_now}");
        assert!(woken(&wakes).await, "{host_now}");
    }
}

/// A clock that cannot be set stops the hook: the leaf is not checked, nothing is reset and the
/// sync is not woken.
#[tokio::test]
async fn a_clock_below_the_floor_does_nothing_else() {
    let (host, wakes, relay) = (guest(), WakeHandle::default(), RelayReset::default());
    let err = post_restore(targets(&host, &wakes, &relay, None), 0).unwrap_err();
    assert!(matches!(err, ClockError::BelowFloor));
    assert_eq!(host.clock_sets(), Vec::<i64>::new());
    assert!(!woken(&wakes).await);
}

#[test]
fn the_leaf_is_judged_against_the_synced_clock() {
    let margin = i64::try_from(IDENTITY_RENEWAL_MARGIN.as_secs()).unwrap();
    for (left, want) in [
        (10 * DAY, IdentityState::Valid),
        (margin + 1, IdentityState::Valid),
        (margin, IdentityState::Expiring),
        (3_600, IdentityState::Expiring),
        (0, IdentityState::Expired),
        (-DAY, IdentityState::Expired),
    ] {
        let pem = leaf_expiring_in(left);
        let got = identity_of(pem.as_bytes(), HOST);
        assert_eq!(got.state, want, "{left}");
        assert_eq!(got.not_after_unix, secs(HOST) + left, "{left}");
    }
    // The same leaf looked at with the snapshot's stale clock still seems valid: the clock is set
    // first for exactly this reason.
    let expired = leaf_expiring_in(-DAY);
    assert_eq!(
        identity_of(expired.as_bytes(), GUEST).state,
        IdentityState::Valid
    );
}

#[test]
fn a_leaf_not_valid_yet_is_expired() {
    let pem = leaf(secs(HOST) + DAY, secs(HOST) + 30 * DAY);
    assert_eq!(
        identity_of(pem.as_bytes(), HOST).state,
        IdentityState::Expired
    );
}

#[test]
fn garbage_or_a_missing_file_is_unreadable_not_fatal() {
    let unreadable = Identity {
        state: IdentityState::Unreadable,
        not_after_unix: 0,
    };
    let bad = "-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydA==\n-----END CERTIFICATE-----\n";
    for pem in ["", "not a pem", bad] {
        assert_eq!(identity_of(pem.as_bytes(), HOST), unreadable, "{pem}");
    }
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("nope.pem");
    assert_eq!(read_identity(Some(&missing), HOST), unreadable);
    assert_eq!(read_identity(None, HOST), unreadable);
}

#[tokio::test]
async fn an_expired_or_garbage_leaf_does_not_stop_the_hook() {
    let dir = tempfile::tempdir().unwrap();
    for (pem, want) in [
        (leaf_expiring_in(-DAY), IdentityState::Expired),
        (leaf_expiring_in(DAY), IdentityState::Expiring),
        ("garbage".to_string(), IdentityState::Unreadable),
    ] {
        let cert = cert_file(&dir, &pem);
        let (host, wakes, relay) = (guest(), WakeHandle::default(), RelayReset::default());
        let out = post_restore(targets(&host, &wakes, &relay, Some(&cert)), HOST).unwrap();
        assert_eq!(out.identity.state, want);
        assert!(out.clock.applied);
        assert!(woken(&wakes).await);
    }
}

/// A TCP target that echoes every connection.
async fn echo() -> std::net::SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            tokio::spawn(async move {
                let (mut r, mut w) = sock.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    addr
}

/// A relay to an echo target whose connections `reset` tracks, and its address.
async fn tracked_relay(reset: &RelayReset) -> std::net::SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let target = RelayTarget {
        name: "test",
        dial: Arc::new(TcpDial(echo().await)),
        head: Arc::new(NoHead),
    };
    let serve = serve_with_reset(target, listener, 8, reset.clone(), std::future::pending());
    tokio::spawn(serve);
    addr
}

async fn echoed(sock: &mut TcpStream) {
    sock.write_all(b"x").await.unwrap();
    let mut back = [0u8; 1];
    tokio::time::timeout(WAIT, sock.read_exact(&mut back))
        .await
        .expect("no echo")
        .unwrap();
}

#[tokio::test]
async fn the_hook_closes_the_relayed_connections_and_the_relay_goes_on() {
    let reset = RelayReset::default();
    let addr = tracked_relay(&reset).await;
    let mut conns = Vec::new();
    for _ in 0..3 {
        let mut sock = TcpStream::connect(addr).await.unwrap();
        echoed(&mut sock).await;
        conns.push(sock);
    }
    let (host, wakes) = (guest(), WakeHandle::default());
    let out = post_restore(targets(&host, &wakes, &reset, None), HOST).unwrap();
    assert_eq!(out.relay_connections_reset, 3);
    for sock in &mut conns {
        let mut buf = [0u8; 1];
        let read = tokio::time::timeout(WAIT, sock.read(&mut buf)).await;
        assert!(matches!(read.expect("still open"), Ok(0) | Err(_)));
    }
    let mut next = TcpStream::connect(addr).await.unwrap();
    echoed(&mut next).await;
    // Idempotent: a second run finds only the connection opened since.
    let again = post_restore(targets(&host, &wakes, &reset, None), HOST).unwrap();
    assert!(!again.clock.applied);
    assert_eq!(again.relay_connections_reset, 1);
}

async fn serve(ca: &TestCa, host: Arc<FakeHost>, wakes: WakeHandle, cert: PathBuf) -> u16 {
    let manager = Arc::new(DesktopManager::new(
        Arc::new(FakeHost::new()),
        DesktopConfig::default(),
    ));
    let keys = Arc::new(TrustedKeys::new(None));
    let service = DesktopService::new(manager, keys, Arc::new(Ledger::new()))
        .with_clock(host, wakes)
        .with_restore(RelayReset::default(), Some(cert));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::builder()
        .tls_config(cfg(ca, "spiffe://magnet.local/vm-daemon").server_tls())
        .unwrap()
        .add_service(service.into_server())
        .serve_with_incoming(TcpListenerStream::new(listener));
    tokio::spawn(server);
    port
}

fn client(ca: &TestCa, port: u16, uri: &str) -> DesktopClient<Channel> {
    let channel = Endpoint::from_shared(format!("https://{TEST_DNS_NAME}:{port}"))
        .unwrap()
        .tls_config(cfg(ca, uri).client_tls(TEST_DNS_NAME))
        .unwrap()
        .connect_lazy();
    DesktopClient::new(channel)
}

#[tokio::test]
async fn only_the_runtime_runs_the_hook_and_an_expired_leaf_is_reported() {
    let (ca, host, wakes) = (TestCa::new(), Arc::new(guest()), WakeHandle::default());
    let dir = tempfile::tempdir().unwrap();
    let cert = cert_file(&dir, &leaf_expiring_in(-DAY));
    let port = serve(&ca, host.clone(), wakes.clone(), cert).await;
    let ask = PostRestoreRequest { unix_nanos: HOST };

    let mut other = client(&ca, port, "spiffe://magnet.local/platform-api");
    let refused = other.post_restore(ask).await.unwrap_err();
    assert_eq!(refused.code(), tonic::Code::PermissionDenied);
    assert_eq!(host.clock_sets(), Vec::<i64>::new());
    assert!(!woken(&wakes).await);

    let mut runtime = client(&ca, port, RUNTIME);
    let bad = runtime
        .post_restore(PostRestoreRequest { unix_nanos: 0 })
        .await;
    assert_eq!(bad.unwrap_err().code(), tonic::Code::InvalidArgument);
    assert!(!woken(&wakes).await);

    let answer = runtime.post_restore(ask).await.unwrap().into_inner();
    assert_eq!(
        (answer.previous_unix_nanos, answer.clock_applied),
        (GUEST, true)
    );
    assert_eq!(answer.identity(), PbIdentityState::Expired);
    assert_eq!(answer.identity_not_after_unix, secs(HOST) - DAY);
    assert_eq!(answer.relay_connections_reset, 0);
    assert!(answer.sync_woken);
    assert_eq!(host.clock_sets(), [HOST]);
    assert!(woken(&wakes).await);
}

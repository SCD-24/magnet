//! `clock.rs`: when the guest clock is set from the host's, the sync wake after a forward step,
//! the values refused, and `SetClock` behind the real mTLS listener.

use std::sync::Arc;
use std::time::Duration;

use guard_proto::vmdaemon::v1::desktop_client::DesktopClient;
use guard_proto::vmdaemon::v1::SetClockRequest;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Endpoint, Server};

use crate::api::DesktopService;
use crate::clock::{
    set_clock, ClockError, ClockSet, WakeHandle, CLOCK_FLOOR_UNIX_NANOS, CLOCK_SET_THRESHOLD,
    NANOS_PER_SEC,
};
use crate::desktop::{DesktopConfig, DesktopManager};
use crate::host::{FakeHost, Host};
use crate::keys::TrustedKeys;
use crate::keys_tests::cfg;
use crate::sync::WAKE_GAP;
use crate::token::Ledger;

/// The guest clock as a snapshot left it.
const GUEST: i64 = CLOCK_FLOOR_UNIX_NANOS + 3_600 * NANOS_PER_SEC;
const RUNTIME: &str = "spiffe://magnet.local/computer-runtime";

fn nanos(d: Duration) -> i64 {
    i64::try_from(d.as_nanos()).unwrap()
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

#[tokio::test]
async fn a_host_clock_within_the_threshold_leaves_the_guest_clock_alone() {
    let (host, wakes) = (guest(), WakeHandle::default());
    for host_now in [
        GUEST,
        GUEST + nanos(CLOCK_SET_THRESHOLD),
        GUEST - nanos(CLOCK_SET_THRESHOLD),
    ] {
        let out = set_clock(&host, &wakes, host_now).unwrap();
        assert_eq!(
            out,
            ClockSet {
                previous_unix_nanos: GUEST,
                applied: false
            }
        );
    }
    assert_eq!(host.clock_sets(), Vec::<i64>::new());
    assert!(!woken(&wakes).await);
}

#[tokio::test]
async fn a_forward_step_past_the_wake_gap_sets_the_clock_and_wakes_the_sync() {
    let (host, wakes) = (guest(), WakeHandle::default());
    let host_now = GUEST + nanos(WAKE_GAP) + 1;
    let out = set_clock(&host, &wakes, host_now).unwrap();
    assert!(out.applied);
    assert_eq!(out.previous_unix_nanos, GUEST);
    assert_eq!(host.clock_sets(), [host_now]);
    assert_eq!(host.realtime_nanos(), host_now);
    assert!(woken(&wakes).await);
}

#[tokio::test]
async fn a_forward_step_within_the_wake_gap_sets_the_clock_without_a_wake() {
    let (host, wakes) = (guest(), WakeHandle::default());
    let host_now = GUEST + nanos(WAKE_GAP);
    assert!(set_clock(&host, &wakes, host_now).unwrap().applied);
    assert_eq!(host.clock_sets(), [host_now]);
    assert!(!woken(&wakes).await);
}

#[tokio::test]
async fn a_backward_step_sets_the_clock_without_a_wake() {
    let (host, wakes) = (guest(), WakeHandle::default());
    let host_now = GUEST - nanos(WAKE_GAP) * 10;
    assert!(set_clock(&host, &wakes, host_now).unwrap().applied);
    assert_eq!(host.clock_sets(), [host_now]);
    assert!(!woken(&wakes).await);
}

#[tokio::test]
async fn zero_negative_and_below_sanity_floor_times_are_refused_and_never_set() {
    let (host, wakes) = (guest(), WakeHandle::default());
    for host_now in [0, -1, CLOCK_FLOOR_UNIX_NANOS - 1] {
        let err = set_clock(&host, &wakes, host_now).unwrap_err();
        assert!(matches!(err, ClockError::BelowFloor), "{host_now}");
    }
    assert!(set_clock(&host, &wakes, CLOCK_FLOOR_UNIX_NANOS).is_ok());
    assert_eq!(host.clock_sets(), [CLOCK_FLOOR_UNIX_NANOS]);
}

#[tokio::test]
async fn a_host_that_cannot_set_the_clock_is_an_error_without_a_wake() {
    struct Fixed;
    #[async_trait::async_trait]
    impl Host for Fixed {
        async fn run(
            &self,
            _: &crate::host::Cmd,
        ) -> Result<crate::host::Output, crate::host::HostError> {
            unreachable!()
        }
        async fn run_limited(
            &self,
            _: &crate::host::Cmd,
            _: &crate::host::Limits,
        ) -> Result<crate::host::Limited, crate::host::HostError> {
            unreachable!()
        }
        fn exists(&self, _: &str) -> bool {
            false
        }
        fn realtime_nanos(&self) -> i64 {
            GUEST
        }
    }
    let wakes = WakeHandle::default();
    let err = set_clock(&Fixed, &wakes, GUEST + nanos(WAKE_GAP) * 10).unwrap_err();
    assert!(matches!(err, ClockError::Host(_)));
    assert!(!woken(&wakes).await);
}

async fn serve(ca: &TestCa, host: Arc<FakeHost>, wakes: WakeHandle) -> u16 {
    let manager = Arc::new(DesktopManager::new(
        Arc::new(FakeHost::new()),
        DesktopConfig::default(),
    ));
    let keys = Arc::new(TrustedKeys::new(None));
    let service =
        DesktopService::new(manager, keys, Arc::new(Ledger::new())).with_clock(host, wakes);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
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
async fn only_the_runtime_sets_the_clock_and_a_bad_value_is_invalid_argument() {
    let (ca, host, wakes) = (TestCa::new(), Arc::new(guest()), WakeHandle::default());
    let port = serve(&ca, host.clone(), wakes.clone()).await;
    let host_now = GUEST + nanos(WAKE_GAP) * 10;
    let ask = SetClockRequest {
        unix_nanos: host_now,
    };
    let mut other = client(&ca, port, "spiffe://magnet.local/platform-api");
    let refused = other.set_clock(ask).await.unwrap_err();
    assert_eq!(refused.code(), tonic::Code::PermissionDenied);
    assert_eq!(host.clock_sets(), Vec::<i64>::new());

    let mut runtime = client(&ca, port, RUNTIME);
    let bad = runtime.set_clock(SetClockRequest { unix_nanos: 0 }).await;
    assert_eq!(bad.unwrap_err().code(), tonic::Code::InvalidArgument);
    let answer = runtime.set_clock(ask).await.unwrap().into_inner();
    assert_eq!((answer.previous_unix_nanos, answer.applied), (GUEST, true));
    assert_eq!(host.clock_sets(), [host_now]);
    assert!(woken(&wakes).await);
}

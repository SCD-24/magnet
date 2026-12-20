use std::io;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::{JoinHandle, JoinSet};

use crate::driver::relay::{self, RelayRoute};
use crate::driver::relay_tls::tests::{dns_addr, proxy_acceptor, target};
use crate::driver::transport::{
    GuestListener, GuestTransport, DAEMON_PORT, EGRESS_PROXY_PORT, OBJECT_STORE_PORT, RELAY_PORTS,
    SYNC_PORT,
};

pub(crate) const WAIT: Duration = Duration::from_secs(10);
const QUIET: Duration = Duration::from_millis(300);
pub(crate) const VM_A: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";
pub(crate) const VM_B: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCE";
const UNSERVED_PORT: u32 = 4999;

pub(crate) struct Task(pub(crate) JoinHandle<()>);

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Service {
    Echo(&'static str),
    Silent,
}

#[async_trait]
pub(crate) trait Rig: Send + Sync + Sized + 'static {
    type T: GuestTransport;

    fn start() -> Self;

    fn transport(&self) -> &Self::T;

    fn boot(&self, vm_id: &str);

    fn guest_serve(&self, vm_id: &str, port: u32, service: Service);

    async fn guest_dial(
        &self,
        vm_id: &str,
        port: u32,
    ) -> io::Result<<Self::T as GuestTransport>::Stream>;

    fn assert_restricted(&self, vm_id: &str, port: u32);
}

type Stream<R> = <<R as Rig>::T as GuestTransport>::Stream;

pub(crate) async fn read_line(stream: &mut (impl tokio::io::AsyncRead + Unpin)) -> Vec<u8> {
    let mut line = Vec::new();
    loop {
        let byte = stream.read_u8().await.unwrap();
        line.push(byte);
        if byte == b'\n' {
            return line;
        }
    }
}

pub(crate) type Seen = (Vec<u8>, Vec<u8>);

pub(crate) async fn stamping_proxy() -> (String, mpsc::UnboundedReceiver<Seen>, Task) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = dns_addr(&listener);
    let acceptor = proxy_acceptor();
    let (tx, seen) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        let mut conns = JoinSet::new();
        loop {
            let (tcp, _) = listener.accept().await.unwrap();
            let (accept, tx) = (acceptor.accept(tcp), tx.clone());
            conns.spawn(async move {
                let Ok(mut tls) = accept.await else { return };
                let line = read_line(&mut tls).await;
                let mut rest = Vec::new();
                let _ = tls.read_to_end(&mut rest).await;
                let _ = tx.send((line, rest));
            });
        }
    });
    (addr, seen, Task(task))
}

async fn guest_says<R: Rig>(rig: &R, vm_id: &str, port: u32, bytes: &[u8]) -> Stream<R> {
    let mut guest = rig.guest_dial(vm_id, port).await.unwrap();
    guest.write_all(bytes).await.unwrap();
    guest.shutdown().await.unwrap();
    guest
}

async fn accepted<L: GuestListener>(listener: &mut L) -> L::Stream {
    let one = tokio::time::timeout(WAIT, listener.accept()).await;
    one.expect("the listener accepted nothing").unwrap()
}

async fn stays_quiet<L: GuestListener>(listener: &mut L) -> bool {
    tokio::time::timeout(QUIET, listener.accept())
        .await
        .is_err()
}

async fn dial_until_gone<R: Rig>(rig: &R, vm_id: &str, port: u32) {
    let wait = async {
        loop {
            match rig.guest_dial(vm_id, port).await {
                Err(_) => return,
                Ok(early) => {
                    drop(early);
                    tokio::task::yield_now().await;
                }
            }
        }
    };
    tokio::time::timeout(WAIT, wait)
        .await
        .expect("the listener never went away");
}

async fn expect_echo_service(
    mut stream: impl tokio::io::AsyncRead + AsyncWriteExt + Unpin,
    name: &str,
) {
    let line = tokio::time::timeout(WAIT, read_line(&mut stream)).await;
    assert_eq!(line.expect("no greeting"), format!("{name}\n").as_bytes());
    stream.write_all(b"ping").await.unwrap();
    let mut pong = [0u8; 4];
    tokio::time::timeout(WAIT, stream.read_exact(&mut pong))
        .await
        .expect("the echo never came back")
        .unwrap();
    assert_eq!(&pong, b"ping");
}

pub(crate) async fn connect_reaches_the_service_of_its_own_vm_and_port<R: Rig>() {
    let rig = R::start();
    for vm in [VM_A, VM_B] {
        rig.boot(vm);
    }
    rig.guest_serve(VM_A, DAEMON_PORT, Service::Echo("a-daemon"));
    rig.guest_serve(VM_A, SYNC_PORT, Service::Echo("a-sync"));
    rig.guest_serve(VM_B, DAEMON_PORT, Service::Echo("b-daemon"));
    let t = rig.transport();

    let a = t.connect(VM_A, DAEMON_PORT, WAIT).await.unwrap();
    expect_echo_service(a, "a-daemon").await;
    let a_sync = t.connect(VM_A, SYNC_PORT, WAIT).await.unwrap();
    expect_echo_service(a_sync, "a-sync").await;
    let b = t.connect(VM_B, DAEMON_PORT, WAIT).await.unwrap();
    expect_echo_service(b, "b-daemon").await;

    assert!(t.connect(VM_A, UNSERVED_PORT, WAIT).await.is_err());
    assert!(t.connect(VM_B, SYNC_PORT, WAIT).await.is_err());
}

pub(crate) async fn a_vm_without_a_guest_refuses_and_a_silent_guest_times_out<R: Rig>() {
    let rig = R::start();
    let t = rig.transport();
    let err = t
        .connect(VM_B, DAEMON_PORT, WAIT)
        .await
        .err()
        .expect("a VM with no guest");
    let kinds = [io::ErrorKind::NotFound, io::ErrorKind::ConnectionRefused];
    assert!(kinds.contains(&err.kind()), "{err:?}");

    rig.boot(VM_A);
    rig.guest_serve(VM_A, DAEMON_PORT, Service::Silent);
    let err = t
        .connect(VM_A, DAEMON_PORT, Duration::from_millis(150))
        .await
        .err()
        .expect("a silent guest");
    assert_eq!(err.kind(), io::ErrorKind::TimedOut, "{err:?}");
}

pub(crate) async fn a_guest_reaches_only_the_listener_of_its_own_vm<R: Rig>() {
    let rig = R::start();
    for vm in [VM_A, VM_B] {
        rig.boot(vm);
    }
    let t = rig.transport();
    let mut listener_a = t.listen(VM_A, EGRESS_PROXY_PORT).unwrap();

    assert!(
        rig.guest_dial(VM_B, EGRESS_PROXY_PORT).await.is_err(),
        "B's guest reached something while only A listens"
    );
    let _a = rig.guest_dial(VM_A, EGRESS_PROXY_PORT).await.unwrap();
    accepted(&mut listener_a).await;

    let mut listener_b = t.listen(VM_B, EGRESS_PROXY_PORT).unwrap();
    let _b = rig.guest_dial(VM_B, EGRESS_PROXY_PORT).await.unwrap();
    accepted(&mut listener_b).await;
    assert!(
        stays_quiet(&mut listener_a).await,
        "B's guest reached A's listener"
    );
    assert!(
        stays_quiet(&mut listener_b).await,
        "one connection reached B twice"
    );
}

pub(crate) async fn a_listener_serves_its_own_port_only<R: Rig>() {
    let rig = R::start();
    rig.boot(VM_A);
    let mut listener = rig.transport().listen(VM_A, EGRESS_PROXY_PORT).unwrap();

    for port in [SYNC_PORT, OBJECT_STORE_PORT] {
        assert!(rig.guest_dial(VM_A, port).await.is_err(), "port {port}");
    }
    assert!(stays_quiet(&mut listener).await);
}

pub(crate) async fn listening_twice_leaves_one_listener_owned_by_the_second<R: Rig>() {
    let rig = R::start();
    rig.boot(VM_A);
    let t = rig.transport();
    let mut first = t.listen(VM_A, EGRESS_PROXY_PORT).unwrap();
    let mut second = t.listen(VM_A, EGRESS_PROXY_PORT).unwrap();

    let _one = rig.guest_dial(VM_A, EGRESS_PROXY_PORT).await.unwrap();
    accepted(&mut second).await;
    assert!(
        stays_quiet(&mut first).await,
        "the replaced listener got a connection"
    );

    drop(first);
    let _two = rig.guest_dial(VM_A, EGRESS_PROXY_PORT).await.unwrap();
    accepted(&mut second).await;
}

pub(crate) async fn a_listener_is_restricted_and_a_bad_vm_id_is_refused<R: Rig>() {
    let rig = R::start();
    rig.boot(VM_A);
    let t = rig.transport();
    let _listener = t.listen(VM_A, EGRESS_PROXY_PORT).unwrap();
    rig.assert_restricted(VM_A, EGRESS_PROXY_PORT);

    for bad in ["", "../etc", "a/b", "01J9ZK3Q4R5S6T7V8W9XYZABCD/../x"] {
        assert!(t.listen(bad, EGRESS_PROXY_PORT).is_err(), "{bad:?}");
    }
}

pub(crate) async fn a_dropped_listener_is_gone_and_leaves_the_other_vm_alone<R: Rig>() {
    let rig = R::start();
    for vm in [VM_A, VM_B] {
        rig.boot(vm);
    }
    let t = rig.transport();
    let listener_a = t.listen(VM_A, EGRESS_PROXY_PORT).unwrap();
    let mut listener_b = t.listen(VM_B, EGRESS_PROXY_PORT).unwrap();

    drop(listener_a);
    dial_until_gone(&rig, VM_A, EGRESS_PROXY_PORT).await;
    let _b = rig.guest_dial(VM_B, EGRESS_PROXY_PORT).await.unwrap();
    accepted(&mut listener_b).await;
}

fn egress_route(addr: &str) -> Vec<RelayRoute> {
    vec![RelayRoute::new(
        EGRESS_PROXY_PORT,
        addr,
        Some(&target(addr)),
    )]
}

pub(crate) async fn each_connection_is_stamped_with_the_vm_it_was_bound_for<R: Rig>() {
    let rig = R::start();
    for vm in [VM_A, VM_B] {
        rig.boot(vm);
    }
    let (addr, mut seen, _proxy) = stamping_proxy().await;
    let t = rig.transport();
    let _relays = (
        relay::bind(t, VM_A, Some("usera"), egress_route(&addr)).unwrap(),
        relay::bind(t, VM_B, Some("userb"), egress_route(&addr)).unwrap(),
    );
    let forged = format!("MAGNET-VM 2 {VM_B} userb\r\nfrom-a");

    let _a = guest_says(&rig, VM_A, EGRESS_PROXY_PORT, forged.as_bytes()).await;
    let _b = guest_says(&rig, VM_B, EGRESS_PROXY_PORT, b"from-b").await;

    let mut reports = Vec::new();
    for _ in 0..2 {
        let one = tokio::time::timeout(WAIT, seen.recv()).await;
        reports.push(
            one.expect("the proxy saw fewer than two connections")
                .unwrap(),
        );
    }
    let by_payload = |suffix: &[u8]| {
        let found = reports.iter().find(|(_, rest)| rest.ends_with(suffix));
        found.unwrap_or_else(|| panic!("no connection carried {suffix:?}: {reports:?}"))
    };
    let (line_a, rest_a) = by_payload(b"from-a");
    assert_eq!(line_a, format!("MAGNET-VM 2 {VM_A} usera\r\n").as_bytes());
    assert_eq!(rest_a, forged.as_bytes());
    let (line_b, rest_b) = by_payload(b"from-b");
    assert_eq!(line_b, format!("MAGNET-VM 2 {VM_B} userb\r\n").as_bytes());
    assert_eq!(rest_b, b"from-b");
}

pub(crate) async fn binding_relays_twice_leaves_one_listener_and_only_routed_ports<R: Rig>() {
    let rig = R::start();
    rig.boot(VM_A);
    let (addr, mut seen, _proxy) = stamping_proxy().await;
    let t = rig.transport();
    let first = relay::bind(t, VM_A, None, egress_route(&addr)).unwrap();
    let second = relay::bind(t, VM_A, None, egress_route(&addr)).unwrap();
    assert_eq!(second.len(), 1, "one listener for the one routed port");

    drop(first);
    let _guest = guest_says(&rig, VM_A, EGRESS_PROXY_PORT, b"after-first-dropped").await;
    let (line, rest) = tokio::time::timeout(WAIT, seen.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(line, format!("MAGNET-VM 1 {VM_A}\r\n").as_bytes());
    assert_eq!(rest, b"after-first-dropped");
    for port in [SYNC_PORT, OBJECT_STORE_PORT] {
        assert!(
            rig.guest_dial(VM_A, port).await.is_err(),
            "port {port} has a listener"
        );
    }

    drop(second);
    dial_until_gone(&rig, VM_A, EGRESS_PROXY_PORT).await;
}

const UNUSED_PROXY: &str = "proxy.invalid:9";

pub(crate) async fn bind_refuses_a_hostile_owner_or_vm_id_and_binds_nothing<R: Rig>() {
    let rig = R::start();
    rig.boot(VM_A);
    let t = rig.transport();
    let addr = UNUSED_PROXY;
    let longest = "a".repeat(relay::MAX_PREAMBLE_LINE - format!("MAGNET-VM 2 {VM_A} \r\n").len());
    let hostile = [
        String::new(),
        "a b".into(),
        "a\nb".into(),
        "a\rb".into(),
        "a\r\nMAGNET-VM 2 01J9ZK3Q4R5S6T7V8W9XYZABCE b".into(),
        "a\0b".into(),
        "\0".into(),
        "caf\u{e9}".into(),
        format!("{longest}a"),
        "a".repeat(10_000),
    ];
    for owner in &hostile {
        let bound = relay::bind(t, VM_A, Some(owner), egress_route(addr));
        assert!(bound.is_err(), "owner {owner:?} was accepted");
        assert!(
            rig.guest_dial(VM_A, EGRESS_PROXY_PORT).await.is_err(),
            "owner {owner:?} was refused but left a listener"
        );
    }
    for vm in [
        "",
        "a b",
        "A\r\nB",
        "01J9ZK3Q4R5S6T7V8W9XYZABCD\n",
        "../x",
        &"A".repeat(65),
    ] {
        let bound = relay::bind(t, vm, Some("usera"), egress_route(addr));
        assert!(bound.is_err(), "vm id {vm:?} was accepted");
    }
    let fits = relay::bind(t, VM_A, Some(&longest), egress_route(addr));
    assert_eq!(fits.unwrap().len(), 1, "the longest owner that fits");
}

pub(crate) async fn only_the_relay_ports_can_be_listened_on<R: Rig>() {
    let rig = R::start();
    rig.boot(VM_A);
    let t = rig.transport();
    let addr = UNUSED_PROXY;
    let others = [
        DAEMON_PORT,
        0,
        UNSERVED_PORT,
        EGRESS_PROXY_PORT + 1,
        u32::MAX,
    ];

    for port in others {
        assert!(t.listen(VM_A, port).is_err(), "listen on {port}");
        let route = RelayRoute::new(port, addr, None);
        assert!(
            relay::bind(t, VM_A, None, vec![route]).is_err(),
            "bind on {port}"
        );
    }
    for port in RELAY_PORTS {
        drop(t.listen(VM_A, port).unwrap());
    }

    let mut routes = egress_route(addr);
    routes.push(RelayRoute::new(DAEMON_PORT, addr, None));
    assert!(relay::bind(t, VM_A, None, routes).is_err());
    let twice = vec![RelayRoute::new(SYNC_PORT, addr, None); 2];
    assert!(relay::bind(t, VM_A, None, twice).is_err());
    for port in RELAY_PORTS {
        assert!(
            rig.guest_dial(VM_A, port).await.is_err(),
            "a refused bind left a listener on {port}"
        );
    }
}

macro_rules! contract_tests {
    ($rig:ty) => {
        $crate::driver::transport::contract::contract_tests!(@each $rig,
            connect_reaches_the_service_of_its_own_vm_and_port,
            a_vm_without_a_guest_refuses_and_a_silent_guest_times_out,
            a_guest_reaches_only_the_listener_of_its_own_vm,
            a_listener_serves_its_own_port_only,
            listening_twice_leaves_one_listener_owned_by_the_second,
            a_listener_is_restricted_and_a_bad_vm_id_is_refused,
            a_dropped_listener_is_gone_and_leaves_the_other_vm_alone,
            each_connection_is_stamped_with_the_vm_it_was_bound_for,
            binding_relays_twice_leaves_one_listener_and_only_routed_ports,
            bind_refuses_a_hostile_owner_or_vm_id_and_binds_nothing,
            only_the_relay_ports_can_be_listened_on
        );
    };
    (@each $rig:ty, $($case:ident),+) => {
        $(
            #[tokio::test]
            async fn $case() {
                $crate::driver::transport::contract::$case::<$rig>().await;
            }
        )+
    };
}

pub(crate) use contract_tests;

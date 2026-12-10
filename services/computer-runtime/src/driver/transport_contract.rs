//! The transport contract: what every [`GuestTransport`] must do, as cases a launcher's rig runs
//! through [`contract_tests!`].
//!
//! A rig ([`Rig`]) gives the cases a fresh host, a way to boot a VM as the launcher would, and
//! stand-ins for the guest: a service listening on a guest port (host to guest), and a guest
//! connecting out to a host port (guest to host). Everything else the cases do goes through
//! the transport and [`super::relay`], so a new launcher proves its transport by writing a rig.
//!
//! What is checked, in the words of the rules in [`super::transport`]:
//! - host to guest: a connect reaches the service of its own VM and port only; a VM with no
//!   guest refuses; a guest that never answers times out;
//! - one listener per VM and port: a connection reaches the listener of the VM it came from and
//!   no other; a VM with no listener cannot be reached through another's; a second listener for
//!   the same VM and port replaces the first;
//! - the listener is restricted the way the transport defines ([`Rig::assert_restricted`]);
//! - listeners die with their drop;
//! - `listen` and `relay::bind` refuse any port but the relay ports, and `bind` refuses an owner or
//!   VM id that could change the stamp line;
//! - the stamp: through [`super::relay`] the egress proxy sees each connection stamped with the
//!   VM the host bound it for and that VM's owner, whatever the guest wrote.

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

/// Guard against a hang; every wait below ends on an event long before it.
pub(crate) const WAIT: Duration = Duration::from_secs(10);
/// How long a case waits to be sure something does NOT happen.
const QUIET: Duration = Duration::from_millis(300);
/// The VM under test.
pub(crate) const VM_A: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";
/// A second VM, for the cases of two VMs side by side.
pub(crate) const VM_B: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCE";
/// A guest port with no service anywhere in the cases.
const UNSERVED_PORT: u32 = 4999;

/// A spawned task that is aborted when dropped, so a case that fails early leaves nothing
/// running.
pub(crate) struct Task(pub(crate) JoinHandle<()>);

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// What a stand-in guest service does with a connection.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Service {
    /// Writes `<name>\n`, then echoes every byte back.
    Echo(&'static str),
    /// Accepts and never says anything.
    Silent,
}

/// A launcher's side of the contract.
#[async_trait]
pub(crate) trait Rig: Send + Sync + Sized + 'static {
    /// The transport under test.
    type T: GuestTransport;

    /// A fresh host with no VM.
    fn start() -> Self;

    /// The transport under test; the same one every call.
    fn transport(&self) -> &Self::T;

    /// Makes the host ready for VM `vm_id` the way a launcher does at boot, before its guest runs.
    fn boot(&self, vm_id: &str);

    /// Starts a stand-in guest service of `vm_id` on guest port `port`.
    fn guest_serve(&self, vm_id: &str, port: u32, service: Service);

    /// A stand-in guest of `vm_id` connecting out to host port `port`; `Err` when nothing
    /// listens there.
    async fn guest_dial(
        &self,
        vm_id: &str,
        port: u32,
    ) -> io::Result<<Self::T as GuestTransport>::Stream>;

    /// Asserts that the listener of `vm_id` on `port` is restricted as the transport defines.
    fn assert_restricted(&self, vm_id: &str, port: u32);
}

type Stream<R> = <<R as Rig>::T as GuestTransport>::Stream;

/// Reads up to and including the first `\n`, byte by byte so no later byte is consumed.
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

/// What a [`stamping_proxy`] saw of one connection: the attribution line, and every byte after
/// it up to the end of the connection.
pub(crate) type Seen = (Vec<u8>, Vec<u8>);

/// An mTLS stand-in for the Egress Proxy that reports each connection it gets, tying the
/// attribution line to that connection's own bytes.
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

/// Connects `guest` of `vm_id` out to `port`, writes `bytes`, closes its write half.
async fn guest_says<R: Rig>(rig: &R, vm_id: &str, port: u32, bytes: &[u8]) -> Stream<R> {
    let mut guest = rig.guest_dial(vm_id, port).await.unwrap();
    guest.write_all(bytes).await.unwrap();
    guest.shutdown().await.unwrap();
    guest
}

/// Waits for the next connection of `listener`, bounded by [`WAIT`].
async fn accepted<L: GuestListener>(listener: &mut L) -> L::Stream {
    let one = tokio::time::timeout(WAIT, listener.accept()).await;
    one.expect("the listener accepted nothing").unwrap()
}

/// Whether `listener` accepts nothing for [`QUIET`].
async fn stays_quiet<L: GuestListener>(listener: &mut L) -> bool {
    tokio::time::timeout(QUIET, listener.accept())
        .await
        .is_err()
}

/// Dials `vm_id`'s `port` until a dial fails: the listener is gone. A dial that races the
/// listener's teardown may still connect (or be reset); such a connection is dropped and the
/// dial tried again. The wait is bounded by [`WAIT`].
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

/// Reads the greeting line of a [`Service::Echo`] and checks it round-trips a byte string.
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

/// A connect reaches the service of its own VM and port: two VMs and two ports side by side
/// never cross, and a port with no service is refused.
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

/// A VM the host never booted is refused (`NotFound` or `ConnectionRefused`), and a guest that
/// accepts and never answers is `TimedOut`.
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

/// CROSS-REACH: a guest reaches only the listener of its own VM. With only A listening, B's
/// guest has nothing to reach; once B listens, B's guest's connection is B's and never A's.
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

/// A listener is for one port: a guest dialing another port reaches nothing.
pub(crate) async fn a_listener_serves_its_own_port_only<R: Rig>() {
    let rig = R::start();
    rig.boot(VM_A);
    let mut listener = rig.transport().listen(VM_A, EGRESS_PROXY_PORT).unwrap();

    for port in [SYNC_PORT, OBJECT_STORE_PORT] {
        assert!(rig.guest_dial(VM_A, port).await.is_err(), "port {port}");
    }
    assert!(stays_quiet(&mut listener).await);
}

/// Listening again for the same VM and port leaves one listener, the second: a guest's
/// connection reaches it, also once the first is dropped; the first never gets one.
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

/// A listener is restricted before anything can reach it, as the transport defines it, and a VM
/// id that could name another path is refused.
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

/// Listeners die with their drop: after it nothing is reachable at the VM's port, while another
/// VM's listener goes on accepting.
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

/// The relay's routes for the egress proxy at `addr`.
fn egress_route(addr: &str) -> Vec<RelayRoute> {
    vec![RelayRoute::new(
        EGRESS_PROXY_PORT,
        addr,
        Some(&target(addr)),
    )]
}

/// STAMP: two VMs each connect out through relays bound on one transport to one proxy, and the
/// proxy sees each connection stamped with the VM it was bound for and that VM's owner, whatever
/// the guest wrote: a guest that sends a line naming the other VM first is still stamped as
/// itself, and its own bytes arrive untouched after the stamp.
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

/// A second relay set for the same VM leaves one listener, the second's: a guest is stamped and
/// relayed by it, also after the first set is dropped. Ports with no route have no listener.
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

/// A proxy address nothing listens on: the refusal tests below never dial it, so they need no
/// socket of their own.
const UNUSED_PROXY: &str = "proxy.invalid:9";

/// No guest can have a line of its own choosing stamped: `bind` refuses every owner that is not
/// a plain alphanumeric id of a length that fits the line (empty, space, CR, LF, NUL, a forged
/// second line, non-ASCII, over-long), and every VM id that is not a valid one, and creates no
/// listener when it does. The longest owner that fits is accepted.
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

/// Only the relay ports can be listened on: `listen` and `bind` refuse any other (the daemon's
/// own port, zero, an unused one, the largest), and a refused `bind` creates no listener, not
/// even for the valid routes next to the bad one. A port routed twice is refused too.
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

/// Runs every case of the contract against `$rig`, one `#[tokio::test]` each.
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

//! Tests of `relay.rs`: forwarding, the egress-proxy preamble, full close, ports without a
//! target, the connection cap, ownership of the socket and teardown.

use std::os::unix::fs::MetadataExt;
use std::path::Path;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

use tokio::net::UnixStream;
use tokio::task::JoinSet;

use super::super::config::tests::{base_env, parse};
use super::super::config::FirecrackerConfig;
use super::super::layout::VmLayout;
use super::super::vsock::{self, tests::Task};
use super::*;
use crate::driver::relay::MAX_CONNECTIONS;
use crate::driver::relay_tls::tests::{dns_addr, proxy_acceptor, target as mtls_target};

pub(crate) const ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";
/// A second VM, for the tests of two VMs side by side.
const ID_B: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCE";
/// Guard against a hang; every wait below ends on an event long before it.
const WAIT: Duration = Duration::from_secs(10);

/// What an [`egress_target`] does with a connection after reading its preamble line.
#[derive(Clone, Copy)]
enum Mode {
    /// Echo until the peer's EOF, then close.
    Echo,
    /// Echo until the peer's EOF, then keep the connection open (a keep-alive proxy).
    Linger,
    /// Close at once.
    Close,
}

/// An mTLS target that reads the preamble line of each connection, reports it on `lines`, then
/// acts per its [`Mode`].
struct ProxyTarget {
    addr: String,
    lines: mpsc::UnboundedReceiver<Vec<u8>>,
    _task: Task,
}

/// Reads up to and including the first `\n`, byte by byte so no later byte is consumed.
async fn read_line(stream: &mut (impl tokio::io::AsyncRead + Unpin)) -> Vec<u8> {
    let mut line = Vec::new();
    loop {
        let byte = stream.read_u8().await.unwrap();
        line.push(byte);
        if byte == b'\n' {
            return line;
        }
    }
}

async fn serve_proxy_conn(
    tcp: tokio_rustls::Accept<TcpStream>,
    mode: Mode,
    lines: mpsc::UnboundedSender<Vec<u8>>,
) {
    let Ok(mut stream) = tcp.await else { return };
    let _ = lines.send(read_line(&mut stream).await);
    if matches!(mode, Mode::Close) {
        return;
    }
    let (mut r, mut w) = tokio::io::split(stream);
    let _ = tokio::io::copy(&mut r, &mut w).await;
    if matches!(mode, Mode::Linger) {
        std::future::pending::<()>().await;
    }
}

async fn egress_target(mode: Mode) -> ProxyTarget {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = dns_addr(&listener);
    let acceptor = proxy_acceptor();
    let (tx, lines) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        let mut conns = JoinSet::new();
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            conns.spawn(serve_proxy_conn(acceptor.accept(stream), mode, tx.clone()));
        }
    });
    ProxyTarget {
        addr,
        lines,
        _task: Task(task),
    }
}

/// A config rooted in `dir` relaying the egress-proxy port to `target`; jailed as `ids`.
fn cfg_in(dir: &Path, target: &str, ids: Option<(u32, u32)>) -> FirecrackerConfig {
    let mut env = base_env();
    env.insert("FIRECRACKER_STATE_DIR", dir.display().to_string());
    if let Some((uid, gid)) = ids {
        env.insert("FIRECRACKER_JAILER_BIN", "/opt/fc/bin/jailer".into());
        env.insert("FIRECRACKER_JAILER_UID", uid.to_string());
        env.insert("FIRECRACKER_JAILER_GID", gid.to_string());
    }
    let mut cfg = parse(&env).unwrap();
    cfg.relays.egress_proxy = Some(mtls_target(target));
    cfg
}

pub(crate) fn layout_in(cfg: &FirecrackerConfig) -> VmLayout {
    let layout = VmLayout::new(cfg, ID).unwrap();
    std::fs::create_dir_all(layout.run_dir()).unwrap();
    layout
}

/// Whether `stream` is relayed: a byte sent comes back. `false` when the relay closed it.
pub(crate) async fn relayed(stream: &mut UnixStream) -> bool {
    if stream.write_all(b"x").await.is_err() {
        return false;
    }
    let mut byte = [0u8; 1];
    let read = tokio::time::timeout(WAIT, stream.read(&mut byte)).await;
    match read.expect("neither relayed nor closed") {
        Ok(1) => byte == *b"x",
        _ => false,
    }
}

/// Waits until the relay closes `stream`: EOF, with no bytes before it.
pub(crate) async fn closed(stream: &mut UnixStream) {
    let mut rest = Vec::new();
    let read = tokio::time::timeout(WAIT, stream.read_to_end(&mut rest)).await;
    let read = read.expect("the relay kept the connection open");
    assert!(
        matches!(read, Ok(0)),
        "expected EOF with no bytes, got {read:?} with {rest:?}"
    );
}

/// Waits until a connect to `path` is refused: the listener is gone. Dropping the relays aborts
/// the listener task, which lands at its next poll, so a connect right after the drop may
/// still succeed; such a connection is dropped and the connect tried again.
async fn refused(path: &Path) {
    gone(path, &[std::io::ErrorKind::ConnectionRefused]).await;
}

/// Like [`refused`], but a missing socket file counts too: nothing listens there either way.
async fn listener_gone(path: &Path) {
    let kinds = [
        std::io::ErrorKind::ConnectionRefused,
        std::io::ErrorKind::NotFound,
    ];
    gone(path, &kinds).await;
}

/// Connects to `path` until the connect fails with one of `kinds`; any other error panics.
///
/// A connect that races the listener's teardown can end in `ConnectionReset` (seen in CI) as
/// well as in a refusal or a success: the listener was still there when the connect began and
/// went away under it. The connection is denied either way, but it says the listener has not
/// finished going, the same as a connect that succeeds, so it is tried again; the wait only
/// ends on one of `kinds`, and callers bound it.
async fn gone(path: &Path, kinds: &[std::io::ErrorKind]) {
    loop {
        let attempt = tokio::time::timeout(WAIT, UnixStream::connect(path)).await;
        match attempt.expect("connect never answered") {
            Err(e) if kinds.contains(&e.kind()) => return,
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => {
                tokio::task::yield_now().await;
            }
            Err(e) => panic!("unexpected connect error: {e}"),
            Ok(early) => {
                drop(early);
                tokio::task::yield_now().await;
            }
        }
    }
}

/// Connects to the relay socket at `path` until a connection is relayed, and returns it. Each
/// try ends on the relay's answer (relayed or closed); the caller bounds the whole wait.
async fn relayed_again(path: &Path) -> UnixStream {
    loop {
        let mut guest = UnixStream::connect(path).await.unwrap();
        if relayed(&mut guest).await {
            return guest;
        }
    }
}

#[tokio::test]
async fn a_configured_port_relays_both_ways_and_other_ports_have_no_listener() {
    let dir = tempfile::tempdir().unwrap();
    let target = egress_target(Mode::Echo).await;
    let cfg = cfg_in(dir.path(), &target.addr, None);
    let l = layout_in(&cfg);
    let path = l.relay_socket(vsock::EGRESS_PROXY_PORT);
    std::fs::write(&path, b"stale").unwrap();

    let relays = bind(&cfg, &l).unwrap();
    assert_eq!(relays.len(), 1);
    let mut guest = UnixStream::connect(&path).await.unwrap();
    guest
        .write_all(b"GET http://example.test/ HTTP/1.1\r\n\r\n")
        .await
        .unwrap();
    let mut back = [0u8; 37];
    tokio::time::timeout(WAIT, guest.read_exact(&mut back))
        .await
        .expect("the relayed request never came back")
        .unwrap();
    assert_eq!(&back, b"GET http://example.test/ HTTP/1.1\r\n\r\n");
    for port in [vsock::SYNC_PORT, vsock::OBJECT_STORE_PORT] {
        assert!(!l.relay_socket(port).exists(), "port {port} has a listener");
    }
    drop(relays);
}

#[tokio::test]
async fn connections_over_the_cap_are_closed_and_the_cap_counts_live_ones() {
    let dir = tempfile::tempdir().unwrap();
    let target = egress_target(Mode::Echo).await;
    let cfg = cfg_in(dir.path(), &target.addr, None);
    let l = layout_in(&cfg);
    let path = l.relay_socket(vsock::EGRESS_PROXY_PORT);
    let relays = bind(&cfg, &l).unwrap();

    let mut live = Vec::new();
    for _ in 0..MAX_CONNECTIONS {
        let mut guest = UnixStream::connect(&path).await.unwrap();
        assert!(relayed(&mut guest).await);
        live.push(guest);
    }
    let mut over = UnixStream::connect(&path).await.unwrap();
    assert!(!relayed(&mut over).await, "over the cap but relayed");
    assert!(relayed(&mut live[0]).await, "the live ones stay");

    // Once one ends, a new connection is relayed again. Its end reaches the relay through the
    // target, so the first tries may still be closed at once.
    drop(live.pop());
    let _again = tokio::time::timeout(WAIT, relayed_again(&path))
        .await
        .expect("cap never freed");
    drop(relays);
}

#[tokio::test]
async fn dropping_the_relays_closes_live_connections_and_keeps_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let target = egress_target(Mode::Echo).await;
    let cfg = cfg_in(dir.path(), &target.addr, None);
    let l = layout_in(&cfg);
    let path = l.relay_socket(vsock::EGRESS_PROXY_PORT);
    let relays = bind(&cfg, &l).unwrap();
    let mut guest = UnixStream::connect(&path).await.unwrap();
    assert!(relayed(&mut guest).await);

    drop(relays);
    closed(&mut guest).await;
    assert!(path.exists(), "the driver removes the file, not the drop");
    tokio::time::timeout(WAIT, refused(&path))
        .await
        .expect("the listener never went away");
}

#[tokio::test]
async fn an_unreachable_target_closes_the_guest_connection() {
    let dir = tempfile::tempdir().unwrap();
    let gone = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = gone.local_addr().unwrap();
    drop(gone);
    let cfg = cfg_in(dir.path(), &addr.to_string(), None);
    let l = layout_in(&cfg);
    let relays = bind(&cfg, &l).unwrap();
    let mut guest = UnixStream::connect(l.relay_socket(vsock::EGRESS_PROXY_PORT))
        .await
        .unwrap();
    closed(&mut guest).await;
    drop(relays);
}

#[tokio::test]
async fn jailed_sockets_belong_to_the_jailer_ids_with_mode_0600() {
    let dir = tempfile::tempdir().unwrap();
    let meta = std::fs::metadata(dir.path()).unwrap();
    let cfg = cfg_in(dir.path(), "127.0.0.1:9", Some((meta.uid(), meta.gid())));
    let l = layout_in(&cfg);
    let relays = bind(&cfg, &l).unwrap();
    let sock = std::fs::metadata(l.relay_socket(vsock::EGRESS_PROXY_PORT)).unwrap();
    assert_eq!((sock.uid(), sock.gid()), (meta.uid(), meta.gid()));
    assert_eq!(sock.mode() & 0o777, 0o600);
    drop(relays);
}

#[tokio::test]
async fn a_bind_failure_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = cfg_in(dir.path(), "127.0.0.1:9", None);
    let l = VmLayout::new(&cfg, ID).unwrap();
    let err = bind(&cfg, &l).unwrap_err();
    assert!(err.message().contains("vsock.sock_4212"), "{err}");
}

#[tokio::test]
async fn the_egress_proxy_port_sends_the_preamble_before_any_guest_byte() {
    let dir = tempfile::tempdir().unwrap();
    let mut target = egress_target(Mode::Echo).await;
    let cfg = cfg_in(dir.path(), &target.addr, None);
    let l = layout_in(&cfg);
    let relays = bind(&cfg, &l).unwrap();
    let mut guest = UnixStream::connect(l.relay_socket(vsock::EGRESS_PROXY_PORT))
        .await
        .unwrap();
    assert!(
        relayed(&mut guest).await,
        "bytes round-trip after the preamble"
    );
    let line = tokio::time::timeout(WAIT, target.lines.recv()).await;
    let expected = format!("MAGNET-VM 1 {ID}\r\n");
    assert_eq!(line.unwrap().unwrap(), expected.as_bytes());
    drop(relays);
}

#[tokio::test]
async fn a_recorded_owner_makes_the_preamble_version_2() {
    let dir = tempfile::tempdir().unwrap();
    let mut target = egress_target(Mode::Echo).await;
    let cfg = cfg_in(dir.path(), &target.addr, None);
    let l = layout_in(&cfg);
    std::fs::write(l.owner_file(), "user1").unwrap();
    let relays = bind(&cfg, &l).unwrap();
    let path = l.relay_socket(vsock::EGRESS_PROXY_PORT);
    let _guest = UnixStream::connect(path).await.unwrap();
    let line = tokio::time::timeout(WAIT, target.lines.recv()).await;
    assert_eq!(
        line.unwrap().unwrap(),
        format!("MAGNET-VM 2 {ID} user1\r\n").as_bytes()
    );
    drop(relays);
}

/// REGRESSION: a guest that shuts down its write half used to leave the connection open (a
/// keep-alive target never closes), so idle connections pinned the cap.
#[tokio::test]
async fn a_guest_write_shutdown_closes_the_connection_and_frees_the_cap() {
    let dir = tempfile::tempdir().unwrap();
    let mut target = egress_target(Mode::Linger).await;
    let cfg = cfg_in(dir.path(), &target.addr, None);
    let l = layout_in(&cfg);
    let path = l.relay_socket(vsock::EGRESS_PROXY_PORT);
    let relays = bind(&cfg, &l).unwrap();

    for _ in 0..MAX_CONNECTIONS {
        let mut guest = UnixStream::connect(&path).await.unwrap();
        assert!(relayed(&mut guest).await);
        guest.shutdown().await.unwrap();
        closed(&mut guest).await;
    }
    for _ in 0..MAX_CONNECTIONS {
        assert!(target.lines.recv().await.is_some());
    }
    let _again = tokio::time::timeout(WAIT, relayed_again(&path))
        .await
        .expect("closed connections still pin the cap");
    drop(relays);
}

#[tokio::test]
async fn the_target_closing_closes_the_guest() {
    let dir = tempfile::tempdir().unwrap();
    let target = egress_target(Mode::Close).await;
    let cfg = cfg_in(dir.path(), &target.addr, None);
    let l = layout_in(&cfg);
    let relays = bind(&cfg, &l).unwrap();
    let mut guest = UnixStream::connect(l.relay_socket(vsock::EGRESS_PROXY_PORT))
        .await
        .unwrap();
    closed(&mut guest).await;
    drop(relays);
}

/// The layout of VM `id` under `cfg`, with its run directory made.
fn layout_for(cfg: &FirecrackerConfig, id: &str) -> VmLayout {
    let layout = VmLayout::new(cfg, id).unwrap();
    std::fs::create_dir_all(layout.run_dir()).unwrap();
    layout
}

/// What a [`stamping_proxy`] saw of one connection: the attribution line, and every byte after
/// it up to the end of the connection.
type Seen = (Vec<u8>, Vec<u8>);

/// An mTLS stand-in for the Egress Proxy that reports each connection it gets, tying the
/// attribution line to that connection's own bytes.
async fn stamping_proxy() -> (String, mpsc::UnboundedReceiver<Seen>, Task) {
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

/// Writes `bytes` from a guest of `path`, then closes its write half.
async fn guest_says(path: &Path, bytes: &[u8]) -> UnixStream {
    let mut guest = UnixStream::connect(path).await.unwrap();
    guest.write_all(bytes).await.unwrap();
    guest.shutdown().await.unwrap();
    guest
}

/// STAMP: two VMs each connect out through their own relay to one proxy, and the proxy sees each
/// connection stamped with the VM that made it (and that VM's owner), whatever the guest wrote:
/// a guest that sends a line naming the other VM first is still stamped as itself.
#[tokio::test]
async fn two_vms_connecting_out_are_each_stamped_with_their_own_record() {
    let dir = tempfile::tempdir().unwrap();
    let (addr, mut seen, _proxy) = stamping_proxy().await;
    let cfg = cfg_in(dir.path(), &addr, None);
    let (a, b) = (layout_for(&cfg, ID), layout_for(&cfg, ID_B));
    std::fs::write(a.owner_file(), "usera").unwrap();
    std::fs::write(b.owner_file(), "userb").unwrap();
    let _relays = (bind(&cfg, &a).unwrap(), bind(&cfg, &b).unwrap());
    let forged = format!("MAGNET-VM 2 {ID_B} userb\r\nfrom-a");

    let port = vsock::EGRESS_PROXY_PORT;
    let _a = guest_says(&a.relay_socket(port), forged.as_bytes()).await;
    let _b = guest_says(&b.relay_socket(port), b"from-b").await;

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
    assert_eq!(line_a, format!("MAGNET-VM 2 {ID} usera\r\n").as_bytes());
    assert_eq!(
        rest_a,
        forged.as_bytes(),
        "the guest's own bytes arrive untouched, after the stamp"
    );
    let (line_b, rest_b) = by_payload(b"from-b");
    assert_eq!(line_b, format!("MAGNET-VM 2 {ID_B} userb\r\n").as_bytes());
    assert_eq!(rest_b, b"from-b");
}

/// CROSS-REACH: a guest reaches only the relay at its own VM's socket path, and a VM's listeners
/// die with its relays. The two VMs share no socket path; nothing listens at B's paths while
/// only A's relays run, so A cannot be used to reach B; when B is bound, a connection to B's
/// path is B's and stamped B, never A; and once A's relays are dropped A's listener is gone
/// while B's still relays.
#[tokio::test]
async fn one_vm_cannot_reach_the_listener_of_another() {
    let dir = tempfile::tempdir().unwrap();
    let (addr, mut seen, _proxy) = stamping_proxy().await;
    let cfg = cfg_in(dir.path(), &addr, None);
    let (a, b) = (layout_for(&cfg, ID), layout_for(&cfg, ID_B));
    let (paths_a, paths_b) = (a.sockets(), b.sockets());
    assert!(
        paths_a.iter().all(|p| !paths_b.contains(p)),
        "the two VMs share a socket path: {paths_a:?} / {paths_b:?}"
    );
    let (port, ports) = (vsock::EGRESS_PROXY_PORT, cfg.relays.by_port());
    assert_eq!(ports.len(), 1, "only the egress proxy port is relayed here");

    let relays_a = bind(&cfg, &a).unwrap();
    assert!(
        !b.relay_socket(port).exists(),
        "A's relays made a path of B's"
    );
    let before = UnixStream::connect(b.relay_socket(port)).await;
    assert_eq!(
        before.err().map(|e| e.kind()),
        Some(std::io::ErrorKind::NotFound),
        "nothing listens at B's path while only A's relays run"
    );

    let relays_b = bind(&cfg, &b).unwrap();
    let _guest = guest_says(&b.relay_socket(port), b"to-b").await;
    let (line, rest) = tokio::time::timeout(WAIT, seen.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(line, format!("MAGNET-VM 1 {ID_B}\r\n").as_bytes());
    assert_eq!(rest, b"to-b");

    drop(relays_a);
    tokio::time::timeout(WAIT, listener_gone(&a.relay_socket(port)))
        .await
        .expect("A's listener never went away");
    let _still = guest_says(&b.relay_socket(port), b"after-a").await;
    // Connections the wait above made to A's path while A's listener was going away may reach
    // the proxy as A-stamped, byte-less sessions. A guest of A sent nothing, so anything that
    // carries bytes, or is stamped B, must be the one session made at B's path just above.
    let stamp_a = format!("MAGNET-VM 1 {ID}\r\n");
    let (line, rest) = loop {
        let (line, rest) = tokio::time::timeout(WAIT, seen.recv())
            .await
            .unwrap()
            .unwrap();
        if line == stamp_a.as_bytes() && rest.is_empty() {
            continue;
        }
        break (line, rest);
    };
    assert_eq!(
        line,
        format!("MAGNET-VM 1 {ID_B}\r\n").as_bytes(),
        "B's relay stopped with A's"
    );
    assert_eq!(
        rest, b"after-a",
        "bytes of B's listener or A's reached the wrong session"
    );
    drop(relays_b);
}

/// A second `bind` for the same VM replaces the first listener rather than failing or serving
/// two sockets: the path ends with the second relays, so a guest connecting there is stamped and
/// relayed by them, and it keeps working after the first relays are dropped.
#[tokio::test]
async fn binding_the_same_vm_twice_leaves_one_listener_owned_by_the_second() {
    let dir = tempfile::tempdir().unwrap();
    let (addr, mut seen, _proxy) = stamping_proxy().await;
    let cfg = cfg_in(dir.path(), &addr, None);
    let l = layout_for(&cfg, ID);
    let path = l.relay_socket(vsock::EGRESS_PROXY_PORT);
    let first = bind(&cfg, &l).unwrap();
    let second = bind(&cfg, &l).unwrap();
    assert_eq!(second.len(), 1, "one listener for the one configured port");

    drop(first);
    let _guest = guest_says(&path, b"after-first-dropped").await;
    let (line, rest) = tokio::time::timeout(WAIT, seen.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(line, format!("MAGNET-VM 1 {ID}\r\n").as_bytes());
    assert_eq!(rest, b"after-first-dropped");
    drop(second);
}

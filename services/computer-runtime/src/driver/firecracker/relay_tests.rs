//! Tests of `relay.rs`: forwarding, the egress-proxy preamble, full close, ports without a
//! target, the connection cap, ownership of the socket and teardown.

use std::net::SocketAddr;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

use super::super::config::tests::{base_env, parse};
use super::super::vsock::{self, tests::Task};
use super::*;

const ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";
/// Guard against a hang; every wait below ends on an event long before it.
const WAIT: Duration = Duration::from_secs(10);

/// A TCP target that echoes every connection until dropped.
struct EchoTarget {
    addr: SocketAddr,
    _task: Task,
}

async fn echo_target() -> EchoTarget {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let mut conns = JoinSet::new();
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            conns.spawn(async move {
                let (mut r, mut w) = stream.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    EchoTarget {
        addr,
        _task: Task(task),
    }
}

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

/// A TCP target that reads the preamble line of each connection, reports it on `lines`, then
/// acts per its [`Mode`].
struct ProxyTarget {
    addr: SocketAddr,
    lines: mpsc::UnboundedReceiver<Vec<u8>>,
    _task: Task,
}

/// Reads up to and including the first `\n`, byte by byte so no later byte is consumed.
async fn read_line(stream: &mut TcpStream) -> Vec<u8> {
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
    mut stream: TcpStream,
    mode: Mode,
    lines: mpsc::UnboundedSender<Vec<u8>>,
) {
    let _ = lines.send(read_line(&mut stream).await);
    if matches!(mode, Mode::Close) {
        return;
    }
    let (mut r, mut w) = stream.split();
    let _ = tokio::io::copy(&mut r, &mut w).await;
    if matches!(mode, Mode::Linger) {
        std::future::pending::<()>().await;
    }
}

async fn egress_target(mode: Mode) -> ProxyTarget {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, lines) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        let mut conns = JoinSet::new();
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            conns.spawn(serve_proxy_conn(stream, mode, tx.clone()));
        }
    });
    ProxyTarget {
        addr,
        lines,
        _task: Task(task),
    }
}

/// A config rooted in `dir` relaying only the object-store port to `target`.
fn cfg_object_store(dir: &Path, target: &str) -> FirecrackerConfig {
    let mut env = base_env();
    env.insert("FIRECRACKER_STATE_DIR", dir.display().to_string());
    env.insert("FIRECRACKER_OBJECT_STORE_ADDR", target.into());
    parse(&env).unwrap()
}

/// A config rooted in `dir` relaying the egress-proxy port to `target`; jailed as `ids`.
fn cfg_in(dir: &Path, target: &str, ids: Option<(u32, u32)>) -> FirecrackerConfig {
    let mut env = base_env();
    env.insert("FIRECRACKER_STATE_DIR", dir.display().to_string());
    env.insert("FIRECRACKER_EGRESS_PROXY_ADDR", target.into());
    if let Some((uid, gid)) = ids {
        env.insert("FIRECRACKER_JAILER_BIN", "/opt/fc/bin/jailer".into());
        env.insert("FIRECRACKER_JAILER_UID", uid.to_string());
        env.insert("FIRECRACKER_JAILER_GID", gid.to_string());
    }
    parse(&env).unwrap()
}

fn layout_in(cfg: &FirecrackerConfig) -> VmLayout {
    let layout = VmLayout::new(cfg, ID).unwrap();
    std::fs::create_dir_all(layout.run_dir()).unwrap();
    layout
}

/// Whether `stream` is relayed: a byte sent comes back. `false` when the relay closed it.
async fn relayed(stream: &mut UnixStream) -> bool {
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
async fn closed(stream: &mut UnixStream) {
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
    loop {
        let attempt = tokio::time::timeout(WAIT, UnixStream::connect(path)).await;
        match attempt.expect("connect never answered") {
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => return,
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
    let cfg = cfg_in(dir.path(), &target.addr.to_string(), None);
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
    let cfg = cfg_in(dir.path(), &target.addr.to_string(), None);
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
    let cfg = cfg_in(dir.path(), &target.addr.to_string(), None);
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
    let cfg = cfg_in(dir.path(), &target.addr.to_string(), None);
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
async fn the_object_store_port_sends_no_preamble() {
    let dir = tempfile::tempdir().unwrap();
    let target = echo_target().await;
    let cfg = cfg_object_store(dir.path(), &target.addr.to_string());
    let l = layout_in(&cfg);
    let relays = bind(&cfg, &l).unwrap();
    let mut guest = UnixStream::connect(l.relay_socket(vsock::OBJECT_STORE_PORT))
        .await
        .unwrap();
    // The echo target returns every byte it gets: a preamble would come back before the "x".
    assert!(
        relayed(&mut guest).await,
        "the first echoed byte is the guest's own"
    );
    drop(relays);
}

/// REGRESSION: a guest that shuts down its write half used to leave the connection open (a
/// keep-alive target never closes), so idle connections pinned the cap.
#[tokio::test]
async fn a_guest_write_shutdown_closes_the_connection_and_frees_the_cap() {
    let dir = tempfile::tempdir().unwrap();
    let mut target = egress_target(Mode::Linger).await;
    let cfg = cfg_in(dir.path(), &target.addr.to_string(), None);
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
    let cfg = cfg_in(dir.path(), &target.addr.to_string(), None);
    let l = layout_in(&cfg);
    let relays = bind(&cfg, &l).unwrap();
    let mut guest = UnixStream::connect(l.relay_socket(vsock::EGRESS_PROXY_PORT))
        .await
        .unwrap();
    closed(&mut guest).await;
    drop(relays);
}

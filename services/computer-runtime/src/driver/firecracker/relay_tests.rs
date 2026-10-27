//! Tests of `relay.rs`: forwarding, ports without a target, the connection cap, ownership of
//! the socket and teardown.

use std::net::SocketAddr;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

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
    let target = echo_target().await;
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
    let target = echo_target().await;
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
    let target = echo_target().await;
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

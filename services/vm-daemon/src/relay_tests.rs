//! Unit tests of the relays, with a TCP stand-in for the vsock dial.

use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UnixStream};
use tokio::sync::{mpsc, oneshot};
use tokio::task::{JoinHandle, JoinSet};

use async_trait::async_trait;

use crate::relay::{
    bind_private_unix, serve, serve_with_handshake, Accept, Handshake, NoHead, RelayReset,
    RelayTarget, TcpEnds, TransparentListener,
};
use crate::sync::{HttpObjectStore, ObjectStore};
use crate::vsock::{BoxIo, Dial, TcpDial};

/// Guard against a hang; every wait below ends on an event long before it.
const WAIT: Duration = Duration::from_secs(10);
/// Connects tried before giving up on a freed relay slot. A rejected connect ends with the
/// relay closing it (an event, not a spin), and the relay frees the slot one task step after
/// the target closed the connection, so one or two connects do it.
const REUSE_ATTEMPTS: usize = 20;

/// A TCP target that echoes every connection until dropped; `ended` gets one message per
/// connection the target has finished with (closed it, or for a lingering target seen its
/// end of stream).
struct Echo {
    addr: SocketAddr,
    ended: mpsc::UnboundedReceiver<()>,
    task: JoinHandle<()>,
}

impl Echo {
    async fn start() -> Self {
        Self::spawn(false).await
    }

    /// Like [`Echo::start`], but after the client's end of stream the target keeps the
    /// connection open (a keep-alive target) until the target itself is dropped.
    async fn start_lingering() -> Self {
        Self::spawn(true).await
    }

    async fn spawn(linger: bool) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, ended) = mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            let mut conns = JoinSet::new();
            while let Ok((mut sock, _)) = listener.accept().await {
                let tx = tx.clone();
                conns.spawn(async move {
                    let (mut r, mut w) = sock.split();
                    let _ = tokio::io::copy(&mut r, &mut w).await;
                    if linger {
                        let _ = tx.send(());
                        std::future::pending::<()>().await;
                    }
                    drop(sock);
                    let _ = tx.send(());
                });
            }
        });
        Self { addr, ended, task }
    }
}

impl Drop for Echo {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A running relay: `finish` stops it and waits; a drop (an assertion failed first) aborts it.
struct Running {
    stop: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
}

impl Running {
    fn start(listener: impl Accept, dial: Arc<dyn Dial>, max: usize) -> Self {
        let (stop, stopped) = oneshot::channel::<()>();
        let task = tokio::spawn(serve("test", listener, dial, max, async {
            let _ = stopped.await;
        }));
        Self {
            stop: Some(stop),
            task,
        }
    }

    async fn finish(mut self) {
        self.stop.take().unwrap().send(()).unwrap();
        (&mut self.task).await.unwrap();
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A TCP relay listener on loopback and its address.
async fn relay_listener() -> (TcpListener, SocketAddr) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    (listener, addr)
}

/// Writes `msg` and reads the same number of bytes back.
async fn round_trip(sock: &mut TcpStream, msg: &[u8]) -> Vec<u8> {
    sock.write_all(msg).await.unwrap();
    let mut back = vec![0u8; msg.len()];
    tokio::time::timeout(WAIT, sock.read_exact(&mut back))
        .await
        .expect("the echo did not come back")
        .unwrap();
    back
}

/// Whether the peer closed `sock` without sending anything; a peer that keeps it open fails.
async fn closed(sock: &mut TcpStream) -> bool {
    let mut buf = [0u8; 1];
    let read = tokio::time::timeout(WAIT, sock.read(&mut buf)).await;
    matches!(
        read.expect("the peer kept the connection open"),
        Ok(0) | Err(_)
    )
}

/// Reads `sock` to its end: the peer must close it cleanly (EOF), not send anything.
async fn read_eof(sock: &mut TcpStream) {
    let mut buf = [0u8; 1];
    let n = tokio::time::timeout(WAIT, sock.read(&mut buf))
        .await
        .expect("the peer kept the connection open")
        .unwrap();
    assert_eq!(n, 0, "the peer sent data instead of closing");
}

/// Connects to the relay at `addr` until a byte is echoed back, at most [`REUSE_ATTEMPTS`]
/// times; each try ends on the relay's answer (the byte or a close).
async fn reused(addr: SocketAddr) -> bool {
    for _ in 0..REUSE_ATTEMPTS {
        let mut next = TcpStream::connect(addr).await.unwrap();
        let _ = next.write_all(b"c").await;
        let mut back = [0u8; 1];
        let read = tokio::time::timeout(WAIT, next.read(&mut back)).await;
        if matches!(read.expect("the relay neither answered nor closed"), Ok(1)) {
            assert_eq!(&back, b"c");
            return true;
        }
    }
    false
}

#[tokio::test]
async fn bytes_go_both_ways_to_the_one_target() {
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dial = Arc::new(TcpDial(target.local_addr().unwrap()));
    let server = tokio::spawn(async move {
        let (mut sock, _) = target.accept().await.unwrap();
        let mut got = [0u8; 4];
        tokio::time::timeout(WAIT, sock.read_exact(&mut got))
            .await
            .expect("the request did not reach the target")
            .unwrap();
        sock.write_all(b"pong").await.unwrap();
        got
    });
    let (listener, addr) = relay_listener().await;
    let relay = Running::start(listener, dial, 4);
    let mut client = TcpStream::connect(addr).await.unwrap();
    client.write_all(b"ping").await.unwrap();
    let mut back = Vec::new();
    tokio::time::timeout(WAIT, client.read_to_end(&mut back))
        .await
        .expect("the target's reply did not come back")
        .unwrap();
    assert_eq!(back, b"pong");
    assert_eq!(&server.await.unwrap(), b"ping");
    relay.finish().await;
}

#[tokio::test]
async fn a_connection_over_the_cap_is_closed_and_a_freed_slot_is_reused() {
    let mut echo = Echo::start().await;
    let (listener, addr) = relay_listener().await;
    let relay = Running::start(listener, Arc::new(TcpDial(echo.addr)), 1);

    let mut first = TcpStream::connect(addr).await.unwrap();
    assert_eq!(round_trip(&mut first, b"a").await, b"a");
    let mut second = TcpStream::connect(addr).await.unwrap();
    assert!(
        closed(&mut second).await,
        "the second connection was relayed"
    );
    assert_eq!(round_trip(&mut first, b"b").await, b"b");

    // Closing the first frees its slot once the target has closed too and the relay saw it.
    drop(first);
    echo.ended.recv().await.unwrap();
    assert!(
        reused(addr).await,
        "the freed slot was not reused in {REUSE_ATTEMPTS} connects"
    );
    relay.finish().await;
}

#[tokio::test]
async fn a_target_that_refuses_closes_the_connection() {
    let gone = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_gone = gone.local_addr().unwrap();
    drop(gone);
    let (listener, addr) = relay_listener().await;
    let relay = Running::start(listener, Arc::new(TcpDial(addr_gone)), 4);
    let mut client = TcpStream::connect(addr).await.unwrap();
    assert!(closed(&mut client).await);
    relay.finish().await;
}

#[tokio::test]
async fn a_client_half_close_closes_both_sides_and_frees_the_slot_though_the_target_stays_open() {
    let mut echo = Echo::start_lingering().await;
    let (listener, addr) = relay_listener().await;
    let relay = Running::start(listener, Arc::new(TcpDial(echo.addr)), 1);
    let mut client = TcpStream::connect(addr).await.unwrap();
    assert_eq!(round_trip(&mut client, b"h").await, b"h");
    client.shutdown().await.unwrap();
    tokio::time::timeout(WAIT, echo.ended.recv())
        .await
        .expect("the target did not see the end of the request")
        .unwrap();
    read_eof(&mut client).await;
    assert!(
        reused(addr).await,
        "the half-closed connection kept its slot in {REUSE_ATTEMPTS} connects"
    );
    relay.finish().await;
}

#[tokio::test]
async fn shutdown_closes_the_listener_and_open_connections() {
    let echo = Echo::start().await;
    let (listener, addr) = relay_listener().await;
    let relay = Running::start(listener, Arc::new(TcpDial(echo.addr)), 4);
    let mut client = TcpStream::connect(addr).await.unwrap();
    assert_eq!(round_trip(&mut client, b"x").await, b"x");
    relay.finish().await;
    assert!(
        closed(&mut client).await,
        "a relayed connection outlived the relay"
    );
    assert!(
        TcpStream::connect(addr).await.is_err(),
        "the listener outlived the relay"
    );
}

#[tokio::test]
async fn the_private_socket_is_root_only_and_replaces_a_stale_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("vm-daemon/object-store.sock");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::set_permissions(
        path.parent().unwrap(),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    std::fs::write(&path, b"stale").unwrap();
    let listener = bind_private_unix(&path).unwrap();
    let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(path.parent().unwrap()), 0o700);
    assert_eq!(mode(&path), 0o600);
    let _client = UnixStream::connect(&path).await.unwrap();
    let _ = listener.accept().await.unwrap();
}

#[tokio::test]
async fn object_store_requests_cross_the_relay_with_their_original_host_and_path() {
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dial = Arc::new(TcpDial(target.local_addr().unwrap()));
    let server = tokio::spawn(async move {
        let (mut sock, _) = target.accept().await.unwrap();
        let mut head = Vec::new();
        let mut chunk = [0u8; 1024];
        while !head.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = tokio::time::timeout(WAIT, sock.read(&mut chunk))
                .await
                .expect("the request head did not arrive")
                .unwrap();
            assert!(n > 0, "request ended before its head");
            head.extend_from_slice(&chunk[..n]);
        }
        sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok")
            .await
            .unwrap();
        String::from_utf8(head).unwrap().to_lowercase()
    });
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("relay/object-store.sock");
    let relay = Running::start(bind_private_unix(&path).unwrap(), dial, 4);
    let store = HttpObjectStore::over_unix_socket(&path);
    let body = store
        .download("http://minio.example:9000/shared/obj?X-Amz-Signature=abc")
        .await
        .unwrap();
    assert_eq!(body, b"ok");
    let head = server.await.unwrap();
    assert!(
        head.starts_with("get /shared/obj?x-amz-signature=abc http/1.1\r\n"),
        "{head}"
    );
    assert!(head.contains("\r\nhost: minio.example:9000\r\n"), "{head}");
    relay.finish().await;
}

type Seen = mpsc::UnboundedReceiver<Option<TcpEnds>>;

/// Sends `HI`, then needs `OK` back, or fails without sending; reports the ends it was given.
struct Greet {
    fail: bool,
    seen: mpsc::UnboundedSender<Option<TcpEnds>>,
}

#[async_trait]
impl Handshake for Greet {
    async fn run(&self, up: &mut BoxIo, ends: Option<TcpEnds>) -> std::io::Result<()> {
        let _ = self.seen.send(ends);
        if self.fail {
            return Err(std::io::Error::other("refused"));
        }
        up.write_all(b"HI").await?;
        let mut ok = [0u8; 2];
        up.read_exact(&mut ok).await?;
        Ok(())
    }
}

/// A transparent relay to `target` with a [`Greet`] handshake, its address and the ends seen.
async fn greeting_relay(target: SocketAddr, fail: bool) -> (JoinHandle<()>, SocketAddr, Seen) {
    let (listener, addr) = relay_listener().await;
    let (seen, ends) = mpsc::unbounded_channel();
    let target = RelayTarget {
        name: "test",
        dial: Arc::new(TcpDial(target)),
        head: Arc::new(NoHead),
    };
    let greet = Arc::new(Greet { fail, seen });
    let task = tokio::spawn(serve_with_handshake(
        target,
        greet,
        TransparentListener(listener),
        4,
        std::future::pending(),
    ));
    (task, addr, ends)
}

#[tokio::test]
async fn the_handshake_runs_on_the_dialled_upstream_before_any_relayed_byte() {
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (relay, addr, mut seen) = greeting_relay(target.local_addr().unwrap(), false).await;
    let mut client = TcpStream::connect(addr).await.unwrap();
    client.write_all(b"x").await.unwrap();
    let (mut up, _) = target.accept().await.unwrap();
    let mut got = [0u8; 3];
    let read = tokio::time::timeout(WAIT, async {
        up.read_exact(&mut got[..2]).await?;
        up.write_all(b"OK").await?;
        up.read_exact(&mut got[2..]).await
    });
    read.await
        .expect("the handshake or the byte did not arrive")
        .unwrap();
    assert_eq!(&got, b"HIx");
    let ends = seen.recv().await.unwrap().unwrap();
    assert_eq!(ends.peer, client.local_addr().unwrap());
    relay.abort();
}

#[tokio::test]
async fn a_failed_handshake_closes_both_sides() {
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (relay, addr, _seen) = greeting_relay(target.local_addr().unwrap(), true).await;
    let mut client = TcpStream::connect(addr).await.unwrap();
    let (mut up, _) = target.accept().await.unwrap();
    assert!(closed(&mut up).await, "the upstream stayed open");
    assert!(closed(&mut client).await, "the client stayed open");
    relay.abort();
}

/// The entry of a connection that ends at once is removed with it: with the task unable to
/// start before its entry is in, none is left behind however fast the connection ends.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn connections_that_end_at_once_leave_no_entry_behind() {
    let reset = RelayReset::default();
    let mut conns = JoinSet::new();
    for _ in 0..200 {
        reset.spawn(&mut conns, async {});
    }
    while conns.join_next().await.is_some() {}
    assert_eq!(reset.live(), 0);
}

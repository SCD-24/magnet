//! Tests of `vsock.rs`: the `CONNECT` handshake against a stand-in Firecracker vsock muxer.
//! Also holds the stand-ins the relay tests share.

use std::sync::{Arc, Mutex};

use tokio::net::UnixListener;
use tokio::task::{JoinHandle, JoinSet};

use super::*;

/// Guard against a hang; every wait below ends on an event long before it.
const WAIT: Duration = Duration::from_secs(5);

/// A spawned task that is aborted when dropped, so a test that fails early leaves nothing
/// running.
pub(crate) struct Task(pub(crate) JoinHandle<()>);

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// What the stand-in muxer does after its reply.
#[derive(Clone, Copy)]
pub(crate) enum Then {
    /// Echoes every byte back.
    Echo,
    /// Holds the connection open and sends nothing more.
    Hold,
    /// Closes the connection.
    Close,
}

/// A stand-in for Firecracker's vsock muxer at `uds`: reads each `CONNECT <port>\n`, records
/// the line, writes `reply` and then does `then`. It runs until the task is dropped.
pub(crate) fn fake_mux(
    uds: &Path,
    reply: impl Into<Vec<u8>>,
    then: Then,
) -> (Task, Arc<Mutex<Vec<String>>>) {
    let listener = UnixListener::bind(uds).unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let reply: Arc<[u8]> = reply.into().into();
    let task = tokio::spawn(async move {
        let mut conns = JoinSet::new();
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            conns.spawn(answer(stream, log.clone(), reply.clone(), then));
        }
    });
    (Task(task), seen)
}

/// One muxer connection: records the `CONNECT` line, writes `reply`, then does `then`.
async fn answer(
    mut stream: UnixStream,
    log: Arc<Mutex<Vec<String>>>,
    reply: Arc<[u8]>,
    then: Then,
) {
    let mut line = Vec::new();
    while !line.ends_with(b"\n") {
        match stream.read_u8().await {
            Ok(b) => line.push(b),
            Err(_) => return,
        }
    }
    log.lock()
        .unwrap()
        .push(String::from_utf8_lossy(&line).into_owned());
    if stream.write_all(&reply).await.is_err() {
        return;
    }
    match then {
        Then::Echo => {
            let (mut r, mut w) = stream.split();
            let _ = tokio::io::copy(&mut r, &mut w).await;
        }
        Then::Hold => std::future::pending::<()>().await,
        Then::Close => {}
    }
}

#[tokio::test]
async fn the_handshake_asks_for_the_port_and_then_carries_the_guest_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let uds = dir.path().join("vsock.sock");
    // The reply and the guest's first bytes arrive in one read: nothing past the line is lost.
    let (_mux, seen) = fake_mux(&uds, b"OK 1073741824\nhello", Then::Echo);

    let mut stream = connect(&uds, DAEMON_PORT, WAIT).await.unwrap();
    let mut hello = [0u8; 5];
    tokio::time::timeout(WAIT, stream.read_exact(&mut hello))
        .await
        .expect("the guest's first bytes never arrived")
        .unwrap();
    assert_eq!(&hello, b"hello");
    stream.write_all(b"ping").await.unwrap();
    let mut pong = [0u8; 4];
    tokio::time::timeout(WAIT, stream.read_exact(&mut pong))
        .await
        .expect("the echo never came back")
        .unwrap();
    assert_eq!(&pong, b"ping");
    assert_eq!(seen.lock().unwrap().as_slice(), ["CONNECT 4231\n"]);
}

#[tokio::test]
async fn any_reply_but_ok_and_a_number_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    for (i, reply) in [
        &b"NO 1\n"[..],
        b"OK \n",
        b"OK x\n",
        b"ok 1\n",
        b"OK 1 2\n",
        b"\n",
        b"OK 1",
    ]
    .into_iter()
    .enumerate()
    {
        let uds = dir.path().join(format!("vsock-{i}.sock"));
        let (_mux, _) = fake_mux(&uds, reply, Then::Close);
        let result = connect(&uds, SYNC_PORT, WAIT).await;
        let shown = String::from_utf8_lossy(reply);
        assert!(result.is_err(), "{shown:?} accepted");
    }
}

#[tokio::test]
async fn a_reply_longer_than_64_bytes_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let uds = dir.path().join("vsock.sock");
    let long = format!("OK {}\n", "1".repeat(80));
    let (_mux, _) = fake_mux(&uds, long, Then::Hold);
    let err = connect(&uds, DAEMON_PORT, WAIT).await.unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::ConnectionRefused, "{err}");
    assert!(err.to_string().contains("too long"), "{err}");
}

#[tokio::test(start_paused = true)]
async fn a_silent_muxer_times_out() {
    let dir = tempfile::tempdir().unwrap();
    let uds = dir.path().join("vsock.sock");
    let (_mux, _) = fake_mux(&uds, b"", Then::Hold);
    let err = connect(&uds, DAEMON_PORT, WAIT).await.unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::TimedOut, "{err}");
}

#[tokio::test]
async fn a_missing_socket_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    let err = connect(&dir.path().join("none.sock"), DAEMON_PORT, WAIT)
        .await
        .unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::NotFound, "{err}");
}

/// The port numbers are the contract with the VM daemon; changing one breaks the guest.
#[test]
fn the_vsock_ports_are_pinned() {
    assert_eq!(DAEMON_PORT, 4231);
    assert_eq!(SYNC_PORT, 4241);
    assert_eq!(EGRESS_PROXY_PORT, 4212);
    assert_eq!(OBJECT_STORE_PORT, 4243);
    assert_eq!(RELAY_PORTS, [4241, 4212, 4243]);
}

//! Tests of the transparent relay with a TCP stand-in for the vsock dial, an in-process fake
//! Egress Proxy, and a listener that stamps every connection with one original destination (the
//! stand-in for `SO_ORIGINAL_DST`, which needs an iptables `REDIRECT`).

use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

use crate::fakedns::{AllocError, FakeDns, POOL_NET};
use crate::relay::{Accept, Accepted, Head, TcpEnds};
use crate::transparent::{is_tunnel_open, serve, MAX_ANSWER};
use crate::vsock::{BoxIo, Dial, TcpDial};

/// Guard against a hang; every wait below ends on an event long before it.
const WAIT: Duration = Duration::from_secs(10);
const LINE: &[u8] = b"MAGNET-AGENT 01ARZ3NDEKTSV4RRFFQ69G5FAV\r\n";
const NAME: &str = "example.com";
const PORT: u16 = 8443;
const OK: &[u8] = b"HTTP/1.1 200 Connection established\r\n\r\n";

/// What the fake proxy saw on one connection: the bytes up to the end of the `CONNECT`
/// request, and every byte after it.
struct Seen {
    request: Vec<u8>,
    forwarded: Vec<u8>,
}

/// Reads byte-wise until `end` (or end of stream); never more.
async fn read_until(sock: &mut TcpStream, end: &[u8]) -> Vec<u8> {
    let mut got = Vec::new();
    let mut byte = [0u8; 1];
    while !got.ends_with(end) && sock.read(&mut byte).await.unwrap_or(0) == 1 {
        got.push(byte[0]);
    }
    got
}

/// A fake Egress Proxy: takes the identity line and the request, writes `answer`, then echoes
/// everything else and reports it all on `seen` at end of stream.
async fn fake_proxy(answer: Vec<u8>) -> (SocketAddr, mpsc::UnboundedReceiver<Seen>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, seen) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((sock, _)) = listener.accept().await {
            tokio::spawn(proxy_one(sock, answer.clone(), tx.clone()));
        }
    });
    (addr, seen)
}

async fn proxy_one(mut sock: TcpStream, answer: Vec<u8>, tx: mpsc::UnboundedSender<Seen>) {
    let mut request = read_until(&mut sock, b"\r\n").await;
    request.extend(read_until(&mut sock, b"\r\n\r\n").await);
    let _ = sock.write_all(&answer).await;
    let mut forwarded = Vec::new();
    let mut buf = [0u8; 1024];
    while let Ok(n @ 1..) = sock.read(&mut buf).await {
        forwarded.extend_from_slice(&buf[..n]);
        let _ = sock.write_all(&buf[..n]).await;
    }
    let _ = tx.send(Seen { request, forwarded });
}

/// [`TcpDial`] that counts its dials.
#[derive(Debug)]
struct Counted(TcpDial, Arc<AtomicUsize>);

#[async_trait]
impl Dial for Counted {
    async fn dial(&self) -> io::Result<BoxIo> {
        self.1.fetch_add(1, Ordering::SeqCst);
        self.0.dial().await
    }
}

/// A listener whose every connection was redirected from `orig_dst`.
struct Redirected(TcpListener, SocketAddrV4);

#[async_trait]
impl Accept for Redirected {
    async fn accept(&self) -> io::Result<Accepted> {
        let (stream, peer) = self.0.accept().await?;
        let local = stream.local_addr()?;
        let orig_dst = Some(self.1);
        let ends = Some(TcpEnds {
            peer,
            local,
            orig_dst,
        });
        Ok(Accepted {
            io: Box::new(stream),
            ends,
        })
    }
}

/// The identity of every redirected connection is [`LINE`].
struct Agent;

#[async_trait]
impl Head for Agent {
    async fn head(&self, ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        ends?.orig_dst.map(|_| LINE.to_vec())
    }
}

/// A running transparent relay; dropping it stops the relay.
struct Running {
    addr: SocketAddr,
    dials: Arc<AtomicUsize>,
    seen: mpsc::UnboundedReceiver<Seen>,
    _stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A relay with cap `max` whose connections were all sent to `orig_ip:PORT`, in front of a
/// proxy that answers `answer`; `dns` maps [`NAME`].
async fn start(dns: &FakeDns, orig_ip: Ipv4Addr, answer: &[u8], max: usize) -> Running {
    let proxy = fake_proxy(answer.to_vec()).await;
    start_to(dns, orig_ip, proxy, max).await
}

/// [`start`] in front of the given proxy and its report channel.
async fn start_to(
    dns: &FakeDns,
    orig_ip: Ipv4Addr,
    (proxy, seen): (SocketAddr, mpsc::UnboundedReceiver<Seen>),
    max: usize,
) -> Running {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let accept = Redirected(listener, SocketAddrV4::new(orig_ip, PORT));
    let dials = Arc::new(AtomicUsize::new(0));
    let dial = Arc::new(Counted(TcpDial(proxy), dials.clone()));
    let (stop_tx, stop) = oneshot::channel();
    let shutdown = async move {
        let _ = stop.await;
    };
    let task = tokio::spawn(serve(
        dns.clone(),
        accept,
        dial,
        Arc::new(Agent),
        max,
        shutdown,
    ));
    Running {
        addr,
        dials,
        seen,
        _stop: stop_tx,
        task,
    }
}

fn mapped() -> (FakeDns, Ipv4Addr) {
    let dns = FakeDns::default();
    let ip = dns.lookup_or_alloc(NAME).unwrap();
    (dns, ip)
}

/// Bytes until end of stream; an error (a reset) counts as the end.
async fn read_to_end(client: &mut TcpStream) -> Vec<u8> {
    let mut got = Vec::new();
    let read = client.read_to_end(&mut got);
    let _ = tokio::time::timeout(WAIT, read)
        .await
        .expect("closed in time");
    got
}

async fn echo(client: &mut TcpStream, bytes: &[u8]) {
    client.write_all(bytes).await.unwrap();
    let mut back = vec![0u8; bytes.len()];
    let read = client.read_exact(&mut back);
    tokio::time::timeout(WAIT, read).await.unwrap().unwrap();
    assert_eq!(back, bytes);
}

async fn next_seen(running: &mut Running) -> Seen {
    tokio::time::timeout(WAIT, running.seen.recv())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn a_200_tunnel_carries_bytes_both_ways_after_the_line_and_connect() {
    let (dns, ip) = mapped();
    let mut running = start(&dns, ip, OK, 4).await;
    let mut client = TcpStream::connect(running.addr).await.unwrap();
    echo(&mut client, b"hello").await;
    drop(client);
    let seen = next_seen(&mut running).await;
    let mut want = LINE.to_vec();
    want.extend_from_slice(b"CONNECT example.com:8443 HTTP/1.1\r\nHost: example.com:8443\r\n\r\n");
    assert_eq!(seen.request, want);
    assert_eq!(seen.forwarded, b"hello");
}

#[tokio::test]
async fn tunnel_bytes_sent_with_the_answer_reach_the_client() {
    let (dns, ip) = mapped();
    let answer = [b"HTTP/1.0 200 OK\r\n\r\n".as_slice(), b"early"].concat();
    let running = start(&dns, ip, &answer, 4).await;
    let mut client = TcpStream::connect(running.addr).await.unwrap();
    let mut early = [0u8; 5];
    let read = client.read_exact(&mut early);
    tokio::time::timeout(WAIT, read).await.unwrap().unwrap();
    assert_eq!(&early, b"early");
    echo(&mut client, b"after").await;
}

/// What an SSH server sends first, before the client has written anything.
const BANNER: &[u8] = b"SSH-2.0-test\r\n";
/// How long a silent client waits for the upstream's first bytes.
const BANNER_WAIT: Duration = Duration::from_secs(1);

/// A fake Egress Proxy that answers [`OK`], then writes [`BANNER`] in a write of its own, and
/// holds the connection open.
async fn banner_proxy() -> (SocketAddr, mpsc::UnboundedReceiver<Seen>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (_tx, seen) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        read_until(&mut sock, b"\r\n\r\n").await;
        sock.write_all(OK).await.unwrap();
        sock.write_all(BANNER).await.unwrap();
        let _ = sock.read_to_end(&mut Vec::new()).await;
    });
    (addr, seen)
}

/// Upstream bytes written after the answer, not with it, reach a client that has written
/// nothing.
#[tokio::test]
async fn bytes_after_the_answer_reach_a_silent_client() {
    let (dns, ip) = mapped();
    let running = start_to(&dns, ip, banner_proxy().await, 4).await;
    let mut client = TcpStream::connect(running.addr).await.unwrap();
    let mut banner = vec![0u8; BANNER.len()];
    let read = tokio::time::timeout(BANNER_WAIT, client.read_exact(&mut banner));
    read.await.expect("the banner was held back").unwrap();
    assert_eq!(banner, BANNER);
}

#[tokio::test]
async fn a_refusal_closes_with_nothing_forwarded() {
    let (dns, ip) = mapped();
    let mut running = start(&dns, ip, b"HTTP/1.1 403 Forbidden\r\n\r\n", 4).await;
    let mut client = TcpStream::connect(running.addr).await.unwrap();
    let _ = client.write_all(b"secret").await;
    assert_eq!(read_to_end(&mut client).await, b"");
    assert_eq!(next_seen(&mut running).await.forwarded, b"");
}

#[tokio::test]
async fn an_answer_header_over_the_cap_closes() {
    let (dns, ip) = mapped();
    let answer = [
        b"HTTP/1.1 200 OK\r\nX: ".as_slice(),
        &vec![b'a'; MAX_ANSWER],
    ]
    .concat();
    let mut running = start(&dns, ip, &answer, 4).await;
    let mut client = TcpStream::connect(running.addr).await.unwrap();
    assert_eq!(read_to_end(&mut client).await, b"");
    assert_eq!(next_seen(&mut running).await.forwarded, b"");
}

#[tokio::test]
async fn an_address_with_no_name_closes_before_the_proxy_is_dialled() {
    let (dns, _) = mapped();
    let unknown = Ipv4Addr::from(u32::from(POOL_NET) + 999);
    let running = start(&dns, unknown, OK, 4).await;
    let mut client = TcpStream::connect(running.addr).await.unwrap();
    assert_eq!(read_to_end(&mut client).await, b"");
    assert_eq!(running.dials.load(Ordering::SeqCst), 0);
}

#[test]
fn names_with_crlf_or_space_never_enter_the_map() {
    let dns = FakeDns::default();
    for evil in [
        "evil.com\r\nX-Injected: 1",
        "evil.com HTTP/1.1",
        "evil.com:80",
    ] {
        assert_eq!(dns.lookup_or_alloc(evil), Err(AllocError::InvalidName));
    }
}

#[tokio::test]
async fn a_connection_over_the_cap_is_closed() {
    let (dns, ip) = mapped();
    let running = start(&dns, ip, OK, 1).await;
    let mut first = TcpStream::connect(running.addr).await.unwrap();
    echo(&mut first, b"held").await;
    let mut second = TcpStream::connect(running.addr).await.unwrap();
    assert_eq!(read_to_end(&mut second).await, b"");
    assert_eq!(running.dials.load(Ordering::SeqCst), 1);
}

#[test]
fn only_a_1_x_200_status_line_opens_the_tunnel() {
    assert!(is_tunnel_open(b"HTTP/1.1 200\r\n\r\n"));
    assert!(is_tunnel_open(b"HTTP/1.0 200 OK\r\n\r\n"));
    for no in [
        b"HTTP/1.1 201 Created\r\n\r\n".as_slice(),
        b"HTTP/1.1 2000\r\n\r\n",
        b"HTTP/2 200\r\n\r\n",
        b"HTTP/1.1  200\r\n\r\n",
        b"http/1.1 200\r\n\r\n",
        b"\r\n\r\n",
        b"",
    ] {
        assert!(!is_tunnel_open(no), "{:?}", String::from_utf8_lossy(no));
    }
}

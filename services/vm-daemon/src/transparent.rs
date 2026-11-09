//! Transparent egress: connections `REDIRECT`ed to `127.0.0.1:3129` reach the Egress Proxy as
//! `CONNECT <name>:<port>` tunnels. The name is the one the fake DNS ([`FakeDns`]) handed the
//! original destination address out for, never anything the connecting process sent; the port
//! is the original destination's. A connection to an address with no live name is closed
//! before the proxy is dialled. Each upstream starts with the connection's identity line, then
//! the `CONNECT`; the connection's bytes flow only once the proxy answers `200`.

use std::future::Future;
use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::fakedns::FakeDns;
use crate::peer_uid::{EgressIdentity, ProcTables, TransparentIdentity};
use crate::relay::{self, Accept, Handshake, Head, RelayTarget, TcpEnds, TransparentListener};
use crate::vsock::{self, BoxIo, Dial, VsockDial};

/// Where `REDIRECT`ed connections arrive.
pub const TRANSPARENT_ADDR: SocketAddr =
    SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 3129));
/// Most connections the transparent listener carries at once; one over the cap is closed.
pub const MAX_CONNECTIONS: usize = 256;
/// Longest wait for the proxy's whole answer to a `CONNECT`.
pub const ANSWER_TIMEOUT: Duration = Duration::from_secs(15);
/// Largest answer header the proxy may send, blank line included.
pub const MAX_ANSWER: usize = 8 * 1024;
/// The blank line that ends an answer header.
const END_OF_HEADER: &[u8] = b"\r\n\r\n";
/// The status lines that open a tunnel start with one of these versions, then exactly `200`.
const VERSIONS: [&[u8]; 2] = [b"HTTP/1.1", b"HTTP/1.0"];
const OK: &[u8] = b"200";

/// The live name the fake DNS handed out for the connection's original destination.
fn name_of(dns: &FakeDns, ends: Option<TcpEnds>) -> Option<(String, u16)> {
    let orig_dst = ends?.orig_dst?;
    let name = dns.name_of(*orig_dst.ip())?;
    Some((name, orig_dst.port()))
}

/// The [`Head`] of the transparent relay: `identity`'s line, for a connection whose original
/// destination has a live name only; any other connection closes before anything is dialled.
pub struct KnownName {
    dns: FakeDns,
    identity: Arc<dyn Head>,
}

impl KnownName {
    /// Names from `dns`, lines from `identity`.
    #[must_use]
    pub fn new(dns: FakeDns, identity: Arc<dyn Head>) -> Self {
        Self { dns, identity }
    }
}

#[async_trait]
impl Head for KnownName {
    async fn head(&self, ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        if name_of(&self.dns, ends).is_none() {
            tracing::debug!("transparent connection to an address with no live name: closed");
            return None;
        }
        self.identity.head(ends).await
    }
}

/// The [`Handshake`] of the transparent relay: asks the proxy for a tunnel to the connection's
/// name and original port, and goes on only when the proxy answers `200`.
pub struct ConnectTunnel {
    dns: FakeDns,
}

impl ConnectTunnel {
    /// Names from `dns`.
    #[must_use]
    pub fn new(dns: FakeDns) -> Self {
        Self { dns }
    }
}

#[async_trait]
impl Handshake for ConnectTunnel {
    async fn run(&self, upstream: &mut BoxIo, ends: Option<TcpEnds>) -> io::Result<()> {
        let (name, port) = name_of(&self.dns, ends).ok_or_else(|| refused("name expired"))?;
        let request = format!("CONNECT {name}:{port} HTTP/1.1\r\nHost: {name}:{port}\r\n\r\n");
        upstream.write_all(request.as_bytes()).await?;
        let answer = tokio::time::timeout(ANSWER_TIMEOUT, read_answer(upstream))
            .await
            .map_err(|_| refused("no answer in time"))??;
        if is_tunnel_open(&answer) {
            return Ok(());
        }
        tracing::debug!(
            name,
            status = status_code(&answer),
            "proxy refused the tunnel"
        );
        Err(refused("tunnel refused"))
    }
}

fn refused(why: &str) -> io::Error {
    io::Error::new(io::ErrorKind::ConnectionRefused, why.to_string())
}

/// The proxy's answer header up to and including its blank line, read a byte at a time so no
/// byte of the tunnel after it is taken.
async fn read_answer(upstream: &mut BoxIo) -> io::Result<Vec<u8>> {
    let mut answer = Vec::new();
    let mut byte = [0u8; 1];
    while !answer.ends_with(END_OF_HEADER) {
        if answer.len() >= MAX_ANSWER {
            return Err(refused("answer header too long"));
        }
        if upstream.read(&mut byte).await? == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        answer.extend_from_slice(&byte);
    }
    Ok(answer)
}

/// The tokens of the answer's status line.
fn status_tokens(answer: &[u8]) -> impl Iterator<Item = &[u8]> {
    let end = answer
        .windows(2)
        .position(|w| w == b"\r\n")
        .unwrap_or(answer.len());
    answer.get(..end).unwrap_or_default().split(|b| *b == b' ')
}

/// Whether `answer` opens a tunnel: its status line is `HTTP/1.1 200` or `HTTP/1.0 200`,
/// optionally followed by a reason phrase.
#[must_use]
pub fn is_tunnel_open(answer: &[u8]) -> bool {
    let mut tokens = status_tokens(answer);
    let version_ok = tokens.next().is_some_and(|v| VERSIONS.contains(&v));
    version_ok && tokens.next() == Some(OK)
}

/// The status code of `answer` for the logs: three digits, or `malformed`.
fn status_code(answer: &[u8]) -> &str {
    let code = status_tokens(answer).nth(1).unwrap_or_default();
    match std::str::from_utf8(code) {
        Ok(c) if c.len() == 3 && c.bytes().all(|b| b.is_ascii_digit()) => c,
        _ => "malformed",
    }
}

/// Relays every connection accepted on `listener` as a tunnel through the proxy `dial` reaches,
/// at most `max` at once, until `shutdown` resolves. Names come from `dns`, identity lines
/// from `identity`.
pub async fn serve(
    dns: FakeDns,
    listener: impl Accept,
    dial: Arc<dyn Dial>,
    identity: Arc<dyn Head>,
    max: usize,
    shutdown: impl Future<Output = ()>,
) {
    let target = RelayTarget {
        name: "transparent",
        dial,
        head: Arc::new(KnownName::new(dns.clone(), identity)),
    };
    let handshake = Arc::new(ConnectTunnel::new(dns));
    relay::serve_with_handshake(target, handshake, listener, max, shutdown).await;
}

/// Starts the transparent relay on `addr` ([`TRANSPARENT_ADDR`] in the daemon) to host vsock
/// port 4212, with names from `dns`, until `shutdown` resolves.
///
/// # Errors
/// When `addr` cannot be bound, naming it.
pub async fn start_transparent(
    addr: SocketAddr,
    dns: FakeDns,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> io::Result<()> {
    let listener = TcpListener::bind(addr).await.map_err(|e| {
        io::Error::new(
            e.kind(),
            format!("cannot bind the transparent relay on {addr}: {e}"),
        )
    })?;
    let identity = TransparentIdentity(EgressIdentity::new(ProcTables));
    tokio::spawn(serve(
        dns,
        TransparentListener(listener),
        Arc::new(VsockDial::new(vsock::EGRESS_PORT)),
        Arc::new(identity),
        MAX_CONNECTIONS,
        shutdown,
    ));
    Ok(())
}

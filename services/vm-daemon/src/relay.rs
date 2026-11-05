//! Byte relays from a local listener inside the VM to one fixed [`Dial`] target: the Egress
//! Proxy relay (`127.0.0.1:3128` to host vsock 4212) and the object-store relay (a root-only
//! unix socket to host vsock 4243). A relay never reads or logs the bytes it carries. A relay
//! given a [`Head`] writes the head upstream before it carries any byte of the connection, so
//! nothing the connecting process sends can come first.

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use service_kit::pump::{pump, PumpCause};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, UnixListener};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinSet;

use crate::vsock::{BoxIo, Dial};

/// Most connections one relay carries at once; a connection over the cap is closed at once.
pub const MAX_CONNECTIONS: usize = 64;
/// Longest wait for the target to accept a relayed connection.
pub const DIAL_TIMEOUT: Duration = Duration::from_secs(10);
/// Longest wait for a connection's [`Head`]; a head not ready by then closes the connection, so
/// a stalled lookup cannot hold a relay slot.
pub const HEAD_TIMEOUT: Duration = Duration::from_secs(2);
/// Pause after a failed accept (for example out of file descriptors) before the next one.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// Both ends of an accepted TCP connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TcpEnds {
    /// The connecting side.
    pub peer: SocketAddr,
    /// The side the relay accepted on.
    pub local: SocketAddr,
}

/// A connection a relay accepted.
pub struct Accepted {
    /// The connection itself.
    pub io: BoxIo,
    /// Its addresses; `None` for a connection that has none (a unix socket).
    pub ends: Option<TcpEnds>,
}

/// A listener whose connections a relay accepts.
#[async_trait]
pub trait Accept: Send + Sync + 'static {
    /// The next connection.
    async fn accept(&self) -> io::Result<Accepted>;
}

#[async_trait]
impl Accept for TcpListener {
    async fn accept(&self) -> io::Result<Accepted> {
        let (stream, peer) = TcpListener::accept(self).await?;
        let ends = stream
            .local_addr()
            .ok()
            .map(|local| TcpEnds { peer, local });
        Ok(Accepted {
            io: Box::new(stream),
            ends,
        })
    }
}

#[async_trait]
impl Accept for UnixListener {
    async fn accept(&self) -> io::Result<Accepted> {
        let (stream, _) = UnixListener::accept(self).await?;
        Ok(Accepted {
            io: Box::new(stream),
            ends: None,
        })
    }
}

/// What a relay writes upstream ahead of a connection's bytes.
#[async_trait]
pub trait Head: Send + Sync + 'static {
    /// The bytes to write first, or `None` to close the connection with nothing forwarded.
    async fn head(&self, ends: Option<TcpEnds>) -> Option<Vec<u8>>;
}

/// The head of a relay that adds nothing to what it carries.
struct NoHead;

#[async_trait]
impl Head for NoHead {
    async fn head(&self, _ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        Some(Vec::new())
    }
}

/// Where a relay sends its connections.
pub struct RelayTarget {
    /// Labels the logs.
    pub name: &'static str,
    /// Opens the connection to the target.
    pub dial: Arc<dyn Dial>,
    /// What goes upstream first on each connection.
    pub head: Arc<dyn Head>,
}

/// Binds a unix socket at `path` that only root can reach: its directory is created (or
/// reset) with mode 0700 and the socket gets mode 0600. A stale socket file is replaced.
///
/// # Errors
/// When the directory or socket cannot be created.
pub fn bind_private_unix(path: &Path) -> io::Result<UnixListener> {
    if let Some(dir) = path.parent() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

/// Relays every connection accepted on `listener` to a new connection from `dial`, at most
/// `max` at once, until `shutdown` resolves; then the open connections are closed. `name`
/// labels the logs.
pub async fn serve(
    name: &'static str,
    listener: impl Accept,
    dial: Arc<dyn Dial>,
    max: usize,
    shutdown: impl Future<Output = ()>,
) {
    let target = RelayTarget {
        name,
        dial,
        head: Arc::new(NoHead),
    };
    serve_with_head(target, listener, max, shutdown).await;
}

/// [`serve`] to `target`: each connection's upstream starts with the target's [`Head`], and a
/// connection without one is closed before anything is dialled.
pub async fn serve_with_head(
    target: RelayTarget,
    listener: impl Accept,
    max: usize,
    shutdown: impl Future<Output = ()>,
) {
    let target = Arc::new(target);
    let permits = Arc::new(Semaphore::new(max));
    let mut conns = JoinSet::new();
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            () = &mut shutdown => break,
            Some(_) = conns.join_next(), if !conns.is_empty() => {}
            accepted = listener.accept() => match accepted {
                Ok(conn) => admit(&target, conn, &permits, max, &mut conns),
                Err(e) => {
                    tracing::warn!(relay = target.name, error = %e, "relay accept failed");
                    tokio::time::sleep(ACCEPT_BACKOFF).await;
                }
            },
        }
    }
    conns.shutdown().await;
}

/// Starts relaying `conn` when a slot is free; otherwise dropping it closes it.
fn admit(
    target: &Arc<RelayTarget>,
    conn: Accepted,
    permits: &Arc<Semaphore>,
    max: usize,
    conns: &mut JoinSet<()>,
) {
    if let Ok(permit) = permits.clone().try_acquire_owned() {
        conns.spawn(relay_one(target.clone(), conn, permit));
    } else {
        tracing::warn!(
            relay = target.name,
            max,
            "relay at its cap: connection closed"
        );
    }
}

async fn relay_one(target: Arc<RelayTarget>, conn: Accepted, _permit: OwnedSemaphorePermit) {
    let Some(head) = head_of(&target, conn.ends).await else {
        return;
    };
    let Some(upstream) = open_upstream(&target, &head).await else {
        return;
    };
    // The first end of stream or error from either side closes both sides, so a half-closed
    // connection cannot hold its slot.
    let end = pump(conn.io, upstream, None).await;
    if end.cause == PumpCause::Error {
        tracing::debug!(
            relay = target.name,
            "relayed connection ended with an error"
        );
    }
}

/// The head of a connection; `None` (logged) when there is none or it takes too long.
async fn head_of(target: &RelayTarget, ends: Option<TcpEnds>) -> Option<Vec<u8>> {
    let found = tokio::time::timeout(HEAD_TIMEOUT, target.head.head(ends)).await;
    let name = target.name;
    match found {
        Ok(Some(head)) => Some(head),
        Ok(None) => {
            tracing::warn!(relay = name, "no head for the connection: closed");
            None
        }
        Err(_) => {
            tracing::warn!(relay = name, "the connection's head took too long: closed");
            None
        }
    }
}

/// A new connection to the target with `head` already written.
async fn open_upstream(target: &RelayTarget, head: &[u8]) -> Option<BoxIo> {
    let opened = tokio::time::timeout(DIAL_TIMEOUT, async {
        let mut upstream = target.dial.dial().await?;
        upstream.write_all(head).await?;
        Ok::<_, io::Error>(upstream)
    })
    .await;
    let name = target.name;
    match opened {
        Ok(Ok(upstream)) => Some(upstream),
        Ok(Err(e)) => {
            tracing::warn!(relay = name, error = %e, "relay target refused the connection");
            None
        }
        Err(_) => {
            tracing::warn!(relay = name, "relay target did not answer in time");
            None
        }
    }
}

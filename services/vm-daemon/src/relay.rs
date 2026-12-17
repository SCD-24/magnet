//! Byte relays from a local listener inside the VM to one fixed [`Dial`] target: the Egress
//! Proxy relay (`127.0.0.1:3128` to host vsock 4212) and the object-store relay (a root-only
//! unix socket to host vsock 4243). A relay never reads or logs the bytes it carries. A relay
//! given a [`Head`] writes the head upstream before it carries any byte of the connection, so
//! nothing the connecting process sends can come first. A relay given a [`Handshake`] runs it on
//! the upstream after the head and before it carries any byte of the connection.

use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use async_trait::async_trait;
use service_kit::pump::{pump, PumpCause};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream, UnixListener};
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};
use tokio::task::{AbortHandle, JoinSet};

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
    /// Where the connecting side meant to go before a `REDIRECT` sent it here
    /// (`SO_ORIGINAL_DST`); only a [`TransparentListener`] fills it.
    pub orig_dst: Option<SocketAddrV4>,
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
        let ends = stream.local_addr().ok().map(|local| TcpEnds {
            peer,
            local,
            orig_dst: None,
        });
        Ok(Accepted {
            io: Box::new(stream),
            ends,
        })
    }
}

/// A TCP listener that `REDIRECT`ed connections reach: each accepted connection's ends carry
/// its original destination.
pub struct TransparentListener(pub TcpListener);

#[async_trait]
impl Accept for TransparentListener {
    async fn accept(&self) -> io::Result<Accepted> {
        let (stream, peer) = self.0.accept().await?;
        let orig_dst = original_dst(&stream);
        let ends = stream.local_addr().ok().map(|local| TcpEnds {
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

/// The destination `stream` was sent to before a `REDIRECT` (`SO_ORIGINAL_DST`); `None` when
/// the kernel has none (a connection that was not redirected, or not IPv4).
fn original_dst(stream: &TcpStream) -> Option<SocketAddrV4> {
    let mut addr = libc::sockaddr_in {
        sin_family: 0,
        sin_port: 0,
        sin_addr: libc::in_addr { s_addr: 0 },
        sin_zero: [0; 8],
    };
    let mut len = libc::socklen_t::try_from(std::mem::size_of::<libc::sockaddr_in>()).ok()?;
    // SAFETY: the fd is the open socket `stream` borrows; `addr` and `len` are live, writable
    // and `len` is `addr`'s size, so the kernel writes at most that many bytes into it.
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_IP,
            libc::SO_ORIGINAL_DST,
            (&raw mut addr).cast(),
            &raw mut len,
        )
    };
    if rc != 0 || i32::from(addr.sin_family) != libc::AF_INET {
        return None;
    }
    let ip = Ipv4Addr::from(u32::from_be(addr.sin_addr.s_addr));
    Some(SocketAddrV4::new(ip, u16::from_be(addr.sin_port)))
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
pub(crate) struct NoHead;

#[async_trait]
impl Head for NoHead {
    async fn head(&self, _ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        Some(Vec::new())
    }
}

/// What a relay does on the upstream after the head is written and before it carries any byte
/// of the connection, such as asking the target for a tunnel and reading its answer. Bounding
/// its time is up to the implementation.
#[async_trait]
pub trait Handshake: Send + Sync + 'static {
    /// Runs on `upstream`; an error closes both sides with nothing forwarded.
    ///
    /// # Errors
    /// When the target refuses or the exchange fails.
    async fn run(&self, upstream: &mut BoxIo, ends: Option<TcpEnds>) -> io::Result<()>;
}

/// The handshake of a relay that exchanges nothing with its target.
struct NoHandshake;

#[async_trait]
impl Handshake for NoHandshake {
    async fn run(&self, _upstream: &mut BoxIo, _ends: Option<TcpEnds>) -> io::Result<()> {
        Ok(())
    }
}

/// A [`RelayTarget`] and the [`Handshake`] each of its connections runs.
struct Route {
    target: RelayTarget,
    handshake: Arc<dyn Handshake>,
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

/// Closes, on demand, every connection the relays given it are carrying, while they go on
/// accepting; cheap to clone. After a restore from a snapshot the host ends of the vsock
/// connections are gone, so what a relay still carries is dead or half-dead.
#[derive(Debug, Clone, Default)]
pub struct RelayReset(Arc<Mutex<LiveConns>>);

/// The relayed connections in flight, by an id unique to the handle.
#[derive(Debug, Default)]
struct LiveConns {
    next: u64,
    conns: HashMap<u64, AbortHandle>,
}

/// Drops a connection's entry when its task ends, aborted or not.
struct Tracked {
    reset: RelayReset,
    id: u64,
}

impl Drop for Tracked {
    fn drop(&mut self) {
        self.reset.lock().conns.remove(&self.id);
    }
}

impl RelayReset {
    fn lock(&self) -> std::sync::MutexGuard<'_, LiveConns> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Closes every connection in flight (both sides) and returns how many there were. The
    /// listeners are left as they are.
    #[must_use]
    pub fn reset(&self) -> usize {
        let drained: Vec<AbortHandle> = self.lock().conns.drain().map(|(_, h)| h).collect();
        for conn in &drained {
            conn.abort();
        }
        drained.len()
    }

    /// How many connections are in flight.
    #[must_use]
    pub fn live(&self) -> usize {
        self.lock().conns.len()
    }

    /// Spawns `conn` on `conns`, tracked until its task ends. The task does not start `conn`
    /// until its entry is in, so its own removal cannot run before the entry exists (which
    /// would leave a dead entry behind); the lock is held only for the bookkeeping, never
    /// across the spawn.
    pub(crate) fn spawn(
        &self,
        conns: &mut JoinSet<()>,
        conn: impl Future<Output = ()> + Send + 'static,
    ) {
        let id = {
            let mut live = self.lock();
            let id = live.next;
            live.next += 1;
            id
        };
        let tracked = Tracked {
            reset: self.clone(),
            id,
        };
        let (registered, entered) = oneshot::channel::<()>();
        let handle = conns.spawn(async move {
            let _tracked = tracked;
            // Err only when the sender is gone, which `spawn` does after the insert either way.
            let _ = entered.await;
            conn.await;
        });
        self.lock().conns.insert(id, handle);
        let _ = registered.send(());
    }
}

/// The process-wide reset of the egress relay: what `PostRestore` resets unless given another.
#[must_use]
pub fn egress_reset() -> RelayReset {
    static RESET: OnceLock<RelayReset> = OnceLock::new();
    RESET.get_or_init(RelayReset::default).clone()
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
    serve_with_handshake(target, Arc::new(NoHandshake), listener, max, shutdown).await;
}

/// [`serve_with_head`] whose connections in flight `reset` can close ([`RelayReset::reset`]).
pub async fn serve_with_reset(
    target: RelayTarget,
    listener: impl Accept,
    max: usize,
    reset: RelayReset,
    shutdown: impl Future<Output = ()>,
) {
    let handshake = Arc::new(NoHandshake);
    serve_tracked(target, handshake, listener, max, reset, shutdown).await;
}

/// [`serve_with_head`], and `handshake` runs on each upstream after its head; a connection whose
/// handshake fails is closed on both sides.
pub async fn serve_with_handshake(
    target: RelayTarget,
    handshake: Arc<dyn Handshake>,
    listener: impl Accept,
    max: usize,
    shutdown: impl Future<Output = ()>,
) {
    let reset = RelayReset::default();
    serve_tracked(target, handshake, listener, max, reset, shutdown).await;
}

/// [`serve_with_handshake`], each connection tracked by `reset`.
async fn serve_tracked(
    target: RelayTarget,
    handshake: Arc<dyn Handshake>,
    listener: impl Accept,
    max: usize,
    reset: RelayReset,
    shutdown: impl Future<Output = ()>,
) {
    let route = Arc::new(Route { target, handshake });
    let permits = Arc::new(Semaphore::new(max));
    let mut conns = JoinSet::new();
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            () = &mut shutdown => break,
            Some(_) = conns.join_next(), if !conns.is_empty() => {}
            accepted = listener.accept() => match accepted {
                Ok(conn) => admit(&route, conn, &permits, max, &reset, &mut conns),
                Err(e) => {
                    tracing::warn!(relay = route.target.name, error = %e, "relay accept failed");
                    tokio::time::sleep(ACCEPT_BACKOFF).await;
                }
            },
        }
    }
    conns.shutdown().await;
}

/// Starts relaying `conn` when a slot is free; otherwise dropping it closes it.
fn admit(
    route: &Arc<Route>,
    conn: Accepted,
    permits: &Arc<Semaphore>,
    max: usize,
    reset: &RelayReset,
    conns: &mut JoinSet<()>,
) {
    if let Ok(permit) = permits.clone().try_acquire_owned() {
        reset.spawn(conns, relay_one(route.clone(), conn, permit));
    } else {
        tracing::warn!(
            relay = route.target.name,
            max,
            "relay at its cap: connection closed"
        );
    }
}

async fn relay_one(route: Arc<Route>, conn: Accepted, _permit: OwnedSemaphorePermit) {
    let target = &route.target;
    let Some(head) = head_of(target, conn.ends).await else {
        return;
    };
    let Some(mut upstream) = open_upstream(target, &head).await else {
        return;
    };
    if let Err(e) = route.handshake.run(&mut upstream, conn.ends).await {
        tracing::warn!(relay = target.name, error = %e, "relay handshake failed: closed");
        return;
    }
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

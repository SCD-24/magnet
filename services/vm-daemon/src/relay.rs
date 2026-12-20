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

pub const MAX_CONNECTIONS: usize = 64;
pub const DIAL_TIMEOUT: Duration = Duration::from_secs(10);
pub const HEAD_TIMEOUT: Duration = Duration::from_secs(2);
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TcpEnds {
    pub peer: SocketAddr,
    pub local: SocketAddr,
    pub orig_dst: Option<SocketAddrV4>,
}

pub struct Accepted {
    pub io: BoxIo,
    pub ends: Option<TcpEnds>,
}

#[async_trait]
pub trait Accept: Send + Sync + 'static {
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

#[async_trait]
pub trait Head: Send + Sync + 'static {
    async fn head(&self, ends: Option<TcpEnds>) -> Option<Vec<u8>>;
}

pub(crate) struct NoHead;

#[async_trait]
impl Head for NoHead {
    async fn head(&self, _ends: Option<TcpEnds>) -> Option<Vec<u8>> {
        Some(Vec::new())
    }
}

#[async_trait]
pub trait Handshake: Send + Sync + 'static {
    async fn run(&self, upstream: &mut BoxIo, ends: Option<TcpEnds>) -> io::Result<()>;
}

struct NoHandshake;

#[async_trait]
impl Handshake for NoHandshake {
    async fn run(&self, _upstream: &mut BoxIo, _ends: Option<TcpEnds>) -> io::Result<()> {
        Ok(())
    }
}

struct Route {
    target: RelayTarget,
    handshake: Arc<dyn Handshake>,
}

pub struct RelayTarget {
    pub name: &'static str,
    pub dial: Arc<dyn Dial>,
    pub head: Arc<dyn Head>,
}

#[derive(Debug, Clone, Default)]
pub struct RelayReset(Arc<Mutex<LiveConns>>);

#[derive(Debug, Default)]
struct LiveConns {
    next: u64,
    conns: HashMap<u64, AbortHandle>,
}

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

    #[must_use]
    pub fn reset(&self) -> usize {
        let drained: Vec<AbortHandle> = self.lock().conns.drain().map(|(_, h)| h).collect();
        for conn in &drained {
            conn.abort();
        }
        drained.len()
    }

    #[must_use]
    pub fn live(&self) -> usize {
        self.lock().conns.len()
    }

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
            let _ = entered.await;
            conn.await;
        });
        self.lock().conns.insert(id, handle);
        let _ = registered.send(());
    }
}

#[must_use]
pub fn egress_reset() -> RelayReset {
    static RESET: OnceLock<RelayReset> = OnceLock::new();
    RESET.get_or_init(RelayReset::default).clone()
}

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

pub async fn serve_with_head(
    target: RelayTarget,
    listener: impl Accept,
    max: usize,
    shutdown: impl Future<Output = ()>,
) {
    serve_with_handshake(target, Arc::new(NoHandshake), listener, max, shutdown).await;
}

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
    let end = pump(conn.io, upstream, None).await;
    if end.cause == PumpCause::Error {
        tracing::debug!(
            relay = target.name,
            "relayed connection ended with an error"
        );
    }
}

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

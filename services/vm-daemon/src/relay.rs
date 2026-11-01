//! Byte relays from a local listener inside the VM to one fixed [`Dial`] target: the Egress
//! Proxy relay (`127.0.0.1:3128` to host vsock 4212) and the object-store relay (a root-only
//! unix socket to host vsock 4243). A relay never reads or logs the bytes it carries.

use std::future::Future;
use std::io;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use service_kit::pump::{pump, PumpCause};
use tokio::net::{TcpListener, UnixListener};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinSet;

use crate::vsock::{BoxIo, Dial};

/// Most connections one relay carries at once; a connection over the cap is closed at once.
pub const MAX_CONNECTIONS: usize = 64;
/// Longest wait for the target to accept a relayed connection.
pub const DIAL_TIMEOUT: Duration = Duration::from_secs(10);
/// Pause after a failed accept (for example out of file descriptors) before the next one.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// A listener whose connections a relay accepts.
#[async_trait]
pub trait Accept: Send + Sync + 'static {
    /// The next connection.
    async fn accept(&self) -> io::Result<BoxIo>;
}

#[async_trait]
impl Accept for TcpListener {
    async fn accept(&self) -> io::Result<BoxIo> {
        let (stream, _) = TcpListener::accept(self).await?;
        Ok(Box::new(stream))
    }
}

#[async_trait]
impl Accept for UnixListener {
    async fn accept(&self) -> io::Result<BoxIo> {
        let (stream, _) = UnixListener::accept(self).await?;
        Ok(Box::new(stream))
    }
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
    let permits = Arc::new(Semaphore::new(max));
    let mut conns = JoinSet::new();
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            () = &mut shutdown => break,
            Some(_) = conns.join_next(), if !conns.is_empty() => {}
            accepted = listener.accept() => match accepted {
                Ok(io) => {
                    if let Ok(permit) = permits.clone().try_acquire_owned() {
                        conns.spawn(relay_one(name, io, dial.clone(), permit));
                    } else {
                        tracing::warn!(relay = name, max, "relay at its cap: connection closed");
                    }
                }
                Err(e) => {
                    tracing::warn!(relay = name, error = %e, "relay accept failed");
                    tokio::time::sleep(ACCEPT_BACKOFF).await;
                }
            },
        }
    }
    conns.shutdown().await;
}

async fn relay_one(
    name: &'static str,
    io: BoxIo,
    dial: Arc<dyn Dial>,
    _permit: OwnedSemaphorePermit,
) {
    let upstream = match tokio::time::timeout(DIAL_TIMEOUT, dial.dial()).await {
        Ok(Ok(upstream)) => upstream,
        Ok(Err(e)) => {
            tracing::warn!(relay = name, error = %e, "relay target refused the connection");
            return;
        }
        Err(_) => {
            tracing::warn!(relay = name, "relay target did not answer in time");
            return;
        }
    };
    // The first end of stream or error from either side closes both sides, so a half-closed
    // connection cannot hold its slot.
    let end = pump(io, upstream, None).await;
    if end.cause == PumpCause::Error {
        tracing::debug!(relay = name, "relayed connection ended with an error");
    }
}

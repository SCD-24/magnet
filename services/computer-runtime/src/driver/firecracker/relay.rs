//! Guest-to-host vsock relays: for each guest-to-host port with a configured target, a Unix
//! listener at [`VmLayout::relay_socket`] whose connections are copied both ways to that one
//! fixed `host:port`.
//!
//! The [`Relays`] of a VMM belong to the value that drives that VMM, so they go wherever it
//! goes (an operation's guard, the registry) and stop when it is dropped: the drop aborts the
//! listeners and every live connection. Dropping never removes the socket files: a new VMM's
//! relays (bound after an abandoned call, or by adoption) may already listen at those paths.
//! The files go with the VM's other sockets ([`VmLayout::sockets`]), where the driver releases
//! them.
//!
//! A VMM that exits on its own (a guest crash, a kill from outside the driver) keeps its
//! relays: they belong to its registry entry, which only the next operation on that VM
//! replaces, so they listen until then with no guest behind them. Nothing else connects to
//! them meanwhile: the socket files are reachable only to the jailer uid and root.

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tokio::net::{TcpStream, UnixListener, UnixStream};
use tokio::task::{JoinHandle, JoinSet};

use super::config::FirecrackerConfig;
use super::files::{self, io_err, remove_now};
use super::layout::VmLayout;
use crate::driver::DriverError;

/// Most connections relayed at once per VM and port; a connection over it is closed at once.
pub const MAX_CONNECTIONS: usize = 64;
/// How long connecting to a relay's target may take.
pub const TARGET_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Pause after a failed accept (such as running out of file descriptors).
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);
/// Mode of a jailed relay socket: only its owner, the jailer uid, connects.
const JAILED_SOCKET_MODE: u32 = 0o600;

/// The running relays of one VMM; aborted, with their live connections, when dropped.
#[derive(Debug, Default)]
pub struct Relays {
    tasks: Vec<JoinHandle<()>>,
}

impl Relays {
    /// How many ports are relayed.
    #[must_use]
    pub fn len(&self) -> usize {
        self.tasks.len()
    }

    /// Whether no port is relayed.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.tasks.is_empty()
    }
}

impl Drop for Relays {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

/// Binds a relay for each port with a target in `cfg.relays`, replacing whatever is left at
/// its path in one step ([`listen`]). When jailed, each socket is handed to the jailer uid/gid
/// with mode 0600, so only the jailed Firecracker (and root) can connect. Must run inside a
/// tokio runtime. On `Err` the relays already bound stop; their files are left for the
/// caller's cleanup.
pub fn bind(cfg: &FirecrackerConfig, layout: &VmLayout) -> Result<Relays, DriverError> {
    let mut relays = Relays::default();
    for (port, target) in cfg.relays.by_port() {
        let listener = listen(cfg, layout, port)?;
        let relay = Arc::new(Relay {
            vm_id: layout.vm_id().to_string(),
            port,
            target: target.to_string(),
        });
        relays.tasks.push(tokio::spawn(relay.serve(listener)));
    }
    Ok(relays)
}

/// A listener at [`VmLayout::relay_socket`] for `port`, set up before anything can reach it:
/// bound at [`VmLayout::relay_pending`] (a stale one removed first), owned and restricted when
/// jailed ([`restrict`]), then renamed over the socket path, which replaces whatever was there
/// in one step. A failed step removes the pending file.
fn listen(
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
    port: u32,
) -> Result<UnixListener, DriverError> {
    let pending = layout.relay_pending(port);
    remove_now(&pending)?;
    let listener = UnixListener::bind(&pending).map_err(|e| io_err(&pending, &e))?;
    let installed =
        restrict(cfg, &pending).and_then(|()| files::rename(&pending, &layout.relay_socket(port)));
    if installed.is_err() {
        remove_now(&pending)?;
    }
    installed.map(|()| listener)
}

/// Hands `path` to the jailer uid/gid with mode [`JAILED_SOCKET_MODE`] when jailed.
fn restrict(cfg: &FirecrackerConfig, path: &Path) -> Result<(), DriverError> {
    if cfg.jailer.is_none() {
        return Ok(());
    }
    files::own(cfg, path)?;
    let mode = std::fs::Permissions::from_mode(JAILED_SOCKET_MODE);
    std::fs::set_permissions(path, mode).map_err(|e| io_err(path, &e))
}

/// One port's relay, shared by its listener and its connections.
struct Relay {
    vm_id: String,
    port: u32,
    target: String,
}

impl Relay {
    /// Accepts until aborted. Each connection runs in a task of `live`, which goes with this
    /// task: aborting it aborts them all.
    async fn serve(self: Arc<Self>, listener: UnixListener) {
        let mut live = JoinSet::new();
        loop {
            match listener.accept().await {
                Ok((guest, _)) => self.admit(&mut live, guest),
                Err(e) => {
                    tracing::warn!(
                        vm_id = %self.vm_id,
                        port = self.port,
                        error = %e,
                        "relay accept failed"
                    );
                    tokio::time::sleep(ACCEPT_BACKOFF).await;
                }
            }
        }
    }

    /// Relays `guest` in a task of `live`, or closes it when the port is at its cap (finished
    /// connections are reaped first, so the cap counts live ones).
    fn admit(self: &Arc<Self>, live: &mut JoinSet<()>, guest: UnixStream) {
        while live.try_join_next().is_some() {}
        if live.len() >= MAX_CONNECTIONS {
            tracing::warn!(
                vm_id = %self.vm_id,
                port = self.port,
                max = MAX_CONNECTIONS,
                "relay at its connection cap; closing a new connection"
            );
            drop(guest);
            return;
        }
        live.spawn(Arc::clone(self).forward(guest));
    }

    /// Connects to the target (bounded by [`TARGET_CONNECT_TIMEOUT`]) and copies both ways
    /// until either side closes; a target that cannot be reached closes `guest`.
    async fn forward(self: Arc<Self>, mut guest: UnixStream) {
        let connect = TcpStream::connect(self.target.as_str());
        let mut host = match tokio::time::timeout(TARGET_CONNECT_TIMEOUT, connect).await {
            Ok(Ok(host)) => host,
            Ok(Err(e)) => {
                tracing::warn!(
                    vm_id = %self.vm_id,
                    port = self.port,
                    target = %self.target,
                    error = %e,
                    "relay target refused"
                );
                return;
            }
            Err(_) => {
                tracing::warn!(
                    vm_id = %self.vm_id,
                    port = self.port,
                    target = %self.target,
                    "relay target connect timed out"
                );
                return;
            }
        };
        if let Err(e) = tokio::io::copy_bidirectional(&mut guest, &mut host).await {
            tracing::debug!(
                vm_id = %self.vm_id,
                port = self.port,
                error = %e,
                "relay connection ended"
            );
        }
    }
}

#[cfg(test)]
#[path = "relay_tests.rs"]
mod tests;

/// Tests of the replace step of [`bind`]; `relay_tests.rs` holds the rest.
#[cfg(test)]
mod bind_tests {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    use std::path::Path;

    use super::super::config::tests::{base_env, parse};
    use super::super::vsock;
    use super::*;

    /// A jailed config rooted in `dir` with the directory's owner as jailer uid/gid, relaying
    /// the egress-proxy port.
    fn jailed_cfg(dir: &Path) -> FirecrackerConfig {
        let meta = std::fs::metadata(dir).unwrap();
        let mut env = base_env();
        env.insert("FIRECRACKER_STATE_DIR", dir.display().to_string());
        env.insert("FIRECRACKER_EGRESS_PROXY_ADDR", "127.0.0.1:9".into());
        env.insert("FIRECRACKER_JAILER_BIN", "/opt/fc/bin/jailer".into());
        env.insert("FIRECRACKER_JAILER_UID", meta.uid().to_string());
        env.insert("FIRECRACKER_JAILER_GID", meta.gid().to_string());
        parse(&env).unwrap()
    }

    /// Whatever is at the relay path (here a 0644 regular file) and at its pending path (a
    /// stale pending socket) is replaced: the path ends as a connectable socket owned by the
    /// jailer ids with mode 0600, and nothing is left at the pending path.
    #[tokio::test]
    async fn bind_replaces_the_file_at_the_path_and_leaves_no_pending_file() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = jailed_cfg(dir.path());
        let layout = VmLayout::new(&cfg, "01J9ZK3Q4R5S6T7V8W9XYZABCD").unwrap();
        std::fs::create_dir_all(layout.run_dir()).unwrap();
        let path = layout.relay_socket(vsock::EGRESS_PROXY_PORT);
        let tmp = layout.relay_pending(vsock::EGRESS_PROXY_PORT);
        for p in [&path, &tmp] {
            std::fs::write(p, b"stale").unwrap();
            std::fs::set_permissions(p, PermissionsExt::from_mode(0o644)).unwrap();
        }

        let relays = bind(&cfg, &layout).unwrap();
        let sock = std::fs::metadata(&path).unwrap();
        assert!(sock.file_type().is_socket(), "not a socket");
        assert_eq!(sock.mode() & 0o777, 0o600);
        let owner = std::fs::metadata(dir.path()).unwrap();
        assert_eq!((sock.uid(), sock.gid()), (owner.uid(), owner.gid()));
        assert!(!tmp.exists(), "{} left behind", tmp.display());
        UnixStream::connect(&path).await.unwrap();
        drop(relays);
    }
}

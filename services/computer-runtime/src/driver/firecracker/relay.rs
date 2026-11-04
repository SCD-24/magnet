//! Guest-to-host vsock relays: for each guest-to-host port with a configured target, a Unix
//! listener at [`VmLayout::relay_socket`] whose connections are copied both ways to that one
//! fixed `host:port`. The egress-proxy port dials over mTLS ([`super::relay_tls`]); the others
//! dial plain TCP.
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

use service_kit::pump::pump;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpStream, UnixListener, UnixStream};
use tokio::task::{JoinHandle, JoinSet};

use super::config::FirecrackerConfig;
use super::files::{self, io_err, remove_now};
use super::layout::{validate_owner_id, VmLayout};
use super::relay_tls::EgressTarget;
use super::vsock;
use crate::driver::DriverError;

/// Most connections relayed at once per VM and port; a connection over it is closed at once.
pub const MAX_CONNECTIONS: usize = 64;
/// How long connecting to a relay's target may take.
pub const TARGET_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Pause after a failed accept (such as running out of file descriptors).
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);
/// First token of the attribution line written to the egress proxy, inside mTLS, before any
/// guest byte.
const PREAMBLE_TAG: &str = "MAGNET-VM";
/// Version of the attribution line that names only the VM.
const PREAMBLE_V1: u32 = 1;
/// Version of the attribution line that also names the VM's owner.
const PREAMBLE_V2: u32 = 2;
/// Longest attribution line the egress proxy accepts, terminator included.
const MAX_PREAMBLE_LINE: usize = 80;
/// Terminator of the attribution line.
const PREAMBLE_END: &str = "\r\n";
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
/// caller's cleanup. Boot, restore and adoption all come through here, so the egress relay
/// dials over mTLS on each of them.
pub fn bind(cfg: &FirecrackerConfig, layout: &VmLayout) -> Result<Relays, DriverError> {
    let mut relays = Relays::default();
    for (port, target) in cfg.relays.by_port() {
        let listener = listen(cfg, layout, port)?;
        let relay = Arc::new(Relay {
            vm_id: layout.vm_id().to_string(),
            port,
            target: target.to_string(),
            egress: cfg
                .relays
                .egress_proxy
                .clone()
                .filter(|_| port == vsock::EGRESS_PROXY_PORT),
            owner: (port == vsock::EGRESS_PROXY_PORT)
                .then(|| owner_of(layout))
                .flatten(),
        });
        relays.tasks.push(tokio::spawn(relay.serve(listener)));
    }
    Ok(relays)
}

/// The owner recorded in [`VmLayout::owner_file`], for the version 2 attribution line; `None`,
/// after a warning, when it is missing, invalid, or would make the line longer than
/// [`MAX_PREAMBLE_LINE`] (the relay then writes version 1: a VM is never failed over it).
fn owner_of(layout: &VmLayout) -> Option<String> {
    let owner = read_owner(layout);
    if let Err(reason) = &owner {
        tracing::warn!(
            vm_id = layout.vm_id(),
            reason,
            "owner not known; relay writes preamble v1"
        );
    }
    owner.ok()
}

fn read_owner(layout: &VmLayout) -> Result<String, String> {
    let path = layout.owner_file();
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let owner = validate_owner_id(&text).map_err(|e| e.to_string())?;
    let line = preamble(PREAMBLE_V2, layout.vm_id(), Some(owner));
    if line.len() > MAX_PREAMBLE_LINE {
        return Err(format!("owner id makes the preamble {} bytes", line.len()));
    }
    Ok(owner.to_string())
}

/// `MAGNET-VM <version> <vm_id>[ <owner>]\r\n`.
fn preamble(version: u32, vm_id: &str, owner: Option<&str>) -> String {
    let owner = owner.map(|o| format!(" {o}")).unwrap_or_default();
    format!("{PREAMBLE_TAG} {version} {vm_id}{owner}{PREAMBLE_END}")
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
    /// Set on the egress-proxy port only: the connection is secured with it, then carries
    /// [`Relay::preamble_line`] before any guest byte. The proxy trusts that line because the
    /// connection authenticates this service.
    egress: Option<EgressTarget>,
    /// The VM's owner when known: the preamble is then version 2.
    owner: Option<String>,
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

    /// The line naming this relay's VM: `MAGNET-VM 2 <vm_id> <user_id>\r\n` when its owner
    /// is known, else `MAGNET-VM 1 <vm_id>\r\n`.
    fn preamble_line(&self) -> String {
        match &self.owner {
            Some(owner) => preamble(PREAMBLE_V2, &self.vm_id, Some(owner)),
            None => preamble(PREAMBLE_V1, &self.vm_id, None),
        }
    }

    /// Connects to the target (bounded by [`TARGET_CONNECT_TIMEOUT`]); `None`, after logging,
    /// when it cannot be reached.
    async fn connect(&self) -> Option<TcpStream> {
        let connect = TcpStream::connect(self.target.as_str());
        match tokio::time::timeout(TARGET_CONNECT_TIMEOUT, connect).await {
            Ok(Ok(host)) => Some(host),
            Ok(Err(e)) => {
                tracing::warn!(
                    vm_id = %self.vm_id,
                    port = self.port,
                    target = %self.target,
                    error = %e,
                    "relay target refused"
                );
                None
            }
            Err(_) => {
                tracing::warn!(
                    vm_id = %self.vm_id,
                    port = self.port,
                    target = %self.target,
                    "relay target connect timed out"
                );
                None
            }
        }
    }

    /// Connects to the target, secures the connection and writes the preamble when this relay
    /// is the egress proxy's, then copies; a target that cannot be reached or fails its checks
    /// closes `guest`, with no preamble written.
    async fn forward(self: Arc<Self>, guest: UnixStream) {
        let Some(tcp) = self.connect().await else {
            return;
        };
        let Some(egress) = &self.egress else {
            return self.copy(guest, tcp).await;
        };
        match egress.secure(tcp).await {
            Ok(mut tls) => {
                if self.write_preamble(&mut tls).await {
                    self.copy(guest, tls).await;
                }
            }
            Err(reason) => tracing::warn!(
                vm_id = %self.vm_id,
                port = self.port,
                target = %self.target,
                reason,
                "relay target refused over mTLS"
            ),
        }
    }

    /// Writes the attribution line; `false`, after logging, when that fails.
    async fn write_preamble(&self, host: &mut (impl AsyncWrite + Unpin)) -> bool {
        let written = host.write_all(self.preamble_line().as_bytes()).await;
        if let Err(e) = &written {
            tracing::debug!(
                vm_id = %self.vm_id,
                port = self.port,
                error = %e,
                "relay preamble write failed"
            );
        }
        written.is_ok()
    }

    /// Copies both ways until the first EOF or error on either side and closes both.
    async fn copy(&self, guest: UnixStream, host: impl AsyncRead + AsyncWrite + Unpin) {
        let end = pump(guest, host, None).await;
        tracing::debug!(
            vm_id = %self.vm_id,
            port = self.port,
            up = end.up,
            down = end.down,
            cause = ?end.cause,
            "relay connection ended"
        );
    }
}

#[cfg(test)]
#[path = "relay_tests.rs"]
pub(crate) mod tests;

/// Tests of the replace step of [`bind`]; `relay_tests.rs` holds the rest.
#[cfg(test)]
mod bind_tests {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    use std::path::Path;

    use super::super::config::tests::{base_env, parse};
    use super::super::vsock;
    use super::*;

    #[test]
    fn the_owner_file_is_read_only_when_valid_and_short_enough() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = jailed_cfg(dir.path());
        let layout = VmLayout::new(&cfg, "01J9ZK3Q4R5S6T7V8W9XYZABCD").unwrap();
        std::fs::create_dir_all(layout.root()).unwrap();
        assert!(read_owner(&layout).is_err(), "missing");
        let longest =
            "a".repeat(MAX_PREAMBLE_LINE - preamble(PREAMBLE_V2, layout.vm_id(), Some("")).len());
        for (text, ok) in [
            ("user1", true),
            (&longest, true),
            ("", false),
            ("a b", false),
            ("u\n", false),
        ] {
            std::fs::write(layout.owner_file(), text).unwrap();
            assert_eq!(read_owner(&layout).is_ok(), ok, "{text:?}");
        }
        std::fs::write(layout.owner_file(), format!("{longest}a")).unwrap();
        assert!(read_owner(&layout).is_err(), "one byte over");
    }

    /// A jailed config rooted in `dir` with the directory's owner as jailer uid/gid, relaying
    /// the egress-proxy port.
    fn jailed_cfg(dir: &Path) -> FirecrackerConfig {
        let meta = std::fs::metadata(dir).unwrap();
        let mut env = base_env();
        env.insert("FIRECRACKER_STATE_DIR", dir.display().to_string());
        env.insert("FIRECRACKER_JAILER_BIN", "/opt/fc/bin/jailer".into());
        env.insert("FIRECRACKER_JAILER_UID", meta.uid().to_string());
        env.insert("FIRECRACKER_JAILER_GID", meta.gid().to_string());
        let mut cfg = parse(&env).unwrap();
        cfg.relays.egress_proxy = Some(super::super::relay_tls::tests::target("127.0.0.1:9"));
        cfg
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

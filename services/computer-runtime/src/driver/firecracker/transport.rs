//! The Firecracker implementation of [`GuestTransport`]: "hybrid vsock", a Unix socket per
//! direction.
//!
//! - **Host to guest**: the runtime connects to the host socket of the guest's vsock device
//!   ([`VmLayout::vsock_socket`]) and asks Firecracker for a guest port ([`vsock::connect`]).
//! - **Guest to host**: a guest connection to the host (CID 2) on port `P` makes Firecracker
//!   connect to `<vsock socket>_P` ([`VmLayout::relay_socket`]); the listener there is the
//!   [`GuestListener`] of that VM and port. A listener is bound at a pending path, restricted
//!   (owned by the jailer uid, mode 0600, when jailed) and only then renamed into place, so
//!   nothing reaches it before it is restricted. Dropping it never removes the file: a new
//!   VMM's listener may already be at that path; the driver releases the files with the VM's
//!   other sockets ([`VmLayout::sockets`]).
//!
//! The relays of a VM are started through [`crate::driver::launcher::bind_relays`], which reads
//! the owner the driver recorded for the VM and listens through this transport.

use std::io;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::path::Path;
use std::time::Duration;

use async_trait::async_trait;
use service_kit::mtls::MtlsConfig;
use tokio::net::{UnixListener, UnixStream};

use super::config::FirecrackerConfig;
use super::files::{self, io_err, remove_now};
use super::layout::VmLayout;
use super::vsock;
use crate::desktop::TransportDialer;
use crate::driver::transport::{check_relay_port, GuestListener, GuestTransport};
use crate::driver::DriverError;

/// Mode of a jailed relay socket: only its owner, the jailer uid, connects.
const JAILED_SOCKET_MODE: u32 = 0o600;

/// The hybrid-vsock transport of the Firecracker VMs under `cfg`.
#[derive(Debug, Clone)]
pub struct FirecrackerTransport {
    cfg: FirecrackerConfig,
}

impl FirecrackerTransport {
    /// The transport of VMs laid out as `cfg` says.
    #[must_use]
    pub fn new(cfg: FirecrackerConfig) -> Self {
        Self { cfg }
    }
}

/// Dials the daemon of a Firecracker VM through its vsock device.
pub type VsockDialer = TransportDialer<FirecrackerTransport>;

impl VsockDialer {
    /// `cfg` locates each VM's vsock socket; `tls_domain` is the server name the daemon's
    /// certificate must carry.
    #[must_use]
    pub fn new(tls: MtlsConfig, tls_domain: String, cfg: FirecrackerConfig) -> Self {
        Self::with_transport(tls, tls_domain, FirecrackerTransport::new(cfg))
    }
}

/// The accepting end of one VM's relay socket.
#[derive(Debug)]
pub struct FirecrackerListener(UnixListener);

#[async_trait]
impl GuestListener for FirecrackerListener {
    type Stream = UnixStream;

    async fn accept(&mut self) -> io::Result<UnixStream> {
        self.0.accept().await.map(|(guest, _)| guest)
    }
}

#[async_trait]
impl GuestTransport for FirecrackerTransport {
    type Stream = UnixStream;
    type Listener = FirecrackerListener;

    /// Refuses to dial the vsock socket of `vm_id` when something other than a socket is there;
    /// a symlink is not followed. A missing file passes and fails in the dial. The VM's `run/`
    /// belongs to the jailed uid, so the runtime never follows a symlink planted there. The
    /// check races the dial (TOCTOU); the stronger fix is opening the path with
    /// `O_PATH | O_NOFOLLOW` and connecting through `/proc/self/fd`.
    fn preflight(&self, vm_id: &str) -> Result<(), DriverError> {
        let layout = VmLayout::new(&self.cfg, vm_id)?;
        match std::fs::symlink_metadata(layout.vsock_socket()) {
            Ok(meta) if !meta.file_type().is_socket() => Err(DriverError::new(format!(
                "vm-daemon: vsock socket of vm {} is not a socket",
                layout.vm_id()
            ))),
            _ => Ok(()),
        }
    }

    async fn connect(&self, vm_id: &str, port: u32, timeout: Duration) -> io::Result<UnixStream> {
        let layout = VmLayout::new(&self.cfg, vm_id)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e.to_string()))?;
        vsock::connect(&layout.vsock_socket(), port, timeout).await
    }

    fn listen(&self, vm_id: &str, port: u32) -> Result<FirecrackerListener, DriverError> {
        check_relay_port(port)?;
        let layout = VmLayout::new(&self.cfg, vm_id)?;
        listen(&self.cfg, &layout, port).map(FirecrackerListener)
    }
}

/// Binds the relays of the VM of `layout` as a [`FirecrackerLauncher`] for `cfg` does at
/// every boot, restore and adoption ([`crate::driver::launcher::bind_relays`]). Must run inside
/// a tokio runtime.
#[cfg(test)]
pub fn bind(
    cfg: &FirecrackerConfig,
    layout: &VmLayout,
) -> Result<crate::driver::relay::Relays, DriverError> {
    let launcher = super::launcher::FirecrackerLauncher::new(
        cfg.clone(),
        std::path::PathBuf::from(super::ident::PROC),
    );
    crate::driver::launcher::bind_relays(&launcher, layout)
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

#[cfg(test)]
#[path = "relay_tests.rs"]
pub(crate) mod tests;

#[cfg(test)]
#[path = "transport_tests.rs"]
mod contract;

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
        env.insert("FIRECRACKER_JAILER_BIN", "/opt/fc/bin/jailer".into());
        env.insert("FIRECRACKER_JAILER_UID", meta.uid().to_string());
        env.insert("FIRECRACKER_JAILER_GID", meta.gid().to_string());
        let mut cfg = parse(&env).unwrap();
        cfg.relays.egress_proxy = Some(crate::driver::relay_tls::tests::target("127.0.0.1:9"));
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

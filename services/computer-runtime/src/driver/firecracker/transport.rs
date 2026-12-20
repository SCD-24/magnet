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

const JAILED_SOCKET_MODE: u32 = 0o600;

#[derive(Debug, Clone)]
pub struct FirecrackerTransport {
    cfg: FirecrackerConfig,
}

impl FirecrackerTransport {
    #[must_use]
    pub fn new(cfg: FirecrackerConfig) -> Self {
        Self { cfg }
    }
}

pub type VsockDialer = TransportDialer<FirecrackerTransport>;

impl VsockDialer {
    #[must_use]
    pub fn new(tls: MtlsConfig, tls_domain: String, cfg: FirecrackerConfig) -> Self {
        Self::with_transport(tls, tls_domain, FirecrackerTransport::new(cfg))
    }
}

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

#[cfg(test)]
mod bind_tests {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    use std::path::Path;

    use super::super::config::tests::{base_env, parse};
    use super::super::vsock;
    use super::*;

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

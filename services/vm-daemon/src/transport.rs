//! How the daemon reaches and is reached by the platform, from the environment.
//!
//! `VM_DAEMON_TRANSPORT` is `tcp` (the default; the container image and its test suite) or
//! `vsock` (the Firecracker image, which has no network interface):
//!
//! - **tcp**: health on `0.0.0.0:<PORT>`, gRPC on `0.0.0.0:<GRPC_PORT>`, the `/shared` sync
//!   dials `VM_DAEMON_SYNC_URL`, and object-store URLs are fetched directly.
//! - **vsock**: health on `127.0.0.1:<PORT>` only, gRPC on vsock port 4231, the sync dials host
//!   vsock port 4241 (`VM_DAEMON_SYNC_URL` is not used), object-store requests go through a
//!   root-only unix socket relayed to host vsock port 4243, and `127.0.0.1:3128` relays the
//!   agent desktops' proxy traffic to the Egress Proxy on host vsock port 4212, each connection
//!   headed by the line naming who connected (see [`crate::peer_uid`]).
//!
//! mTLS is the same in both modes. The `start_*` and `serve_*` functions are the binary's
//! wiring, so `main` stays a short list of them.

use std::fmt;
use std::future::Future;
use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use service_kit::mtls::MtlsConfig;
use tokio::net::TcpListener;
use tonic::transport::server::Router;
use tonic::transport::Channel;

use crate::peer_uid::{EgressIdentity, ProcTables};
use crate::relay::{self, RelayTarget, MAX_CONNECTIONS};
use crate::shared_disk::{self, DiskMode};
use crate::sync::{self, HttpObjectStore, SyncConfig};
use crate::vsock::{self, VsockDial};

/// Environment variable selecting the transport.
pub const TRANSPORT_ENV: &str = "VM_DAEMON_TRANSPORT";
/// Loopback port of the Egress Proxy relay; the agent desktops' `HTTP_PROXY` points at it.
pub const EGRESS_PROXY_PORT: u16 = 3128;
/// Where the Egress Proxy relay listens: `127.0.0.1:3128`.
pub const EGRESS_PROXY_ADDR: SocketAddr =
    SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, EGRESS_PROXY_PORT));
/// Proxy URL of the agent desktops (`HTTP_PROXY`, `HTTPS_PROXY`): the Egress Proxy relay.
pub const EGRESS_PROXY_URL: &str = "http://127.0.0.1:3128";
/// Unix socket of the object-store relay (vsock mode); its directory is root-only.
pub const OBJECT_STORE_SOCKET: &str = "/run/vm-daemon/object-store.sock";
/// TLS server name of the Computer Runtime when `VM_DAEMON_SYNC_TLS_DOMAIN` is not set.
pub const DEFAULT_SYNC_TLS_DOMAIN: &str = "computer-runtime";

/// How the daemon talks to the platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Transport {
    /// TCP/IP: the container image.
    #[default]
    Tcp,
    /// Vsock only: the Firecracker image.
    Vsock,
}

/// A setting that is present but invalid; the daemon refuses to start on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

impl Transport {
    /// The transport named by `value` (the value of [`TRANSPORT_ENV`]); unset is `tcp`.
    ///
    /// # Errors
    /// On any value other than `tcp` or `vsock`.
    pub fn parse(value: Option<&str>) -> Result<Self, ConfigError> {
        match value {
            None | Some("tcp") => Ok(Self::Tcp),
            Some("vsock") => Ok(Self::Vsock),
            Some(other) => Err(ConfigError(format!(
                "{TRANSPORT_ENV} must be tcp or vsock, not {other:?}"
            ))),
        }
    }

    /// The transport from the process environment.
    ///
    /// # Errors
    /// As [`Transport::parse`], and when the value is not unicode.
    pub fn from_env() -> Result<Self, ConfigError> {
        match std::env::var(TRANSPORT_ENV) {
            Ok(v) => Self::parse(Some(&v)),
            Err(std::env::VarError::NotPresent) => Self::parse(None),
            Err(e) => Err(ConfigError(format!("{TRANSPORT_ENV}: {e}"))),
        }
    }

    /// Where the health endpoint listens: every interface over TCP, loopback only over vsock.
    #[must_use]
    pub fn health_addr(self, port: u16) -> SocketAddr {
        match self {
            Self::Tcp => SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)),
            Self::Vsock => SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
        }
    }
}

/// Settings of the `/shared` sync.
#[derive(Debug, Clone)]
pub struct SyncSettings {
    /// The sync's own settings.
    pub config: SyncConfig,
    /// The transport the runtime and object store are reached over.
    pub transport: Transport,
    /// `VM_DAEMON_SYNC_URL` (tcp only).
    pub url: Option<String>,
    /// TLS server name of the Computer Runtime.
    pub tls_domain: String,
}

impl SyncSettings {
    /// The sync settings from `env` (a variable lookup), `None` when the sync is off.
    ///
    /// Over tcp the sync is on when `VM_DAEMON_SYNC_URL` (gRPC URL of the Computer Runtime) is
    /// set; over vsock it is on when `VM_DAEMON_USER_ID` and `VM_DAEMON_VM_ID` are set (an
    /// image booted without them has no sync) and the URL is not used. The sync needs both
    /// ids, and reads the optional `VM_DAEMON_SYNC_TLS_DOMAIN` (default `computer-runtime`),
    /// `VM_DAEMON_SYNC_CURSOR` (default `/var/lib/magnet/shared.cursor`) and
    /// `VM_DAEMON_SYNC_AGENT_ID` (agent used for pulls and unattributed writes).
    ///
    /// # Errors
    /// When the sync is on but `VM_DAEMON_USER_ID` or `VM_DAEMON_VM_ID` is missing: over tcp
    /// with the URL set, over vsock with exactly one of the two ids set.
    pub fn from_env(
        transport: Transport,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Option<Self>, ConfigError> {
        let url = match transport {
            Transport::Tcp => match env("VM_DAEMON_SYNC_URL") {
                Some(url) => Some(url),
                None => return Ok(None),
            },
            Transport::Vsock => None,
        };
        let Some((user_id, vm_id)) = Self::ids(transport, &env)? else {
            return Ok(None);
        };
        let mut config = SyncConfig::new(user_id, vm_id);
        if let Some(path) = env("VM_DAEMON_SYNC_CURSOR") {
            config.cursor_path = path.into();
        }
        config.default_agent = env("VM_DAEMON_SYNC_AGENT_ID");
        let tls_domain =
            env("VM_DAEMON_SYNC_TLS_DOMAIN").unwrap_or_else(|| DEFAULT_SYNC_TLS_DOMAIN.to_string());
        Ok(Some(Self {
            config,
            transport,
            url,
            tls_domain,
        }))
    }

    /// As [`Self::from_env`], with the sync placed for the shared disk `mode`: on the disk when it
    /// is mounted (`VM_DAEMON_SYNC_CURSOR` still sets the state path), as before in legacy mode.
    ///
    /// # Errors
    /// As [`Self::from_env`], and when the sync is on but the shared disk is unavailable.
    pub fn from_env_on(
        transport: Transport,
        mode: &DiskMode,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Option<Self>, ConfigError> {
        let cursor_overridden = env("VM_DAEMON_SYNC_CURSOR").is_some();
        let Some(mut settings) = Self::from_env(transport, &env)? else {
            return Ok(None);
        };
        shared_disk::place_sync(&mut settings.config, mode, cursor_overridden)
            .map_err(ConfigError)?;
        Ok(Some(settings))
    }

    /// `VM_DAEMON_USER_ID` and `VM_DAEMON_VM_ID`; `None` over vsock when neither is set.
    fn ids(
        transport: Transport,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Option<(String, String)>, ConfigError> {
        let ids = (env("VM_DAEMON_USER_ID"), env("VM_DAEMON_VM_ID"));
        match (transport, ids) {
            (_, (Some(user_id), Some(vm_id))) => Ok(Some((user_id, vm_id))),
            (Transport::Vsock, (None, None)) => Ok(None),
            (_, (None, _)) => Err(ConfigError("VM_DAEMON_USER_ID is not set".into())),
            (_, (_, None)) => Err(ConfigError("VM_DAEMON_VM_ID is not set".into())),
        }
    }

    /// The lazy mTLS channel to the Computer Runtime: to the URL over tcp, through host vsock
    /// port 4241 over vsock.
    ///
    /// # Errors
    /// When the URL is not a valid URI or the TLS config is refused.
    pub fn channel(&self, tls: &MtlsConfig) -> Result<Channel, tonic::transport::Error> {
        let tls = tls.client_tls(&self.tls_domain);
        if let (Some(url), Transport::Tcp) = (&self.url, self.transport) {
            return Ok(sync::endpoint(url.clone(), tls)?.connect_lazy());
        }
        let endpoint = sync::endpoint(vsock::DIALED_URI.to_string(), tls)?;
        let dial = Arc::new(VsockDial::new(vsock::RUNTIME_PORT));
        Ok(vsock::channel(&endpoint, dial))
    }

    /// Where object-store requests go: `None` for direct (tcp), else the relay socket.
    #[must_use]
    pub fn object_socket(&self) -> Option<PathBuf> {
        match self.transport {
            Transport::Tcp => None,
            Transport::Vsock => Some(PathBuf::from(OBJECT_STORE_SOCKET)),
        }
    }
}

/// The object store for requests through `socket`, or direct ones when it is `None`.
#[must_use]
pub fn object_store(socket: Option<&Path>) -> HttpObjectStore {
    socket.map_or_else(HttpObjectStore::new, HttpObjectStore::over_unix_socket)
}

/// Serves the gRPC services in `grpc` until `shutdown` resolves: on `0.0.0.0:<grpc_port>` over
/// tcp, on vsock port 4231 (any context id) over vsock.
///
/// # Errors
/// When the listener cannot be bound or the server fails.
pub async fn serve_grpc(
    grpc: Router,
    transport: Transport,
    grpc_port: u16,
    shutdown: impl Future<Output = ()>,
) -> Result<(), Box<dyn std::error::Error>> {
    match transport {
        Transport::Tcp => {
            let addr = SocketAddr::from((Ipv4Addr::UNSPECIFIED, grpc_port));
            grpc.serve_with_shutdown(addr, shutdown).await?;
        }
        Transport::Vsock => {
            let incoming = vsock::listen(vsock::GRPC_PORT)?;
            grpc.serve_with_incoming_shutdown(incoming, shutdown)
                .await?;
        }
    }
    Ok(())
}

/// Starts the Egress Proxy relay, `addr` ([`EGRESS_PROXY_ADDR`] in the daemon) to host vsock
/// port 4212, until `shutdown` resolves. Every connection is headed by its identity line.
///
/// # Errors
/// When `addr` cannot be bound, naming it. The daemon stops on this: a port another process
/// holds would make that process every desktop's proxy.
pub async fn start_egress_relay(
    addr: SocketAddr,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> io::Result<()> {
    let target = RelayTarget {
        name: "egress",
        dial: Arc::new(VsockDial::new(vsock::EGRESS_PORT)),
        head: Arc::new(EgressIdentity::new(ProcTables)),
    };
    serve_egress(addr, target, shutdown).await
}

/// Binds `addr` and relays it to `target` until `shutdown` resolves, every connection tracked
/// by the process-wide [`relay::egress_reset`], which is what `PostRestore` resets: the one
/// place the egress relay is wired to it.
pub(crate) async fn serve_egress(
    addr: SocketAddr,
    target: RelayTarget,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> io::Result<()> {
    let listener = TcpListener::bind(addr).await.map_err(|e| {
        io::Error::new(
            e.kind(),
            format!("cannot bind the egress relay on {addr}: {e}"),
        )
    })?;
    tokio::spawn(relay::serve_with_reset(
        target,
        listener,
        MAX_CONNECTIONS,
        relay::egress_reset(),
        shutdown,
    ));
    Ok(())
}

/// Starts the `/shared` sync when it is configured, and over vsock its object-store relay
/// first; each task runs until the future `shutdown` gives it resolves. A bad setting is
/// logged and the sync stays off, as it does on an unavailable shared disk (`disk`).
pub fn start_sync<S>(
    tls: &MtlsConfig,
    transport: Transport,
    disk: &DiskMode,
    shutdown: impl Fn() -> S,
) where
    S: Future<Output = ()> + Send + 'static,
{
    let Some((settings, channel)) = sync_setup(tls, transport, disk) else {
        return;
    };
    let socket = settings.object_socket();
    if let Some(path) = &socket {
        if !start_object_store_relay(path, shutdown()) {
            return;
        }
    }
    let store = object_store(socket.as_deref());
    sync::serve(settings.config, channel, store, shutdown());
}

/// The sync settings and the channel to the Computer Runtime from the process environment;
/// `None` (logged) when the sync is off or misconfigured.
fn sync_setup(
    tls: &MtlsConfig,
    transport: Transport,
    disk: &DiskMode,
) -> Option<(SyncSettings, Channel)> {
    let settings = match SyncSettings::from_env_on(transport, disk, |k| std::env::var(k).ok()) {
        Ok(Some(settings)) => settings,
        Ok(None) => {
            match transport {
                Transport::Tcp => tracing::warn!(
                    "VM_DAEMON_SYNC_URL not set (read over tcp only): /shared sync disabled"
                ),
                Transport::Vsock => tracing::warn!(
                    "VM_DAEMON_USER_ID/VM_DAEMON_VM_ID not set: /shared sync disabled"
                ),
            }
            return None;
        }
        Err(e) => {
            tracing::error!(error = %e, "invalid /shared sync settings: sync disabled");
            return None;
        }
    };
    match settings.channel(tls) {
        Ok(channel) => Some((settings, channel)),
        Err(e) => {
            tracing::error!(error = %e, "invalid /shared sync settings: sync disabled");
            None
        }
    }
}

/// Starts the object-store relay on the root-only socket `path` (to host vsock port 4243);
/// `false` (logged) when the socket cannot be bound.
fn start_object_store_relay(
    path: &Path,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> bool {
    match relay::bind_private_unix(path) {
        Ok(listener) => {
            let dial = Arc::new(VsockDial::new(vsock::OBJECT_STORE_PORT));
            tokio::spawn(relay::serve(
                "object-store",
                listener,
                dial,
                MAX_CONNECTIONS,
                shutdown,
            ));
            true
        }
        Err(e) => {
            tracing::error!(error = %e, "no object-store relay: sync disabled");
            false
        }
    }
}

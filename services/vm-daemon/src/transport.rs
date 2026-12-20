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

pub const TRANSPORT_ENV: &str = "VM_DAEMON_TRANSPORT";
pub const EGRESS_PROXY_PORT: u16 = 3128;
pub const EGRESS_PROXY_ADDR: SocketAddr =
    SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, EGRESS_PROXY_PORT));
pub const EGRESS_PROXY_URL: &str = "http://127.0.0.1:3128";
pub const OBJECT_STORE_SOCKET: &str = "/run/vm-daemon/object-store.sock";
pub const DEFAULT_SYNC_TLS_DOMAIN: &str = "computer-runtime";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Transport {
    #[default]
    Tcp,
    Vsock,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

impl Transport {
    pub fn parse(value: Option<&str>) -> Result<Self, ConfigError> {
        match value {
            None | Some("tcp") => Ok(Self::Tcp),
            Some("vsock") => Ok(Self::Vsock),
            Some(other) => Err(ConfigError(format!(
                "{TRANSPORT_ENV} must be tcp or vsock, not {other:?}"
            ))),
        }
    }

    pub fn from_env() -> Result<Self, ConfigError> {
        match std::env::var(TRANSPORT_ENV) {
            Ok(v) => Self::parse(Some(&v)),
            Err(std::env::VarError::NotPresent) => Self::parse(None),
            Err(e) => Err(ConfigError(format!("{TRANSPORT_ENV}: {e}"))),
        }
    }

    #[must_use]
    pub fn health_addr(self, port: u16) -> SocketAddr {
        match self {
            Self::Tcp => SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)),
            Self::Vsock => SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
        }
    }
}

#[derive(Debug, Clone)]
pub struct SyncSettings {
    pub config: SyncConfig,
    pub transport: Transport,
    pub url: Option<String>,
    pub tls_domain: String,
}

impl SyncSettings {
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

    pub fn channel(&self, tls: &MtlsConfig) -> Result<Channel, tonic::transport::Error> {
        let tls = tls.client_tls(&self.tls_domain);
        if let (Some(url), Transport::Tcp) = (&self.url, self.transport) {
            return Ok(sync::endpoint(url.clone(), tls)?.connect_lazy());
        }
        let endpoint = sync::endpoint(vsock::DIALED_URI.to_string(), tls)?;
        let dial = Arc::new(VsockDial::new(vsock::RUNTIME_PORT));
        Ok(vsock::channel(&endpoint, dial))
    }

    #[must_use]
    pub fn object_socket(&self) -> Option<PathBuf> {
        match self.transport {
            Transport::Tcp => None,
            Transport::Vsock => Some(PathBuf::from(OBJECT_STORE_SOCKET)),
        }
    }
}

#[must_use]
pub fn object_store(socket: Option<&Path>) -> HttpObjectStore {
    socket.map_or_else(HttpObjectStore::new, HttpObjectStore::over_unix_socket)
}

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

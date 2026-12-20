use std::fmt;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{ready, Context, Poll};

use rustls::pki_types::ServerName;
use rustls::ClientConfig;
use service_kit::mtls::MtlsConfig;
use service_kit::mtls_stream::{client_config, peer_workload, MtlsStreamError};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

use super::relay::TARGET_CONNECT_TIMEOUT;
use crate::config::{ConfigError, TLS_ENV_PREFIX};

const EGRESS_WORKLOAD: &str = "/egress-proxy";
const ADDR_KEY: &str = "FIRECRACKER_EGRESS_PROXY_ADDR";
const ANY_TLS_FILE: &str = "*";

#[derive(Clone)]
pub struct EgressTarget {
    addr: String,
    name: ServerName<'static>,
    tls: Arc<ClientConfig>,
}

impl EgressTarget {
    pub fn from_lookup(
        addr: String,
        get: &impl Fn(&str) -> Option<String>,
    ) -> Result<Self, ConfigError> {
        let mtls = MtlsConfig::from_pems(
            read_pem(get, "CERT")?,
            read_pem(get, "KEY")?,
            read_pem(get, "BUNDLE")?,
        );
        Self::new(addr, &mtls)
    }

    pub fn new(addr: String, mtls: &MtlsConfig) -> Result<Self, ConfigError> {
        let name = server_name(&addr).ok_or_else(|| ConfigError(ADDR_KEY.to_string()))?;
        let tls = client_config(mtls).map_err(|e| ConfigError(tls_key(&e)))?;
        Ok(Self { addr, name, tls })
    }

    #[must_use]
    pub fn addr(&self) -> &str {
        &self.addr
    }

    pub(super) async fn secure(&self, tcp: TcpStream) -> Result<Flushed, String> {
        let connector = TlsConnector::from(Arc::clone(&self.tls));
        let handshake = connector.connect(self.name.clone(), tcp);
        let tls = match timeout(TARGET_CONNECT_TIMEOUT, handshake).await {
            Ok(Ok(tls)) => tls,
            Ok(Err(e)) => return Err(format!("handshake failed: {e}")),
            Err(_) => return Err("handshake timed out".to_string()),
        };
        let workload = peer_workload(tls.get_ref().1.peer_certificates());
        if workload.as_deref() != Some(EGRESS_WORKLOAD) {
            let shown = workload.as_deref().unwrap_or("none");
            return Err(format!("server workload is {shown}"));
        }
        Ok(FlushedWrites::new(tls))
    }
}

impl fmt::Debug for EgressTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EgressTarget")
            .field("addr", &self.addr)
            .finish_non_exhaustive()
    }
}

impl PartialEq for EgressTarget {
    fn eq(&self, other: &Self) -> bool {
        self.addr == other.addr && Arc::ptr_eq(&self.tls, &other.tls)
    }
}

impl Eq for EgressTarget {}

fn read_pem(get: &impl Fn(&str) -> Option<String>, part: &str) -> Result<String, ConfigError> {
    let key = tls_env_key(part);
    let pem = get(&key).and_then(|path| std::fs::read_to_string(path).ok());
    pem.ok_or(ConfigError(key))
}

fn tls_env_key(part: &str) -> String {
    format!("{TLS_ENV_PREFIX}_TLS_{part}")
}

fn tls_key(error: &MtlsStreamError) -> String {
    tls_env_key(match error {
        MtlsStreamError::Pem("certificate") => "CERT",
        MtlsStreamError::Pem("private key") => "KEY",
        MtlsStreamError::Pem(_) => "BUNDLE",
        MtlsStreamError::Tls(_) => ANY_TLS_FILE,
    })
}

fn server_name(addr: &str) -> Option<ServerName<'static>> {
    let (host, _) = addr.rsplit_once(':')?;
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    ServerName::try_from(host.to_string()).ok()
}

pub(super) type Flushed = FlushedWrites<TlsStream<TcpStream>>;

pub(super) struct FlushedWrites<S> {
    inner: S,
    taken: Option<usize>,
}

impl<S> FlushedWrites<S> {
    pub(super) fn new(inner: S) -> Self {
        Self { inner, taken: None }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for FlushedWrites<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for FlushedWrites<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        let taken = match this.taken {
            Some(taken) => taken,
            None => ready!(Pin::new(&mut this.inner).poll_write(cx, buf))?,
        };
        this.taken = Some(taken);
        ready!(Pin::new(&mut this.inner).poll_flush(cx))?;
        this.taken = None;
        Poll::Ready(Ok(taken))
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
#[path = "relay_tls_tests.rs"]
pub(crate) mod tests;

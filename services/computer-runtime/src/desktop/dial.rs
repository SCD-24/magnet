use std::future::Future;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use hyper_util::rt::TokioIo;
use service_kit::mtls::MtlsConfig;
use tokio::net::TcpStream;
use tokio::time::Instant;
use tonic::codegen::http::uri::PathAndQuery;
use tonic::transport::{Channel, Endpoint, Uri};
use tonic_prost::ProstCodec;
use tower::Service;

use crate::config::DEFAULT_VM_READY_TIMEOUT_SECS;
use crate::driver::transport::{GuestTransport, DAEMON_PORT};
use crate::driver::{DriverError, VmSpec};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
pub const VM_ID_PLACEHOLDER: &str = "{vm_id}";
const VSOCK_ENDPOINT: &str = "https://vm-daemon";
const READY_RETRY: Duration = Duration::from_millis(250);
const INITIAL_READY_RETRY: Duration = Duration::from_millis(25);
const PROBE_PATH: &str = "/magnet.computer_runtime.v1.ReadyProbe/Probe";
const RECONNECT_REFUSED: &str = "vm-daemon channel lost its connection: dial a new one";
const HTTPS_PORT: u16 = 443;
const HTTP_PORT: u16 = 80;

#[async_trait]
pub trait DaemonDialer: Send + Sync {
    async fn connect(&self, vm: &VmSpec) -> Result<Channel, DriverError>;
}

fn fail(e: &dyn std::error::Error) -> DriverError {
    let mut cause = e.to_string();
    let mut last = cause.clone();
    let mut source = e.source();
    while let Some(inner) = source {
        let text = inner.to_string();
        if text != last {
            cause.push_str(": ");
            cause.push_str(&text);
            last = text;
        }
        source = inner.source();
    }
    DriverError::new(format!("vm-daemon: {cause}"))
}

async fn probe(dialer: &dyn DaemonDialer, vm: &VmSpec) -> Result<Channel, DriverError> {
    let channel = dialer.connect(vm).await?;
    let mut grpc = tonic::client::Grpc::new(channel.clone());
    grpc.ready().await.map_err(|e| fail(&e))?;
    let path = PathAndQuery::from_static(PROBE_PATH);
    let codec = ProstCodec::<(), ()>::default();
    match grpc.unary(tonic::Request::new(()), path, codec).await {
        Err(s) if std::error::Error::source(&s).is_some() => Err(fail(&s)),
        _ => Ok(channel),
    }
}

#[derive(Debug, Clone, Copy)]
pub(super) struct ReadyWait {
    pub(super) cap: Duration,
    pub(super) retry: Duration,
}

impl Default for ReadyWait {
    fn default() -> Self {
        Self {
            cap: Duration::from_secs(DEFAULT_VM_READY_TIMEOUT_SECS.unsigned_abs()),
            retry: READY_RETRY,
        }
    }
}

pub(super) async fn wait_ready(
    dialer: &dyn DaemonDialer,
    vm: &VmSpec,
    wait: ReadyWait,
) -> Result<Channel, DriverError> {
    let ReadyWait { cap, retry } = wait;
    let started = Instant::now();
    let mut last = None;
    let mut delay = retry.min(INITIAL_READY_RETRY);
    let attempts = async {
        loop {
            match probe(dialer, vm).await {
                Ok(channel) => break channel,
                Err(e) => {
                    last = Some(e);
                    tokio::time::sleep(delay).await;
                    delay = delay.saturating_mul(2).min(retry);
                }
            }
        }
    };
    let reached = tokio::time::timeout(cap, attempts).await;
    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    if let Ok(channel) = reached {
        tracing::info!(vm_id = %vm.id, elapsed_ms, "vm-daemon ready");
        return Ok(channel);
    }
    let error = last.map_or_default(|e| e.to_string());
    tracing::warn!(vm_id = %vm.id, elapsed_ms, error, "vm-daemon not ready by the cap");
    Err(not_ready(vm, cap))
}

fn not_ready(vm: &VmSpec, cap: Duration) -> DriverError {
    let cap_ms = cap.as_millis();
    DriverError::new(format!(
        "vm-daemon: vm {} not ready within {cap_ms} ms",
        vm.id
    ))
}

pub struct UrlDialer {
    tls: MtlsConfig,
    url_template: String,
    tls_domain: String,
}

impl UrlDialer {
    #[must_use]
    pub fn new(tls: MtlsConfig, url_template: String, tls_domain: String) -> Self {
        Self {
            tls,
            url_template,
            tls_domain,
        }
    }

    #[must_use]
    pub fn url(&self, vm: &VmSpec) -> String {
        self.url_template.replace(VM_ID_PLACEHOLDER, &vm.id)
    }
}

#[async_trait]
impl DaemonDialer for UrlDialer {
    async fn connect(&self, vm: &VmSpec) -> Result<Channel, DriverError> {
        Endpoint::from_shared(self.url(vm))
            .map_err(|e| fail(&e))?
            .tls_config(self.tls.client_tls(&self.tls_domain))
            .map_err(|e| fail(&e))?
            .connect_timeout(CONNECT_TIMEOUT)
            .connect_with_connector(once(tcp_connect))
            .await
            .map_err(|e| fail(&e))
    }
}

async fn tcp_connect(uri: Uri) -> io::Result<TokioIo<TcpStream>> {
    let host = uri.host().unwrap_or_default();
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let https = uri.scheme_str() == Some("https");
    let port = uri
        .port_u16()
        .unwrap_or(if https { HTTPS_PORT } else { HTTP_PORT });
    let stream = TcpStream::connect((host, port)).await?;
    stream.set_nodelay(true)?;
    Ok(TokioIo::new(stream))
}

fn once<T, F, Fut>(
    mut connect: F,
) -> impl Service<
    Uri,
    Response = T,
    Error = io::Error,
    Future = impl Future<Output = io::Result<T>> + Send,
> + Send
       + 'static
where
    F: FnMut(Uri) -> Fut + Send + 'static,
    Fut: Future<Output = io::Result<T>> + Send + 'static,
{
    let mut spent = false;
    tower::service_fn(move |uri: Uri| {
        let first = !std::mem::replace(&mut spent, true);
        let dial = first.then(|| connect(uri));
        async move {
            match dial {
                Some(dial) => dial.await,
                None => Err(io::Error::new(
                    io::ErrorKind::NotConnected,
                    RECONNECT_REFUSED,
                )),
            }
        }
    })
}

pub struct TransportDialer<T: GuestTransport> {
    tls: MtlsConfig,
    tls_domain: String,
    transport: Arc<T>,
}

impl<T: GuestTransport> TransportDialer<T> {
    #[must_use]
    pub fn with_transport(tls: MtlsConfig, tls_domain: String, transport: T) -> Self {
        Self {
            tls,
            tls_domain,
            transport: Arc::new(transport),
        }
    }
}

#[async_trait]
impl<T: GuestTransport> DaemonDialer for TransportDialer<T> {
    async fn connect(&self, vm: &VmSpec) -> Result<Channel, DriverError> {
        self.transport.preflight(&vm.id)?;
        Endpoint::from_static(VSOCK_ENDPOINT)
            .tls_config(self.tls.client_tls(&self.tls_domain))
            .map_err(|e| fail(&e))?
            .connect_timeout(CONNECT_TIMEOUT)
            .connect_with_connector(guest_connector(Arc::clone(&self.transport), vm.id.clone()))
            .await
            .map_err(|e| fail(&e))
    }
}

fn guest_connector<T: GuestTransport>(
    transport: Arc<T>,
    vm_id: String,
) -> impl Service<
    Uri,
    Response = TokioIo<T::Stream>,
    Error = io::Error,
    Future = impl Future<Output = io::Result<TokioIo<T::Stream>>> + Send,
> + Send
       + 'static {
    once(move |_: Uri| {
        let (transport, vm_id) = (Arc::clone(&transport), vm_id.clone());
        async move {
            transport
                .connect(&vm_id, DAEMON_PORT, CONNECT_TIMEOUT)
                .await
                .map(TokioIo::new)
        }
    })
}

#[cfg(test)]
#[path = "dial_tests.rs"]
mod tests;

#[cfg(test)]
mod inline_tests {
    use std::error::Error;
    use std::fmt;

    use service_kit::test_certs::{TestCa, TEST_DNS_NAME};

    use super::*;
    use crate::driver::firecracker::config::tests::{base_env, parse};
    use crate::driver::firecracker::layout::VmLayout;
    use crate::driver::firecracker::transport::VsockDialer;
    use crate::machine::VmKind;

    const VM_ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";
    const RUNTIME_URI: &str = "spiffe://magnet.local/computer-runtime";

    #[derive(Debug)]
    struct Layer(&'static str, Option<Box<dyn Error + Send + Sync>>);

    impl fmt::Display for Layer {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str(self.0)
        }
    }

    impl Error for Layer {
        fn source(&self) -> Option<&(dyn Error + 'static)> {
            self.1.as_deref().map(|e| e as &(dyn Error + 'static))
        }
    }

    #[test]
    fn a_dial_error_names_every_cause_in_its_chain_once() {
        let reason = io::Error::new(io::ErrorKind::InvalidData, "certificate not valid for name");
        let hyper = Layer("certificate not valid for name", Some(Box::new(reason)));
        let err = fail(&Layer("transport error", Some(Box::new(hyper))));
        assert_eq!(
            err.message(),
            "vm-daemon: transport error: certificate not valid for name"
        );
    }

    #[tokio::test]
    async fn a_symlink_at_the_vsock_socket_is_refused_and_never_connected() {
        let dir = tempfile::tempdir().unwrap();
        let mut env = base_env();
        env.insert(
            "FIRECRACKER_STATE_DIR",
            dir.path().to_str().unwrap().to_string(),
        );
        let cfg = parse(&env).unwrap();
        let uds = VmLayout::new(&cfg, VM_ID).unwrap().vsock_socket();
        std::fs::create_dir_all(uds.parent().unwrap()).unwrap();
        let target = dir.path().join("real.sock");
        let listener = tokio::net::UnixListener::bind(&target).unwrap();
        std::os::unix::fs::symlink(&target, &uds).unwrap();
        let ca = TestCa::new();
        let svid = ca.issue(RUNTIME_URI);
        let tls = MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, ca.ca_pem());
        let dialer = VsockDialer::new(tls, TEST_DNS_NAME.to_string(), cfg);
        let vm = VmSpec {
            id: VM_ID.to_string(),
            user_id: "user".to_string(),
            kind: VmKind::Shared,
            agent_id: None,
            image_version: "base-1".to_string(),
            size: None,
            fresh_root: false,
        };

        let err = dialer.connect(&vm).await.unwrap_err();

        assert_eq!(
            err.message(),
            format!("vm-daemon: vsock socket of vm {VM_ID} is not a socket")
        );
        let accepted = tokio::time::timeout(Duration::ZERO, listener.accept()).await;
        assert!(
            accepted.is_err(),
            "the socket behind the symlink was dialed"
        );
        drop(listener);
        dir.close().unwrap();
    }
}

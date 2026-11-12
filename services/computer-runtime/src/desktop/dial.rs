//! How the runtime reaches a VM's daemon: at a URL made from a template, or through the VM's
//! vsock device. Either way the channel carries mTLS and the daemon's server name is checked.

use std::future::Future;
use std::io;
use std::os::unix::fs::FileTypeExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;
use hyper_util::rt::TokioIo;
use service_kit::mtls::MtlsConfig;
use tokio::net::{TcpStream, UnixStream};
use tokio::time::Instant;
use tonic::codec::ProstCodec;
use tonic::codegen::http::uri::PathAndQuery;
use tonic::transport::{Channel, Endpoint, Uri};
use tower::Service;

use crate::config::DEFAULT_VM_READY_TIMEOUT_SECS;
use crate::driver::firecracker::config::FirecrackerConfig;
use crate::driver::firecracker::layout::VmLayout;
use crate::driver::firecracker::vsock::{self, DAEMON_PORT};
use crate::driver::{DriverError, VmSpec};

/// How long connecting to a VM daemon may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Placeholder in the daemon URL template that is replaced by the VM id.
pub const VM_ID_PLACEHOLDER: &str = "{vm_id}";
/// Endpoint of a vsock-dialed daemon. Only its `https` scheme matters: the bytes go through
/// the vsock connector, and the server name comes from the TLS domain.
const VSOCK_ENDPOINT: &str = "https://vm-daemon";
/// Pause between readiness probes of a daemon that did not answer yet.
const READY_RETRY: Duration = Duration::from_millis(250);
/// gRPC method the readiness probe calls. No daemon serves it, so the call has no effect on
/// the guest; the daemon's `UNIMPLEMENTED` answer proves the mTLS handshake finished.
const PROBE_PATH: &str = "/magnet.computer_runtime.v1.ReadyProbe/Probe";
/// Why a channel's second connect fails ([`once`]).
const RECONNECT_REFUSED: &str = "vm-daemon channel lost its connection: dial a new one";
/// Port of an `https` daemon URL that names none.
const HTTPS_PORT: u16 = 443;
/// Port of an `http` daemon URL that names none.
const HTTP_PORT: u16 = 80;

/// Opens an mTLS gRPC channel to the daemon of a VM.
#[async_trait]
pub trait DaemonDialer: Send + Sync {
    /// Connects to the daemon of `vm`.
    async fn connect(&self, vm: &VmSpec) -> Result<Channel, DriverError>;
}

/// A `vm-daemon: <cause>` driver error. The cause is `e` followed by its source chain, joined
/// with `: `: tonic's transport error only says "transport error" and keeps the TLS reason
/// (a name mismatch, an untrusted issuer) in its source. A source that repeats the text of
/// the error above it (hyper's connect error does) is written once.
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

/// One readiness probe of the daemon of `vm`: a dial, then one call to [`PROBE_PATH`]. Any
/// status the daemon answers counts as ready; a transport failure (tonic gives it a source,
/// a status the daemon sent has none) does not.
async fn probe(dialer: &dyn DaemonDialer, vm: &VmSpec) -> Result<(), DriverError> {
    let mut grpc = tonic::client::Grpc::new(dialer.connect(vm).await?);
    grpc.ready().await.map_err(|e| fail(&e))?;
    let path = PathAndQuery::from_static(PROBE_PATH);
    let codec = ProstCodec::<(), ()>::default();
    match grpc.unary(tonic::Request::new(()), path, codec).await {
        Err(s) if std::error::Error::source(&s).is_some() => Err(fail(&s)),
        _ => Ok(()),
    }
}

/// How long readiness probing may take and how often it probes.
#[derive(Debug, Clone, Copy)]
pub(super) struct ReadyWait {
    /// The longest `wait_ready` waits.
    pub(super) cap: Duration,
    /// The pause between probes of a daemon that did not answer yet.
    pub(super) retry: Duration,
}

impl Default for ReadyWait {
    /// Up to [`DEFAULT_VM_READY_TIMEOUT_SECS`], probing every [`READY_RETRY`].
    fn default() -> Self {
        Self {
            cap: Duration::from_secs(DEFAULT_VM_READY_TIMEOUT_SECS.unsigned_abs()),
            retry: READY_RETRY,
        }
    }
}

/// Probes the daemon of `vm` every `wait.retry` until a probe succeeds, for at most
/// `wait.cap`. A probe in flight at the cap is dropped, so this never outlasts the cap.
pub(super) async fn wait_ready(
    dialer: &dyn DaemonDialer,
    vm: &VmSpec,
    wait: ReadyWait,
) -> Result<(), DriverError> {
    let ReadyWait { cap, retry } = wait;
    let started = Instant::now();
    let mut last = None;
    let attempts = async {
        while let Err(e) = probe(dialer, vm).await {
            last = Some(e);
            tokio::time::sleep(retry).await;
        }
    };
    let reached = tokio::time::timeout(cap, attempts).await.is_ok();
    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    if reached {
        tracing::info!(vm_id = %vm.id, elapsed_ms, "vm-daemon ready");
        return Ok(());
    }
    let error = last.map(|e| e.to_string()).unwrap_or_default();
    tracing::warn!(vm_id = %vm.id, elapsed_ms, error, "vm-daemon not ready by the cap");
    Err(not_ready(vm, cap))
}

/// The error of a daemon that did not answer within `cap`.
fn not_ready(vm: &VmSpec, cap: Duration) -> DriverError {
    let cap_ms = cap.as_millis();
    DriverError::new(format!(
        "vm-daemon: vm {} not ready within {cap_ms} ms",
        vm.id
    ))
}

/// Refuses to dial `uds`, the vsock socket of `vm_id`, when something other than a socket is
/// there; a symlink is not followed. A missing file passes and fails in the dial as before.
fn check_socket(uds: &Path, vm_id: &str) -> Result<(), DriverError> {
    match std::fs::symlink_metadata(uds) {
        Ok(meta) if !meta.file_type().is_socket() => Err(DriverError::new(format!(
            "vm-daemon: vsock socket of vm {vm_id} is not a socket"
        ))),
        _ => Ok(()),
    }
}

/// Dials the daemon at a URL made from a template, `{vm_id}` standing for the VM id.
pub struct UrlDialer {
    tls: MtlsConfig,
    url_template: String,
    tls_domain: String,
}

impl UrlDialer {
    /// `url_template` is the daemon's gRPC URL with `{vm_id}` standing for the VM id;
    /// `tls_domain` is the server name its certificate must carry.
    #[must_use]
    pub fn new(tls: MtlsConfig, url_template: String, tls_domain: String) -> Self {
        Self {
            tls,
            url_template,
            tls_domain,
        }
    }

    /// The daemon URL of `vm`.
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

/// Opens a TCP connection to the host and port of `uri` (the port its scheme implies when it
/// names none), with Nagle's algorithm off as tonic's own connector has it.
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

/// A connector that runs `connect` for its first connect only. A tonic channel runs its
/// connector again once its connection is lost, and the runtime keeps channels open across calls:
/// such a reconnect could reach a guest that replaced the one the channel was dialed to, and would
/// skip the checks a dial makes first. So a second connect fails ([`RECONNECT_REFUSED`]), the call
/// that needed it fails in transport, and its caller drops the channel and dials a new one.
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

/// Dials the daemon through the VM's vsock device: guest port [`DAEMON_PORT`] behind the host
/// socket of the VM's layout, with mTLS on top. The guest has no network interface, so this is
/// the only way in.
///
/// The host socket path is checked before every dial: whatever is there must be a socket, or
/// the dial is refused. The VM's `run/` belongs to the jailed uid, so the runtime never follows
/// a symlink planted there; a symlink or a regular file is refused, a missing file fails in
/// the dial as before. The check races the dial (TOCTOU); the stronger fix is opening the path
/// with `O_PATH | O_NOFOLLOW` and connecting through `/proc/self/fd`.
pub struct VsockDialer {
    tls: MtlsConfig,
    tls_domain: String,
    cfg: FirecrackerConfig,
}

impl VsockDialer {
    /// `cfg` locates each VM's vsock socket; `tls_domain` is the server name the daemon's
    /// certificate must carry.
    #[must_use]
    pub fn new(tls: MtlsConfig, tls_domain: String, cfg: FirecrackerConfig) -> Self {
        Self {
            tls,
            tls_domain,
            cfg,
        }
    }
}

#[async_trait]
impl DaemonDialer for VsockDialer {
    async fn connect(&self, vm: &VmSpec) -> Result<Channel, DriverError> {
        let layout = VmLayout::new(&self.cfg, &vm.id)?;
        let uds = layout.vsock_socket();
        check_socket(&uds, layout.vm_id())?;
        Endpoint::from_static(VSOCK_ENDPOINT)
            .tls_config(self.tls.client_tls(&self.tls_domain))
            .map_err(|e| fail(&e))?
            .connect_timeout(CONNECT_TIMEOUT)
            .connect_with_connector(vsock_connector(uds))
            .await
            .map_err(|e| fail(&e))
    }
}

/// A connector that ignores the endpoint's URI and opens guest port [`DAEMON_PORT`] through
/// the vsock socket `uds`, for the channel's first connect only ([`once`]).
fn vsock_connector(
    uds: PathBuf,
) -> impl Service<
    Uri,
    Response = TokioIo<UnixStream>,
    Error = io::Error,
    Future = impl Future<Output = io::Result<TokioIo<UnixStream>>> + Send,
> + Send
       + 'static {
    once(move |_: Uri| {
        let uds = uds.clone();
        async move {
            vsock::connect(&uds, DAEMON_PORT, CONNECT_TIMEOUT)
                .await
                .map(TokioIo::new)
        }
    })
}

#[cfg(test)]
#[path = "dial_tests.rs"]
mod tests;

/// Tests kept in this file: the socket check before a vsock dial and the text of [`fail`].
#[cfg(test)]
mod inline_tests {
    use std::error::Error;
    use std::fmt;

    use service_kit::test_certs::{TestCa, TEST_DNS_NAME};

    use super::*;
    use crate::driver::firecracker::config::tests::{base_env, parse};
    use crate::machine::VmKind;

    /// The VM under test.
    const VM_ID: &str = "01J9ZK3Q4R5S6T7V8W9XYZABCD";
    /// The runtime's own identity.
    const RUNTIME_URI: &str = "spiffe://magnet.local/computer-runtime";

    /// An error with a fixed text and an optional source, standing in for tonic's and hyper's.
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

    /// tonic says "transport error"; hyper repeats the io error's text and keeps it as source.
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

    /// A symlink at `vsock.sock` pointing at a live socket: refused, and the socket behind it
    /// is never connected to.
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

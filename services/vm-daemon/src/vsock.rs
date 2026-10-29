//! Vsock plumbing of the Firecracker guest. The guest has no network interface: every path
//! out of the VM is one of the vsock ports below, and the host relays each to one fixed target.
//!
//! The ports are the contract with the Computer Runtime's Firecracker driver, which pins the
//! same numbers.

use std::fmt;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use async_trait::async_trait;
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_stream::{Stream, StreamExt};
use tokio_vsock::{VsockAddr, VsockListener, VsockStream};
use tonic::transport::server::{Connected, TcpConnectInfo};
use tonic::transport::{Channel, Endpoint, Uri};

/// Context id of the host, as the guest dials it.
pub const HOST_CID: u32 = libc::VMADDR_CID_HOST;
/// Vsock port of the daemon's gRPC server (`Desktop`, `KeyDistribution`); the runtime dials it.
pub const GRPC_PORT: u32 = 4231;
/// Host vsock port relayed to the Computer Runtime's gRPC listener (`/shared` sync RPCs).
pub const RUNTIME_PORT: u32 = 4241;
/// Host vsock port relayed to the Egress Proxy's forward-proxy listener.
pub const EGRESS_PORT: u32 = 4212;
/// Host vsock port relayed to the object store that serves the presigned `/shared` URLs.
pub const OBJECT_STORE_PORT: u32 = 4243;

/// URI of a gRPC channel built by [`channel`]. Only its `https` scheme matters (it turns on
/// the endpoint's TLS); the TLS server name comes from the endpoint's TLS config.
pub const DIALED_URI: &str = "https://computer-runtime";

/// A byte stream a [`Dial`] returns.
pub trait Io: AsyncRead + AsyncWrite + Send + Unpin + 'static {}

impl<T: AsyncRead + AsyncWrite + Send + Unpin + 'static> Io for T {}

/// A boxed [`Io`].
pub type BoxIo = Box<dyn Io>;

/// Opens a new stream to one fixed target. Tests substitute [`TcpDial`] for [`VsockDial`],
/// as `AF_VSOCK` is not available there.
#[async_trait]
pub trait Dial: Send + Sync + fmt::Debug + 'static {
    /// A new connection to the target.
    async fn dial(&self) -> io::Result<BoxIo>;
}

/// Dials a vsock port of the host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VsockDial {
    /// The host vsock port.
    pub port: u32,
}

impl VsockDial {
    /// Dials host port `port`.
    #[must_use]
    pub const fn new(port: u32) -> Self {
        Self { port }
    }
}

#[async_trait]
impl Dial for VsockDial {
    async fn dial(&self) -> io::Result<BoxIo> {
        let stream = VsockStream::connect(VsockAddr::new(HOST_CID, self.port)).await?;
        Ok(Box::new(stream))
    }
}

/// Dials a TCP address: the stand-in for [`VsockDial`] in tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TcpDial(pub SocketAddr);

#[async_trait]
impl Dial for TcpDial {
    async fn dial(&self) -> io::Result<BoxIo> {
        Ok(Box::new(tokio::net::TcpStream::connect(self.0).await?))
    }
}

/// The incoming connections on guest vsock `port`, from any context id.
///
/// # Errors
/// When the port cannot be bound (no vsock device, port taken).
pub fn listen(port: u32) -> io::Result<impl Stream<Item = io::Result<Served<VsockStream>>>> {
    Ok(incoming(VsockListener::bind(VsockAddr::new(
        libc::VMADDR_CID_ANY,
        port,
    ))?))
}

/// The incoming connections of `listener`, as the gRPC server serves them.
pub fn incoming(listener: VsockListener) -> impl Stream<Item = io::Result<Served<VsockStream>>> {
    served(listener.incoming())
}

/// Wraps every connection of `incoming` in [`Served`].
pub fn served<S, IO, E>(incoming: S) -> impl Stream<Item = Result<Served<IO>, E>>
where
    S: Stream<Item = Result<IO, E>>,
{
    incoming.map(|conn| conn.map(Served))
}

/// A connection the daemon's TLS gRPC server accepts, carrying no address. Tonic 0.12 reads
/// peer certificates only from `TlsConnectInfo<TcpConnectInfo>`, so over any other connect info
/// (vsock's included) every caller would lack an identity and be refused. Its connect info is
/// therefore an address-less [`TcpConnectInfo`]; the certificates come from the TLS session.
#[derive(Debug)]
pub struct Served<IO>(pub IO);

impl<IO> Connected for Served<IO> {
    type ConnectInfo = TcpConnectInfo;

    fn connect_info(&self) -> Self::ConnectInfo {
        TcpConnectInfo {
            local_addr: None,
            remote_addr: None,
        }
    }
}

impl<IO: AsyncRead + Unpin> AsyncRead for Served<IO> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

impl<IO: AsyncWrite + Unpin> AsyncWrite for Served<IO> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_shutdown(cx)
    }
}

/// A lazy channel on `endpoint` whose every connection is opened by `dial`. The endpoint's
/// TLS config, timeouts and settings apply unchanged; build it on [`DIALED_URI`].
#[must_use]
pub fn channel(endpoint: &Endpoint, dial: Arc<dyn Dial>) -> Channel {
    endpoint.connect_with_connector_lazy(tower::service_fn(move |_: Uri| {
        let dial = dial.clone();
        async move { dial.dial().await.map(TokioIo::new) }
    }))
}

#[cfg(test)]
mod tests {
    use std::error::Error;
    use std::sync::Arc;

    use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
    use guard_proto::guard::v1::KeySet;
    use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
    use tokio::sync::oneshot;
    use tokio::task::JoinHandle;
    use tokio_stream::wrappers::TcpListenerStream;
    use tonic::transport::{Certificate, ClientTlsConfig, Endpoint, Server};
    use tonic::{Code, Status};

    use super::*;
    use crate::keys::{RootedKeyPublisher, TrustedKeys};
    use crate::keys_tests::cfg;

    /// The daemon's identity.
    const DAEMON_URI: &str = "spiffe://magnet.local/vm-daemon";
    /// The runtime's identity.
    const RUNTIME_URI: &str = "spiffe://magnet.local/computer-runtime";
    /// A valid identity of a workload the daemon does not serve.
    const OTHER_URI: &str = "spiffe://magnet.local/platform-api";
    /// A server name no test certificate carries.
    const OTHER_NAME: &str = "not-the-daemon";
    /// What the handler answers once TLS and the client identity were accepted.
    const HANDLED: Code = Code::FailedPrecondition;

    #[test]
    fn the_port_contract_is_pinned() {
        assert_eq!(
            (
                HOST_CID,
                GRPC_PORT,
                RUNTIME_PORT,
                EGRESS_PORT,
                OBJECT_STORE_PORT
            ),
            (2, 4231, 4241, 4212, 4243)
        );
    }

    /// The daemon's mTLS gRPC server on a loopback port, as the runtime would dial it.
    struct Daemon {
        ca: TestCa,
        dial: Arc<dyn Dial>,
        stop: oneshot::Sender<()>,
        server: JoinHandle<Result<(), tonic::transport::Error>>,
    }

    impl Daemon {
        async fn start() -> Self {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let dial = Arc::new(TcpDial(listener.local_addr().unwrap()));
            Self::serve(TcpListenerStream::new(listener), dial)
        }

        /// The daemon on a vsock loopback port, through the production [`incoming`].
        fn start_on_vsock() -> Self {
            let any = VsockAddr::new(libc::VMADDR_CID_ANY, libc::VMADDR_PORT_ANY);
            let listener = VsockListener::bind(any).expect("AF_VSOCK loopback (vsock_loopback)");
            let port = listener.local_addr().unwrap().port();
            Self::serve(incoming(listener), Arc::new(LoopbackDial(port)))
        }

        /// Serves the daemon's mTLS gRPC stack on `incoming`, reached through `dial`.
        fn serve<S, IO>(incoming: S, dial: Arc<dyn Dial>) -> Self
        where
            S: Stream<Item = io::Result<IO>> + Send + 'static,
            IO: Connected + AsyncRead + AsyncWrite + Send + Unpin + 'static,
            IO::ConnectInfo: Clone + Send + Sync + 'static,
        {
            let ca = TestCa::new();
            let (stop, stopped) = oneshot::channel::<()>();
            let server = tokio::spawn(
                Server::builder()
                    .tls_config(cfg(&ca, DAEMON_URI).server_tls())
                    .unwrap()
                    .add_service(
                        RootedKeyPublisher::new(Arc::new(TrustedKeys::new(None))).into_server(),
                    )
                    .serve_with_incoming_shutdown(incoming, async {
                        let _ = stopped.await;
                    }),
            );
            Self {
                ca,
                dial,
                stop,
                server,
            }
        }

        /// The runtime's client TLS config for the daemon named `domain`.
        fn client_tls(&self, domain: &str) -> ClientTlsConfig {
            cfg(&self.ca, RUNTIME_URI).client_tls(domain)
        }

        /// `publish_keys` over a dialed channel on `tls`; the handler answers [`HANDLED`].
        async fn publish(&self, tls: ClientTlsConfig) -> Status {
            let endpoint = Endpoint::from_static(DIALED_URI).tls_config(tls).unwrap();
            KeyDistributionClient::new(channel(&endpoint, self.dial.clone()))
                .publish_keys(KeySet::default())
                .await
                .expect_err("no key set root is trusted")
        }

        async fn stop(self) {
            self.stop.send(()).unwrap();
            self.server.await.unwrap().unwrap();
        }
    }

    /// Dials a vsock port of this host's loopback, standing in for the runtime on the host.
    #[derive(Debug)]
    struct LoopbackDial(u32);

    #[async_trait]
    impl Dial for LoopbackDial {
        async fn dial(&self) -> io::Result<BoxIo> {
            let addr = VsockAddr::new(libc::VMADDR_CID_LOCAL, self.0);
            Ok(Box::new(VsockStream::connect(addr).await?))
        }
    }

    /// The status and every error behind it, outermost first. A failure the client detects
    /// (peer certificate) is in the message; one the server signals (an alert) is a cause.
    fn causes(status: &Status) -> String {
        let mut text = status.to_string();
        let mut source = status.source();
        while let Some(e) = source {
            text.push_str(": ");
            text.push_str(&e.to_string());
            source = e.source();
        }
        text
    }

    /// Asserts that `err` is a failed handshake (the handler never answered) that names
    /// `cause`.
    fn assert_handshake_failed(err: &Status, cause: &str) {
        assert_ne!(err.code(), HANDLED, "{err:?}");
        let causes = causes(err);
        assert!(causes.contains(cause), "{causes}");
    }

    #[tokio::test]
    async fn a_dialed_channel_keeps_mtls_and_reaches_the_server() {
        let daemon = Daemon::start().await;
        let err = daemon.publish(daemon.client_tls(TEST_DNS_NAME)).await;
        assert_eq!(err.code(), HANDLED, "{err:?}");
        daemon.stop().await;
    }

    #[tokio::test]
    async fn a_wrong_server_name_fails_the_handshake() {
        let daemon = Daemon::start().await;
        let err = daemon.publish(daemon.client_tls(OTHER_NAME)).await;
        assert_handshake_failed(&err, "certificate not valid for name");
        daemon.stop().await;
    }

    #[tokio::test]
    async fn an_untrusted_ca_fails_the_handshake() {
        let daemon = Daemon::start().await;
        let tls = cfg(&TestCa::new(), RUNTIME_URI).client_tls(TEST_DNS_NAME);
        let err = daemon.publish(tls).await;
        assert_handshake_failed(&err, "BadSignature");
        daemon.stop().await;
    }

    #[tokio::test]
    async fn a_client_without_identity_is_refused_by_the_mtls_server() {
        let daemon = Daemon::start().await;
        let tls = ClientTlsConfig::new()
            .ca_certificate(Certificate::from_pem(daemon.ca.ca_pem()))
            .domain_name(TEST_DNS_NAME);
        let err = daemon.publish(tls).await;
        assert_handshake_failed(&err, "CertificateRequired");
        daemon.stop().await;
    }

    /// Dials a Unix socket: a transport whose connect info, like vsock's, is not TCP's.
    #[derive(Debug)]
    struct UnixDial(std::path::PathBuf);

    #[async_trait]
    impl Dial for UnixDial {
        async fn dial(&self) -> io::Result<BoxIo> {
            Ok(Box::new(tokio::net::UnixStream::connect(&self.0).await?))
        }
    }

    /// The daemon on a Unix socket in `dir`, its connections wrapped by [`served`] like vsock's.
    fn start_on_unix(dir: &tempfile::TempDir) -> Daemon {
        let path = dir.path().join("grpc.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let streams = tokio_stream::wrappers::UnixListenerStream::new(listener);
        Daemon::serve(served(streams), Arc::new(UnixDial(path)))
    }

    #[tokio::test]
    async fn over_non_tcp_connect_info_the_runtime_is_served_and_others_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let daemon = start_on_unix(&dir);
        let err = daemon.publish(daemon.client_tls(TEST_DNS_NAME)).await;
        assert_eq!(err.code(), HANDLED, "{err:?}");
        let other = cfg(&daemon.ca, OTHER_URI).client_tls(TEST_DNS_NAME);
        let err = daemon.publish(other).await;
        assert_eq!(err.code(), Code::PermissionDenied, "{err:?}");
        daemon.stop().await;
    }

    /// The production vsock path: TLS over `VsockStream`s from [`incoming`]. Needs `AF_VSOCK`
    /// loopback, which CI runners lack; run with `--ignored` on a host with `vsock_loopback`.
    #[tokio::test]
    #[ignore = "needs the vsock_loopback kernel module"]
    async fn over_vsock_the_runtime_is_served_and_others_are_refused() {
        let daemon = Daemon::start_on_vsock();
        let err = daemon.publish(daemon.client_tls(TEST_DNS_NAME)).await;
        assert_eq!(err.code(), HANDLED, "{err:?}");
        let other = cfg(&daemon.ca, OTHER_URI).client_tls(TEST_DNS_NAME);
        let err = daemon.publish(other).await;
        assert_eq!(err.code(), Code::PermissionDenied, "{err:?}");
        let anonymous = ClientTlsConfig::new()
            .ca_certificate(Certificate::from_pem(daemon.ca.ca_pem()))
            .domain_name(TEST_DNS_NAME);
        assert_handshake_failed(&daemon.publish(anonymous).await, "CertificateRequired");
        daemon.stop().await;
    }
}

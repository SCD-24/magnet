//! Vsock plumbing of the Firecracker guest. The guest has no network interface: every path
//! out of the VM is one of the vsock ports below, and the host relays each to one fixed target.
//!
//! The ports are the contract with the Computer Runtime's Firecracker driver, which pins the
//! same numbers.

use std::fmt;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;

use async_trait::async_trait;
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_vsock::{VsockAddr, VsockListener, VsockStream};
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
pub fn listen(port: u32) -> io::Result<tokio_vsock::Incoming> {
    Ok(VsockListener::bind(VsockAddr::new(libc::VMADDR_CID_ANY, port))?.incoming())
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
        addr: SocketAddr,
        stop: oneshot::Sender<()>,
        server: JoinHandle<Result<(), tonic::transport::Error>>,
    }

    impl Daemon {
        async fn start() -> Self {
            let ca = TestCa::new();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let (stop, stopped) = oneshot::channel::<()>();
            let server = tokio::spawn(
                Server::builder()
                    .tls_config(cfg(&ca, DAEMON_URI).server_tls())
                    .unwrap()
                    .add_service(
                        RootedKeyPublisher::new(Arc::new(TrustedKeys::new(None))).into_server(),
                    )
                    .serve_with_incoming_shutdown(TcpListenerStream::new(listener), async {
                        let _ = stopped.await;
                    }),
            );
            Self {
                ca,
                addr,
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
            let dial = Arc::new(TcpDial(self.addr));
            KeyDistributionClient::new(channel(&endpoint, dial))
                .publish_keys(KeySet::default())
                .await
                .expect_err("no key set root is trusted")
        }

        async fn stop(self) {
            self.stop.send(()).unwrap();
            self.server.await.unwrap().unwrap();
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
}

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

pub const HOST_CID: u32 = libc::VMADDR_CID_HOST;
pub const GRPC_PORT: u32 = 4231;
pub const RUNTIME_PORT: u32 = 4241;
pub const EGRESS_PORT: u32 = 4212;
pub const OBJECT_STORE_PORT: u32 = 4243;

pub const DIALED_URI: &str = "https://computer-runtime";

pub trait Io: AsyncRead + AsyncWrite + Send + Unpin + 'static {}

impl<T: AsyncRead + AsyncWrite + Send + Unpin + 'static> Io for T {}

pub type BoxIo = Box<dyn Io>;

#[async_trait]
pub trait Dial: Send + Sync + fmt::Debug + 'static {
    async fn dial(&self) -> io::Result<BoxIo>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VsockDial {
    pub port: u32,
}

impl VsockDial {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TcpDial(pub SocketAddr);

#[async_trait]
impl Dial for TcpDial {
    async fn dial(&self) -> io::Result<BoxIo> {
        Ok(Box::new(tokio::net::TcpStream::connect(self.0).await?))
    }
}

pub fn listen(port: u32) -> io::Result<impl Stream<Item = io::Result<Served<VsockStream>>>> {
    Ok(incoming(VsockListener::bind(VsockAddr::new(
        libc::VMADDR_CID_ANY,
        port,
    ))?))
}

pub fn incoming(listener: VsockListener) -> impl Stream<Item = io::Result<Served<VsockStream>>> {
    served(listener.incoming())
}

pub fn served<S, IO, E>(incoming: S) -> impl Stream<Item = Result<Served<IO>, E>>
where
    S: Stream<Item = Result<IO, E>>,
{
    incoming.map(|conn| conn.map(Served))
}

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

    const DAEMON_URI: &str = "spiffe://magnet.local/vm-daemon";
    const RUNTIME_URI: &str = "spiffe://magnet.local/computer-runtime";
    const OTHER_URI: &str = "spiffe://magnet.local/platform-api";
    const OTHER_NAME: &str = "not-the-daemon";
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

        fn start_on_vsock() -> Self {
            let any = VsockAddr::new(libc::VMADDR_CID_ANY, libc::VMADDR_PORT_ANY);
            let listener = VsockListener::bind(any).expect("AF_VSOCK loopback (vsock_loopback)");
            let port = listener.local_addr().unwrap().port();
            Self::serve(incoming(listener), Arc::new(LoopbackDial(port)))
        }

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

        fn client_tls(&self, domain: &str) -> ClientTlsConfig {
            cfg(&self.ca, RUNTIME_URI).client_tls(domain)
        }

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

    #[derive(Debug)]
    struct LoopbackDial(u32);

    #[async_trait]
    impl Dial for LoopbackDial {
        async fn dial(&self) -> io::Result<BoxIo> {
            let addr = VsockAddr::new(libc::VMADDR_CID_LOCAL, self.0);
            Ok(Box::new(VsockStream::connect(addr).await?))
        }
    }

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

    #[derive(Debug)]
    struct UnixDial(std::path::PathBuf);

    #[async_trait]
    impl Dial for UnixDial {
        async fn dial(&self) -> io::Result<BoxIo> {
            Ok(Box::new(tokio::net::UnixStream::connect(&self.0).await?))
        }
    }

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

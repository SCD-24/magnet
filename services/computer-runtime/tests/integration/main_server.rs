use std::io;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use computer_runtime::peer_issuer::PEER_ISSUER_NOT_ALLOWED;
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::GetSharedComputerRequest;
use guard_proto::guard::v1::key_distribution_client::KeyDistributionClient;
use guard_proto::guard::v1::KeySet;
use service_kit::mtls::MtlsConfig;
use service_kit::test_certs::{TestCa, TEST_DNS_NAME};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tonic::transport::{Channel, Endpoint};
use tonic::{Code, Status};

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OWN_URI: &str = "spiffe://magnet.local/computer-runtime";
const GUARD_URI: &str = "spiffe://magnet.local/policy-guard";
const VM_URI: &str = "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX";
const LOOPBACK: &str = "127.0.0.1";
const START_TIMEOUT: Duration = Duration::from_secs(30);
const START_POLL: Duration = Duration::from_millis(50);
const ISSUER_ERROR: &str = "VM_ISSUER_CA_CERT";
const IMAGE_ERROR: &str = "target image";
const PG_LENGTH_BYTES: usize = 4;
const PG_AUTHENTICATION_OK: &[u8] = b"R\x00\x00\x00\x08\x00\x00\x00\x00";
const PG_READY_FOR_QUERY: &[u8] = b"Z\x00\x00\x00\x05I";

struct RunningService {
    root: TestCa,
    port: u16,
    _process: Child,
    _tls_files: tempfile::TempDir,
}

impl RunningService {
    async fn start() -> Self {
        let root = TestCa::new();
        let tls_files = tempfile::tempdir().unwrap();
        write_tls_files(tls_files.path(), &root);
        let database_port = login_only_postgres().await;
        let port = free_port().await;
        let mut process = service_command(tls_files.path())
            .env("PORT", "0")
            .env("GRPC_PORT", port.to_string())
            .env("VM_DRIVER", "fake")
            .env(
                "DATABASE_URL",
                format!("postgres://stub@{LOOPBACK}:{database_port}/stub?sslmode=disable"),
            )
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        wait_until_listening(&mut process, port).await;
        Self {
            root,
            port,
            _process: process,
            _tls_files: tls_files,
        }
    }

    fn channel(&self, uri: &str) -> Channel {
        let svid = self.root.issue(uri);
        let tls = MtlsConfig::from_pems(svid.cert_pem, svid.key_pem, self.root.ca_pem());
        Endpoint::from_shared(format!("https://{LOOPBACK}:{}", self.port))
            .unwrap()
            .tls_config(tls.client_tls(TEST_DNS_NAME))
            .unwrap()
            .connect_lazy()
    }

    async fn get_shared_computer(&self, uri: &str) -> Result<(), Status> {
        let request = GetSharedComputerRequest {
            user_id: USER.to_owned(),
        };
        ComputerClient::new(self.channel(uri))
            .get_shared_computer(request)
            .await
            .map(|_| ())
    }

    async fn publish_keys(&self, uri: &str) -> Result<(), Status> {
        KeyDistributionClient::new(self.channel(uri))
            .publish_keys(KeySet::default())
            .await
            .map(|_| ())
    }
}

fn service_command(tls_dir: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_computer-runtime"));
    command
        .env_clear()
        .env("COMPUTER_TLS_CERT", tls_dir.join("cert.pem"))
        .env("COMPUTER_TLS_KEY", tls_dir.join("key.pem"))
        .env("COMPUTER_TLS_BUNDLE", tls_dir.join("bundle.pem"))
        .kill_on_drop(true);
    command
}

async fn firecracker_start_error(dir: &Path, issuer_cert: &Path) -> String {
    let mut command = service_command(dir);
    command
        .env("VM_DRIVER", "firecracker")
        .env("DATABASE_URL", format!("postgres://stub@{LOOPBACK}/stub"))
        .env("FIRECRACKER_BIN", dir.join("firecracker"))
        .env("FIRECRACKER_STATE_DIR", dir.join("state"))
        .env("FIRECRACKER_ARCHIVE_DIR", dir.join("archive"))
        .env("FIRECRACKER_IMAGE_DIR", dir.join("images"))
        .env("FIRECRACKER_NETWORK", "false")
        .env("VM_ISSUER_CA_CERT", issuer_cert)
        .env("VM_ISSUER_CA_KEY", dir.join("vm-issuer.key"));
    let output = tokio::time::timeout(START_TIMEOUT, command.output())
        .await
        .expect("computer-runtime did not exit in time")
        .unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(!output.status.success(), "{stderr}");
    stderr
}

fn write_tls_files(dir: &Path, root: &TestCa) {
    let own = root.issue(OWN_URI);
    std::fs::write(dir.join("cert.pem"), own.cert_pem).unwrap();
    std::fs::write(dir.join("key.pem"), own.key_pem).unwrap();
    std::fs::write(dir.join("bundle.pem"), root.ca_pem()).unwrap();
}

async fn login_only_postgres() -> u16 {
    let listener = TcpListener::bind((LOOPBACK, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(accept_login_then_hang_up(socket));
        }
    });
    port
}

async fn accept_login_then_hang_up(mut socket: TcpStream) -> io::Result<()> {
    let length = usize::try_from(socket.read_u32().await?).map_err(io::Error::other)?;
    let mut startup = vec![0; length.saturating_sub(PG_LENGTH_BYTES)];
    socket.read_exact(&mut startup).await?;
    socket.write_all(PG_AUTHENTICATION_OK).await?;
    socket.write_all(PG_READY_FOR_QUERY).await?;
    socket.read_u8().await?;
    Ok(())
}

async fn free_port() -> u16 {
    let listener = TcpListener::bind((LOOPBACK, 0)).await.unwrap();
    listener.local_addr().unwrap().port()
}

async fn wait_until_listening(process: &mut Child, port: u16) {
    let listening = async {
        while TcpStream::connect((LOOPBACK, port)).await.is_err() {
            let exited = process.try_wait().unwrap();
            assert!(exited.is_none(), "computer-runtime exited: {exited:?}");
            tokio::time::sleep(START_POLL).await;
        }
    };
    tokio::time::timeout(START_TIMEOUT, listening)
        .await
        .expect("computer-runtime did not listen in time");
}

#[tokio::test]
async fn the_running_service_checks_the_peer_issuer_on_both_services() {
    let service = RunningService::start().await;

    let keys = service.publish_keys(GUARD_URI).await;
    assert!(keys.is_ok(), "{keys:?}");

    for answer in [
        service.get_shared_computer(VM_URI).await,
        service.publish_keys(VM_URI).await,
    ] {
        let status = answer.unwrap_err();
        assert_eq!(status.code(), Code::Unauthenticated);
        assert_eq!(status.message(), PEER_ISSUER_NOT_ALLOWED);
    }
}

#[tokio::test]
async fn the_service_loads_the_vm_issuer_before_it_starts() {
    let root = TestCa::new();
    let files = tempfile::tempdir().unwrap();
    write_tls_files(files.path(), &root);
    let issuer_cert = files.path().join("vm-issuer.pem");

    let missing = firecracker_start_error(files.path(), &issuer_cert).await;
    assert!(missing.contains(ISSUER_ERROR), "{missing}");
    assert!(!missing.contains(IMAGE_ERROR), "{missing}");

    std::fs::write(&issuer_cert, root.intermediate("vm-issuer").ca_pem()).unwrap();
    let valid = firecracker_start_error(files.path(), &issuer_cert).await;
    assert!(valid.contains(IMAGE_ERROR), "{valid}");
    assert!(!valid.contains(ISSUER_ERROR), "{valid}");
}

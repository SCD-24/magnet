use std::fmt;
use std::future::Future;
use std::time::Duration;

use async_trait::async_trait;
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::{
    CommitSharedFileRequest, DeleteSharedFileRequest, ListSharedChangesRequest,
    ListSharedChangesResponse, MoveSharedFileRequest, PutSharedFileRequest, PutSharedFileResponse,
    SharedFile,
};
use tonic::transport::{Channel, ClientTlsConfig, Endpoint};
use tonic::Code;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncError {
    Rpc { code: Code, message: String },
    Transfer(String),
    TransferTimedOut(String),
    Store { status: u16 },
    Io(String),
    Protocol(String),
    TooLarge { size: u64 },
}

impl SyncError {
    #[must_use]
    pub fn is_version_conflict(&self) -> bool {
        matches!(
            self,
            Self::Rpc {
                code: Code::Aborted,
                ..
            }
        )
    }

    #[must_use]
    pub fn is_not_found(&self) -> bool {
        matches!(
            self,
            Self::Rpc {
                code: Code::NotFound,
                ..
            }
        )
    }

    #[must_use]
    pub fn is_already_exists(&self) -> bool {
        matches!(
            self,
            Self::Rpc {
                code: Code::AlreadyExists,
                ..
            }
        )
    }

    #[must_use]
    pub fn is_refused(&self) -> bool {
        match self {
            Self::TooLarge { .. } => true,
            Self::Rpc { code, .. } => matches!(
                code,
                Code::InvalidArgument
                    | Code::ResourceExhausted
                    | Code::PermissionDenied
                    | Code::OutOfRange
            ),
            Self::Transfer(_)
            | Self::TransferTimedOut(_)
            | Self::Store { .. }
            | Self::Io(_)
            | Self::Protocol(_) => false,
        }
    }

    #[must_use]
    pub fn is_transient(&self) -> bool {
        match self {
            Self::Transfer(_) => true,
            Self::Store { status } => *status >= 500 || matches!(status, 408 | 429),
            Self::Rpc { code, .. } => matches!(
                code,
                Code::Unavailable | Code::DeadlineExceeded | Code::Cancelled
            ),
            Self::TransferTimedOut(_) | Self::Io(_) | Self::Protocol(_) | Self::TooLarge { .. } => {
                false
            }
        }
    }
}

impl fmt::Display for SyncError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Rpc { code, message } => write!(f, "rpc {code:?}: {message}"),
            Self::Transfer(m) => write!(f, "transfer failed: {m}"),
            Self::TransferTimedOut(m) => write!(f, "transfer did not finish in time: {m}"),
            Self::Store { status } => write!(f, "object store answered {status}"),
            Self::Io(m) => write!(f, "io error: {m}"),
            Self::Protocol(m) => write!(f, "protocol error: {m}"),
            Self::TooLarge { size } => write!(f, "file too large to sync ({size} bytes)"),
        }
    }
}

impl std::error::Error for SyncError {}

impl From<tonic::Status> for SyncError {
    fn from(s: tonic::Status) -> Self {
        Self::Rpc {
            code: s.code(),
            message: s.message().to_string(),
        }
    }
}

impl From<std::io::Error> for SyncError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e.to_string())
    }
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);

pub fn endpoint(url: String, tls: ClientTlsConfig) -> Result<Endpoint, tonic::transport::Error> {
    Ok(Endpoint::from_shared(url)?
        .tls_config(tls)?
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(RPC_TIMEOUT))
}

#[async_trait]
pub trait SharedApi: Send + Sync {
    async fn put(&self, req: PutSharedFileRequest) -> Result<PutSharedFileResponse, SyncError>;
    async fn commit(&self, req: CommitSharedFileRequest) -> Result<SharedFile, SyncError>;
    async fn move_file(&self, req: MoveSharedFileRequest) -> Result<SharedFile, SyncError>;
    async fn delete(&self, req: DeleteSharedFileRequest) -> Result<(), SyncError>;
    async fn list(
        &self,
        req: ListSharedChangesRequest,
    ) -> Result<ListSharedChangesResponse, SyncError>;
}

#[derive(Clone)]
pub struct GrpcShared {
    client: ComputerClient<Channel>,
    deadline: Duration,
}

impl GrpcShared {
    #[must_use]
    pub fn new(channel: Channel) -> Self {
        Self::with_deadline(channel, RPC_TIMEOUT)
    }

    #[must_use]
    pub fn with_deadline(channel: Channel, deadline: Duration) -> Self {
        Self {
            client: ComputerClient::new(channel),
            deadline,
        }
    }

    async fn bounded<T>(
        &self,
        call: impl Future<Output = Result<tonic::Response<T>, tonic::Status>>,
    ) -> Result<T, SyncError> {
        match tokio::time::timeout(self.deadline, call).await {
            Ok(res) => Ok(res?.into_inner()),
            Err(_) => Err(SyncError::Rpc {
                code: Code::DeadlineExceeded,
                message: "call timed out".into(),
            }),
        }
    }
}

fn file_of(res: Option<SharedFile>) -> Result<SharedFile, SyncError> {
    res.ok_or_else(|| SyncError::Protocol("response carries no file".into()))
}

#[async_trait]
impl SharedApi for GrpcShared {
    async fn put(&self, req: PutSharedFileRequest) -> Result<PutSharedFileResponse, SyncError> {
        self.bounded(self.client.clone().put_shared_file(req)).await
    }

    async fn commit(&self, req: CommitSharedFileRequest) -> Result<SharedFile, SyncError> {
        file_of(
            self.bounded(self.client.clone().commit_shared_file(req))
                .await?
                .file,
        )
    }

    async fn move_file(&self, req: MoveSharedFileRequest) -> Result<SharedFile, SyncError> {
        file_of(
            self.bounded(self.client.clone().move_shared_file(req))
                .await?
                .file,
        )
    }

    async fn delete(&self, req: DeleteSharedFileRequest) -> Result<(), SyncError> {
        self.bounded(self.client.clone().delete_shared_file(req))
            .await?;
        Ok(())
    }

    async fn list(
        &self,
        req: ListSharedChangesRequest,
    ) -> Result<ListSharedChangesResponse, SyncError> {
        self.bounded(self.client.clone().list_shared_changes(req))
            .await
    }
}

#[cfg(test)]
mod tests {
    use tokio::net::TcpListener;

    use super::*;

    #[tokio::test]
    async fn a_runtime_that_accepts_and_never_speaks_fails_the_rpc() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("https://{}", listener.local_addr().unwrap());
        let held = tokio::spawn(async move {
            let mut socks = Vec::new();
            while let Ok((sock, _)) = listener.accept().await {
                socks.push(sock);
            }
        });
        let ep = endpoint(url, ClientTlsConfig::new()).unwrap();
        let channel = ep
            .connect_timeout(Duration::from_millis(200))
            .timeout(Duration::from_millis(200))
            .connect_lazy();
        let api = GrpcShared::with_deadline(channel, Duration::from_millis(300));
        let res = tokio::time::timeout(
            Duration::from_secs(2),
            api.list(ListSharedChangesRequest::default()),
        )
        .await
        .expect("list hung past the guard");
        assert!(res.is_err(), "{res:?}");
        held.abort();
    }
}

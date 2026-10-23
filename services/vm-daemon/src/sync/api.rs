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

/// Sync failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncError {
    /// The Computer Runtime answered with an error status.
    Rpc {
        /// gRPC status code.
        code: Code,
        /// Status message (carries the reason, e.g. `version_conflict`).
        message: String,
    },
    /// Moving bytes to or from the object store failed: no answer (a connection error or a
    /// timeout).
    Transfer(String),
    /// A transfer the object store answered did not finish within the whole-transfer limit:
    /// the object is too large for the link, a failure of that object, not an outage.
    TransferTimedOut(String),
    /// The object store answered a transfer with a non-success HTTP status.
    Store {
        /// HTTP status code.
        status: u16,
    },
    /// A local file operation failed.
    Io(String),
    /// A server answer or a path violated the contract.
    Protocol(String),
    /// The file is above [`MAX_FILE_BYTES`], which the server refuses: it is never sent.
    TooLarge {
        /// Size in bytes.
        size: u64,
    },
}

impl SyncError {
    /// Whether the server refused because the expected version is stale.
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

    /// Whether the server has no such file.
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

    /// Whether the server refused a rename because the destination exists.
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

    /// Whether the write is refused for good, so sending it again cannot succeed: too large,
    /// an invalid path (`segment_too_long`, `path_too_long`, ...), over quota, or not allowed.
    /// Every other error (unavailable, deadline, transport, `object_missing`, ...) may pass on
    /// a later try.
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

    /// Whether the failure says nothing about the change itself: the runtime or the object
    /// store was unreachable, slow or failing (a connection error, a timeout, a 5xx,
    /// `Unavailable`, `DeadlineExceeded`), so the same change may pass once it is back.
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

/// Longest wait to establish the connection to the Computer Runtime.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Longest a single RPC may take, connecting included.
const RPC_TIMEOUT: Duration = Duration::from_secs(30);

/// The endpoint of the Computer Runtime at `url` over `tls`, with connect and per-RPC
/// timeouts so a stalled peer fails the call instead of hanging it.
///
/// # Errors
/// When `url` is not a valid URI or the TLS config is refused.
pub fn endpoint(url: String, tls: ClientTlsConfig) -> Result<Endpoint, tonic::transport::Error> {
    Ok(Endpoint::from_shared(url)?
        .tls_config(tls)?
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(RPC_TIMEOUT))
}

/// The shared-file RPCs of the Computer Runtime.
#[async_trait]
pub trait SharedApi: Send + Sync {
    /// `PutSharedFile`.
    async fn put(&self, req: PutSharedFileRequest) -> Result<PutSharedFileResponse, SyncError>;
    /// `CommitSharedFile`.
    async fn commit(&self, req: CommitSharedFileRequest) -> Result<SharedFile, SyncError>;
    /// `MoveSharedFile`.
    async fn move_file(&self, req: MoveSharedFileRequest) -> Result<SharedFile, SyncError>;
    /// `DeleteSharedFile`.
    async fn delete(&self, req: DeleteSharedFileRequest) -> Result<(), SyncError>;
    /// `ListSharedChanges`.
    async fn list(
        &self,
        req: ListSharedChangesRequest,
    ) -> Result<ListSharedChangesResponse, SyncError>;
}

/// [`SharedApi`] over the generated `computer.v1` gRPC client.
#[derive(Clone)]
pub struct GrpcShared {
    client: ComputerClient<Channel>,
    deadline: Duration,
}

impl GrpcShared {
    /// Wraps an (mTLS) channel to the Computer Runtime.
    #[must_use]
    pub fn new(channel: Channel) -> Self {
        Self::with_deadline(channel, RPC_TIMEOUT)
    }

    /// Like [`Self::new`], failing any call that takes longer than `deadline`. The channel's
    /// own timeout does not cover a connection that is still being set up (a TLS handshake
    /// the peer never answers), so the deadline wraps the whole call.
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

//! Relays bytes between a desktop's VNC unix socket and a gRPC stream.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use guard_proto::vmdaemon::v1::{StreamDesktopRequest, StreamDesktopResponse};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::{Stream, StreamExt};
use tonic::Status;

/// Chunks buffered towards the caller.
const BUFFER: usize = 32;
/// Size of one read from the VNC socket.
const READ_CHUNK: usize = 16 * 1024;

/// What the caller receives.
pub type Outbound = ReceiverStream<Result<StreamDesktopResponse, Status>>;

/// Connects to the VNC socket at `path`. `NOT_FOUND` when no desktop listens there.
pub async fn connect(path: &str) -> Result<UnixStream, Status> {
    UnixStream::connect(path).await.map_err(|e| {
        use std::io::ErrorKind::{ConnectionRefused, NotFound};
        if matches!(e.kind(), NotFound | ConnectionRefused) {
            Status::not_found("desktop_not_running")
        } else {
            tracing::error!(error = %e, "cannot reach the desktop socket");
            Status::internal("desktop_unreachable")
        }
    })
}

/// Pumps `inbound` data chunks into `io` and everything `io` yields into the returned stream,
/// until either side ends. Closing `io` ends the returned stream; the caller going away closes `io`.
pub fn relay<S, I>(io: S, mut inbound: I) -> Outbound
where
    S: AsyncRead + AsyncWrite + Send + 'static,
    I: Stream<Item = Result<StreamDesktopRequest, Status>> + Send + Unpin + 'static,
{
    let (mut reader, mut writer) = tokio::io::split(io);
    let (tx, rx) = mpsc::channel(BUFFER);
    tokio::spawn(async move {
        while let Some(Ok(m)) = inbound.next().await {
            if !m.data.is_empty() && writer.write_all(&m.data).await.is_err() {
                break;
            }
        }
        let _ = writer.shutdown().await;
    });
    tokio::spawn(async move {
        let mut buf = vec![0_u8; READ_CHUNK];
        loop {
            match reader.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let data = buf[..n].to_vec();
                    if tx.send(Ok(StreamDesktopResponse { data })).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
    ReceiverStream::new(rx)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(data: &[u8]) -> StreamDesktopRequest {
        StreamDesktopRequest {
            agent_id: String::new(),
            data: data.to_vec(),
        }
    }

    #[tokio::test]
    async fn bytes_flow_both_ways_and_closing_the_socket_ends_the_stream() {
        let (ours, mut theirs) = tokio::io::duplex(1024);
        let chunks = [chunk(b"hello"), chunk(b""), chunk(b" world")];
        let inbound = tokio_stream::iter(chunks.map(Ok::<_, Status>));
        let mut out = relay(ours, inbound);
        theirs.write_all(b"RFB 003.008\n").await.unwrap();
        let first = out.next().await.unwrap().unwrap();
        assert_eq!(first.data, b"RFB 003.008\n");
        let mut got = vec![0_u8; 11];
        theirs.read_exact(&mut got).await.unwrap();
        assert_eq!(got, b"hello world");
        drop(theirs);
        assert!(out.next().await.is_none());
    }

    #[tokio::test]
    async fn a_missing_socket_is_not_found() {
        let err = connect("/nonexistent/magnet/vnc.sock").await.unwrap_err();
        assert_eq!(err.code(), tonic::Code::NotFound);
    }
}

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

use crate::rfb::RfbInputFilter;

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

/// Like [`relay`], but the first message (which named the agent) is pumped too: its data is not dropped.
pub fn relay_from<S, I, A>(
    io: S,
    first: StreamDesktopRequest,
    inbound: I,
    allow_input: A,
) -> Outbound
where
    S: AsyncRead + AsyncWrite + Send + 'static,
    I: Stream<Item = Result<StreamDesktopRequest, Status>> + Send + Unpin + 'static,
    A: Fn() -> bool + Send + 'static,
{
    relay(
        io,
        tokio_stream::once(Ok(first)).chain(inbound),
        allow_input,
    )
}

/// Pumps `inbound` data chunks into `io` and everything `io` yields into the returned stream,
/// until either side ends. Closing `io` ends the returned stream; the caller going away closes `io`.
/// An inbound error or a socket read/write error is logged and delivered as the last `Err` item.
///
/// The inbound bytes are an RFB client stream and pass through [`RfbInputFilter`]: input messages
/// reach `io` only while `allow_input()` (asked per message) is true. A stream the filter cannot
/// parse ends with `INVALID_ARGUMENT` (`desktop_stream_protocol`).
pub fn relay<S, I, A>(io: S, mut inbound: I, allow_input: A) -> Outbound
where
    S: AsyncRead + AsyncWrite + Send + 'static,
    I: Stream<Item = Result<StreamDesktopRequest, Status>> + Send + Unpin + 'static,
    A: Fn() -> bool + Send + 'static,
{
    let (mut reader, mut writer) = tokio::io::split(io);
    let (tx, rx) = mpsc::channel(BUFFER);
    let write_tx = tx.clone();
    tokio::spawn(async move {
        let mut filter = RfbInputFilter::new();
        while let Some(item) = inbound.next().await {
            let failure = match item.map(|m| filter.push(&m.data, &allow_input)) {
                Ok(Ok(data)) if data.is_empty() => continue,
                Ok(Ok(data)) => match writer.write_all(&data).await {
                    Ok(()) => continue,
                    Err(e) => {
                        tracing::error!(error = %e, "cannot write to the desktop socket");
                        Status::internal("desktop_stream_failed")
                    }
                },
                Ok(Err(e)) => {
                    tracing::warn!(reason = %e, "desktop stream closed: unsupported RFB client stream");
                    Status::invalid_argument("desktop_stream_protocol")
                }
                Err(status) => {
                    tracing::warn!(code = ?status.code(), message = status.message(), "desktop stream aborted by the caller");
                    status
                }
            };
            let _ = write_tx.send(Err(failure)).await;
            break;
        }
        let _ = writer.shutdown().await;
    });
    tokio::spawn(async move {
        let mut buf = vec![0_u8; READ_CHUNK];
        loop {
            match reader.read(&mut buf).await {
                Ok(0) => break,
                Err(e) => {
                    tracing::error!(error = %e, "cannot read from the desktop socket");
                    let _ = tx
                        .send(Err(Status::internal("desktop_stream_failed")))
                        .await;
                    break;
                }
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
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use super::*;

    const KEY: &[u8] = &[4, 1, 0, 0, 0, 0, 0, 0x61];
    const UPDATE: &[u8] = &[3, 1, 0, 0, 0, 0, 5, 0, 3, 32];

    fn never() -> bool {
        false
    }

    fn chunk(data: &[u8]) -> StreamDesktopRequest {
        StreamDesktopRequest {
            agent_id: String::new(),
            data: data.to_vec(),
            control_token: String::new(),
        }
    }

    #[tokio::test]
    async fn bytes_flow_both_ways_and_closing_the_socket_ends_the_stream() {
        let (ours, mut theirs) = tokio::io::duplex(1024);
        let chunks = [chunk(b"RFB 003.0"), chunk(b""), chunk(b"08\n\x01\x01")];
        let inbound = tokio_stream::iter(chunks.map(Ok::<_, Status>));
        let mut out = relay(ours, inbound, never);
        theirs.write_all(b"RFB 003.008\n").await.unwrap();
        let first = out.next().await.unwrap().unwrap();
        assert_eq!(first.data, b"RFB 003.008\n");
        let mut got = vec![0_u8; 14];
        theirs.read_exact(&mut got).await.unwrap();
        assert_eq!(got, b"RFB 003.008\n\x01\x01");
        drop(theirs);
        assert!(out.next().await.is_none());
    }

    #[tokio::test]
    async fn first_message_data_reaches_the_socket() {
        let (ours, mut theirs) = tokio::io::duplex(1024);
        let inbound = tokio_stream::iter([Ok::<_, Status>(chunk(b"08\n"))]);
        let out = relay_from(ours, chunk(b"RFB 003.0"), inbound, never);
        let mut got = vec![0_u8; 12];
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            theirs.read_exact(&mut got),
        )
        .await
        .expect("the first message's data never reached the socket")
        .unwrap();
        assert_eq!(got, b"RFB 003.008\n");
        drop((out, theirs));
    }

    #[tokio::test]
    async fn viewer_input_reaches_the_socket_only_while_allowed() {
        let (ours, mut theirs) = tokio::io::duplex(1024);
        let (tx, rx) = mpsc::channel(4);
        let held = Arc::new(AtomicBool::new(false));
        let allow = held.clone();
        let mut out = relay(ours, ReceiverStream::new(rx), move || {
            allow.load(Ordering::SeqCst)
        });
        let opening = [b"RFB 003.008\n\x01\x01".as_slice(), KEY, UPDATE].concat();
        tx.send(Ok(chunk(&opening))).await.unwrap();
        let mut got = vec![0_u8; 24];
        theirs.read_exact(&mut got).await.unwrap();
        assert_eq!(got, [&opening[..14], UPDATE].concat());
        held.store(true, Ordering::SeqCst);
        tx.send(Ok(chunk(&[KEY, UPDATE].concat()))).await.unwrap();
        let mut got = vec![0_u8; 18];
        theirs.read_exact(&mut got).await.unwrap();
        assert_eq!(got, [KEY, UPDATE].concat());

        let cut_head = [6, 0, 0, 0, 0, 0, 0, 3];
        tx.send(Ok(chunk(&cut_head))).await.unwrap();
        let mut got = vec![0_u8; 8];
        theirs.read_exact(&mut got).await.unwrap();
        held.store(false, Ordering::SeqCst);
        tx.send(Ok(chunk(b"abc"))).await.unwrap();
        let mut rest = Vec::new();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            theirs.read_to_end(&mut rest),
        )
        .await
        .expect("the stream stayed open after the lock was released")
        .unwrap();
        assert_eq!(
            rest, b"",
            "a payload after the lock was released is not forwarded"
        );
        let err = out.next().await.unwrap().unwrap_err();
        assert_eq!(err.message(), "desktop_stream_protocol");
        drop((tx, out, theirs));
    }

    #[tokio::test]
    async fn an_unknown_client_message_closes_the_socket_and_ends_with_an_err_item() {
        let (ours, mut theirs) = tokio::io::duplex(1024);
        let data = [b"RFB 003.008\n\x01\x01".as_slice(), &[7, 0, 0, 0], KEY].concat();
        let inbound = tokio_stream::iter([Ok::<_, Status>(chunk(&data))]);
        let mut out = relay(ours, inbound, || true);
        let mut got = Vec::new();
        theirs.read_to_end(&mut got).await.unwrap();
        assert_eq!(got, b"", "nothing of the bad chunk reaches the desktop");
        drop(theirs);
        let err = out.next().await.unwrap().unwrap_err();
        assert_eq!(err.code(), tonic::Code::InvalidArgument);
        assert_eq!(err.message(), "desktop_stream_protocol");
    }

    #[tokio::test]
    async fn an_inbound_error_ends_the_stream_with_an_err_item() {
        let (ours, theirs) = tokio::io::duplex(1024);
        let inbound = tokio_stream::iter([Err::<StreamDesktopRequest, _>(Status::aborted("gone"))]);
        let mut out = relay(ours, inbound, never);
        drop(theirs);
        let err = out.next().await.unwrap().unwrap_err();
        assert_eq!(err.code(), tonic::Code::Aborted);
        assert!(out.next().await.is_none());
    }

    struct BrokenRead;

    impl AsyncRead for BrokenRead {
        fn poll_read(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
            _: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Ready(Err(std::io::Error::other("reset")))
        }
    }

    impl AsyncWrite for BrokenRead {
        fn poll_write(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
            buf: &[u8],
        ) -> std::task::Poll<std::io::Result<usize>> {
            std::task::Poll::Ready(Ok(buf.len()))
        }
        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Ready(Ok(()))
        }
        fn poll_shutdown(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn a_socket_read_error_yields_an_err_item() {
        let inbound = tokio_stream::empty::<Result<StreamDesktopRequest, Status>>();
        let mut out = relay(BrokenRead, inbound, never);
        let err = out.next().await.unwrap().unwrap_err();
        assert_eq!(err.code(), tonic::Code::Internal);
        assert_eq!(err.message(), "desktop_stream_failed");
    }

    #[tokio::test]
    async fn a_missing_socket_is_not_found() {
        let err = connect("/nonexistent/magnet/vnc.sock").await.unwrap_err();
        assert_eq!(err.code(), tonic::Code::NotFound);
    }
}

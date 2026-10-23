//! The desktop stream relay of `OpenStream`.

use std::sync::Arc;

use guard_proto::computer::v1::{OpenStreamRequest, OpenStreamResponse};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tonic::{Status, Streaming};

use crate::control::Control;
use crate::desktop::{DesktopStream, ToDesktop, STREAM_BUFFER};

/// Pumps bytes between the gRPC streams and the desktop until either side ends. A message's
/// control token goes to the desktop before its bytes; only the bytes count as activity.
pub(super) fn relay(
    stream: DesktopStream,
    mut inbound: Streaming<OpenStreamRequest>,
    control: Arc<Control>,
    user_id: String,
    agent_id: String,
) -> ReceiverStream<Result<OpenStreamResponse, Status>> {
    let DesktopStream {
        to_desktop,
        mut from_desktop,
    } = stream;
    let (out_tx, out_rx) = mpsc::channel(STREAM_BUFFER);
    let (c, u, a) = (control.clone(), user_id.clone(), agent_id.clone());
    tokio::spawn(async move {
        while let Ok(Some(m)) = inbound.message().await {
            if !m.control_token.is_empty()
                && to_desktop
                    .send(ToDesktop::ControlToken(m.control_token))
                    .await
                    .is_err()
            {
                break;
            }
            if m.data.is_empty() {
                continue;
            }
            // Bytes from the viewer count as the user being active on a user-held desktop.
            c.activity(&u, &a).await;
            if to_desktop.send(ToDesktop::Data(m.data)).await.is_err() {
                break;
            }
        }
    });
    tokio::spawn(async move {
        while let Some(data) = from_desktop.recv().await {
            if out_tx.send(Ok(OpenStreamResponse { data })).await.is_err() {
                break;
            }
        }
        control.viewer_closed(&user_id, &agent_id).await;
    });
    ReceiverStream::new(out_rx)
}

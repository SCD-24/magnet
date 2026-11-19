//! The desktop stream relay of `OpenStream`.

use std::sync::Arc;

use guard_proto::computer::v1::{OpenStreamRequest, OpenStreamResponse};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tonic::{Request, Response, Status, Streaming};

use super::{authorize, ids, ComputerService};
use crate::control::{Control, ViewerGuard};
use crate::desktop::{DesktopStream, ToDesktop, STREAM_BUFFER};

impl ComputerService {
    /// Handles `OpenStream`.
    pub(super) async fn open_stream_of(
        &self,
        request: Request<Streaming<OpenStreamRequest>>,
    ) -> Result<Response<ReceiverStream<Result<OpenStreamResponse, Status>>>, Status> {
        authorize(&request)?;
        let mut inbound = request.into_inner();
        let first = inbound
            .message()
            .await?
            .ok_or_else(|| Status::invalid_argument("first message must name the desktop"))?;
        ids(&first.user_id, &first.agent_id)?;
        let (user_id, agent_id) = (first.user_id, first.agent_id);
        let place = self.lifecycle.place(&user_id, &agent_id).await?;
        let stream = self.lifecycle.open_stream(&place.key, &agent_id).await?;
        let control = self.lifecycle.control.clone();
        let viewer = control.open_viewer(&user_id, &agent_id).await;
        Ok(Response::new(relay(
            stream, inbound, control, user_id, agent_id, viewer,
        )))
    }
}

/// Pumps bytes between the gRPC streams and the desktop until either side ends. A message's
/// control token goes to the desktop before its bytes; only the bytes count as activity.
pub(super) fn relay(
    stream: DesktopStream,
    mut inbound: Streaming<OpenStreamRequest>,
    control: Arc<Control>,
    user_id: String,
    agent_id: String,
    viewer: ViewerGuard,
) -> ReceiverStream<Result<OpenStreamResponse, Status>> {
    let DesktopStream {
        to_desktop,
        mut from_desktop,
    } = stream;
    let (out_tx, out_rx) = mpsc::channel(STREAM_BUFFER);
    let (c, u, a) = (control, user_id, agent_id);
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
        viewer.close().await;
    });
    ReceiverStream::new(out_rx)
}

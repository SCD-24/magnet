//! Request-upload helpers of an intercepted connection: the size cap, the VM
//! byte budget and the idle wait for the response head.

use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use bytes::Bytes;
use futures_util::{stream, StreamExt};
use http::{Response, StatusCode};
use http_body_util::BodyExt;
use hyper::body::{Body, Incoming};
use tokio::time::{timeout_at, Instant};

use crate::decision::VM_BYTE_BUDGET;
use crate::forward::{json_reason, BoxError, ProxyBody};
use crate::proxy::vm_serve::refuse;
use crate::vm::quota::VmSlot;

/// The 413 answer for a request body over the cap.
pub(super) fn too_large() -> Response<ProxyBody> {
    json_reason(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large")
}

/// The refusal for a VM whose byte budget is spent.
pub(super) fn over_budget() -> Response<ProxyBody> {
    refuse(VM_BYTE_BUDGET)
}

/// Bytes seen so far, when a chunk last moved and why the upload was cut.
pub(super) struct UploadProgress {
    seen: u64,
    last: Instant,
    /// The refusal to answer with, once the upload was cut.
    pub(super) stop: Option<fn() -> Response<ProxyBody>>,
}

/// Counts a request body against the cap and the VM's byte budget, and
/// remembers when a chunk last moved.
pub(super) struct Upload {
    cap: u64,
    slot: Arc<VmSlot>,
    progress: Mutex<UploadProgress>,
}

impl Upload {
    /// A fresh counter for a body capped at `cap` bytes.
    pub(super) fn new(cap: u64, slot: Arc<VmSlot>) -> Self {
        let progress = UploadProgress {
            seen: 0,
            last: Instant::now(),
            stop: None,
        };
        Self {
            cap,
            slot,
            progress: Mutex::new(progress),
        }
    }

    /// The progress state, recovered from a poisoned lock.
    pub(super) fn lock(&self) -> MutexGuard<'_, UploadProgress> {
        self.progress.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// When a request chunk last moved.
    fn last(&self) -> Instant {
        self.lock().last
    }

    /// Counts `len` bytes against the cap and the byte budget.
    fn admit(&self, len: usize) -> Result<(), BoxError> {
        let n = u64::try_from(len).unwrap_or(u64::MAX);
        let mut progress = self.lock();
        progress.last = Instant::now();
        progress.seen = progress.seen.saturating_add(n);
        if progress.seen > self.cap {
            progress.stop = Some(too_large);
            return Err("request body over the cap".into());
        }
        if !self.slot.charge(n) {
            progress.stop = Some(over_budget);
            return Err("byte budget spent".into());
        }
        Ok(())
    }
}

/// Wraps the request body as a counted stream for the upstream request.
pub(super) fn upload_body(body: Incoming, upload: Arc<Upload>) -> reqwest::Body {
    if body.is_end_stream() {
        return reqwest::Body::from(Bytes::new());
    }
    let stream = body.into_data_stream().map(move |chunk| {
        let bytes = chunk.map_err(|e| Box::new(e) as BoxError)?;
        upload.admit(bytes.len())?;
        Ok::<Bytes, BoxError>(bytes)
    });
    reqwest::Body::wrap_stream(stream)
}

/// [`upload_body`] for a body whose first bytes, `prefix`, were already read:
/// they go upstream first and are counted once, with the rest.
pub(super) fn upload_body_after(
    prefix: Bytes,
    body: Incoming,
    upload: Arc<Upload>,
) -> reqwest::Body {
    let head = stream::once(std::future::ready(Ok(prefix)));
    let rest = body
        .into_data_stream()
        .map(|c| c.map_err(|e| Box::new(e) as BoxError));
    let stream = head.chain(rest).map(move |chunk| {
        let bytes = chunk?;
        upload.admit(bytes.len())?;
        Ok::<Bytes, BoxError>(bytes)
    });
    reqwest::Body::wrap_stream(stream)
}

/// Waits for the response head while the upload may take long: `None` once
/// `idle` passes with neither a request chunk moving nor a response.
pub(super) async fn wait_for_head<F>(
    send: F,
    upload: &Upload,
    idle: Duration,
) -> Option<reqwest::Result<reqwest::Response>>
where
    F: Future<Output = reqwest::Result<reqwest::Response>>,
{
    tokio::pin!(send);
    loop {
        if let Ok(result) = timeout_at(upload.last() + idle, &mut send).await {
            return Some(result);
        }
        if Instant::now() >= upload.last() + idle {
            return None;
        }
    }
}

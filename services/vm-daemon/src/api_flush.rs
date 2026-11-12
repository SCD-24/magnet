//! `FlushShared`: pushes `/shared` files that have not reached the server before a planned
//! system-disk replacement.

// `tonic::Status` is the mandated error type for gRPC handlers.
#![allow(clippy::result_large_err)]

use std::time::Duration;

use guard_proto::vmdaemon::v1::{FlushSharedRequest, FlushSharedResponse};
use tonic::{Request, Response, Status};

use crate::api::check_caller;
use crate::sync::flush::{FlushError, MAX_FLUSH_BUDGET};
use crate::sync::{FlushHandle, FlushReport};
use service_kit::mtls::peer_spiffe_id;

/// Budget of a flush whose request names none (`deadline_ms` 0, the proto default).
pub const DEFAULT_FLUSH_BUDGET: Duration = Duration::from_secs(20);

/// The budget `deadline_ms` asks for: 0 is [`DEFAULT_FLUSH_BUDGET`], and anything above
/// [`MAX_FLUSH_BUDGET`] is cut to it (the caller goes ahead whatever the answer, so a long ask
/// is served as far as allowed rather than refused).
#[must_use]
pub fn budget_of(deadline_ms: u64) -> Duration {
    match deadline_ms {
        0 => DEFAULT_FLUSH_BUDGET,
        ms => Duration::from_millis(ms).min(MAX_FLUSH_BUDGET),
    }
}

/// Handles one `FlushShared` call: only the Computer Runtime may ask. Without a sync (`None`)
/// the answer is "sync off" with zero counts; else the sync is flushed within the asked budget,
/// and the call never outlasts it. The answer carries counts only, never a file name.
pub async fn flush_shared(
    request: &Request<FlushSharedRequest>,
    sync: Option<&FlushHandle>,
) -> Result<Response<FlushSharedResponse>, Status> {
    check_caller(&peer_spiffe_id(request)?)?;
    let Some(sync) = sync else {
        return Ok(Response::new(FlushSharedResponse::default()));
    };
    let budget = budget_of(request.get_ref().deadline_ms);
    let report = sync.flush(budget).await.map_err(|e| status_of(&e))?;
    Ok(Response::new(response_of(report)))
}

/// The answer carrying `report`.
fn response_of(report: FlushReport) -> FlushSharedResponse {
    FlushSharedResponse {
        sync_enabled: true,
        uploaded: report.uploaded,
        pending: report.pending,
        refused: report.refused,
        unattributable: report.unattributable,
        dropped: report.dropped,
    }
}

/// The status of a flush with no report; logged here, as its message may name a file.
fn status_of(e: &FlushError) -> Status {
    tracing::warn!(error = %e, "shared flush has no report");
    match e {
        FlushError::TimedOut => Status::deadline_exceeded("flush_timed_out"),
        FlushError::Unavailable => Status::unavailable("sync_not_running"),
        FlushError::Listing(_) => Status::internal("flush_failed"),
    }
}

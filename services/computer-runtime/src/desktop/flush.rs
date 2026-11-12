//! The seam for asking a VM's daemon to push its local-only `/shared` files to the server before
//! the VM's system disk is replaced. The answer is counts only: file names are user data.

use std::time::Duration;

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{FlushSharedRequest, FlushSharedResponse};
use tonic::Code;

use super::{deadline, GrpcDesktopDriver};
use crate::driver::VmSpec;

/// How long one flush may take, connecting included. A replacement waits for it, so a hung daemon
/// must not hold a reset or a delete up for longer.
pub const FLUSH_SHARED_DEADLINE_S: u64 = 20;
/// Seconds kept back from [`FLUSH_SHARED_DEADLINE_S`] for the daemon's report to travel back: the
/// daemon stops at its own deadline and reports what is left, before this client gives up.
pub const FLUSH_ANSWER_MARGIN_S: u64 = 5;
/// Milliseconds in a second.
const MS_PER_S: u64 = 1000;
/// The deadline sent to the daemon, in milliseconds: [`FLUSH_SHARED_DEADLINE_S`] less
/// [`FLUSH_ANSWER_MARGIN_S`].
pub const FLUSH_DAEMON_DEADLINE_MS: u64 =
    (FLUSH_SHARED_DEADLINE_S - FLUSH_ANSWER_MARGIN_S) * MS_PER_S;

/// What a flush left: counts of `/shared` files, never their paths or names.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FlushReport {
    /// False when the daemon runs no `/shared` sync; every count is then zero.
    pub sync_enabled: bool,
    /// Files the flush uploaded.
    pub uploaded: u32,
    /// Local-only files whose write is still queued.
    pub pending: u32,
    /// Local-only files the server refused.
    pub refused: u32,
    /// Local-only files with no agent to attribute them to.
    pub unattributable: u32,
    /// Local-only files whose change event was dropped before it was queued.
    pub dropped: u32,
}

impl From<FlushSharedResponse> for FlushReport {
    fn from(r: FlushSharedResponse) -> Self {
        Self {
            sync_enabled: r.sync_enabled,
            uploaded: r.uploaded,
            pending: r.pending,
            refused: r.refused,
            unattributable: r.unattributable,
            dropped: r.dropped,
        }
    }
}

/// How one flush ended. It carries no error text, so nothing from the VM reaches a log line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FlushOutcome {
    /// The daemon answered with its report.
    Report(FlushReport),
    /// No answer within [`FLUSH_SHARED_DEADLINE_S`].
    TimedOut,
    /// The daemon could not be reached: the dial failed or the connection dropped.
    Unreachable,
    /// The daemon answered with an error.
    Failed,
}

impl FlushOutcome {
    /// A short stable name of how the flush ended, for a log line.
    #[must_use]
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Report(_) => "report",
            Self::TimedOut => "timeout",
            Self::Unreachable => "unreachable",
            Self::Failed => "error",
        }
    }
}

/// Asks a VM's daemon to push its local-only `/shared` files to the server.
#[async_trait]
pub trait FlushDriver: Send + Sync {
    /// Flushes `vm`'s `/shared` and reports what it left. Never fails: every failure is an
    /// outcome, so a replacement can go ahead whatever it was.
    async fn flush_shared(&self, vm: &VmSpec) -> FlushOutcome;
}

/// The outcome of a daemon `Status`: a lost connection is unreachable, anything else an error.
fn failure_of(code: Code) -> FlushOutcome {
    match code {
        Code::Unavailable => FlushOutcome::Unreachable,
        _ => FlushOutcome::Failed,
    }
}

#[async_trait]
impl FlushDriver for GrpcDesktopDriver {
    /// Dials the daemon and calls `FlushShared` with [`FLUSH_DAEMON_DEADLINE_MS`], all within
    /// [`FLUSH_SHARED_DEADLINE_S`].
    async fn flush_shared(&self, vm: &VmSpec) -> FlushOutcome {
        let ask = async {
            let mut client = self
                .client(vm)
                .await
                .map_err(|_| FlushOutcome::Unreachable)?;
            let request = FlushSharedRequest {
                deadline_ms: FLUSH_DAEMON_DEADLINE_MS,
            };
            let answer = client.flush_shared(request).await;
            answer.map_err(|s| failure_of(s.code()))
        };
        let deadline = Some(Duration::from_secs(FLUSH_SHARED_DEADLINE_S));
        match deadline::within(deadline, ask).await {
            None => FlushOutcome::TimedOut,
            Some(Ok(answer)) => FlushOutcome::Report(answer.into_inner().into()),
            Some(Err(outcome)) => outcome,
        }
    }
}

#[cfg(test)]
#[path = "flush_tests.rs"]
mod tests;

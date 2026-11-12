//! The on-demand flush of `/shared`, asked for before a planned system-disk replacement.
//!
//! A [`FlushHandle`] sends a request with a deadline to the running [`Syncer`], whose run loop
//! answers it between its other work: it rescans, then handles every waiting change at once
//! (debounce windows and retry backoff are not waited out), then retries what failed on its
//! usual backoff, until nothing waits or the deadline passes. The answer is a [`FlushReport`]:
//! the uploads the flush made and how many files are still only on this VM, by reason. A try
//! made by a flush counts toward an event's retries like the scheduled try it replaces, so the
//! retry budget is neither reset nor spent faster.

use std::fmt;
use std::future::Future;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use guard_proto::computer::v1::{
    CommitSharedFileRequest, DeleteSharedFileRequest, ListSharedChangesRequest,
    ListSharedChangesResponse, MoveSharedFileRequest, PutSharedFileRequest, PutSharedFileResponse,
    SharedFile,
};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use tonic::transport::Channel;

use super::{
    gid_of_group, watch, GrpcShared, HttpObjectStore, LocalOnlyFile, LocalOnlyReason,
    PasswdResolver, SharedApi, SyncConfig, SyncError, Syncer,
};
use crate::shared_disk::{read_mountinfo, root_ready};

/// Flush requests that wait while the syncer is busy; a caller beyond that waits for room.
const QUEUE: usize = 4;
/// The longest a flush may hold the syncer: a longer budget is cut to this.
pub const MAX_FLUSH_BUDGET: Duration = Duration::from_secs(60);
/// Part of a flush's budget kept for listing what is left and answering.
pub const REPLY_MARGIN: Duration = Duration::from_secs(1);
/// Wait between checks that the shared root exists.
const ROOT_POLL: Duration = Duration::from_secs(5);

/// What a flush did: uploads it made, and the files still only on this VM by reason.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FlushReport {
    /// Files committed to the server during this flush.
    pub uploaded: u32,
    /// Files with a change still waiting to be tried.
    pub pending: u32,
    /// Files the server refused for good, or too large to sync.
    pub refused: u32,
    /// Files no agent can be blamed for.
    pub unattributable: u32,
    /// Files nothing will try again.
    pub dropped: u32,
}

impl FlushReport {
    /// The report of `uploaded` uploads with `left` still only on this VM.
    fn of(uploaded: u32, left: &[LocalOnlyFile]) -> Self {
        let mut report = Self {
            uploaded,
            ..Self::default()
        };
        for file in left {
            let count = match file.reason {
                LocalOnlyReason::Pending => &mut report.pending,
                LocalOnlyReason::Refused => &mut report.refused,
                LocalOnlyReason::Unattributable => &mut report.unattributable,
                LocalOnlyReason::Dropped => &mut report.dropped,
            };
            *count = count.saturating_add(1);
        }
        report
    }
}

/// Why a flush has no report.
#[derive(Debug)]
pub enum FlushError {
    /// No syncer runs to answer (it stopped, or never started).
    Unavailable,
    /// The syncer did not answer within the budget (busy, or the flush ran long).
    TimedOut,
    /// The flush ran but the files left could not be listed.
    Listing(io::Error),
}

impl fmt::Display for FlushError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable => f.write_str("no /shared sync is running"),
            Self::TimedOut => f.write_str("the /shared sync did not answer in time"),
            Self::Listing(e) => write!(f, "cannot list the files left local: {e}"),
        }
    }
}

impl std::error::Error for FlushError {}

/// One flush asked of the syncer.
#[derive(Debug)]
pub struct FlushRequest {
    deadline: Instant,
    reply: oneshot::Sender<io::Result<FlushReport>>,
}

impl FlushRequest {
    /// When the syncer stops driving changes and answers.
    #[must_use]
    pub fn deadline(&self) -> Instant {
        self.deadline
    }

    /// Answers the request; `false` when the caller stopped waiting.
    #[must_use]
    pub fn answer(self, outcome: io::Result<FlushReport>) -> bool {
        self.reply.send(outcome).is_ok()
    }
}

/// Asks the running syncer to flush; cheap to clone.
#[derive(Debug, Clone)]
pub struct FlushHandle {
    tx: mpsc::Sender<FlushRequest>,
}

impl FlushHandle {
    /// Flushes within `budget` (cut to [`MAX_FLUSH_BUDGET`]); the syncer stops driving changes
    /// [`REPLY_MARGIN`] before its end. Never waits past the budget.
    ///
    /// # Errors
    /// [`FlushError::TimedOut`] past the budget, [`FlushError::Unavailable`] when no syncer
    /// runs, [`FlushError::Listing`] when the files left cannot be listed.
    pub async fn flush(&self, budget: Duration) -> Result<FlushReport, FlushError> {
        let now = Instant::now();
        let answer_by = now + budget.min(MAX_FLUSH_BUDGET);
        let deadline = answer_by
            .checked_sub(REPLY_MARGIN)
            .map_or(now, |d| d.max(now));
        tokio::time::timeout_at(answer_by, self.ask(deadline))
            .await
            .map_err(|_| FlushError::TimedOut)?
    }

    /// Sends the request and waits for its answer, however long it takes.
    async fn ask(&self, deadline: Instant) -> Result<FlushReport, FlushError> {
        let (reply, answer) = oneshot::channel();
        let request = FlushRequest { deadline, reply };
        self.tx
            .send(request)
            .await
            .map_err(|_| FlushError::Unavailable)?;
        let outcome = answer.await.map_err(|_| FlushError::Unavailable)?;
        outcome.map_err(FlushError::Listing)
    }
}

/// Where the syncer receives flush requests; one without a channel never receives any.
#[derive(Debug, Default)]
pub struct FlushInbox {
    rx: Option<mpsc::Receiver<FlushRequest>>,
}

impl FlushInbox {
    /// The next request; never resolves once every handle is gone. Cancel-safe.
    pub async fn recv(&mut self) -> FlushRequest {
        if let Some(rx) = &mut self.rx {
            if let Some(request) = rx.recv().await {
                return request;
            }
            self.rx = None;
        }
        std::future::pending().await
    }
}

/// A handle and the inbox its requests reach.
#[must_use]
pub fn channel() -> (FlushHandle, FlushInbox) {
    let (tx, rx) = mpsc::channel(QUEUE);
    (FlushHandle { tx }, FlushInbox { rx: Some(rx) })
}

/// [`SharedApi`] counting the commits that succeed: the uploads the server took.
struct Committed {
    inner: Arc<dyn SharedApi>,
    count: AtomicU32,
}

#[async_trait]
impl SharedApi for Committed {
    async fn put(&self, req: PutSharedFileRequest) -> Result<PutSharedFileResponse, SyncError> {
        self.inner.put(req).await
    }

    async fn commit(&self, req: CommitSharedFileRequest) -> Result<SharedFile, SyncError> {
        let file = self.inner.commit(req).await?;
        self.count.fetch_add(1, Ordering::Relaxed);
        Ok(file)
    }

    async fn move_file(&self, req: MoveSharedFileRequest) -> Result<SharedFile, SyncError> {
        self.inner.move_file(req).await
    }

    async fn delete(&self, req: DeleteSharedFileRequest) -> Result<(), SyncError> {
        self.inner.delete(req).await
    }

    async fn list(
        &self,
        req: ListSharedChangesRequest,
    ) -> Result<ListSharedChangesResponse, SyncError> {
        self.inner.list(req).await
    }
}

impl Syncer {
    /// A handle that flushes this syncer while it runs; an earlier handle's requests go nowhere.
    pub fn flush_handle(&mut self) -> FlushHandle {
        let (handle, inbox) = channel();
        self.flushes = inbox;
        handle
    }

    /// This syncer answering the requests that reach `inbox`.
    #[must_use]
    pub fn with_flushes(mut self, inbox: FlushInbox) -> Self {
        self.flushes = inbox;
        self
    }

    /// Runs the flush `request` asks for and answers it; skipped when its caller stopped waiting.
    pub(super) async fn answer_flush(&mut self, request: FlushRequest) {
        if request.reply.is_closed() {
            tracing::warn!("shared flush skipped: its caller stopped waiting");
            return;
        }
        let outcome = self.flush_until(request.deadline).await;
        if let Err(e) = &outcome {
            tracing::error!(error = %e, "shared flush: cannot list the files left local");
        }
        if !request.answer(outcome) {
            tracing::warn!("shared flush finished after its caller stopped waiting");
        }
    }

    /// Rescans, then handles every waiting change at once and retries what fails on its usual
    /// backoff, until nothing waits or `deadline` passes; a change being handled is finished.
    ///
    /// # Errors
    /// When the files left cannot be listed.
    pub async fn flush_until(&mut self, deadline: Instant) -> io::Result<FlushReport> {
        let counted = Arc::new(Committed {
            inner: self.api.clone(),
            count: AtomicU32::new(0),
        });
        let api = std::mem::replace(&mut self.api, counted.clone());
        self.drive(deadline).await;
        self.api = api;
        let report = FlushReport::of(counted.count.load(Ordering::Relaxed), &self.local_only()?);
        tracing::info!(
            uploaded = report.uploaded,
            pending = report.pending,
            refused = report.refused,
            unattributable = report.unattributable,
            dropped = report.dropped,
            "shared flush done"
        );
        Ok(report)
    }

    /// The work of [`Self::flush_until`]. Ends once `deadline` passes, whatever still waits: a
    /// waiting event is due before the deadline, so waiting for it then would never end.
    async fn drive(&mut self, deadline: Instant) {
        if let Err(e) = self.rescan().await {
            tracing::warn!(error = %e, "shared flush: rescan failed");
        }
        self.debouncer.expedite(Instant::now());
        while Instant::now() < deadline {
            self.settle_due(Instant::now(), deadline).await;
            let Some(next) = self.next_due().filter(|at| *at < deadline) else {
                return;
            };
            tokio::time::sleep_until(next).await;
        }
    }

    /// Handles the changes due by `cutoff`, one at a time, while `deadline` has not passed.
    async fn settle_due(&mut self, cutoff: Instant, deadline: Instant) {
        while Instant::now() < deadline {
            let Some(due) = self.debouncer.take_next_due(cutoff) else {
                return;
            };
            self.settle(due, Instant::now()).await;
        }
    }
}

/// Waits for `/shared` to exist (the desktop provisioning creates it), then watches and syncs it
/// until `shutdown` resolves, moving bytes through `store` and talking to the Computer Runtime
/// over `runtime`. Returns the handle that flushes it.
pub fn serve(
    cfg: SyncConfig,
    runtime: Channel,
    store: HttpObjectStore,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> FlushHandle {
    let (handle, inbox) = channel();
    tokio::spawn(watch_and_sync(cfg, runtime, store, inbox, shutdown));
    handle
}

/// The task [`serve`] starts.
async fn watch_and_sync(
    mut cfg: SyncConfig,
    runtime: Channel,
    store: HttpObjectStore,
    inbox: FlushInbox,
    shutdown: impl Future<Output = ()>,
) {
    tokio::pin!(shutdown);
    // A root on the shared disk counts only while the disk is mounted (fail closed).
    while !(cfg.root.is_dir() && root_ready(&cfg.root, read_mountinfo)) {
        tokio::select! {
            () = &mut shutdown => return,
            () = tokio::time::sleep(ROOT_POLL) => {}
        }
    }
    if cfg.gid.is_none() {
        let groups = std::fs::read_to_string("/etc/group").unwrap_or_default();
        cfg.gid = gid_of_group(&groups, crate::shared::SHARED_GROUP);
    }
    let Some(source) = open_watch(&cfg.root) else {
        return;
    };
    let api = Arc::new(GrpcShared::new(runtime));
    let agents = Arc::new(PasswdResolver::system());
    Syncer::new(cfg, api, Arc::new(store), agents)
        .with_flushes(inbox)
        .run(source, shutdown)
        .await;
}

/// The watch of `root`; `None` (logged) when it cannot be set up.
fn open_watch(root: &Path) -> Option<Box<dyn super::EventSource>> {
    watch::open(root)
        .inspect_err(|e| tracing::error!(error = %e, "cannot watch /shared: sync disabled"))
        .ok()
}

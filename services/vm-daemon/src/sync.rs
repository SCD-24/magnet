//! In-VM `/shared` sync: the VM side of the shared-file RPCs of the Computer Runtime.
//!
//! - **Watch**: an [`EventSource`] (fanotify, else inotify; see [`watch`]) reports closed
//!   writes, renames and deletions inside `/shared`, each with the uid of the writer, which
//!   [`PasswdResolver`] maps to the agent (`agent-<id>`) so the platform audits the right actor.
//!   A change without an agent writer inside `agents/<id>/` is credited to agent `<id>` when it
//!   has a user here, else to the default agent (see `attribution`). Events are debounced per path for 500 ms, and `.~*`, `*.swp` and `*.crdownload` names are
//!   ignored until renamed to their final name (then only the final name is uploaded). A source
//!   that may have missed events (queue overflow, a watch it could not add) asks for a rescan; one
//!   that ends is reopened after 1 s, doubling up to 60 s, followed by a rescan.
//! - **Paths**: the server stores NFC names. A local name in another form is renamed to its NFC
//!   name before it is sent, never over an existing file (a taken NFC name is refused), and
//!   persisted state is re-keyed to NFC on load.
//! - **Upload**: `PutSharedFile`, then `PUT` of the bytes to the presigned URL, then
//!   `CommitSharedFile`, always with the version the write was based on (0: new), so a server
//!   version this VM has not seen is never overwritten: the server never repeats a version of a
//!   path, also across a delete and re-create or a move onto it (the version trigger in
//!   `db/migrations/0059_shared_file_change_feed.sql`). Content the server already holds is not
//!   sent again. A rename is exactly one `MoveSharedFile` and a delete exactly one
//!   `DeleteSharedFile`. Symlinks under `/shared` are never followed (see `safe_fs`).
//! - **Retries**: a failed event is tried again after 5 s, doubling up to 5 min; after 10 tries
//!   it is dropped and a rescan is requested. The rescan only uploads: a dropped delete leaves
//!   the file on the server, and a dropped move leaves the old name there (the new name is
//!   uploaded as a new file). A write the server refuses for good (too large,
//!   name too long, over quota, denied) is not retried. Every RPC times out after 30 s (10 s to
//!   connect); an object transfer after 60 s without bytes or 15 min in all.
//! - **Rescan**: on start (before the first pull), when a watcher asks and when an event used up
//!   its tries, every local file whose content is not the version the server holds is uploaded,
//!   attributed by its owner; nothing is deleted on the server.
//! - **Pull**: on start, on wake from pause or hibernate, and every 30 s, `ListSharedChanges` after
//!   the persisted cursor (persisted after every page; a missing or corrupt state, or one of an
//!   older format, starts the feed from the beginning). Changes are written as root and
//!   group-writable, only over the local content that was read before the download (no
//!   unconditional writes): an edit made meanwhile is read again and kept. A change that fails 10
//!   times for a reason of its own (a body that does not arrive within the transfer limit
//!   included) is skipped so it cannot stall the pull; an outage (a connection error, an RPC
//!   timeout, a 5xx) is not counted, but a change still failing after an hour is skipped too. The
//!   daemon's own writes never echo back: a write whose content is the version the server already
//!   has is not uploaded, and the fanotify source drops the daemon's own events.
//! - **Tombstones**: a server delete removes the local file only while its bytes are the version
//!   this VM last synced (in its index) and no local write of the path is waiting or being sent;
//!   any other file (changed here, never synced, or recreated after a delete sent from here) is
//!   kept and uploaded as a new file. A delete of a version older than the one synced here is
//!   ignored. Directories are left.
//! - **Conflicts**: the higher server version wins. A local file that diverged from the version
//!   it was based on is kept next to it as `name (conflict <handle>).ext` (the last 6 characters
//!   of the agent id), or the first free `name (conflict <handle> <n>).ext`, and uploaded too; a
//!   copy is only ever created, never replaced, and a pull never relies on an existing copy (its
//!   deletion may be in the same page).
//!   A server version that could not be applied locally (a symlink, directory or other
//!   non-file in the way) is remembered as diverged: a later local write of that path never
//!   replaces it and is uploaded as the conflict copy instead.
//!   A conflict copy the server refuses for good (too large, name too long, over quota) or
//!   with no free name is not made: the local file keeps the local version, the server version
//!   is remembered as diverged, and the pull goes on.
//!
//! Everything touching the network or the kernel is behind a trait ([`SharedApi`],
//! [`ObjectStore`], [`EventSource`], [`AgentResolver`]), so the logic runs in-process in tests.

mod api;
mod attribution;
mod events;
pub mod health;
mod local_only;
mod objects;
mod pull;
mod push;
mod rescan;
mod resolver;
pub(crate) mod safe_fs;
mod serve;
mod state;
pub mod watch;

use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use sha2::{Digest, Sha256};
use tokio::time::{Instant, MissedTickBehavior};

use crate::clock::{wake_handle, WakeHandle};
use crate::shared::SHARED_PATH;

pub use api::{endpoint, GrpcShared, SharedApi, SyncError};
pub use events::{
    is_ignored, is_ignored_name, normalize, Debouncer, Due, EventSource, FsChange, FsEvent,
};
pub use health::SyncHealth;
pub use local_only::{list_local_only, KeptLocal, LocalOnlyFile, LocalOnlyReason};
pub use objects::{HttpObjectStore, ObjectStore};
pub use pull::{conflict_name, handle_of};
pub use rescan::Rescanned;
pub use resolver::{gid_of_group, AgentResolver, PasswdResolver};
pub use serve::serve;
pub use state::Known;

/// Default location of the persisted pull cursor.
pub const DEFAULT_CURSOR_PATH: &str = "/var/lib/magnet/shared.cursor";
/// Per-path debounce of filesystem events.
pub const DEBOUNCE: Duration = Duration::from_millis(500);
/// Interval between pulls.
pub const PULL_INTERVAL: Duration = Duration::from_secs(30);
/// A wall-clock jump longer than this between two 1 s ticks means the VM was paused and woke up.
pub const WAKE_GAP: Duration = Duration::from_secs(5);
/// Files above this size are not synced (the server refuses them as well).
pub const MAX_FILE_BYTES: u64 = 100 * 1024 * 1024;
/// Mode of synced files: group-writable.
pub const FILE_MODE: u32 = 0o660;
/// Mode of synced directories: setgid and group-writable.
pub const DIR_MODE: u32 = 0o2770;
/// Page size of `ListSharedChanges`.
const PAGE_LIMIT: i32 = 100;
/// Delay before a failed event is tried again; it doubles per failure up to the cap, and the
/// event is dropped (and a rescan requested) after this many tries.
const RETRY_BASE: Duration = Duration::from_secs(5);
const RETRY_CAP: Duration = Duration::from_secs(300);
const MAX_ATTEMPTS: u8 = 10;
/// Conflict copy names tried (`(conflict h)`, `(conflict h 2)`, ...) before giving up.
const COPY_NAMES: u32 = 64;

/// Settings of the sync.
#[derive(Debug, Clone)]
pub struct SyncConfig {
    /// The synced directory.
    pub root: PathBuf,
    /// File holding the pull cursor; the version index (`.index`), the server versions not
    /// applied locally (`.diverged`) and the state format (`.format`) live next to it.
    pub cursor_path: PathBuf,
    /// The user that owns the VM.
    pub user_id: String,
    /// This VM's id (must equal the caller's SPIFFE id).
    pub vm_id: String,
    /// Agent used for pulls and for writes without an agent writer; defaults to any agent that
    /// has a user on this VM.
    pub default_agent: Option<String>,
    /// Group id applied to synced files and directories (the `shared` group).
    pub gid: Option<u32>,
    /// Debounce window per path.
    pub debounce: Duration,
    /// Interval between pulls.
    pub pull_interval: Duration,
}

impl SyncConfig {
    /// Settings for `/shared` with the production defaults.
    #[must_use]
    pub fn new(user_id: String, vm_id: String) -> Self {
        Self {
            root: PathBuf::from(SHARED_PATH),
            cursor_path: PathBuf::from(DEFAULT_CURSOR_PATH),
            user_id,
            vm_id,
            default_agent: None,
            gid: None,
            debounce: DEBOUNCE,
            pull_interval: PULL_INTERVAL,
        }
    }

    fn index_path(&self) -> PathBuf {
        self.cursor_path.with_extension("index")
    }

    fn diverged_path(&self) -> PathBuf {
        self.cursor_path.with_extension("diverged")
    }

    fn format_path(&self) -> PathBuf {
        self.cursor_path.with_extension("format")
    }
}

/// SHA-256 of `bytes`, lowercase hex.
#[must_use]
pub fn sha_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Whether the wall clock jumped between two ticks: the VM was paused and has woken up.
#[must_use]
pub fn woke_up(previous: SystemTime, now: SystemTime, gap: Duration) -> bool {
    now.duration_since(previous).is_ok_and(|d| d > gap)
}

/// The sync engine.
pub struct Syncer {
    cfg: SyncConfig,
    api: Arc<dyn SharedApi>,
    store: Arc<dyn ObjectStore>,
    agents: Arc<dyn AgentResolver>,
    cursor: String,
    known: BTreeMap<String, Known>,
    /// Server versions the pull could not apply locally (and the cursor moved past): a local
    /// write of such a path must never replace them.
    diverged: BTreeMap<String, Known>,
    /// Failed applies per (path, server version) since start; a change that keeps failing is
    /// skipped once it reaches the budget so it cannot stall the pull.
    apply_failures: BTreeMap<(String, i32), pull::Failing>,
    debouncer: Debouncer,
    /// Why each path whose local content did not reach the server stayed here, as last seen.
    kept_local: BTreeMap<String, KeptLocal>,
    /// The path whose local content the event being handled carries (a write or a move target).
    in_flight: Option<String>,
    /// Wake pulls asked for from outside (a clock step); see [`WakeHandle`].
    wakes: WakeHandle,
    /// What `/healthz` says about this sync.
    health: SyncHealth,
}

impl Syncer {
    /// A syncer with empty state; call [`Syncer::load`] to restore the persisted one.
    #[must_use]
    pub fn new(
        cfg: SyncConfig,
        api: Arc<dyn SharedApi>,
        store: Arc<dyn ObjectStore>,
        agents: Arc<dyn AgentResolver>,
    ) -> Self {
        let debouncer = Debouncer::new(cfg.debounce);
        Self {
            cfg,
            api,
            store,
            agents,
            cursor: String::new(),
            known: BTreeMap::new(),
            diverged: BTreeMap::new(),
            apply_failures: BTreeMap::new(),
            debouncer,
            kept_local: BTreeMap::new(),
            in_flight: None,
            wakes: wake_handle(),
            health: SyncHealth::default(),
        }
    }

    /// This syncer pulling whenever `wakes` is woken, instead of on the process-wide
    /// [`wake_handle`].
    #[must_use]
    pub fn with_wakes(mut self, wakes: WakeHandle) -> Self {
        self.wakes = wakes;
        self
    }

    /// This syncer reporting its pulls and its end to `health`, the state `/healthz` reads.
    #[must_use]
    pub fn with_health(mut self, health: SyncHealth) -> Self {
        self.health = health;
        self
    }

    /// The pull cursor.
    #[must_use]
    pub fn cursor(&self) -> &str {
        &self.cursor
    }

    /// What the server holds for `path`, as last seen.
    #[must_use]
    pub fn known(&self, path: &str) -> Option<&Known> {
        self.known.get(path)
    }

    /// Lexical check only: `rel` has normal components. It says nothing about symlinks on disk,
    /// so the result must not be used to open, write, chown or chmod as root (use `safe_fs`).
    fn abs(&self, rel: &str) -> Result<PathBuf, SyncError> {
        let mut components = Path::new(rel).components();
        if rel.is_empty() || !components.all(|c| matches!(c, Component::Normal(_))) {
            return Err(SyncError::Protocol(format!("unsafe path {rel:?}")));
        }
        Ok(self.cfg.root.join(rel))
    }

    fn default_agent(&self) -> Option<String> {
        self.cfg
            .default_agent
            .clone()
            .or_else(|| self.agents.any_agent())
    }

    /// Takes in a filesystem event seen at `now`; it is handled once its path is quiet.
    pub fn ingest(&mut self, event: FsEvent, now: Instant) {
        self.debouncer.push(event, now);
    }

    /// When the next debounced event falls due.
    #[must_use]
    pub fn next_due(&self) -> Option<Instant> {
        self.debouncer.next_due()
    }

    /// Handles every event whose debounce window closed by `now`, one at a time: the others stay
    /// in the debouncer meanwhile, so a pull it runs sees their local content. A failed event is
    /// retried with a growing delay unless the write is refused for good; one that used up its
    /// tries is logged and left to the next rescan.
    pub async fn flush_due(&mut self, now: Instant) {
        while let Some(due) = self.debouncer.take_next_due(now) {
            self.settle(due, now).await;
        }
    }

    /// Handles `due` at `now`; see [`Self::flush_due`] for what follows a failure.
    async fn settle(&mut self, due: Due, now: Instant) {
        let Err(e) = self.handle(&due).await else {
            return;
        };
        let change = &due.event.change;
        if e.is_refused() {
            tracing::warn!(error = %e, change = ?change, "shared sync event refused: not retried");
            self.keep_local_after(&due, KeptLocal::refused(&e));
        } else if self.debouncer.requeue(due.clone(), now) {
            self.keep_local_after(&due, KeptLocal::Dropped);
            tracing::error!(error = %e, change = ?change, "shared sync event dropped after its retries: rescan requested");
            self.request_rescan(now);
        } else {
            tracing::warn!(error = %e, change = ?change, "shared sync event failed: will retry");
        }
    }

    /// Handles one change right away.
    pub async fn handle(&mut self, due: &Due) -> Result<(), SyncError> {
        self.in_flight = match &due.event.change {
            FsChange::Written { path } | FsChange::Moved { to: path, .. } => Some(path.clone()),
            FsChange::Deleted { .. } | FsChange::Rescan => None,
        };
        let handled = self.handle_change(due).await;
        self.in_flight = None;
        handled
    }

    async fn handle_change(&mut self, due: &Due) -> Result<(), SyncError> {
        let uid = due.event.uid;
        match &due.event.change {
            FsChange::Written { path } => self.upload(path, uid).await,
            FsChange::Deleted { path } => {
                self.remove(path, uid).await?;
                // The name may have been the extra link of a file kept local.
                self.release_unlinked().await
            }
            FsChange::Moved { from, to } => {
                self.rename(from, to, uid).await?;
                if due.also_write {
                    self.upload(to, uid).await?;
                }
                self.release_unlinked().await
            }
            FsChange::Rescan => self.rescan().await,
        }
    }

    /// [`Self::pull_logged`], and a pull that went through tells `/healthz` the sync is alive.
    async fn pull_reported(&mut self, why: &str) {
        if self.pull_logged(why).await {
            self.health.pull_ok(Instant::now());
        }
    }

    /// Runs until `shutdown` resolves or the source closes: rescans then pulls on start, pulls on
    /// wake (a wall-clock jump or a [`WakeHandle::wake`]) and every pull interval, and uploads
    /// debounced local changes in between.
    pub async fn run(mut self, mut source: impl EventSource, shutdown: impl Future<Output = ()>) {
        tokio::pin!(shutdown);
        self.health.running(Instant::now());
        self.load().await;
        if let Err(e) = self.rescan().await {
            tracing::warn!(error = %e, "shared rescan on start failed");
        }
        self.pull_reported("start").await;
        let period = self.cfg.pull_interval;
        let mut pulls = tokio::time::interval_at(Instant::now() + period, period);
        pulls.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut clock = tokio::time::interval(Duration::from_secs(1));
        clock.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut last_wall = SystemTime::now();
        let wakes = self.wakes.clone();
        loop {
            let due = self.next_due();
            tokio::select! {
                () = &mut shutdown => break,
                ev = source.next() => {
                    let Some(ev) = ev else {
                        self.health.failed("the /shared event source closed: sync stopped");
                        break;
                    };
                    self.ingest(ev, Instant::now());
                }
                () = tokio::time::sleep_until(due.unwrap_or_else(Instant::now)), if due.is_some() => {
                    self.flush_due(Instant::now()).await;
                }
                _ = pulls.tick() => self.pull_reported("interval").await,
                // The clock was just set: pull now, and do not count the step as a second wake.
                () = wakes.woken() => {
                    self.pull_reported("wake").await;
                    last_wall = SystemTime::now();
                }
                _ = clock.tick() => {
                    let now = SystemTime::now();
                    if woke_up(last_wall, now, WAKE_GAP) {
                        self.pull_reported("wake").await;
                    }
                    last_wall = now;
                }
            }
        }
        // Do not lose what is still waiting out its debounce window.
        self.flush_due(Instant::now() + self.cfg.debounce).await;
        self.health.finished();
    }
}

#[cfg(test)]
mod tests;

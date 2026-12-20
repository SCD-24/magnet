mod api;
mod attribution;
mod events;
pub mod health;
mod local_only;
mod misplaced;
mod objects;
mod pull;
mod push;
mod rescan;
mod resolver;
mod run;
pub(crate) mod safe_fs;
mod serve;
mod state;
pub mod watch;

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use sha2::{Digest, Sha256};
use tokio::time::Instant;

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

pub const DEFAULT_CURSOR_PATH: &str = "/var/lib/magnet/shared.cursor";
pub const DEBOUNCE: Duration = Duration::from_millis(500);
pub const PULL_INTERVAL: Duration = Duration::from_secs(30);
pub const WAKE_GAP: Duration = Duration::from_secs(5);
pub const MAX_FILE_BYTES: u64 = 100 * 1024 * 1024;
pub const FILE_MODE: u32 = 0o660;
pub const DIR_MODE: u32 = 0o2770;
const PAGE_LIMIT: i32 = 100;
const RETRY_BASE: Duration = Duration::from_secs(5);
const RETRY_CAP: Duration = Duration::from_secs(300);
const MAX_ATTEMPTS: u8 = 10;
const COPY_NAMES: u32 = 64;

#[derive(Debug, Clone)]
pub struct SyncConfig {
    pub root: PathBuf,
    pub cursor_path: PathBuf,
    pub user_id: String,
    pub vm_id: String,
    pub default_agent: Option<String>,
    pub gid: Option<u32>,
    pub debounce: Duration,
    pub pull_interval: Duration,
}

impl SyncConfig {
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

#[must_use]
pub fn sha_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[must_use]
pub fn woke_up(previous: SystemTime, now: SystemTime, gap: Duration) -> bool {
    now.duration_since(previous).is_ok_and(|d| d > gap)
}

pub struct Syncer {
    cfg: SyncConfig,
    api: Arc<dyn SharedApi>,
    store: Arc<dyn ObjectStore>,
    agents: Arc<dyn AgentResolver>,
    cursor: String,
    known: BTreeMap<String, Known>,
    diverged: BTreeMap<String, Known>,
    apply_failures: BTreeMap<(String, i32), pull::Failing>,
    debouncer: Debouncer,
    kept_local: BTreeMap<String, KeptLocal>,
    in_flight: Option<String>,
    wakes: WakeHandle,
    refusals: misplaced::Refusals,
    health: SyncHealth,
}

impl Syncer {
    #[must_use]
    pub fn new(
        cfg: SyncConfig,
        api: Arc<dyn SharedApi>,
        store: Arc<dyn ObjectStore>,
        agents: Arc<dyn AgentResolver>,
    ) -> Self {
        let debouncer = Debouncer::new(cfg.debounce);
        let (api, refusals) = misplaced::recording(api);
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
            refusals,
            health: SyncHealth::default(),
        }
    }

    #[must_use]
    pub fn with_wakes(mut self, wakes: WakeHandle) -> Self {
        self.wakes = wakes;
        self
    }

    #[must_use]
    pub fn with_health(mut self, health: SyncHealth) -> Self {
        self.health = health;
        self
    }

    #[must_use]
    pub fn cursor(&self) -> &str {
        &self.cursor
    }

    #[must_use]
    pub fn known(&self, path: &str) -> Option<&Known> {
        self.known.get(path)
    }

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

    pub fn ingest(&mut self, event: FsEvent, now: Instant) {
        self.debouncer.push(event, now);
    }

    #[must_use]
    pub fn next_due(&self) -> Option<Instant> {
        self.debouncer.next_due()
    }

    pub async fn flush_due(&mut self, now: Instant) {
        while let Some(due) = self.debouncer.take_next_due(now) {
            self.settle(due, now).await;
        }
    }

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
        self.relocate_refused(Some(change), now).await;
    }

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
}

#[cfg(test)]
mod tests;

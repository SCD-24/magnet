//! In-VM `/shared` sync: the VM side of the shared-file RPCs of the Computer Runtime.
//!
//! - **Watch**: an [`EventSource`] (fanotify, else inotify; see [`watch`]) reports closed
//!   writes, renames and deletions inside `/shared`, each with the uid of the writer, which
//!   [`PasswdResolver`] maps to the agent (`agent-<id>`) so the platform audits the right actor.
//!   Events are debounced per path for 500 ms, and `.~*`, `*.swp` and `*.crdownload` names are
//!   ignored until renamed to their final name (then only the final name is uploaded).
//! - **Upload**: `PutSharedFile`, then `PUT` of the bytes to the presigned URL, then
//!   `CommitSharedFile`. A rename is exactly one `MoveSharedFile` and a delete exactly one
//!   `DeleteSharedFile`.
//! - **Pull**: on start, on wake from pause or hibernate, and every 30 s, `ListSharedChanges` after
//!   the persisted cursor; changes are written to disk as root with group-writable permissions.
//!   The daemon's own writes never echo back: a write whose content is the version the server
//!   already has is not uploaded, and the fanotify source drops the daemon's own events.
//! - **Conflicts**: the higher server version wins. A local file that diverged from the version
//!   it was based on is kept next to it as `name (conflict <handle>).ext` and uploaded too.
//!   A server version that could not be applied locally (a symlink, directory or other
//!   non-file in the way) is remembered as diverged: a later local write of that path never
//!   replaces it and is uploaded as the conflict copy instead.
//!   A conflict copy the server refuses for good (too large, name too long, over quota) or
//!   with no free name is not made: the local file keeps the local version, the server version
//!   is remembered as diverged, and the pull goes on.
//!
//! Everything touching the network or the kernel is behind a trait ([`SharedApi`],
//! [`ObjectStore`], [`EventSource`], [`AgentResolver`]), so the logic runs in-process in tests.

#![allow(clippy::single_match_else)]

mod safe_fs;
pub mod watch;

use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use async_trait::async_trait;
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::{
    CommitSharedFileRequest, DeleteSharedFileRequest, ListSharedChangesRequest,
    ListSharedChangesResponse, MoveSharedFileRequest, PutSharedFileRequest, PutSharedFileResponse,
    SharedFile, SharedFileChange,
};
use sha2::{Digest, Sha256};
use tokio::fs;
use tokio::io::AsyncWriteExt;
use tokio::time::{Instant, MissedTickBehavior};
use tonic::transport::Channel;
use tonic::Code;

use crate::desktop::{agent_id_of_user, MAX_AGENT_UID, MIN_AGENT_UID};
use crate::shared::SHARED_PATH;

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
/// Delay before a failed event is tried again, and how many times.
const RETRY_DELAY: Duration = Duration::from_secs(5);
const MAX_ATTEMPTS: u8 = 5;
/// Conflict copy names tried (`(conflict h)`, `(conflict h 2)`, ...) before giving up.
const COPY_NAMES: u32 = 8;

/// Sync failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncError {
    /// The Computer Runtime answered with an error status.
    Rpc {
        /// gRPC status code.
        code: Code,
        /// Status message (carries the reason, e.g. `version_conflict`).
        message: String,
    },
    /// Moving bytes to or from the object store failed.
    Transfer(String),
    /// A local file operation failed.
    Io(String),
    /// A server answer or a path violated the contract.
    Protocol(String),
    /// The file is above [`MAX_FILE_BYTES`], which the server refuses: it is never sent.
    TooLarge {
        /// Size in bytes.
        size: u64,
    },
}

impl SyncError {
    /// Whether the server refused because the expected version is stale.
    #[must_use]
    pub fn is_version_conflict(&self) -> bool {
        matches!(
            self,
            Self::Rpc {
                code: Code::Aborted,
                ..
            }
        )
    }

    /// Whether the server has no such file.
    #[must_use]
    pub fn is_not_found(&self) -> bool {
        matches!(
            self,
            Self::Rpc {
                code: Code::NotFound,
                ..
            }
        )
    }

    /// Whether the server refused a rename because the destination exists.
    #[must_use]
    pub fn is_already_exists(&self) -> bool {
        matches!(
            self,
            Self::Rpc {
                code: Code::AlreadyExists,
                ..
            }
        )
    }

    /// Whether the write is refused for good, so sending it again cannot succeed: too large,
    /// an invalid path (`segment_too_long`, `path_too_long`, ...), over quota, or not allowed.
    /// Every other error (unavailable, deadline, transport, `object_missing`, ...) may pass on
    /// a later try.
    #[must_use]
    pub fn is_refused(&self) -> bool {
        match self {
            Self::TooLarge { .. } => true,
            Self::Rpc { code, .. } => matches!(
                code,
                Code::InvalidArgument
                    | Code::ResourceExhausted
                    | Code::PermissionDenied
                    | Code::OutOfRange
            ),
            Self::Transfer(_) | Self::Io(_) | Self::Protocol(_) => false,
        }
    }
}

impl fmt::Display for SyncError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Rpc { code, message } => write!(f, "rpc {code:?}: {message}"),
            Self::Transfer(m) => write!(f, "transfer failed: {m}"),
            Self::Io(m) => write!(f, "io error: {m}"),
            Self::Protocol(m) => write!(f, "protocol error: {m}"),
            Self::TooLarge { size } => write!(f, "file too large to sync ({size} bytes)"),
        }
    }
}

impl std::error::Error for SyncError {}

impl From<tonic::Status> for SyncError {
    fn from(s: tonic::Status) -> Self {
        Self::Rpc {
            code: s.code(),
            message: s.message().to_string(),
        }
    }
}

impl From<std::io::Error> for SyncError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e.to_string())
    }
}

/// The shared-file RPCs of the Computer Runtime.
#[async_trait]
pub trait SharedApi: Send + Sync {
    /// `PutSharedFile`.
    async fn put(&self, req: PutSharedFileRequest) -> Result<PutSharedFileResponse, SyncError>;
    /// `CommitSharedFile`.
    async fn commit(&self, req: CommitSharedFileRequest) -> Result<SharedFile, SyncError>;
    /// `MoveSharedFile`.
    async fn move_file(&self, req: MoveSharedFileRequest) -> Result<SharedFile, SyncError>;
    /// `DeleteSharedFile`.
    async fn delete(&self, req: DeleteSharedFileRequest) -> Result<(), SyncError>;
    /// `ListSharedChanges`.
    async fn list(
        &self,
        req: ListSharedChangesRequest,
    ) -> Result<ListSharedChangesResponse, SyncError>;
}

/// [`SharedApi`] over the generated `computer.v1` gRPC client.
#[derive(Clone)]
pub struct GrpcShared {
    client: ComputerClient<Channel>,
}

impl GrpcShared {
    /// Wraps an (mTLS) channel to the Computer Runtime.
    #[must_use]
    pub fn new(channel: Channel) -> Self {
        Self {
            client: ComputerClient::new(channel),
        }
    }
}

fn file_of(res: Option<SharedFile>) -> Result<SharedFile, SyncError> {
    res.ok_or_else(|| SyncError::Protocol("response carries no file".into()))
}

#[async_trait]
impl SharedApi for GrpcShared {
    async fn put(&self, req: PutSharedFileRequest) -> Result<PutSharedFileResponse, SyncError> {
        Ok(self.client.clone().put_shared_file(req).await?.into_inner())
    }

    async fn commit(&self, req: CommitSharedFileRequest) -> Result<SharedFile, SyncError> {
        file_of(
            self.client
                .clone()
                .commit_shared_file(req)
                .await?
                .into_inner()
                .file,
        )
    }

    async fn move_file(&self, req: MoveSharedFileRequest) -> Result<SharedFile, SyncError> {
        file_of(
            self.client
                .clone()
                .move_shared_file(req)
                .await?
                .into_inner()
                .file,
        )
    }

    async fn delete(&self, req: DeleteSharedFileRequest) -> Result<(), SyncError> {
        self.client.clone().delete_shared_file(req).await?;
        Ok(())
    }

    async fn list(
        &self,
        req: ListSharedChangesRequest,
    ) -> Result<ListSharedChangesResponse, SyncError> {
        Ok(self
            .client
            .clone()
            .list_shared_changes(req)
            .await?
            .into_inner())
    }
}

/// Moves file bytes to and from presigned URLs.
#[async_trait]
pub trait ObjectStore: Send + Sync {
    /// `PUT`s `body` to `url`.
    async fn upload(&self, url: &str, body: Vec<u8>, content_type: &str) -> Result<(), SyncError>;
    /// `GET`s `url`.
    async fn download(&self, url: &str) -> Result<Vec<u8>, SyncError>;
}

/// [`ObjectStore`] over HTTP(S).
#[derive(Debug, Clone, Default)]
pub struct HttpObjectStore {
    client: reqwest::Client,
}

impl HttpObjectStore {
    /// A store with a fresh HTTP client.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

fn transfer(e: &reqwest::Error) -> SyncError {
    SyncError::Transfer(e.to_string())
}

#[async_trait]
impl ObjectStore for HttpObjectStore {
    async fn upload(&self, url: &str, body: Vec<u8>, content_type: &str) -> Result<(), SyncError> {
        let res = self
            .client
            .put(url)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(body)
            .send()
            .await
            .map_err(|e| transfer(&e))?;
        if res.status().is_success() {
            Ok(())
        } else {
            Err(SyncError::Transfer(format!(
                "PUT answered {}",
                res.status()
            )))
        }
    }

    async fn download(&self, url: &str) -> Result<Vec<u8>, SyncError> {
        let res = self
            .client
            .get(url)
            .send()
            .await
            .map_err(|e| transfer(&e))?;
        if !res.status().is_success() {
            return Err(SyncError::Transfer(format!(
                "GET answered {}",
                res.status()
            )));
        }
        Ok(res.bytes().await.map_err(|e| transfer(&e))?.to_vec())
    }
}

/// Maps the uid of a writer to the agent that owns it.
pub trait AgentResolver: Send + Sync {
    /// The agent (ULID) whose Linux user has `uid`.
    fn agent_for_uid(&self, uid: u32) -> Option<String>;
    /// Any agent hosted on this VM; used for pulls and for writes without an agent writer.
    fn any_agent(&self) -> Option<String>;
}

/// [`AgentResolver`] reading a `passwd` file: users `agent-<id>` with an agent uid.
#[derive(Debug, Clone)]
pub struct PasswdResolver {
    path: PathBuf,
}

impl PasswdResolver {
    /// Resolver over `/etc/passwd`.
    #[must_use]
    pub fn system() -> Self {
        Self::new("/etc/passwd")
    }

    /// Resolver over the passwd file at `path`.
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    fn agents(&self) -> Vec<(u32, String)> {
        let text = std::fs::read_to_string(&self.path).unwrap_or_default();
        text.lines()
            .filter_map(|line| {
                let mut f = line.split(':');
                let name = f.next()?;
                let uid: u32 = f.nth(1)?.parse().ok()?;
                if !(MIN_AGENT_UID..=MAX_AGENT_UID).contains(&uid) {
                    return None;
                }
                Some((uid, agent_id_of_user(name)?))
            })
            .collect()
    }
}

impl AgentResolver for PasswdResolver {
    fn agent_for_uid(&self, uid: u32) -> Option<String> {
        self.agents()
            .into_iter()
            .find(|(u, _)| *u == uid)
            .map(|(_, a)| a)
    }

    fn any_agent(&self) -> Option<String> {
        self.agents().into_iter().map(|(_, a)| a).next()
    }
}

/// What happened to a path inside `/shared` (paths are relative and `/`-separated).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FsChange {
    /// A file was written and closed (or a tree was moved in).
    Written {
        /// The file.
        path: String,
    },
    /// A file or directory was removed.
    Deleted {
        /// The removed path.
        path: String,
    },
    /// A file or directory was renamed.
    Moved {
        /// Old path.
        from: String,
        /// New path.
        to: String,
    },
}

/// A change with the uid of whoever caused it, when known.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FsEvent {
    /// What happened.
    pub change: FsChange,
    /// The writer's uid.
    pub uid: Option<u32>,
}

/// A stream of filesystem events.
#[async_trait]
pub trait EventSource: Send {
    /// The next event; `None` when the source is closed.
    async fn next(&mut self) -> Option<FsEvent>;
}

#[async_trait]
impl EventSource for Box<dyn EventSource> {
    async fn next(&mut self) -> Option<FsEvent> {
        (**self).next().await
    }
}

#[async_trait]
impl EventSource for tokio::sync::mpsc::Receiver<FsEvent> {
    async fn next(&mut self) -> Option<FsEvent> {
        self.recv().await
    }
}

/// Whether a file name is an editor or browser scratch file that must not be synced.
#[must_use]
#[allow(clippy::case_sensitive_file_extension_comparisons)]
pub fn is_ignored_name(name: &str) -> bool {
    name.starts_with(".~") || name.ends_with(".swp") || name.ends_with(".crdownload")
}

/// Whether any component of a relative path is a scratch name.
#[must_use]
pub fn is_ignored(path: &str) -> bool {
    path.split('/').any(is_ignored_name)
}

/// Drops scratch files from a change: a scratch file renamed to a real name is a plain write of
/// the real name, and a real file renamed to a scratch name is gone.
#[must_use]
pub fn normalize(change: FsChange) -> Option<FsChange> {
    match change {
        FsChange::Written { path } | FsChange::Deleted { path } if is_ignored(&path) => None,
        FsChange::Moved { from, to } => match (is_ignored(&from), is_ignored(&to)) {
            (true, true) => None,
            (true, false) => Some(FsChange::Written { path: to }),
            (false, true) => Some(FsChange::Deleted { path: from }),
            (false, false) => Some(FsChange::Moved { from, to }),
        },
        other => Some(other),
    }
}

/// A change whose debounce window closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Due {
    /// The change.
    pub event: FsEvent,
    /// For a move: the content was also written after the rename, so upload `to` as well.
    pub also_write: bool,
    attempts: u8,
}

#[derive(Debug, Clone)]
struct Pending {
    due: Due,
    at: Instant,
}

fn key_of(change: &FsChange) -> &str {
    match change {
        FsChange::Written { path } | FsChange::Deleted { path } => path,
        FsChange::Moved { to, .. } => to,
    }
}

/// Coalesces events per path and releases them once the path was quiet for the delay.
#[derive(Debug)]
pub struct Debouncer {
    delay: Duration,
    pending: Vec<Pending>,
}

impl Debouncer {
    /// A debouncer holding events back for `delay`.
    #[must_use]
    pub fn new(delay: Duration) -> Self {
        Self {
            delay,
            pending: Vec::new(),
        }
    }

    fn position(&self, key: &str) -> Option<usize> {
        self.pending
            .iter()
            .position(|p| key_of(&p.due.event.change) == key)
    }

    fn add(&mut self, event: FsEvent, also_write: bool, at: Instant) {
        self.pending.push(Pending {
            due: Due {
                event,
                also_write,
                attempts: 0,
            },
            at,
        });
    }

    /// Takes in an event seen at `now`.
    pub fn push(&mut self, event: FsEvent, now: Instant) {
        let Some(change) = normalize(event.change) else {
            return;
        };
        let at = now + self.delay;
        let uid = event.uid;
        match change {
            FsChange::Written { path } => match self.position(&path) {
                Some(i) if matches!(self.pending[i].due.event.change, FsChange::Moved { .. }) => {
                    self.pending[i].due.also_write = true;
                }
                found => {
                    if let Some(i) = found {
                        self.pending.remove(i);
                    }
                    let change = FsChange::Written { path };
                    self.add(FsEvent { change, uid }, false, at);
                }
            },
            FsChange::Deleted { path } => {
                if let Some(i) = self.position(&path) {
                    self.pending.remove(i);
                }
                self.add(
                    FsEvent {
                        change: FsChange::Deleted { path },
                        uid,
                    },
                    false,
                    at,
                );
            }
            FsChange::Moved { from, to } => {
                // Content still waiting to be uploaded under the old name now lives under the
                // new one, and the server never saw the old name.
                if let Some(i) = self.position(&from) {
                    if matches!(self.pending[i].due.event.change, FsChange::Written { .. }) {
                        let old = self.pending.remove(i);
                        let change = FsChange::Written { path: to };
                        self.add(
                            FsEvent {
                                change,
                                uid: old.due.event.uid,
                            },
                            false,
                            at,
                        );
                        return;
                    }
                }
                let mut also_write = false;
                if let Some(i) = self.position(&to) {
                    also_write =
                        matches!(self.pending[i].due.event.change, FsChange::Written { .. });
                    self.pending.remove(i);
                }
                let change = FsChange::Moved { from, to };
                self.add(FsEvent { change, uid }, also_write, at);
            }
        }
    }

    /// Removes and returns, in arrival order, the events whose window closed by `now`.
    pub fn take_due(&mut self, now: Instant) -> Vec<Due> {
        let (due, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut self.pending)
            .into_iter()
            .partition(|p| p.at <= now);
        self.pending = keep;
        due.into_iter().map(|p| p.due).collect()
    }

    /// When the next event falls due.
    #[must_use]
    pub fn next_due(&self) -> Option<Instant> {
        self.pending.iter().map(|p| p.at).min()
    }

    /// Whether nothing is waiting.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    /// Forgets a waiting deletion of `path` (the server's newer version came back).
    pub fn cancel_deleted(&mut self, path: &str) {
        self.pending
            .retain(|p| !matches!(&p.due.event.change, FsChange::Deleted { path: d } if d == path));
    }

    fn requeue(&mut self, mut due: Due, at: Instant) {
        due.attempts += 1;
        if due.attempts < MAX_ATTEMPTS && self.position(key_of(&due.event.change)).is_none() {
            self.pending.push(Pending { due, at });
        }
    }
}

/// Settings of the sync.
#[derive(Debug, Clone)]
pub struct SyncConfig {
    /// The synced directory.
    pub root: PathBuf,
    /// File holding the pull cursor; the version index lives next to it (`.index` extension),
    /// and so do the server versions not applied locally (`.diverged` extension).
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
}

/// What the server holds for a path, as last seen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Known {
    /// Server version.
    pub version: i32,
    /// SHA-256 (hex) of that version.
    pub sha256: String,
}

#[derive(Debug, PartialEq, Eq)]
enum Pushed {
    Done,
    Skipped,
    Conflict,
}

/// Parses a persisted version map: `{path: [version, sha256]}`.
fn parse_versions(text: &str) -> Option<BTreeMap<String, Known>> {
    serde_json::from_str::<serde_json::Value>(text)
        .ok()?
        .as_object()?
        .iter()
        .map(|(path, e)| {
            let version = i32::try_from(e.get(0)?.as_i64()?).ok()?;
            let sha256 = e.get(1)?.as_str()?.to_string();
            Some((path.clone(), Known { version, sha256 }))
        })
        .collect()
}

fn encode_versions(map: &BTreeMap<String, Known>) -> String {
    let obj: serde_json::Map<String, serde_json::Value> = map
        .iter()
        .map(|(p, k)| (p.clone(), serde_json::json!([k.version, k.sha256])))
        .collect();
    serde_json::Value::Object(obj).to_string()
}

/// SHA-256 of `bytes`, lowercase hex.
#[must_use]
pub fn sha_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// A short, stable label of an agent for conflict copy names.
#[must_use]
pub fn handle_of(agent_id: &str) -> String {
    let lower = agent_id.to_ascii_lowercase();
    let start = lower.len().saturating_sub(6);
    lower[start..].to_string()
}

/// Name of the copy that keeps a losing local version: `name (conflict <handle>).ext`.
#[must_use]
pub fn conflict_name(path: &str, handle: &str) -> String {
    let (dir, name) = path.rsplit_once('/').map_or(("", path), |(d, n)| (d, n));
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (name, ""),
    };
    let file = format!("{stem} (conflict {handle}){ext}");
    if dir.is_empty() {
        file
    } else {
        format!("{dir}/{file}")
    }
}

fn content_type_of(path: &str) -> &'static str {
    let ext = path
        .rsplit_once('.')
        .map_or("", |(_, e)| e)
        .to_ascii_lowercase();
    match ext.as_str() {
        "txt" | "md" | "log" => "text/plain",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "json" => "application/json",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

/// Whether the wall clock jumped between two ticks: the VM was paused and has woken up.
#[must_use]
pub fn woke_up(previous: SystemTime, now: SystemTime, gap: Duration) -> bool {
    now.duration_since(previous).is_ok_and(|d| d > gap)
}

fn under(path: &str, dir: &str) -> bool {
    path == dir
        || path
            .strip_prefix(dir)
            .is_some_and(|rest| rest.starts_with('/'))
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
    debouncer: Debouncer,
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
            debouncer,
        }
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

    /// Restores the cursor, the version index and the diverged versions; a missing or corrupt
    /// file starts empty.
    pub async fn load(&mut self) {
        if let Ok(text) = fs::read_to_string(&self.cfg.cursor_path).await {
            self.cursor = text.trim().to_string();
        }
        if let Ok(text) = fs::read_to_string(self.cfg.index_path()).await {
            match parse_versions(&text) {
                Some(index) => self.known = index,
                None => tracing::warn!("shared index is corrupt: starting from an empty one"),
            }
        }
        if let Ok(text) = fs::read_to_string(self.cfg.diverged_path()).await {
            match parse_versions(&text) {
                Some(diverged) => self.diverged = diverged,
                None => {
                    tracing::warn!("shared diverged list is corrupt: starting from an empty one");
                }
            }
        }
    }

    /// Saves the state; the cursor goes last, so a crash never leaves it past a change whose
    /// record was not saved.
    async fn persist(&self) -> Result<(), SyncError> {
        write_atomic(
            &self.cfg.diverged_path(),
            encode_versions(&self.diverged).as_bytes(),
        )
        .await?;
        write_atomic(
            &self.cfg.index_path(),
            encode_versions(&self.known).as_bytes(),
        )
        .await?;
        write_atomic(&self.cfg.cursor_path, self.cursor.as_bytes()).await
    }

    /// Lexical check only: `rel` has normal components. It says nothing about symlinks on disk,
    /// so the result must not be used to open, write, chown or chmod as root (use `safe_fs`).
    fn abs(&self, rel: &str) -> Result<PathBuf, SyncError> {
        let ok = !rel.is_empty()
            && Path::new(rel)
                .components()
                .all(|c| matches!(c, Component::Normal(_)));
        if ok {
            Ok(self.cfg.root.join(rel))
        } else {
            Err(SyncError::Protocol(format!("unsafe path {rel:?}")))
        }
    }

    fn default_agent(&self) -> Option<String> {
        self.cfg
            .default_agent
            .clone()
            .or_else(|| self.agents.any_agent())
    }

    fn attribute(&self, uid: Option<u32>) -> Option<String> {
        uid.and_then(|u| self.agents.agent_for_uid(u))
            .or_else(|| self.default_agent())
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

    /// Handles every event whose debounce window closed by `now`. A failed event is retried a
    /// few times with a delay.
    pub async fn flush_due(&mut self, now: Instant) {
        for due in self.debouncer.take_due(now) {
            if let Err(e) = self.handle(&due).await {
                tracing::warn!(error = %e, change = ?due.event.change, "shared sync event failed");
                self.debouncer.requeue(due, now + RETRY_DELAY);
            }
        }
    }

    /// Handles one change right away.
    pub async fn handle(&mut self, due: &Due) -> Result<(), SyncError> {
        let uid = due.event.uid;
        match &due.event.change {
            FsChange::Written { path } => self.upload(path, uid).await,
            FsChange::Deleted { path } => self.remove(path, uid).await,
            FsChange::Moved { from, to } => {
                self.rename(from, to, uid).await?;
                if due.also_write {
                    self.upload(to, uid).await?;
                }
                Ok(())
            }
        }
    }

    // ---- upload -------------------------------------------------------------------------

    async fn upload(&mut self, rel: &str, uid: Option<u32>) -> Result<(), SyncError> {
        let abs = self.abs(rel)?;
        let meta = match fs::symlink_metadata(&abs).await {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        if meta.is_dir() {
            for file in list_files(&self.cfg.root, rel).await? {
                self.upload_file(&file, uid).await?;
            }
            Ok(())
        } else {
            self.upload_file(rel, uid).await
        }
    }

    async fn upload_file(&mut self, rel: &str, uid: Option<u32>) -> Result<(), SyncError> {
        let Some(agent) = self.attribute(uid) else {
            tracing::warn!(
                path = rel,
                "no agent to attribute the write to: not uploaded"
            );
            return Ok(());
        };
        if self.diverged.contains_key(rel) {
            // Nothing destructive follows: unsaved content stays in the local file.
            self.push_diverged(rel, &agent).await?;
            return Ok(());
        }
        let expected = Some(self.known.get(rel).map_or(0, |k| k.version));
        if self.push(rel, &agent, expected).await? == Pushed::Conflict {
            // The server holds a newer version than the one this write was based on: pull it.
            // The pull keeps this local version as a conflict copy and uploads that.
            let before = self.known.get(rel).map(|k| k.version);
            self.pull().await?;
            if self.diverged.contains_key(rel) {
                // The newer version could not be applied here: it must not be overwritten.
                self.push_diverged(rel, &agent).await?;
                return Ok(());
            }
            if self.known.get(rel).map(|k| k.version) == before {
                // Nothing newer exists (our view was stale): the write wins.
                self.push(rel, &agent, None).await?;
            }
        }
        Ok(())
    }

    /// Uploads the local `rel`, whose server version this VM never applied. That version wins:
    /// the local content becomes a conflict copy on the server, unless the server version is
    /// gone (then the local file is created) or the local file already matches it.
    /// Returns whether the server now holds the local content (at `rel` or as a conflict copy);
    /// `false` when it is only on this VM's disk (unreadable, too large, or the copy refused).
    async fn push_diverged(&mut self, rel: &str, agent: &str) -> Result<bool, SyncError> {
        let Some(bytes) = self.read_local(rel)? else {
            return Ok(false);
        };
        let sha256 = sha_hex(&bytes);
        if self.diverged.get(rel).is_some_and(|d| d.sha256 == sha256) {
            if let Some(d) = self.diverged.remove(rel) {
                self.known.insert(rel.to_string(), d);
            }
            self.persist().await?;
            return Ok(true);
        }
        if self.push_bytes(rel, agent, bytes.clone(), Some(0)).await? == Pushed::Done {
            self.diverged.remove(rel);
            self.persist().await?;
            return Ok(true);
        }
        let Some(copy) = self.upload_conflict_copy(rel, agent, bytes).await? else {
            return Ok(false);
        };
        tracing::warn!(
            path = rel,
            copy,
            "server version was never applied here: local version uploaded as a conflict copy"
        );
        Ok(true)
    }

    /// The regular file `rel` as it is on disk, read without following symlinks; `None` when it
    /// is missing, not a regular file, in an unusable path or too large to sync.
    fn read_local(&self, rel: &str) -> Result<Option<Vec<u8>>, SyncError> {
        self.abs(rel)?;
        let opened = match safe_fs::open_read(&self.cfg.root, rel) {
            Ok(Some(o)) => o,
            Ok(None) => return Ok(None),
            Err(e) if safe_fs::is_unusable_path(&e) => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if !opened.is_file {
            return Ok(None);
        }
        if opened.len > MAX_FILE_BYTES {
            tracing::warn!(path = rel, size = opened.len, "file too large to sync");
            return Ok(None);
        }
        Ok(Some(opened.read_all()?))
    }

    /// Put, upload, commit of the local `rel`. `expected` is the optimistic-concurrency version
    /// (`None` writes freely).
    async fn push(
        &mut self,
        rel: &str,
        agent: &str,
        expected: Option<i32>,
    ) -> Result<Pushed, SyncError> {
        let Some(bytes) = self.read_local(rel)? else {
            return Ok(Pushed::Skipped);
        };
        if self
            .known
            .get(rel)
            .is_some_and(|k| k.sha256 == sha_hex(&bytes))
        {
            // The server already holds exactly this content (a pull wrote it, or it was
            // rewritten unchanged): nothing to upload, and no echo of pulled changes.
            return Ok(Pushed::Skipped);
        }
        self.push_bytes(rel, agent, bytes, expected).await
    }

    /// Put, upload, commit of `bytes` as the server file `rel`; never `Skipped`. Bytes above
    /// [`MAX_FILE_BYTES`] are refused before any rpc.
    async fn push_bytes(
        &mut self,
        rel: &str,
        agent: &str,
        bytes: Vec<u8>,
        expected: Option<i32>,
    ) -> Result<Pushed, SyncError> {
        let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        if size > MAX_FILE_BYTES {
            return Err(SyncError::TooLarge { size });
        }
        let sha256 = sha_hex(&bytes);
        let content_type = content_type_of(rel);
        let size_bytes = i64::try_from(bytes.len()).unwrap_or(i64::MAX);
        let put = PutSharedFileRequest {
            user_id: self.cfg.user_id.clone(),
            vm_id: self.cfg.vm_id.clone(),
            agent_id: agent.to_string(),
            path: rel.to_string(),
            sha256: sha256.clone(),
            size_bytes,
            content_type: content_type.to_string(),
            expected_version: expected,
        };
        let target = match self.api.put(put).await {
            Err(e) if e.is_version_conflict() => return Ok(Pushed::Conflict),
            other => other?,
        };
        self.store
            .upload(&target.upload_url, bytes, content_type)
            .await?;
        let commit = CommitSharedFileRequest {
            user_id: self.cfg.user_id.clone(),
            vm_id: self.cfg.vm_id.clone(),
            agent_id: agent.to_string(),
            path: rel.to_string(),
            sha256: sha256.clone(),
            size_bytes,
            content_type: content_type.to_string(),
            expected_version: expected,
        };
        let file = match self.api.commit(commit).await {
            Err(e) if e.is_version_conflict() => return Ok(Pushed::Conflict),
            other => other?,
        };
        self.known.insert(
            rel.to_string(),
            Known {
                version: file.version,
                sha256,
            },
        );
        self.persist().await?;
        Ok(Pushed::Done)
    }

    // ---- delete and rename --------------------------------------------------------------

    fn known_under(&self, dir: &str) -> Vec<(String, i32)> {
        self.known
            .iter()
            .filter(|(p, _)| under(p, dir))
            .map(|(p, k)| (p.clone(), k.version))
            .collect()
    }

    async fn remove(&mut self, rel: &str, uid: Option<u32>) -> Result<(), SyncError> {
        let targets = self.known_under(rel);
        if targets.is_empty() || fs::symlink_metadata(self.abs(rel)?).await.is_ok() {
            // Never synced, or recreated since: a write event covers it.
            return Ok(());
        }
        let Some(agent) = self.attribute(uid) else {
            tracing::warn!(path = rel, "no agent to attribute the delete to: not sent");
            return Ok(());
        };
        for (path, version) in targets {
            let req = DeleteSharedFileRequest {
                user_id: self.cfg.user_id.clone(),
                vm_id: self.cfg.vm_id.clone(),
                agent_id: agent.clone(),
                path: path.clone(),
                expected_version: Some(version),
            };
            match self.api.delete(req).await {
                Ok(()) => {}
                Err(e) if e.is_not_found() => {}
                Err(e) if e.is_version_conflict() => {
                    // Someone changed it after our last look: the newer version wins and the
                    // pull brings the file back.
                    self.pull().await?;
                    continue;
                }
                Err(e) => return Err(e),
            }
            self.known.remove(&path);
        }
        self.persist().await
    }

    async fn rename(&mut self, from: &str, to: &str, uid: Option<u32>) -> Result<(), SyncError> {
        let targets = self.known_under(from);
        if targets.is_empty() {
            // Moved in from outside the synced tree (or never synced): it is new here.
            return self.upload(to, uid).await;
        }
        let Some(agent) = self.attribute(uid) else {
            tracing::warn!(path = from, "no agent to attribute the rename to: not sent");
            return Ok(());
        };
        for (old, version) in targets {
            let new = format!("{to}{}", &old[from.len()..]);
            let req = MoveSharedFileRequest {
                user_id: self.cfg.user_id.clone(),
                vm_id: self.cfg.vm_id.clone(),
                agent_id: agent.clone(),
                from: old.clone(),
                to: new.clone(),
                expected_version: Some(version),
            };
            match self.api.move_file(req).await {
                Ok(file) => {
                    // The server now holds the moved file at `new`, and nothing at `old`: any
                    // version there this VM never applied is gone.
                    self.diverged.remove(&old);
                    self.diverged.remove(&new);
                    self.known.remove(&old);
                    self.known.insert(
                        new,
                        Known {
                            version: file.version,
                            sha256: file.sha256,
                        },
                    );
                }
                Err(e) if e.is_not_found() => {
                    self.known.remove(&old);
                    self.upload(&new, uid).await?;
                }
                Err(e) if e.is_version_conflict() => {
                    // The old name changed on the server: it wins and comes back with the
                    // pull; the renamed file is uploaded as a new one.
                    self.pull().await?;
                    self.upload(&new, uid).await?;
                }
                Err(e) if e.is_already_exists() => {
                    // The destination is taken on the server: the renamed file overwrites it
                    // (last writer wins) and the old name goes; a server version this VM never
                    // applied is kept, though.
                    if self.diverged.contains_key(&new) {
                        if !self.push_diverged(&new, &agent).await? {
                            // The renamed content is on this VM's disk only: the old name keeps
                            // it on the server.
                            tracing::warn!(
                                from = old,
                                to = new,
                                "renamed file not saved on the server: old name kept there"
                            );
                            continue;
                        }
                    } else {
                        self.push(&new, &agent, None).await?;
                    }
                    let del = DeleteSharedFileRequest {
                        user_id: self.cfg.user_id.clone(),
                        vm_id: self.cfg.vm_id.clone(),
                        agent_id: agent.clone(),
                        path: old.clone(),
                        expected_version: Some(version),
                    };
                    match self.api.delete(del).await {
                        Ok(()) => {}
                        Err(e) if e.is_not_found() || e.is_version_conflict() => {}
                        Err(e) => return Err(e),
                    }
                    self.known.remove(&old);
                }
                Err(e) => return Err(e),
            }
        }
        self.persist().await
    }

    // ---- pull ---------------------------------------------------------------------------

    /// Applies every server change after the cursor to disk; returns how many files changed.
    pub async fn pull(&mut self) -> Result<usize, SyncError> {
        let Some(agent) = self.default_agent() else {
            tracing::debug!("no agent on this VM yet: nothing to pull for");
            return Ok(0);
        };
        let mut applied = 0;
        loop {
            let res = self
                .api
                .list(ListSharedChangesRequest {
                    user_id: self.cfg.user_id.clone(),
                    vm_id: self.cfg.vm_id.clone(),
                    agent_id: agent.clone(),
                    cursor: self.cursor.clone(),
                    limit: PAGE_LIMIT,
                })
                .await?;
            let empty = res.changes.is_empty();
            for change in res.changes {
                if self.apply_change(change).await? {
                    applied += 1;
                }
            }
            let advanced = !res.next_cursor.is_empty() && res.next_cursor != self.cursor;
            if advanced {
                self.cursor = res.next_cursor;
            }
            // Persist after every page so a crash resumes there, never before a failed file.
            if advanced || applied > 0 {
                self.persist().await?;
            }
            if empty || !advanced {
                return Ok(applied);
            }
        }
    }

    async fn apply_change(&mut self, change: SharedFileChange) -> Result<bool, SyncError> {
        let Some(file) = change.file else {
            return Ok(false);
        };
        let rel = file.path.clone();
        if let Err(e) = self.abs(&rel) {
            tracing::warn!(error = %e, "ignoring change with an unsafe path");
            return Ok(false);
        }
        let record = Known {
            version: file.version,
            sha256: file.sha256.clone(),
        };
        let local_file = match safe_fs::read_file(&self.cfg.root, &rel, MAX_FILE_BYTES) {
            Ok(f) => f,
            Err(e) if e.kind() == ErrorKind::FileTooLarge => {
                // Too large to read or to save as a conflict copy: the local file is left as
                // it is.
                return Ok(self.skip_remote(rel, record, "local file too large to sync"));
            }
            Err(e)
                if safe_fs::is_unusable_path(&e)
                    || e.kind() == ErrorKind::InvalidInput
                    || e.raw_os_error() == Some(libc::ENXIO) =>
            {
                // A symlink, FIFO, socket or device at a synced path: the agent's entry is left
                // alone and never followed as root, and the pull goes on rather than stalling
                // on this change forever.
                return Ok(self.skip_remote(rel, record, "not a regular file in a synced path"));
            }
            Err(e) => return Err(e.into()),
        };
        let local = local_file.as_ref().map(|f| sha_hex(&f.bytes));
        if local.as_deref() == Some(file.sha256.as_str()) {
            self.diverged.remove(&rel);
            self.known.insert(rel, record);
            return Ok(false);
        }
        if change.download_url.is_empty() {
            return Ok(self.skip_remote(rel, record, "change has no download URL"));
        }
        let bytes = self.store.download(&change.download_url).await?;
        if sha_hex(&bytes) != file.sha256 {
            return Err(SyncError::Transfer(format!("checksum mismatch for {rel}")));
        }
        if let (Some(local_sha), Some(local_file)) = (local, local_file) {
            let based_on = self.known.get(&rel).map(|k| k.sha256.as_str());
            if based_on != Some(local_sha.as_str())
                && !self
                    .keep_conflict_copy(&rel, &local_file.bytes, local_file.uid)
                    .await?
            {
                // The diverged local version could not be saved: do not overwrite it.
                return Ok(self.skip_remote(rel, record, "local conflict copy not kept"));
            }
        }
        if !self.write_local(&rel, &bytes)? {
            return Ok(self.skip_remote(rel, record, "local write refused"));
        }
        self.debouncer.cancel_deleted(&rel);
        self.diverged.remove(&rel);
        self.known.insert(rel, record);
        Ok(true)
    }

    /// Records that the server version `record` of `rel` was not applied locally, so that a
    /// later local write cannot overwrite it (the pull cursor moves past it). Returns `false`
    /// (nothing applied).
    fn skip_remote(&mut self, rel: String, record: Known, why: &str) -> bool {
        tracing::warn!(
            path = rel,
            version = record.version,
            why,
            "local apply skipped: server version kept as diverged"
        );
        self.diverged.insert(rel, record);
        false
    }

    /// Saves the diverged local version of `rel` as a conflict copy: uploaded under the first
    /// free conflict name, then written locally under it when that name is usable. Returns
    /// `false` when it was saved nowhere (the server refuses the copy or no name is free, or no
    /// agent to upload as and an unusable local name); the local `rel` then still holds it.
    async fn keep_conflict_copy(
        &mut self,
        rel: &str,
        bytes: &[u8],
        owner: u32,
    ) -> Result<bool, SyncError> {
        let Some(agent) = self.attribute(Some(owner)) else {
            let copy = conflict_name(rel, "local");
            let kept = self.write_local(&copy, bytes)?;
            if kept {
                tracing::warn!(
                    path = copy,
                    "conflict copy kept locally: no agent to upload as"
                );
            }
            return Ok(kept);
        };
        let Some(copy) = self
            .upload_conflict_copy(rel, &agent, bytes.to_vec())
            .await?
        else {
            return Ok(false);
        };
        // The server holds the copy, so a local name that cannot be written loses nothing.
        self.write_local(&copy, bytes)?;
        Ok(true)
    }

    /// Uploads `bytes` as a conflict copy of `rel`: `name (conflict <handle>).ext`, or the next
    /// free `name (conflict <handle> <n>).ext`. A copy is only created or replaced at the
    /// version this VM knows, so no server version it has not seen is overwritten.
    /// Returns `None` when no copy was uploaded because the server refuses it for good (too
    /// large, name too long, over quota, ...) or no name is free; an error only when a later
    /// try may succeed.
    async fn upload_conflict_copy(
        &mut self,
        rel: &str,
        agent: &str,
        bytes: Vec<u8>,
    ) -> Result<Option<String>, SyncError> {
        let handle = handle_of(agent);
        let sha256 = sha_hex(&bytes);
        for n in 1..=COPY_NAMES {
            let tag = if n == 1 {
                handle.clone()
            } else {
                format!("{handle} {n}")
            };
            let copy = conflict_name(rel, &tag);
            if self.diverged.contains_key(&copy) {
                continue;
            }
            let known = self.known.get(&copy);
            if known.is_some_and(|k| k.sha256 == sha256) {
                return Ok(Some(copy));
            }
            let expected = Some(known.map_or(0, |k| k.version));
            match self.push_bytes(&copy, agent, bytes.clone(), expected).await {
                Ok(Pushed::Done) => return Ok(Some(copy)),
                Ok(_) => {}
                Err(e) if e.is_refused() => {
                    tracing::warn!(path = rel, copy, error = %e, "conflict copy refused");
                    return Ok(None);
                }
                Err(e) => return Err(e),
            }
        }
        tracing::warn!(path = rel, "no free conflict copy name");
        Ok(None)
    }

    /// Writes `bytes` to `rel` as root, atomically, group-writable.
    /// Returns `false` when the path is unusable (a symlink, a directory or other non-file in
    /// the way, a name too long) and the write was skipped.
    fn write_local(&self, rel: &str, bytes: &[u8]) -> Result<bool, SyncError> {
        self.abs(rel)?;
        let written = safe_fs::write_file(
            &self.cfg.root,
            rel,
            bytes,
            FILE_MODE,
            DIR_MODE,
            self.cfg.gid,
        );
        match written {
            Ok(()) => Ok(true),
            Err(e) if safe_fs::is_unusable_path(&e) => {
                tracing::warn!(path = rel, error = %e, "unusable synced path: local write skipped");
                Ok(false)
            }
            Err(e) => Err(e.into()),
        }
    }

    // ---- main loop ----------------------------------------------------------------------

    async fn pull_logged(&mut self, why: &str) {
        match self.pull().await {
            Ok(0) => tracing::debug!(why, "shared pull: nothing new"),
            Ok(n) => tracing::info!(why, files = n, "shared pull applied changes"),
            Err(e) => tracing::warn!(why, error = %e, "shared pull failed"),
        }
    }

    /// Runs until `shutdown` resolves or the source closes: pulls on start, on wake and every
    /// pull interval, and uploads debounced local changes in between.
    pub async fn run(mut self, mut source: impl EventSource, shutdown: impl Future<Output = ()>) {
        tokio::pin!(shutdown);
        self.load().await;
        self.pull_logged("start").await;
        let mut pulls = tokio::time::interval_at(
            Instant::now() + self.cfg.pull_interval,
            self.cfg.pull_interval,
        );
        pulls.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut clock = tokio::time::interval(Duration::from_secs(1));
        clock.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut last_wall = SystemTime::now();
        loop {
            let due = self.next_due();
            tokio::select! {
                () = &mut shutdown => break,
                ev = source.next() => match ev {
                    Some(ev) => self.ingest(ev, Instant::now()),
                    None => break,
                },
                () = tokio::time::sleep_until(due.unwrap_or_else(Instant::now)), if due.is_some() => {
                    self.flush_due(Instant::now()).await;
                }
                _ = pulls.tick() => self.pull_logged("interval").await,
                _ = clock.tick() => {
                    let now = SystemTime::now();
                    if woke_up(last_wall, now, WAKE_GAP) {
                        self.pull_logged("wake").await;
                    }
                    last_wall = now;
                }
            }
        }
        // Do not lose what is still waiting out its debounce window.
        self.flush_due(Instant::now() + self.cfg.debounce).await;
    }
}

/// Group id of `name` in the text of a `group` file.
#[must_use]
pub fn gid_of_group(group_file: &str, name: &str) -> Option<u32> {
    group_file.lines().find_map(|line| {
        let mut f = line.split(':');
        (f.next()? == name).then(|| f.nth(1)?.parse().ok())?
    })
}

/// Waits for `/shared` to exist (the desktop provisioning creates it), then watches and syncs it
/// until `shutdown` resolves.
pub async fn serve(mut cfg: SyncConfig, channel: Channel, shutdown: impl Future<Output = ()>) {
    tokio::pin!(shutdown);
    while !cfg.root.is_dir() {
        tokio::select! {
            () = &mut shutdown => return,
            () = tokio::time::sleep(Duration::from_secs(5)) => {}
        }
    }
    if cfg.gid.is_none() {
        let groups = std::fs::read_to_string("/etc/group").unwrap_or_default();
        cfg.gid = gid_of_group(&groups, crate::shared::SHARED_GROUP);
    }
    let source = match watch::open(&cfg.root) {
        Ok(source) => source,
        Err(e) => {
            tracing::error!(error = %e, "cannot watch /shared: sync disabled");
            return;
        }
    };
    let syncer = Syncer::new(
        cfg,
        Arc::new(GrpcShared::new(channel)),
        Arc::new(HttpObjectStore::new()),
        Arc::new(PasswdResolver::system()),
    );
    syncer.run(source, shutdown).await;
}

/// Replaces `path` with `bytes` durably: written to `<path>.tmp`, flushed, renamed over `path`,
/// then the directory is flushed so the rename survives a crash.
async fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), SyncError> {
    let dir = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    fs::create_dir_all(dir).await?;
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    let replaced = async {
        let mut file = fs::File::create(&tmp).await?;
        file.write_all(bytes).await?;
        file.sync_all().await?;
        drop(file);
        fs::rename(&tmp, path).await
    }
    .await;
    if let Err(e) = replaced {
        // Best effort: the write already failed, and a leftover temp file is only clutter.
        let _ = fs::remove_file(&tmp).await;
        return Err(e.into());
    }
    fs::File::open(dir).await?.sync_all().await?;
    Ok(())
}

/// Regular, non-scratch files below `rel` (a directory), as paths relative to `root`.
async fn list_files(root: &Path, rel: &str) -> Result<Vec<String>, SyncError> {
    let mut files = Vec::new();
    let mut stack = vec![rel.to_string()];
    while let Some(dir) = stack.pop() {
        let mut entries = fs::read_dir(root.join(&dir)).await?;
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_ignored_name(&name) {
                continue;
            }
            let path = format!("{dir}/{name}");
            let kind = entry.file_type().await?;
            if kind.is_dir() {
                stack.push(path);
            } else if kind.is_file() {
                files.push(path);
            }
        }
    }
    files.sort();
    Ok(files)
}

#[cfg(test)]
mod tests;

//! `ExecuteFileAction`: the `files@1` tool (read, list, write, delete) on the agent's own folder
//! `agents/<agent_id>/` of the user's shared folder. The runtime re-checks the Policy Guard's
//! decision exactly as for computer actions (same refusal reasons, claim and audit events) but
//! needs no VM and no input lock. Expected failures (`not_found`, `version_conflict`,
//! `quota_exceeded`, `too_large`, `not_text`, `path_outside_agent_folder`) are returned as
//! `{"error": code}` results so the model can act on them.

// Test doubles: their mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]
// `tonic::Status` is the error type of every gRPC-facing call.
#![allow(clippy::result_large_err)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tonic::Status;

use crate::clock::Clock;
use crate::execute::{ActionRequest, ActionStore, Claim};
use crate::presign::rfc3339;
use crate::shared::{check_version, Caller, ObjectStore, SharedError, SharedFile};
use crate::shared_path::{self, PathError};

/// Prefix of the tool references this module executes.
pub const TOOL_PREFIX: &str = "files@1:";
/// Largest `content` of a write (256 KiB).
pub const MAX_WRITE_BYTES: usize = 256 * 1024;
/// Largest object a read fetches (1 MiB).
pub const MAX_FETCH_BYTES: usize = 1024 * 1024;
/// Most characters one read returns.
pub const MAX_READ_CHARS: usize = 8_000;
/// Most entries one list returns.
pub const LIST_PAGE: usize = 100;
/// Event appended when a file is created.
pub const EVENT_CREATED: &str = "shared_file.created";
/// Event appended when a file is replaced.
pub const EVENT_UPDATED: &str = "shared_file.updated";
/// Event appended when a file is deleted.
pub use crate::shared::EVENT_DELETED;
/// Error code: the path leaves the agent's folder.
pub const PATH_OUTSIDE: &str = "path_outside_agent_folder";

/// A parsed `files@1` call. Paths are still relative to the agent's folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// `files@1:read`
    Read {
        /// Relative path.
        path: String,
        /// First character to return.
        offset: usize,
        /// Most characters to return.
        max_chars: usize,
    },
    /// `files@1:list`
    List {
        /// Relative path prefix; empty lists the whole folder.
        prefix: String,
        /// Relative path after which the page starts.
        cursor: Option<String>,
    },
    /// `files@1:write`
    Write {
        /// Relative path.
        path: String,
        /// New UTF-8 content.
        content: String,
        /// Version the file must have (0: must not exist).
        expected_version: Option<i32>,
    },
    /// `files@1:delete`
    Delete {
        /// Relative path.
        path: String,
        /// Version the file must have.
        expected_version: Option<i32>,
    },
}

/// `None` when the key is absent or null, `Some(None)` is never produced: a present value of the
/// wrong type makes the whole parse fail.
#[allow(clippy::option_option)]
fn opt<T>(
    obj: &Map<String, Value>,
    key: &str,
    f: impl Fn(&Value) -> Option<T>,
) -> Option<Option<T>> {
    match obj.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(v) => f(v).map(Some),
    }
}

fn string(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn count(v: &Value) -> Option<usize> {
    v.as_u64().and_then(|n| usize::try_from(n).ok())
}

fn version(v: &Value) -> Option<i32> {
    v.as_u64().and_then(|n| i32::try_from(n).ok())
}

/// Maps a pinned `files@1:*` tool reference and its arguments to an action. `None` for anything
/// this module cannot perform: an unknown tool, a missing or mistyped argument, an extra key.
#[must_use]
pub fn action_of(tool_ref: &str, arguments: &Value) -> Option<Action> {
    let name = tool_ref.strip_prefix(TOOL_PREFIX)?;
    let obj = arguments.as_object()?;
    let allowed: &[&str] = match name {
        "read" => &["path", "offset", "max_chars"],
        "list" => &["prefix", "cursor"],
        "write" => &["path", "content", "expected_version"],
        "delete" => &["path", "expected_version"],
        _ => return None,
    };
    if obj.keys().any(|k| !allowed.contains(&k.as_str())) {
        return None;
    }
    let path = || opt(obj, "path", string).flatten();
    Some(match name {
        "read" => Action::Read {
            path: path()?,
            offset: opt(obj, "offset", count)?.unwrap_or(0),
            max_chars: opt(obj, "max_chars", count)?
                .unwrap_or(MAX_READ_CHARS)
                .clamp(1, MAX_READ_CHARS),
        },
        "list" => Action::List {
            prefix: opt(obj, "prefix", string)?.unwrap_or_default(),
            cursor: opt(obj, "cursor", string)?,
        },
        "write" => Action::Write {
            path: path()?,
            content: opt(obj, "content", string).flatten()?,
            expected_version: opt(obj, "expected_version", version)?,
        },
        _ => Action::Delete {
            path: path()?,
            expected_version: opt(obj, "expected_version", version)?,
        },
    })
}

/// The agent's folder inside the shared folder, with a trailing slash.
#[must_use]
pub fn folder_of(agent_id: &str) -> String {
    format!("agents/{agent_id}/")
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| char::from(c).to_digit(16);
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(u8::try_from(h * 16 + l).unwrap_or(0));
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn leaves_folder(s: &str) -> bool {
    s.starts_with('/') || s.contains(['\0', '\\']) || s.split('/').any(|p| p == ".." || p == ".")
}

/// Whether `rel` (or any percent-decoding of it) climbs out of the folder it is relative to.
fn escapes(rel: &str) -> bool {
    let mut cur = rel.to_string();
    for _ in 0..4 {
        if leaves_folder(&cur) {
            return true;
        }
        let next = percent_decode(&cur);
        if next == cur {
            return false;
        }
        cur = next;
    }
    true
}

fn path_code(e: PathError) -> &'static str {
    match e {
        PathError::Absolute
        | PathError::DotSegment
        | PathError::Backslash
        | PathError::ControlCharacter => PATH_OUTSIDE,
        _ => "invalid_path",
    }
}

/// The stored path of `rel` inside `agent_id`'s folder: `agents/<agent_id>/<rel>`, or the
/// expected-failure code when `rel` is malformed or leaves the folder.
fn scope(agent_id: &str, rel: &str) -> Result<String, &'static str> {
    if agent_id.is_empty() || agent_id.contains(['/', '\\', '\0']) || escapes(rel) {
        return Err(PATH_OUTSIDE);
    }
    let rel = shared_path::normalize(rel).map_err(path_code)?;
    let full = format!("{}{rel}", folder_of(agent_id));
    shared_path::normalize(&full).map_err(|_| "invalid_path")?;
    Ok(full)
}

/// The stored path prefix of a list `prefix`; may be empty or end with `/`.
fn scope_prefix(agent_id: &str, prefix: &str) -> Result<String, &'static str> {
    let folder = folder_of(agent_id);
    if prefix.is_empty() {
        return Ok(folder);
    }
    let stem = prefix.strip_suffix('/').unwrap_or(prefix);
    let full = scope(agent_id, stem)?;
    Ok(if prefix.ends_with('/') {
        format!("{full}/")
    } else {
        full
    })
}

/// A write that the store applies atomically.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileWrite {
    /// Stored path (`agents/<agent_id>/...`).
    pub path: String,
    /// The agent's folder prefix, for its quota.
    pub folder: String,
    /// Where the bytes already are.
    pub object_key: String,
    /// Content hash.
    pub sha256: String,
    /// Content size.
    pub size_bytes: i64,
    /// MIME type.
    pub content_type: String,
    /// Version the file must have (0: must not exist).
    pub expected_version: Option<i32>,
    /// Most bytes the agent may keep under `folder`.
    pub folder_quota: i64,
    /// Most bytes the user may keep in the whole shared folder.
    pub user_quota: i64,
}

/// What a write changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Written {
    /// The stored file.
    pub file: SharedFile,
    /// Whether the path did not exist before.
    pub created: bool,
    /// The superseded object, when no other file still uses it.
    pub discard: Option<String>,
}

/// What a delete removed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Removed {
    /// The deleted file's last state.
    pub file: SharedFile,
    /// Its object, when no other file still uses it.
    pub discard: Option<String>,
}

/// Persistence of the agent's files. Every call runs in one transaction scoped to the user
/// (row-level security), serialised on the same per-user lock as the other shared-file writers,
/// and a change appends its untrusted `shared_file.*` audit event in that transaction. Events
/// carry `{path, version, size_bytes, sha256}`, never content.
#[async_trait]
pub trait FileStore: Send + Sync {
    /// The file at the stored `path`.
    async fn get(&self, user_id: &str, path: &str) -> Result<Option<SharedFile>, SharedError>;

    /// Up to `limit` files whose stored path starts with `prefix` and sorts after `after`,
    /// ordered by path.
    async fn list(
        &self,
        user_id: &str,
        prefix: &str,
        after: Option<&str>,
        limit: i64,
    ) -> Result<Vec<SharedFile>, SharedError>;

    /// Creates or replaces the file; `VersionConflict` or `QuotaExceeded` change nothing.
    async fn write(&self, agent: &Caller, write: &FileWrite) -> Result<Written, SharedError>;

    /// Deletes the file; `NotFound` or `VersionConflict` change nothing.
    async fn remove(
        &self,
        agent: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<Removed, SharedError>;
}

/// Limits applied to every write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileLimits {
    /// Most bytes one agent may keep under its folder.
    pub agent_quota: i64,
    /// Most bytes one user may keep in the shared folder.
    pub user_quota: i64,
}

/// How an execution ended.
#[derive(Debug, Clone, PartialEq)]
pub enum FileOutcome {
    /// The action ran; the value is its result or `{"error": code}`.
    Result(Value),
    /// An earlier call already ran it; the recorded redacted summary.
    Replayed(String),
}

/// An error the model can act on (`Expected`) or a failure of the backend.
enum Fail {
    Expected(&'static str),
    Backend(SharedError),
}

impl From<SharedError> for Fail {
    fn from(e: SharedError) -> Self {
        match e {
            SharedError::NotFound => Self::Expected("not_found"),
            SharedError::VersionConflict => Self::Expected("version_conflict"),
            SharedError::QuotaExceeded => Self::Expected("quota_exceeded"),
            other => Self::Backend(other),
        }
    }
}

impl From<&'static str> for Fail {
    fn from(code: &'static str) -> Self {
        Self::Expected(code)
    }
}

fn backend(e: String) -> Fail {
    Fail::Backend(SharedError::Backend(e))
}

/// Content types a model can read as text without sniffing.
fn text_like(content_type: &str) -> bool {
    let base = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    base.starts_with("text/")
        || base.ends_with("+json")
        || base.ends_with("+xml")
        || matches!(
            base.as_str(),
            "application/json"
                | "application/xml"
                | "application/yaml"
                | "application/x-yaml"
                | "application/x-ndjson"
                | "application/javascript"
                | "application/toml"
        )
}

/// The text of `bytes` when they are text: valid UTF-8 and, unless the content type says text,
/// free of NUL bytes and not a media type.
fn text_of(content_type: &str, bytes: Vec<u8>) -> Option<String> {
    let text = String::from_utf8(bytes).ok()?;
    let lower = content_type.to_ascii_lowercase();
    let media = ["image/", "audio/", "video/", "font/"]
        .iter()
        .any(|p| lower.starts_with(p));
    if text_like(content_type) || (!media && !text.contains('\0')) {
        Some(text)
    } else {
        None
    }
}

fn content_type_for(path: &str) -> &'static str {
    let md = std::path::Path::new(path)
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("md"));
    if md {
        "text/markdown"
    } else {
        "text/plain"
    }
}

/// Executes `files@1` actions.
pub struct FileActions {
    actions: Arc<dyn ActionStore>,
    files: Arc<dyn FileStore>,
    objects: Option<Arc<dyn ObjectStore>>,
    clock: Arc<dyn Clock>,
    decision_ttl: i64,
    limits: FileLimits,
}

impl FileActions {
    /// Creates the executor; without `objects` every call fails with `UNAVAILABLE`.
    #[must_use]
    pub fn new(
        actions: Arc<dyn ActionStore>,
        files: Arc<dyn FileStore>,
        objects: Option<Arc<dyn ObjectStore>>,
        clock: Arc<dyn Clock>,
        decision_ttl: i64,
        limits: FileLimits,
    ) -> Self {
        Self {
            actions,
            files,
            objects,
            clock,
            decision_ttl,
            limits,
        }
    }

    /// Carries out `action` for `req.agent_id`, but only after re-checking the Policy Guard's
    /// decision: an unexpired ALLOW for exactly this action, not executed before. A refusal
    /// executes nothing and is audited; a decision is consumed once claimed. A decision that
    /// already executed is not run again: the call answers [`FileOutcome::Replayed`].
    /// `UNAVAILABLE` (`files_unavailable`) without an object store, before anything is claimed.
    pub async fn execute(
        &self,
        req: &ActionRequest,
        action: &Action,
    ) -> Result<FileOutcome, Status> {
        let objects = self
            .objects
            .as_ref()
            .ok_or_else(|| Status::unavailable("files_unavailable"))?;
        let now = self.clock.now_secs();
        match self
            .actions
            .claim(req, false, now, now, self.decision_ttl)
            .await?
        {
            Ok(Claim::Run) => {}
            Ok(Claim::Executed(summary)) => return Ok(FileOutcome::Replayed(summary)),
            Err(reason) => return Err(reason.status()),
        }
        let done = self.perform(objects.as_ref(), req, action).await;
        let ran = matches!(done, Ok(_) | Err(Fail::Expected(_)));
        if let Err(e) = self.actions.finish(req, ran, self.clock.now_secs()).await {
            tracing::error!(error = %e, decision_id = %req.decision_id, "action audit not recorded");
        }
        match done {
            Ok(v) => Ok(FileOutcome::Result(v)),
            Err(Fail::Expected(code)) => Ok(FileOutcome::Result(json!({ "error": code }))),
            Err(Fail::Backend(e)) => Err(e.into()),
        }
    }

    async fn perform(
        &self,
        objects: &dyn ObjectStore,
        req: &ActionRequest,
        action: &Action,
    ) -> Result<Value, Fail> {
        let agent = req.agent_id.as_str();
        let caller = Caller {
            user_id: req.user_id.clone(),
            vm_id: String::new(),
            agent_id: req.agent_id.clone(),
        };
        match action {
            Action::Read {
                path,
                offset,
                max_chars,
            } => self.read(objects, &caller, path, *offset, *max_chars).await,
            Action::List { prefix, cursor } => self.list(&caller, prefix, cursor.as_deref()).await,
            Action::Write {
                path,
                content,
                expected_version,
            } => {
                let full = scope(agent, path)?;
                self.write(objects, &caller, &full, content, *expected_version)
                    .await
            }
            Action::Delete {
                path,
                expected_version,
            } => {
                let full = scope(agent, path)?;
                let removed = self.files.remove(&caller, &full, *expected_version).await?;
                if let Some(key) = &removed.discard {
                    self.discard(objects, key).await;
                }
                Ok(json!({ "path": rel_of(agent, &removed.file.path), "deleted": true }))
            }
        }
    }

    async fn read(
        &self,
        objects: &dyn ObjectStore,
        caller: &Caller,
        path: &str,
        offset: usize,
        max_chars: usize,
    ) -> Result<Value, Fail> {
        let full = scope(&caller.agent_id, path)?;
        let file = self
            .files
            .get(&caller.user_id, &full)
            .await?
            .ok_or("not_found")?;
        if usize::try_from(file.size_bytes).map_or(true, |n| n > MAX_FETCH_BYTES) {
            return Err("not_text".into());
        }
        let bytes = objects
            .get_object(&file.object_key, MAX_FETCH_BYTES, self.clock.now_secs())
            .await
            .map_err(backend)?
            .ok_or(Fail::Backend(SharedError::ObjectMissing))?;
        let text = text_of(&file.content_type, bytes).ok_or("not_text")?;
        let total = text.chars().count();
        let start = offset.min(total);
        let window: String = text.chars().skip(start).take(max_chars).collect();
        let end = start + window.chars().count();
        Ok(json!({
            "path": rel_of(&caller.agent_id, &file.path),
            "version": file.version,
            "content_type": file.content_type,
            "text": window,
            "offset": start,
            "next_offset": (end < total).then_some(end),
            "total_chars": total,
        }))
    }

    async fn list(
        &self,
        caller: &Caller,
        prefix: &str,
        cursor: Option<&str>,
    ) -> Result<Value, Fail> {
        let agent = caller.agent_id.as_str();
        let full_prefix = scope_prefix(agent, prefix)?;
        let after = match cursor {
            Some(c) if !c.is_empty() => Some(scope(agent, c)?),
            _ => None,
        };
        let limit = i64::try_from(LIST_PAGE + 1).unwrap_or(i64::MAX);
        let mut rows = self
            .files
            .list(&caller.user_id, &full_prefix, after.as_deref(), limit)
            .await?;
        let more = rows.len() > LIST_PAGE;
        rows.truncate(LIST_PAGE);
        let next_cursor = more
            .then(|| rows.last().map(|f| rel_of(agent, &f.path)))
            .flatten();
        let files: Vec<Value> = rows
            .iter()
            .map(|f| {
                json!({
                    "path": rel_of(agent, &f.path),
                    "size_bytes": f.size_bytes,
                    "version": f.version,
                    "updated_at": rfc3339(f.updated_at_micros.div_euclid(1_000_000)),
                })
            })
            .collect();
        Ok(json!({ "files": files, "next_cursor": next_cursor }))
    }

    async fn write(
        &self,
        objects: &dyn ObjectStore,
        caller: &Caller,
        full: &str,
        content: &str,
        expected_version: Option<i32>,
    ) -> Result<Value, Fail> {
        if content.len() > MAX_WRITE_BYTES {
            return Err("too_large".into());
        }
        let size_bytes = i64::try_from(content.len()).unwrap_or(i64::MAX);
        let content_type = content_type_for(full);
        let object_key = format!("shared/{}/{}", caller.user_id, ulid::Ulid::new());
        objects
            .put_object(
                &object_key,
                content.as_bytes().to_vec(),
                content_type,
                self.clock.now_secs(),
            )
            .await
            .map_err(backend)?;
        let write = FileWrite {
            path: full.to_string(),
            folder: folder_of(&caller.agent_id),
            object_key: object_key.clone(),
            sha256: hex::encode(Sha256::digest(content.as_bytes())),
            size_bytes,
            content_type: content_type.to_string(),
            expected_version,
            folder_quota: self.limits.agent_quota,
            user_quota: self.limits.user_quota,
        };
        match self.files.write(caller, &write).await {
            Ok(done) => {
                if let Some(old) = &done.discard {
                    self.discard(objects, old).await;
                }
                Ok(json!({
                    "path": rel_of(&caller.agent_id, &done.file.path),
                    "version": done.file.version,
                    "size_bytes": done.file.size_bytes,
                }))
            }
            Err(e) => {
                self.discard(objects, &object_key).await;
                Err(e.into())
            }
        }
    }

    /// Removes an object nothing refers to; a failure only leaves an orphan.
    async fn discard(&self, objects: &dyn ObjectStore, key: &str) {
        if let Err(e) = objects.delete_object(key, self.clock.now_secs()).await {
            tracing::warn!(error = %e, key, "object not removed");
        }
    }
}

/// The path of a stored `path` relative to the agent's folder.
fn rel_of(agent_id: &str, path: &str) -> String {
    path.strip_prefix(&folder_of(agent_id))
        .unwrap_or(path)
        .to_string()
}

/// A recorded audit event of the in-memory file store.
#[derive(Debug, Clone, PartialEq)]
pub struct MemFileEvent {
    /// Owning user.
    pub user_id: String,
    /// `shared_file.created`, `.updated` or `.deleted`.
    pub event_type: &'static str,
    /// `agent:<id>`.
    pub source: String,
    /// Always `untrusted`.
    pub trust: &'static str,
    /// `{path, version, size_bytes, sha256}`.
    pub payload: Value,
}

#[derive(Default)]
struct MemFilesInner {
    files: Vec<(String, SharedFile)>,
    events: Vec<MemFileEvent>,
    clock: i64,
}

/// A process-local [`FileStore`] with the same rules as the Postgres one.
#[derive(Default)]
pub struct MemFiles(Mutex<MemFilesInner>);

impl MemFiles {
    /// An empty store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds a file of `user_id` as if another writer had stored it.
    pub fn insert(&self, user_id: &str, path: &str, object_key: &str, size_bytes: i64) {
        let mut g = self.0.lock().unwrap();
        g.clock += 1;
        let row = SharedFile {
            id: format!("seed{}", g.files.len()),
            path: path.to_string(),
            object_key: object_key.to_string(),
            size_bytes,
            content_type: "text/plain".to_string(),
            sha256: "0".repeat(64),
            version: 1,
            updated_by: "platform-api".to_string(),
            updated_at_micros: g.clock * 1_000_000,
        };
        g.files.push((user_id.to_string(), row));
    }

    /// Changes the content type of an inserted file.
    pub fn set_content_type(&self, user_id: &str, path: &str, content_type: &str) {
        let mut g = self.0.lock().unwrap();
        for (u, f) in &mut g.files {
            if u == user_id && f.path == path {
                f.content_type = content_type.to_string();
            }
        }
    }

    /// Every stored file of `user_id`, ordered by path.
    #[must_use]
    pub fn files_of(&self, user_id: &str) -> Vec<SharedFile> {
        let mut v: Vec<SharedFile> = self
            .0
            .lock()
            .unwrap()
            .files
            .iter()
            .filter(|(u, _)| u == user_id)
            .map(|(_, f)| f.clone())
            .collect();
        v.sort_by(|a, b| a.path.cmp(&b.path));
        v
    }

    /// Every audit event so far, in order.
    #[must_use]
    pub fn events(&self) -> Vec<MemFileEvent> {
        self.0.lock().unwrap().events.clone()
    }
}

fn event_of(agent: &Caller, event_type: &'static str, f: &SharedFile) -> MemFileEvent {
    MemFileEvent {
        user_id: agent.user_id.clone(),
        event_type,
        source: agent.actor(),
        trust: "untrusted",
        payload: json!({
            "path": f.path, "version": f.version, "size_bytes": f.size_bytes, "sha256": f.sha256,
        }),
    }
}

#[async_trait]
impl FileStore for MemFiles {
    async fn get(&self, user_id: &str, path: &str) -> Result<Option<SharedFile>, SharedError> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .files
            .iter()
            .find(|(u, f)| u == user_id && f.path == path)
            .map(|(_, f)| f.clone()))
    }

    async fn list(
        &self,
        user_id: &str,
        prefix: &str,
        after: Option<&str>,
        limit: i64,
    ) -> Result<Vec<SharedFile>, SharedError> {
        let mut v: Vec<SharedFile> = self
            .files_of(user_id)
            .into_iter()
            .filter(|f| f.path.starts_with(prefix) && after.is_none_or(|a| f.path.as_str() > a))
            .collect();
        v.truncate(usize::try_from(limit).unwrap_or(usize::MAX));
        Ok(v)
    }

    async fn write(&self, agent: &Caller, w: &FileWrite) -> Result<Written, SharedError> {
        let mut g = self.0.lock().unwrap();
        let user = agent.user_id.as_str();
        let at = g
            .files
            .iter()
            .position(|(u, f)| u == user && f.path == w.path);
        check_version(w.expected_version, at.map(|i| g.files[i].1.version))?;
        let replaced = at.map_or(0, |i| g.files[i].1.size_bytes);
        let sum = |under: &str| -> i64 {
            g.files
                .iter()
                .filter(|(u, f)| u == user && f.path.starts_with(under))
                .map(|(_, f)| f.size_bytes)
                .sum()
        };
        if sum("") - replaced + w.size_bytes > w.user_quota
            || sum(&w.folder) - replaced + w.size_bytes > w.folder_quota
        {
            return Err(SharedError::QuotaExceeded);
        }
        g.clock += 1;
        let micros = g.clock * 1_000_000;
        let (row, created, old_key) = if let Some(i) = at {
            let f = &mut g.files[i].1;
            let old_key = std::mem::replace(&mut f.object_key, w.object_key.clone());
            f.size_bytes = w.size_bytes;
            f.content_type.clone_from(&w.content_type);
            f.sha256.clone_from(&w.sha256);
            f.version += 1;
            f.updated_by = agent.actor();
            f.updated_at_micros = micros;
            (f.clone(), false, Some(old_key))
        } else {
            let row = SharedFile {
                id: format!("file{}", g.files.len()),
                path: w.path.clone(),
                object_key: w.object_key.clone(),
                size_bytes: w.size_bytes,
                content_type: w.content_type.clone(),
                sha256: w.sha256.clone(),
                version: 1,
                updated_by: agent.actor(),
                updated_at_micros: micros,
            };
            g.files.push((user.to_string(), row.clone()));
            (row, true, None)
        };
        let event = event_of(
            agent,
            if created {
                EVENT_CREATED
            } else {
                EVENT_UPDATED
            },
            &row,
        );
        g.events.push(event);
        let discard =
            old_key.filter(|k| !g.files.iter().any(|(u, f)| u == user && &f.object_key == k));
        Ok(Written {
            file: row,
            created,
            discard,
        })
    }

    async fn remove(
        &self,
        agent: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<Removed, SharedError> {
        let mut g = self.0.lock().unwrap();
        let user = agent.user_id.as_str();
        let at = g
            .files
            .iter()
            .position(|(u, f)| u == user && f.path == path)
            .ok_or(SharedError::NotFound)?;
        check_version(expected_version, Some(g.files[at].1.version))?;
        let (_, file) = g.files.remove(at);
        let event = event_of(agent, EVENT_DELETED, &file);
        g.events.push(event);
        let discard = (!g
            .files
            .iter()
            .any(|(u, f)| u == user && f.object_key == file.object_key))
        .then(|| file.object_key.clone());
        Ok(Removed { file, discard })
    }
}

/// An in-memory [`ObjectStore`] for tests.
#[derive(Default)]
pub struct MemObjects(Mutex<HashMap<String, (Vec<u8>, String)>>);

impl MemObjects {
    /// An empty store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Stores `bytes` at `key`.
    pub fn insert(&self, key: &str, bytes: &[u8], content_type: &str) {
        self.0
            .lock()
            .unwrap()
            .insert(key.to_string(), (bytes.to_vec(), content_type.to_string()));
    }

    /// Number of stored objects.
    #[must_use]
    pub fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }

    /// Whether no object is stored.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The bytes at `key`.
    #[must_use]
    pub fn bytes(&self, key: &str) -> Option<Vec<u8>> {
        self.0.lock().unwrap().get(key).map(|(b, _)| b.clone())
    }
}

#[async_trait]
impl ObjectStore for MemObjects {
    fn put_url(&self, key: &str, now: i64) -> String {
        format!("mem-put:{key}:{now}")
    }

    fn get_url(&self, key: &str, now: i64) -> String {
        format!("mem-get:{key}:{now}")
    }

    async fn size(&self, key: &str, _now: i64) -> Result<Option<i64>, String> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .get(key)
            .map(|(b, _)| i64::try_from(b.len()).unwrap_or(i64::MAX)))
    }

    async fn put_object(
        &self,
        key: &str,
        bytes: Vec<u8>,
        content_type: &str,
        _now: i64,
    ) -> Result<(), String> {
        self.0
            .lock()
            .unwrap()
            .insert(key.to_string(), (bytes, content_type.to_string()));
        Ok(())
    }

    async fn get_object(
        &self,
        key: &str,
        max_bytes: usize,
        _now: i64,
    ) -> Result<Option<Vec<u8>>, String> {
        match self.0.lock().unwrap().get(key) {
            Some((b, _)) if b.len() > max_bytes => Err("object exceeds the read limit".into()),
            other => Ok(other.map(|(b, _)| b.clone())),
        }
    }

    async fn delete_object(&self, key: &str, _now: i64) -> Result<(), String> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clock::FakeClock;
    use crate::execute::{hash_of, Decision, MemActions, EVENT_EXECUTED, EVENT_REFUSED};

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
    const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
    const T0: i64 = 1_700_000_000;

    struct Env {
        svc: FileActions,
        actions: Arc<MemActions>,
        files: Arc<MemFiles>,
        objects: Arc<MemObjects>,
        n: Mutex<u32>,
    }

    fn env_with(agent_quota: i64) -> Env {
        let actions = Arc::new(MemActions::new());
        let files = Arc::new(MemFiles::new());
        let objects = Arc::new(MemObjects::new());
        let svc = FileActions::new(
            actions.clone(),
            files.clone(),
            Some(objects.clone()),
            Arc::new(FakeClock::new(T0)),
            60,
            FileLimits {
                agent_quota,
                user_quota: i64::MAX,
            },
        );
        Env {
            svc,
            actions,
            files,
            objects,
            n: Mutex::new(0),
        }
    }

    fn env() -> Env {
        env_with(100 * 1024 * 1024)
    }

    impl Env {
        /// A request whose decision allows exactly `tool` with `args`.
        fn request(&self, tool: &str, args: &Value) -> ActionRequest {
            let mut n = self.n.lock().unwrap();
            *n += 1;
            let ulid = |p: &str| format!("{p}{:0>25}", *n);
            let (decision_id, request_id) = (ulid("D"), ulid("R"));
            let tool_ref = format!("{TOOL_PREFIX}{tool}");
            let action_hash = hash_of(USER, AGENT, TASK, &tool_ref, "internal:files", "", args);
            let req = ActionRequest {
                decision_id: decision_id.clone(),
                request_id: request_id.clone(),
                task_id: TASK.into(),
                user_id: USER.into(),
                agent_id: AGENT.into(),
                tool_ref: tool_ref.clone(),
                action_hash,
            };
            self.actions.add_decision(
                &decision_id,
                Decision {
                    user_id: USER.into(),
                    agent_id: AGENT.into(),
                    task_id: TASK.into(),
                    request_id: Some(request_id),
                    tool_ref: Some(tool_ref),
                    action_hash: action_hash.to_vec(),
                    allowed: true,
                    superseded: false,
                    decided_at: T0,
                },
            );
            req
        }

        async fn call(&self, tool: &str, args: Value) -> Value {
            let req = self.request(tool, &args);
            let action = action_of(&req.tool_ref, &args).expect("a valid call");
            match self.svc.execute(&req, &action).await.unwrap() {
                FileOutcome::Result(v) => v,
                FileOutcome::Replayed(s) => panic!("unexpected replay {s}"),
            }
        }
    }

    #[tokio::test]
    async fn write_then_read_round_trips_with_a_correct_window() {
        let e = env();
        let wrote = e
            .call(
                "write",
                json!({"path": "notes/a.md", "content": "héllo wörld"}),
            )
            .await;
        assert_eq!(
            wrote,
            json!({"path": "notes/a.md", "version": 1, "size_bytes": 13})
        );
        let stored = e.files.files_of(USER);
        assert_eq!(stored[0].path, format!("agents/{AGENT}/notes/a.md"));
        assert_eq!(stored[0].content_type, "text/markdown");
        assert_eq!(stored[0].updated_by, format!("agent:{AGENT}"));
        let read = e.call("read", json!({"path": "notes/a.md"})).await;
        assert_eq!(read["text"], "héllo wörld");
        assert_eq!(read["version"], 1);
        assert_eq!(read["total_chars"], 11);
        assert_eq!(read["next_offset"], Value::Null);
        let part = e
            .call(
                "read",
                json!({"path": "notes/a.md", "offset": 1, "max_chars": 4}),
            )
            .await;
        assert_eq!(part["text"], "éllo");
        assert_eq!(part["offset"], 1);
        assert_eq!(part["next_offset"], 5);
        let tail = e
            .call(
                "read",
                json!({"path": "notes/a.md", "offset": 5, "max_chars": 100}),
            )
            .await;
        assert_eq!(tail["text"], " wörld");
        assert_eq!(tail["next_offset"], Value::Null);
        let beyond = e
            .call("read", json!({"path": "notes/a.md", "offset": 99}))
            .await;
        assert_eq!(beyond["text"], "");
        assert_eq!(beyond["offset"], 11);
        let again = e
            .call(
                "write",
                json!({"path": "notes/a.md", "content": "v2", "expected_version": 1}),
            )
            .await;
        assert_eq!(again["version"], 2);
        assert_eq!(e.objects.len(), 1, "the superseded object is removed");
        let txt = e
            .call("write", json!({"path": "b.txt", "content": "x"}))
            .await;
        assert_eq!(txt["version"], 1);
        assert_eq!(e.files.files_of(USER)[0].content_type, "text/plain");
    }

    #[tokio::test]
    async fn reads_are_capped_at_8000_characters() {
        let e = env();
        e.call(
            "write",
            json!({"path": "big.txt", "content": "a".repeat(9000)}),
        )
        .await;
        let read = e
            .call("read", json!({"path": "big.txt", "max_chars": 50_000}))
            .await;
        assert_eq!(read["text"].as_str().unwrap().len(), 8000);
        assert_eq!(read["next_offset"], 8000);
        assert_eq!(read["total_chars"], 9000);
    }

    #[tokio::test]
    async fn list_shows_only_the_agents_own_folder() {
        let e = env();
        e.call("write", json!({"path": "a.txt", "content": "1"}))
            .await;
        e.call("write", json!({"path": "dir/b.txt", "content": "22"}))
            .await;
        e.files
            .insert(USER, &format!("agents/{OTHER_AGENT}/secret.txt"), "k1", 5);
        e.files.insert(USER, "mine.txt", "k2", 5);
        e.files
            .insert(USER, &format!("agents/{AGENT}x/near.txt"), "k3", 5);
        let all = e.call("list", json!({})).await;
        let paths: Vec<&str> = all["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["path"].as_str().unwrap())
            .collect();
        assert_eq!(paths, ["a.txt", "dir/b.txt"]);
        assert_eq!(all["files"][1]["size_bytes"], 2);
        assert_eq!(all["files"][1]["updated_at"], "1970-01-01T00:00:02Z");
        assert_eq!(all["next_cursor"], Value::Null);
        let dir = e.call("list", json!({"prefix": "dir/"})).await;
        assert_eq!(dir["files"].as_array().unwrap().len(), 1);
        let sibling = e
            .call("list", json!({"prefix": format!("../{OTHER_AGENT}/")}))
            .await;
        assert_eq!(sibling["error"], PATH_OUTSIDE);
    }

    #[tokio::test]
    async fn list_pages_by_cursor() {
        let e = env();
        for i in 0..(LIST_PAGE + 2) {
            e.files.insert(
                USER,
                &format!("agents/{AGENT}/f{i:03}.txt"),
                &format!("k{i}"),
                1,
            );
        }
        let first = e.call("list", json!({})).await;
        assert_eq!(first["files"].as_array().unwrap().len(), LIST_PAGE);
        let cursor = first["next_cursor"].as_str().unwrap().to_string();
        assert_eq!(cursor, "f099.txt");
        let second = e.call("list", json!({"cursor": cursor})).await;
        assert_eq!(second["files"].as_array().unwrap().len(), 2);
        assert_eq!(second["next_cursor"], Value::Null);
    }

    #[tokio::test]
    async fn delete_removes_the_row_and_the_object() {
        let e = env();
        e.call("write", json!({"path": "a.txt", "content": "bye"}))
            .await;
        assert_eq!(e.objects.len(), 1);
        let gone = e.call("delete", json!({"path": "a.txt"})).await;
        assert_eq!(gone, json!({"path": "a.txt", "deleted": true}));
        assert_eq!(e.files.files_of(USER).len(), 0);
        assert!(e.objects.is_empty());
        let again = e.call("delete", json!({"path": "a.txt"})).await;
        assert_eq!(again["error"], "not_found");
        let missing = e.call("read", json!({"path": "a.txt"})).await;
        assert_eq!(missing["error"], "not_found");
    }

    #[tokio::test]
    async fn an_object_shared_with_another_file_survives_a_delete() {
        let e = env();
        e.objects.insert("shared/x", b"same", "text/plain");
        e.files
            .insert(USER, &format!("agents/{AGENT}/a.txt"), "shared/x", 4);
        e.files.insert(USER, "other.txt", "shared/x", 4);
        e.call("delete", json!({"path": "a.txt"})).await;
        assert_eq!(e.objects.len(), 1);
    }

    #[tokio::test]
    async fn the_same_decision_executed_again_is_a_replay_with_no_second_write() {
        let e = env();
        let args = json!({"path": "a.txt", "content": "once"});
        let req = e.request("write", &args);
        let action = action_of(&req.tool_ref, &args).unwrap();
        assert!(matches!(
            e.svc.execute(&req, &action).await.unwrap(),
            FileOutcome::Result(_)
        ));
        let again = e.svc.execute(&req, &action).await.unwrap();
        match again {
            FileOutcome::Replayed(summary) => {
                assert!(summary.contains(&req.decision_id));
                assert!(!summary.contains("once"));
            }
            FileOutcome::Result(v) => panic!("ran twice: {v}"),
        }
        assert_eq!(e.files.files_of(USER)[0].version, 1);
        assert_eq!(e.files.events().len(), 1);
        assert_eq!(e.objects.len(), 1);
        let kinds: Vec<_> = e.actions.events().iter().map(|ev| ev.event_type).collect();
        assert_eq!(kinds, [EVENT_EXECUTED]);
    }

    #[tokio::test]
    async fn a_refused_decision_executes_nothing_and_is_audited() {
        let e = env();
        let args = json!({"path": "a.txt", "content": "x"});
        let mut req = e.request("write", &args);
        req.decision_id = "UNKNOWN".into();
        let action = action_of(&req.tool_ref, &args).unwrap();
        let err = e.svc.execute(&req, &action).await.unwrap_err();
        assert_eq!(err.code(), tonic::Code::FailedPrecondition);
        assert_eq!(err.message(), "decision_not_found");
        assert_eq!(e.files.files_of(USER).len(), 0);
        assert_eq!(e.actions.events()[0].event_type, EVENT_REFUSED);
        // A decision made for other arguments does not authorize this write.
        let mut req = e.request("write", &args);
        req.action_hash = hash_of(
            USER,
            AGENT,
            TASK,
            &req.tool_ref,
            "internal:files",
            "",
            &json!({"path": "b"}),
        );
        let err = e.svc.execute(&req, &action).await.unwrap_err();
        assert_eq!(err.message(), "decision_mismatch");
    }

    #[tokio::test]
    async fn without_an_object_store_the_call_is_unavailable_and_claims_nothing() {
        let actions = Arc::new(MemActions::new());
        let svc = FileActions::new(
            actions.clone(),
            Arc::new(MemFiles::new()),
            None,
            Arc::new(FakeClock::new(T0)),
            60,
            FileLimits {
                agent_quota: 1,
                user_quota: 1,
            },
        );
        let req = ActionRequest {
            decision_id: "D".into(),
            request_id: "R".into(),
            task_id: TASK.into(),
            user_id: USER.into(),
            agent_id: AGENT.into(),
            tool_ref: "files@1:list".into(),
            action_hash: [0; 32],
        };
        let action = Action::List {
            prefix: String::new(),
            cursor: None,
        };
        let err = svc.execute(&req, &action).await.unwrap_err();
        assert_eq!(err.code(), tonic::Code::Unavailable);
        assert_eq!(err.message(), "files_unavailable");
        assert_eq!(actions.events().len(), 0);
        assert_eq!(actions.status_of("D"), None);
    }

    #[tokio::test]
    async fn paths_outside_the_agent_folder_are_expected_failures() {
        let e = env();
        let bad = [
            "../x",
            "/etc/passwd",
            "a/../../b",
            "%2e%2e/x",
            "%252e%252e/x",
            "a/%2E%2e/b",
            "a\0b",
            "a\\b",
            "..",
            ".",
            "a/./b",
            "../01ARZ3NDEKTSV4RRFFQ69G5FAX/secret.txt",
            "a/../../../etc",
        ];
        for tool in ["read", "write", "delete"] {
            for p in bad {
                let args = if tool == "write" {
                    json!({"path": p, "content": "x"})
                } else {
                    json!({"path": p})
                };
                let got = e.call(tool, args).await;
                assert_eq!(got["error"], PATH_OUTSIDE, "{tool} {p:?}");
            }
        }
        assert_eq!(e.files.files_of(USER).len(), 0);
        assert!(e.objects.is_empty());
    }

    #[tokio::test]
    async fn a_sibling_agents_files_are_unreachable() {
        let e = env();
        e.objects.insert("k", b"secret", "text/plain");
        e.files
            .insert(USER, &format!("agents/{OTHER_AGENT}/secret.txt"), "k", 6);
        let read = e
            .call(
                "read",
                json!({"path": format!("../{OTHER_AGENT}/secret.txt")}),
            )
            .await;
        assert_eq!(read["error"], PATH_OUTSIDE);
        let read = e
            .call(
                "read",
                json!({"path": format!("agents/{OTHER_AGENT}/secret.txt")}),
            )
            .await;
        assert_eq!(read["error"], "not_found");
        let del = e
            .call(
                "delete",
                json!({"path": format!("../{OTHER_AGENT}/secret.txt")}),
            )
            .await;
        assert_eq!(del["error"], PATH_OUTSIDE);
        assert_eq!(e.files.files_of(USER).len(), 1);
    }

    #[tokio::test]
    async fn a_write_over_256_kib_is_too_large() {
        let e = env();
        let ok = e
            .call(
                "write",
                json!({"path": "a.txt", "content": "a".repeat(MAX_WRITE_BYTES)}),
            )
            .await;
        assert_eq!(ok["size_bytes"], 262_144);
        let big = e
            .call(
                "write",
                json!({"path": "b.txt", "content": "a".repeat(MAX_WRITE_BYTES + 1)}),
            )
            .await;
        assert_eq!(big["error"], "too_large");
        assert_eq!(e.files.files_of(USER).len(), 1);
        assert_eq!(e.objects.len(), 1);
    }

    #[tokio::test]
    async fn the_write_that_crosses_the_agent_quota_stores_nothing() {
        let e = env_with(1000);
        e.call(
            "write",
            json!({"path": "a.txt", "content": "a".repeat(600)}),
        )
        .await;
        let over = e
            .call(
                "write",
                json!({"path": "b.txt", "content": "b".repeat(401)}),
            )
            .await;
        assert_eq!(over["error"], "quota_exceeded");
        assert_eq!(e.files.files_of(USER).len(), 1);
        assert_eq!(e.objects.len(), 1, "the new object is removed again");
        // Replacing a file counts only the difference; exactly at the quota passes.
        let fit = e
            .call(
                "write",
                json!({"path": "b.txt", "content": "b".repeat(400)}),
            )
            .await;
        assert_eq!(fit["version"], 1);
        let swap = e
            .call(
                "write",
                json!({"path": "a.txt", "content": "c".repeat(600)}),
            )
            .await;
        assert_eq!(swap["version"], 2);
        // Another writer's files outside the folder do not count against the agent.
        e.files.insert(USER, "elsewhere.bin", "k", 5000);
        let still = e
            .call(
                "write",
                json!({"path": "a.txt", "content": "d".repeat(600)}),
            )
            .await;
        assert_eq!(still["version"], 3);
    }

    #[tokio::test]
    async fn the_user_quota_applies_across_the_whole_shared_folder() {
        let actions = Arc::new(MemActions::new());
        let files = Arc::new(MemFiles::new());
        let objects = Arc::new(MemObjects::new());
        files.insert(USER, "big.bin", "k", 990);
        let svc = FileActions::new(
            actions.clone(),
            files.clone(),
            Some(objects),
            Arc::new(FakeClock::new(T0)),
            60,
            FileLimits {
                agent_quota: i64::MAX,
                user_quota: 1000,
            },
        );
        let e = Env {
            svc,
            actions,
            files,
            objects: Arc::new(MemObjects::new()),
            n: Mutex::new(0),
        };
        let over = e
            .call("write", json!({"path": "a.txt", "content": "a".repeat(11)}))
            .await;
        assert_eq!(over["error"], "quota_exceeded");
        let fit = e
            .call("write", json!({"path": "a.txt", "content": "a".repeat(10)}))
            .await;
        assert_eq!(fit["version"], 1);
    }

    #[tokio::test]
    async fn binary_objects_are_not_text() {
        let e = env();
        e.objects
            .insert("png", &[0x89, b'P', b'N', b'G', 0xff, 0x00], "image/png");
        e.files
            .insert(USER, &format!("agents/{AGENT}/a.png"), "png", 6);
        let got = e.call("read", json!({"path": "a.png"})).await;
        assert_eq!(got["error"], "not_text");
        // Valid UTF-8 with a NUL and an image type is still not text; plain text with an
        // unspecific content type is.
        e.objects.insert("nul", b"a\0b", "application/octet-stream");
        e.files
            .insert(USER, &format!("agents/{AGENT}/nul.bin"), "nul", 3);
        e.files.set_content_type(
            USER,
            &format!("agents/{AGENT}/nul.bin"),
            "application/octet-stream",
        );
        assert_eq!(
            e.call("read", json!({"path": "nul.bin"})).await["error"],
            "not_text"
        );
        e.objects
            .insert("txt", b"plain", "application/octet-stream");
        e.files
            .insert(USER, &format!("agents/{AGENT}/up.txt"), "txt", 5);
        e.files.set_content_type(
            USER,
            &format!("agents/{AGENT}/up.txt"),
            "application/octet-stream",
        );
        assert_eq!(
            e.call("read", json!({"path": "up.txt"})).await["text"],
            "plain"
        );
        // Larger than the fetch limit.
        e.files.insert(
            USER,
            &format!("agents/{AGENT}/huge.txt"),
            "huge",
            i64::try_from(MAX_FETCH_BYTES).unwrap() + 1,
        );
        assert_eq!(
            e.call("read", json!({"path": "huge.txt"})).await["error"],
            "not_text"
        );
    }

    #[tokio::test]
    async fn a_stale_expected_version_is_a_version_conflict() {
        let e = env();
        let stale = e
            .call(
                "write",
                json!({"path": "a.txt", "content": "x", "expected_version": 3}),
            )
            .await;
        assert_eq!(stale["error"], "version_conflict");
        let create = e
            .call(
                "write",
                json!({"path": "a.txt", "content": "x", "expected_version": 0}),
            )
            .await;
        assert_eq!(create["version"], 1);
        let again = e
            .call(
                "write",
                json!({"path": "a.txt", "content": "y", "expected_version": 0}),
            )
            .await;
        assert_eq!(again["error"], "version_conflict");
        let del = e
            .call("delete", json!({"path": "a.txt", "expected_version": 7}))
            .await;
        assert_eq!(del["error"], "version_conflict");
        assert_eq!(e.files.files_of(USER).len(), 1);
        assert_eq!(e.objects.len(), 1);
    }

    #[tokio::test]
    async fn audit_events_are_untrusted_agent_events_without_content() {
        let e = env();
        e.call("write", json!({"path": "a.txt", "content": "TOP SECRET"}))
            .await;
        e.call("write", json!({"path": "a.txt", "content": "TOP SECRET 2"}))
            .await;
        e.call("delete", json!({"path": "a.txt"})).await;
        let events = e.files.events();
        let kinds: Vec<_> = events.iter().map(|ev| ev.event_type).collect();
        assert_eq!(kinds, [EVENT_CREATED, EVENT_UPDATED, EVENT_DELETED]);
        for ev in &events {
            assert_eq!(ev.trust, "untrusted");
            assert_eq!(ev.source, format!("agent:{AGENT}"));
            assert_eq!(ev.user_id, USER);
            let keys: Vec<&str> = ev
                .payload
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            assert_eq!(keys, ["path", "sha256", "size_bytes", "version"]);
            assert!(!ev.payload.to_string().contains("SECRET"));
        }
        // The decision audit events carry identifiers only.
        for ev in e.actions.events() {
            assert!(!ev.payload.to_string().contains("SECRET"));
        }
    }

    #[test]
    fn calls_parse_strictly() {
        let a = |tool: &str, args: Value| action_of(&format!("files@1:{tool}"), &args);
        assert_eq!(
            a("read", json!({"path": "a"})),
            Some(Action::Read {
                path: "a".into(),
                offset: 0,
                max_chars: MAX_READ_CHARS
            })
        );
        assert_eq!(
            a("list", json!({})),
            Some(Action::List {
                prefix: String::new(),
                cursor: None
            })
        );
        assert!(a("read", json!({})).is_none());
        assert!(a("read", json!({"path": 1})).is_none());
        assert!(a("read", json!({"path": "a", "extra": 1})).is_none());
        assert!(a("read", json!({"path": "a", "offset": -1})).is_none());
        assert!(a("write", json!({"path": "a"})).is_none());
        assert!(a(
            "write",
            json!({"path": "a", "content": "x", "expected_version": 1.5})
        )
        .is_none());
        assert!(a("rename", json!({"path": "a"})).is_none());
        assert!(action_of("computer@1:read", &json!({"path": "a"})).is_none());
        assert!(action_of("files@2:read", &json!({"path": "a"})).is_none());
        assert!(a("read", json!([1])).is_none());
    }

    #[test]
    fn scope_accepts_ordinary_relative_paths_and_nothing_else() {
        assert_eq!(
            scope(AGENT, "a/b.md").unwrap(),
            format!("agents/{AGENT}/a/b.md")
        );
        assert_eq!(
            scope(AGENT, "..a/%zz").unwrap(),
            format!("agents/{AGENT}/..a/%zz")
        );
        assert_eq!(scope(AGENT, ""), Err("invalid_path"));
        assert_eq!(scope(AGENT, "a/"), Err("invalid_path"));
        assert_eq!(scope(AGENT, "a//b"), Err("invalid_path"));
        assert_eq!(scope("", "a"), Err(PATH_OUTSIDE));
        assert_eq!(scope("x/y", "a"), Err(PATH_OUTSIDE));
        assert_eq!(scope_prefix(AGENT, "").unwrap(), format!("agents/{AGENT}/"));
        assert_eq!(
            scope_prefix(AGENT, "d/").unwrap(),
            format!("agents/{AGENT}/d/")
        );
        assert_eq!(
            scope_prefix(AGENT, "d/na").unwrap(),
            format!("agents/{AGENT}/d/na")
        );
    }
}

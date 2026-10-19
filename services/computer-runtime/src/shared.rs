//! Shared-folder writes by an agent running in a VM: validation, authorization, presigned
//! upload/download URLs and the persistence seam (`SharedStore`, implemented by `PgStore`).
//!
//! File bytes live in S3/MinIO under `shared/<user_id>/<sha256>` (content addressed); only the
//! metadata row (`computer.shared_file`) and one untrusted `shared_file.*` audit event per
//! change are written here.

use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use tonic::Status;

use crate::clock::Clock;
use crate::config::MAX_SHARED_FILE_BYTES;
use crate::presign::{object_key, Presigner, S3Config, EXPIRES_SECS};
use crate::shared_path::{self, PathError};
use crate::store::{shared_access, DesktopState, StoreError, VmStore};

/// Content type when a write names none.
pub const DEFAULT_CONTENT_TYPE: &str = "application/octet-stream";
/// Longest accepted content type.
const MAX_CONTENT_TYPE_BYTES: usize = 255;
/// Page size when a request names none.
pub const DEFAULT_PAGE: i32 = 100;
/// Largest page.
pub const MAX_PAGE: i32 = 500;
/// Event types appended per change.
pub const EVENT_WRITTEN: &str = "shared_file.written";
/// See [`EVENT_WRITTEN`].
pub const EVENT_MOVED: &str = "shared_file.moved";
/// See [`EVENT_WRITTEN`].
pub const EVENT_DELETED: &str = "shared_file.deleted";

/// Why a shared-file call failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SharedError {
    /// A malformed argument; carries a stable code.
    Invalid(&'static str),
    /// The caller is not an agent of a VM allowed to write the shared folder.
    Denied,
    /// No file at the path.
    NotFound,
    /// The destination of a move exists.
    Exists,
    /// `expected_version` is stale.
    VersionConflict,
    /// The write would exceed the user's quota.
    QuotaExceeded,
    /// The uploaded object is absent or of another size.
    ObjectMissing,
    /// No object store is configured.
    Unavailable,
    /// The database or object store failed.
    Backend(String),
}

impl SharedError {
    /// The stable error code carried as the gRPC message.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid(c) => c,
            Self::Denied => "caller_not_allowed",
            Self::NotFound => "not_found",
            Self::Exists => "already_exists",
            Self::VersionConflict => "version_conflict",
            Self::QuotaExceeded => "quota_exceeded",
            Self::ObjectMissing => "object_missing",
            Self::Unavailable => "shared_files_unavailable",
            Self::Backend(_) => "internal",
        }
    }
}

impl fmt::Display for SharedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Backend(e) => write!(f, "shared files backend: {e}"),
            other => f.write_str(other.code()),
        }
    }
}

impl std::error::Error for SharedError {}

impl From<PathError> for SharedError {
    fn from(e: PathError) -> Self {
        Self::Invalid(e.code())
    }
}

impl From<StoreError> for SharedError {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::AgentNotOwned => Self::Denied,
            StoreError::Backend(m) => Self::Backend(m),
        }
    }
}

impl From<SharedError> for Status {
    fn from(e: SharedError) -> Self {
        let code = e.code();
        match e {
            SharedError::Invalid(_) => Status::invalid_argument(code),
            SharedError::Denied => Status::permission_denied(code),
            SharedError::NotFound => Status::not_found(code),
            SharedError::Exists => Status::already_exists(code),
            SharedError::VersionConflict => Status::aborted(code),
            SharedError::QuotaExceeded => Status::resource_exhausted(code),
            SharedError::ObjectMissing => Status::failed_precondition(code),
            SharedError::Unavailable => Status::unavailable(code),
            SharedError::Backend(_) => {
                tracing::error!(error = %e, "shared files failure");
                Status::internal("shared files failure")
            }
        }
    }
}

/// The agent a call acts for, on the VM it comes from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Caller {
    /// Owning user.
    pub user_id: String,
    /// VM the call comes from (equal to the caller's SPIFFE identity).
    pub vm_id: String,
    /// Agent whose desktop the call acts for.
    pub agent_id: String,
}

impl Caller {
    /// The `updated_by` / event source of this caller's changes.
    #[must_use]
    pub fn actor(&self) -> String {
        format!("agent:{}", self.agent_id)
    }
}

/// A stored shared file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedFile {
    /// Row id (ULID), stable across rewrites and moves.
    pub id: String,
    /// Normalised relative path.
    pub path: String,
    /// Object key of the content.
    pub object_key: String,
    /// Content size.
    pub size_bytes: i64,
    /// MIME type.
    pub content_type: String,
    /// Lowercase hex SHA-256 of the content.
    pub sha256: String,
    /// Starts at 1, bumped by every write or move.
    pub version: i32,
    /// `agent:<id>` or `platform-api`.
    pub updated_by: String,
    /// Unix microseconds of the last change.
    pub updated_at_micros: i64,
}

/// What a commit records.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewFile {
    /// Normalised path.
    pub path: String,
    /// Content hash.
    pub sha256: String,
    /// Content size.
    pub size_bytes: i64,
    /// MIME type.
    pub content_type: String,
}

/// Position in the change feed: `(updated_at_micros, id)`; the default starts at the beginning.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Cursor {
    /// Unix microseconds of the last seen change.
    pub micros: i64,
    /// Row id of the last seen change.
    pub id: String,
}

impl Cursor {
    /// Parses `<micros>.<id>`; empty is the beginning.
    pub fn parse(s: &str) -> Result<Self, SharedError> {
        if s.is_empty() {
            return Ok(Self::default());
        }
        s.split_once('.')
            .and_then(|(m, id)| {
                let micros = m.parse::<i64>().ok().filter(|m| *m >= 0)?;
                (!id.is_empty() && id.len() <= 64).then(|| Self {
                    micros,
                    id: id.to_string(),
                })
            })
            .ok_or(SharedError::Invalid("bad_cursor"))
    }

    /// The cursor just after `file`.
    #[must_use]
    pub fn after(file: &SharedFile) -> Self {
        Self {
            micros: file.updated_at_micros,
            id: file.id.clone(),
        }
    }
}

impl fmt::Display for Cursor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.id.is_empty() {
            Ok(())
        } else {
            write!(f, "{}.{}", self.micros, self.id)
        }
    }
}

/// Persistence of shared-file metadata. Every call runs in one transaction scoped to
/// `user_id` (row-level security) that is serialised per user, so the quota and version checks
/// cannot race. Changes append their audit event in the same transaction.
#[async_trait]
pub trait SharedStore: Send + Sync {
    /// Fails if writing `size_bytes` at `path` would break `expected_version` or the `quota`.
    async fn check_write(
        &self,
        user_id: &str,
        path: &str,
        size_bytes: i64,
        expected_version: Option<i32>,
        quota: i64,
    ) -> Result<(), SharedError>;

    /// Creates or replaces the file at `file.path`; appends `shared_file.written`.
    async fn commit(
        &self,
        caller: &Caller,
        file: &NewFile,
        expected_version: Option<i32>,
        quota: i64,
    ) -> Result<SharedFile, SharedError>;

    /// Renames `from` to `to`; appends `shared_file.moved`.
    async fn rename(
        &self,
        caller: &Caller,
        from: &str,
        to: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError>;

    /// Deletes the file, returning its last state; appends `shared_file.deleted`.
    async fn remove(
        &self,
        caller: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError>;

    /// Up to `limit` files changed after `after`, oldest first.
    async fn changes(
        &self,
        user_id: &str,
        after: &Cursor,
        limit: i64,
    ) -> Result<Vec<SharedFile>, SharedError>;
}

/// Checks `expected` against the current version of a file (`None`: absent).
pub fn check_version(expected: Option<i32>, current: Option<i32>) -> Result<(), SharedError> {
    match expected {
        None => Ok(()),
        Some(0) if current.is_none() => Ok(()),
        Some(v) if v > 0 && current == Some(v) => Ok(()),
        Some(_) => Err(SharedError::VersionConflict),
    }
}

/// The object store holding file bytes.
#[async_trait]
pub trait ObjectStore: Send + Sync {
    /// Presigned PUT URL for `key`, valid [`EXPIRES_SECS`] from `now`.
    fn put_url(&self, key: &str, now: i64) -> String;
    /// Presigned GET URL for `key`.
    fn get_url(&self, key: &str, now: i64) -> String;
    /// Size of the object at `key`, `None` when it does not exist.
    async fn size(&self, key: &str, now: i64) -> Result<Option<i64>, String>;

    /// Stores `bytes` at `key` from this process (over an internal presigned URL).
    async fn put_object(
        &self,
        _key: &str,
        _bytes: Vec<u8>,
        _content_type: &str,
        _now: i64,
    ) -> Result<(), String> {
        Err("put_object is not supported".to_string())
    }

    /// The object at `key`, `None` when it does not exist; an object larger than `max_bytes`
    /// is an error.
    async fn get_object(
        &self,
        _key: &str,
        _max_bytes: usize,
        _now: i64,
    ) -> Result<Option<Vec<u8>>, String> {
        Err("get_object is not supported".to_string())
    }

    /// Removes the object at `key`; removing an absent object succeeds.
    async fn delete_object(&self, _key: &str, _now: i64) -> Result<(), String> {
        Err("delete_object is not supported".to_string())
    }
}

/// S3/MinIO reached over HTTP; URLs for VMs are signed for the public endpoint.
pub struct S3Objects {
    client: reqwest::Client,
    internal: Presigner,
    public: Presigner,
}

/// Longest wait for the object store on a HEAD probe.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
/// Longest wait for the object store on a server-side upload, download or delete.
const OBJECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

impl S3Objects {
    /// `None` when an endpoint is malformed.
    #[must_use]
    pub fn new(cfg: &S3Config) -> Option<Self> {
        let make = |endpoint: &str| {
            Presigner::new(
                endpoint,
                &cfg.bucket,
                &cfg.region,
                &cfg.access_key,
                &cfg.secret_key,
            )
        };
        let internal = make(&cfg.endpoint)?;
        let public = match &cfg.public_endpoint {
            Some(p) => make(p)?,
            None => internal.clone(),
        };
        let client = reqwest::Client::builder()
            .timeout(PROBE_TIMEOUT)
            .build()
            .ok()?;
        Some(Self {
            client,
            internal,
            public,
        })
    }
}

#[async_trait]
impl ObjectStore for S3Objects {
    fn put_url(&self, key: &str, now: i64) -> String {
        self.public.put_url(key, now)
    }

    fn get_url(&self, key: &str, now: i64) -> String {
        self.public.get_url(key, now)
    }

    async fn size(&self, key: &str, now: i64) -> Result<Option<i64>, String> {
        let res = self
            .client
            .head(self.internal.head_url(key, now))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        match res.status() {
            s if s.is_success() => Ok(res
                .headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse().ok())),
            reqwest::StatusCode::NOT_FOUND => Ok(None),
            s => Err(format!("object store answered {s}")),
        }
    }

    async fn put_object(
        &self,
        key: &str,
        bytes: Vec<u8>,
        content_type: &str,
        now: i64,
    ) -> Result<(), String> {
        let res = self
            .client
            .put(self.internal.put_url(key, now))
            .timeout(OBJECT_TIMEOUT)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(bytes)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if res.status().is_success() {
            Ok(())
        } else {
            Err(format!("object store answered {}", res.status()))
        }
    }

    async fn get_object(
        &self,
        key: &str,
        max_bytes: usize,
        now: i64,
    ) -> Result<Option<Vec<u8>>, String> {
        let mut res = self
            .client
            .get(self.internal.get_url(key, now))
            .timeout(OBJECT_TIMEOUT)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        match res.status() {
            reqwest::StatusCode::NOT_FOUND => return Ok(None),
            s if !s.is_success() => return Err(format!("object store answered {s}")),
            _ => {}
        }
        let mut body = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
            if body.len() + chunk.len() > max_bytes {
                return Err("object exceeds the read limit".to_string());
            }
            body.extend_from_slice(&chunk);
        }
        Ok(Some(body))
    }

    async fn delete_object(&self, key: &str, now: i64) -> Result<(), String> {
        let res = self
            .client
            .delete(self.internal.url("DELETE", key, now))
            .timeout(OBJECT_TIMEOUT)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        match res.status() {
            s if s.is_success() || s == reqwest::StatusCode::NOT_FOUND => Ok(()),
            s => Err(format!("object store answered {s}")),
        }
    }
}

/// A presigned upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Upload {
    /// Where to PUT the bytes.
    pub url: String,
    /// `shared/<user_id>/<sha256>`
    pub object_key: String,
    /// Unix seconds at which `url` stops working.
    pub expires_at: i64,
}

/// A page of the change feed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Changes {
    /// Changed files with their download URL (empty when the key is outside the user's prefix).
    pub files: Vec<(SharedFile, String)>,
    /// Cursor to continue from.
    pub next_cursor: String,
    /// Unix seconds at which the URLs stop working.
    pub expires_at: i64,
}

/// The shared-file service.
pub struct SharedFiles {
    vms: Arc<dyn VmStore>,
    store: Arc<dyn SharedStore>,
    objects: Option<Arc<dyn ObjectStore>>,
    clock: Arc<dyn Clock>,
    quota: i64,
}

fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn content_type_of(raw: &str) -> Result<String, SharedError> {
    if raw.is_empty() {
        return Ok(DEFAULT_CONTENT_TYPE.to_string());
    }
    if raw.len() > MAX_CONTENT_TYPE_BYTES || raw.chars().any(char::is_control) {
        return Err(SharedError::Invalid("invalid_content_type"));
    }
    Ok(raw.to_string())
}

fn expected_of(v: Option<i32>) -> Result<Option<i32>, SharedError> {
    match v {
        Some(n) if n < 0 => Err(SharedError::Invalid("invalid_expected_version")),
        other => Ok(other),
    }
}

impl SharedFiles {
    /// Creates the service; without `objects`, every call fails with `Unavailable`.
    #[must_use]
    pub fn new(
        vms: Arc<dyn VmStore>,
        store: Arc<dyn SharedStore>,
        objects: Option<Arc<dyn ObjectStore>>,
        clock: Arc<dyn Clock>,
        quota: i64,
    ) -> Self {
        Self {
            vms,
            store,
            objects,
            clock,
            quota,
        }
    }

    fn objects(&self) -> Result<&Arc<dyn ObjectStore>, SharedError> {
        self.objects.as_ref().ok_or(SharedError::Unavailable)
    }

    /// The caller's VM must belong to the user, host an open desktop of the agent and be a
    /// shared VM or, for an isolated VM, the agent's stored `shared_enabled` setting must be on
    /// right now (read live, so turning it off denies the very next call).
    async fn authorize(&self, c: &Caller) -> Result<(), SharedError> {
        let vm = self
            .vms
            .get_by_id(&c.user_id, &c.vm_id)
            .await?
            .ok_or(SharedError::Denied)?;
        if !shared_access(self.vms.as_ref(), &vm, &c.agent_id).await? {
            return Err(SharedError::Denied);
        }
        match self.vms.desktop(&vm, &c.agent_id).await? {
            Some(d) if d.state != DesktopState::Closed => Ok(()),
            _ => Err(SharedError::Denied),
        }
    }

    fn validate_write(
        path: &str,
        sha256: &str,
        size_bytes: i64,
        content_type: &str,
    ) -> Result<NewFile, SharedError> {
        if !is_sha256(sha256) {
            return Err(SharedError::Invalid("invalid_sha256"));
        }
        if !(0..=MAX_SHARED_FILE_BYTES).contains(&size_bytes) {
            return Err(SharedError::Invalid("file_too_large"));
        }
        Ok(NewFile {
            path: shared_path::normalize(path)?,
            sha256: sha256.to_string(),
            size_bytes,
            content_type: content_type_of(content_type)?,
        })
    }

    /// Validates a write and presigns its upload; changes nothing in the database.
    pub async fn put(
        &self,
        c: &Caller,
        path: &str,
        sha256: &str,
        size_bytes: i64,
        content_type: &str,
        expected_version: Option<i32>,
    ) -> Result<Upload, SharedError> {
        let file = Self::validate_write(path, sha256, size_bytes, content_type)?;
        let expected = expected_of(expected_version)?;
        self.authorize(c).await?;
        let objects = self.objects()?;
        self.store
            .check_write(&c.user_id, &file.path, size_bytes, expected, self.quota)
            .await?;
        let now = self.clock.now_secs();
        let key = object_key(&c.user_id, sha256);
        Ok(Upload {
            url: objects.put_url(&key, now),
            object_key: key,
            expires_at: now + EXPIRES_SECS,
        })
    }

    /// Records an uploaded object as the file at `path`.
    pub async fn commit(
        &self,
        c: &Caller,
        path: &str,
        sha256: &str,
        size_bytes: i64,
        content_type: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        let file = Self::validate_write(path, sha256, size_bytes, content_type)?;
        let expected = expected_of(expected_version)?;
        self.authorize(c).await?;
        let objects = self.objects()?;
        let key = object_key(&c.user_id, sha256);
        match objects.size(&key, self.clock.now_secs()).await {
            Ok(Some(n)) if n == size_bytes => {}
            Ok(_) => return Err(SharedError::ObjectMissing),
            Err(e) => return Err(SharedError::Backend(e)),
        }
        self.store.commit(c, &file, expected, self.quota).await
    }

    /// Renames a file.
    pub async fn rename(
        &self,
        c: &Caller,
        from: &str,
        to: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        let (from, to) = (shared_path::normalize(from)?, shared_path::normalize(to)?);
        if from == to {
            return Err(SharedError::Invalid("same_path"));
        }
        let expected = expected_of(expected_version)?;
        self.authorize(c).await?;
        self.store.rename(c, &from, &to, expected).await
    }

    /// Deletes a file.
    pub async fn delete(
        &self,
        c: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        let path = shared_path::normalize(path)?;
        let expected = expected_of(expected_version)?;
        self.authorize(c).await?;
        self.store.remove(c, &path, expected).await
    }

    /// Files changed after `cursor`, with download URLs.
    pub async fn changes(
        &self,
        c: &Caller,
        cursor: &str,
        limit: i32,
    ) -> Result<Changes, SharedError> {
        let after = Cursor::parse(cursor)?;
        let limit = match limit {
            0 => DEFAULT_PAGE,
            1..=MAX_PAGE => limit,
            _ => return Err(SharedError::Invalid("invalid_limit")),
        };
        self.authorize(c).await?;
        let objects = self.objects()?;
        let now = self.clock.now_secs();
        let rows = self
            .store
            .changes(&c.user_id, &after, i64::from(limit))
            .await?;
        let next_cursor = rows
            .last()
            .map_or_else(|| after.to_string(), |f| Cursor::after(f).to_string());
        let prefix = format!("shared/{}/", c.user_id);
        let files = rows
            .into_iter()
            .map(|f| {
                let url = if f.object_key.starts_with(&prefix) {
                    objects.get_url(&f.object_key, now)
                } else {
                    String::new()
                };
                (f, url)
            })
            .collect();
        Ok(Changes {
            files,
            next_cursor,
            expires_at: now + EXPIRES_SECS,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::clock::FakeClock;
    use crate::machine::VmKind;
    use crate::memory::MemStore;
    use crate::settings::{Change, SettingsStore};
    use crate::store::{NewVm, VmKey};

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    #[derive(Default)]
    struct Mem(Mutex<Vec<SharedFile>>);

    #[async_trait]
    impl SharedStore for Mem {
        async fn check_write(
            &self,
            _: &str,
            path: &str,
            size: i64,
            expected: Option<i32>,
            quota: i64,
        ) -> Result<(), SharedError> {
            let files = self.0.lock().unwrap();
            let cur = files.iter().find(|f| f.path == path);
            check_version(expected, cur.map(|f| f.version))?;
            let used: i64 = files.iter().map(|f| f.size_bytes).sum();
            if used - cur.map_or(0, |f| f.size_bytes) + size > quota {
                return Err(SharedError::QuotaExceeded);
            }
            Ok(())
        }

        async fn commit(
            &self,
            c: &Caller,
            file: &NewFile,
            expected: Option<i32>,
            quota: i64,
        ) -> Result<SharedFile, SharedError> {
            self.check_write(&c.user_id, &file.path, file.size_bytes, expected, quota)
                .await?;
            let mut files = self.0.lock().unwrap();
            let version = files
                .iter()
                .find(|f| f.path == file.path)
                .map_or(1, |f| f.version + 1);
            files.retain(|f| f.path != file.path);
            let row = SharedFile {
                id: format!("id{}", files.len()),
                path: file.path.clone(),
                object_key: object_key(&c.user_id, &file.sha256),
                size_bytes: file.size_bytes,
                content_type: file.content_type.clone(),
                sha256: file.sha256.clone(),
                version,
                updated_by: c.actor(),
                updated_at_micros: 1,
            };
            files.push(row.clone());
            Ok(row)
        }

        async fn rename(
            &self,
            _: &Caller,
            _: &str,
            _: &str,
            _: Option<i32>,
        ) -> Result<SharedFile, SharedError> {
            Err(SharedError::NotFound)
        }

        async fn remove(
            &self,
            _: &Caller,
            _: &str,
            _: Option<i32>,
        ) -> Result<SharedFile, SharedError> {
            Err(SharedError::NotFound)
        }

        async fn changes(
            &self,
            _: &str,
            _: &Cursor,
            _: i64,
        ) -> Result<Vec<SharedFile>, SharedError> {
            Ok(self.0.lock().unwrap().clone())
        }
    }

    struct Objects(Option<i64>);

    #[async_trait]
    impl ObjectStore for Objects {
        fn put_url(&self, key: &str, now: i64) -> String {
            format!("put:{key}:{now}")
        }
        fn get_url(&self, key: &str, now: i64) -> String {
            format!("get:{key}:{now}")
        }
        async fn size(&self, _: &str, _: i64) -> Result<Option<i64>, String> {
            Ok(self.0)
        }
    }

    struct Fixture {
        svc: SharedFiles,
        caller: Caller,
        store: Arc<Mem>,
        vms: Arc<MemStore>,
    }

    impl Fixture {
        /// Saves the agent's `shared_enabled` setting at `expected_version`.
        async fn set_setting(&self, shared_enabled: bool, expected_version: i32) {
            let change = Change {
                isolated: true,
                shared_enabled,
                expected_version,
            };
            SettingsStore::save(self.vms.as_ref(), USER, AGENT, &change, 1)
                .await
                .unwrap()
                .unwrap();
        }
    }

    async fn fixture(kind: VmKind, objects: Option<i64>, quota: i64) -> Fixture {
        let vms = Arc::new(MemStore::new());
        vms.add_agent(USER, AGENT);
        let key = VmKey {
            user_id: USER.into(),
            kind,
            agent_id: (kind == VmKind::Isolated).then(|| AGENT.to_string()),
        };
        let vm = vms
            .create(
                &NewVm {
                    id: "01ARZ3NDEKTSV4RRFFQ69G5FAX".into(),
                    key,
                    image_version: "img".into(),
                },
                0,
            )
            .await
            .unwrap()
            .unwrap();
        vms.open_desktop(&vm, AGENT).await.unwrap();
        let store = Arc::new(Mem::default());
        let svc = SharedFiles::new(
            vms.clone(),
            store.clone(),
            Some(Arc::new(Objects(objects)) as Arc<dyn ObjectStore>),
            Arc::new(FakeClock::new(1_000)),
            quota,
        );
        Fixture {
            svc,
            caller: Caller {
                user_id: USER.into(),
                vm_id: vm.id,
                agent_id: AGENT.into(),
            },
            store,
            vms,
        }
    }

    #[tokio::test]
    async fn put_presigns_an_upload_and_changes_nothing() {
        let f = fixture(VmKind::Shared, None, 100).await;
        let up = f
            .svc
            .put(&f.caller, "a/b.txt", SHA, 10, "", None)
            .await
            .unwrap();
        assert_eq!(up.object_key, format!("shared/{USER}/{SHA}"));
        assert_eq!(up.url, format!("put:shared/{USER}/{SHA}:1000"));
        assert_eq!(up.expires_at, 1_300);
        assert!(f.store.0.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn commit_needs_the_uploaded_object_of_the_declared_size() {
        for stored in [None, Some(9)] {
            let f = fixture(VmKind::Shared, stored, 100).await;
            let err = f
                .svc
                .commit(&f.caller, "a.txt", SHA, 10, "", None)
                .await
                .unwrap_err();
            assert_eq!(err, SharedError::ObjectMissing);
        }
        let f = fixture(VmKind::Shared, Some(10), 100).await;
        let file = f
            .svc
            .commit(&f.caller, "a.txt", SHA, 10, "text/plain", Some(0))
            .await
            .unwrap();
        assert_eq!(
            (file.version, file.updated_by.as_str()),
            (1, "agent:01ARZ3NDEKTSV4RRFFQ69G5FAW")
        );
        let again = f
            .svc
            .commit(&f.caller, "a.txt", SHA, 10, "", Some(1))
            .await
            .unwrap();
        assert_eq!(again.version, 2);
        for stale in [Some(1), Some(0)] {
            let err = f
                .svc
                .commit(&f.caller, "a.txt", SHA, 10, "", stale)
                .await
                .unwrap_err();
            assert_eq!(err, SharedError::VersionConflict);
        }
    }

    #[tokio::test]
    async fn quota_and_size_limits_apply() {
        let f = fixture(VmKind::Shared, Some(10), 15).await;
        f.svc
            .commit(&f.caller, "a", SHA, 10, "", None)
            .await
            .unwrap();
        let err = f
            .svc
            .put(&f.caller, "b", SHA, 10, "", None)
            .await
            .unwrap_err();
        assert_eq!(err, SharedError::QuotaExceeded);
        // Replacing the file reuses its own bytes.
        f.svc.put(&f.caller, "a", SHA, 15, "", None).await.unwrap();
        let err = f
            .svc
            .put(&f.caller, "b", SHA, MAX_SHARED_FILE_BYTES + 1, "", None)
            .await
            .unwrap_err();
        assert_eq!(err, SharedError::Invalid("file_too_large"));
    }

    #[tokio::test]
    async fn bad_arguments_are_invalid() {
        let f = fixture(VmKind::Shared, Some(1), 100).await;
        let c = &f.caller;
        assert_eq!(
            f.svc.put(c, "../x", SHA, 1, "", None).await.unwrap_err(),
            SharedError::Invalid("dot_segment")
        );
        for sha in ["", "AA", &SHA.to_uppercase()] {
            assert_eq!(
                f.svc.put(c, "a", sha, 1, "", None).await.unwrap_err(),
                SharedError::Invalid("invalid_sha256")
            );
        }
        assert_eq!(
            f.svc.put(c, "a", SHA, 1, "", Some(-1)).await.unwrap_err(),
            SharedError::Invalid("invalid_expected_version")
        );
        assert_eq!(
            f.svc.rename(c, "a", "a", None).await.unwrap_err(),
            SharedError::Invalid("same_path")
        );
        assert_eq!(
            f.svc.changes(c, "nope", 0).await.unwrap_err(),
            SharedError::Invalid("bad_cursor")
        );
        assert_eq!(
            f.svc.changes(c, "", 501).await.unwrap_err(),
            SharedError::Invalid("invalid_limit")
        );
    }

    #[tokio::test]
    async fn only_agents_with_an_open_desktop_on_the_users_vm_are_allowed() {
        let f = fixture(VmKind::Shared, Some(1), 100).await;
        let call = |c: Caller| {
            let svc = &f.svc;
            async move { svc.put(&c, "a", SHA, 1, "", None).await }
        };
        for bad in [
            Caller {
                vm_id: "01ARZ3NDEKTSV4RRFFQ69G5FAY".into(),
                ..f.caller.clone()
            },
            Caller {
                user_id: "01ARZ3NDEKTSV4RRFFQ69G5FAZ".into(),
                ..f.caller.clone()
            },
            Caller {
                agent_id: "01ARZ3NDEKTSV4RRFFQ69G5FB0".into(),
                ..f.caller.clone()
            },
        ] {
            assert_eq!(call(bad).await.unwrap_err(), SharedError::Denied);
        }
        assert!(call(f.caller.clone()).await.is_ok());

        // An isolated VM without shared_enabled may not write the shared folder.
        let iso = fixture(VmKind::Isolated, Some(1), 100).await;
        let err = iso
            .svc
            .put(&iso.caller, "a", SHA, 1, "", None)
            .await
            .unwrap_err();
        assert_eq!(err, SharedError::Denied);
    }

    #[tokio::test]
    async fn an_isolated_vm_follows_the_live_shared_enabled_setting() {
        let f = fixture(VmKind::Isolated, Some(1), 100).await;
        let put = || f.svc.put(&f.caller, "a", SHA, 1, "", None);
        let commit = || f.svc.commit(&f.caller, "a", SHA, 1, "", None);

        // No settings row: off.
        assert_eq!(put().await.unwrap_err(), SharedError::Denied);
        assert_eq!(commit().await.unwrap_err(), SharedError::Denied);

        // On: put and commit work although the VM row still says false.
        f.set_setting(true, 0).await;
        assert!(!f.vms.rows()[0].shared_enabled);
        assert!(put().await.is_ok());
        assert!(commit().await.is_ok());

        // Off again: the very next call is denied, with no wake in between.
        f.set_setting(false, 1).await;
        assert_eq!(put().await.unwrap_err(), SharedError::Denied);
        assert_eq!(commit().await.unwrap_err(), SharedError::Denied);
        let again = f.svc.rename(&f.caller, "a", "b", None).await;
        assert_eq!(again.unwrap_err(), SharedError::Denied);
    }

    #[tokio::test]
    async fn a_shared_vm_is_always_allowed_whatever_the_setting_says() {
        let f = fixture(VmKind::Shared, Some(1), 100).await;
        assert!(f.svc.put(&f.caller, "a", SHA, 1, "", None).await.is_ok());
        f.set_setting(false, 0).await;
        assert!(f.svc.put(&f.caller, "a", SHA, 1, "", None).await.is_ok());
    }

    #[tokio::test]
    async fn changes_page_with_download_urls_inside_the_users_prefix() {
        let f = fixture(VmKind::Shared, Some(1), 100).await;
        f.svc
            .commit(&f.caller, "a", SHA, 1, "", None)
            .await
            .unwrap();
        f.store.0.lock().unwrap().push(SharedFile {
            id: "z".into(),
            path: "evil".into(),
            object_key: "shared/other/x".into(),
            size_bytes: 1,
            content_type: DEFAULT_CONTENT_TYPE.into(),
            sha256: SHA.into(),
            version: 1,
            updated_by: "platform-api".into(),
            updated_at_micros: 2,
        });
        let page = f.svc.changes(&f.caller, "", 0).await.unwrap();
        let urls: Vec<_> = page.files.iter().map(|(_, u)| u.as_str()).collect();
        assert_eq!(urls, [format!("get:shared/{USER}/{SHA}:1000").as_str(), ""]);
        assert_eq!(page.next_cursor, "2.z");
        assert_eq!(page.expires_at, 1_300);
    }

    #[tokio::test]
    async fn without_an_object_store_every_call_is_unavailable() {
        let f = fixture(VmKind::Shared, Some(1), 100).await;
        let svc = SharedFiles::new(
            Arc::new(MemStore::new()),
            f.store.clone(),
            None,
            Arc::new(FakeClock::new(0)),
            1,
        );
        // Authorization runs first, so an unknown VM is still denied.
        assert_eq!(
            svc.put(&f.caller, "a", SHA, 1, "", None).await.unwrap_err(),
            SharedError::Denied
        );
        assert_eq!(SharedError::Unavailable.code(), "shared_files_unavailable");
    }

    #[test]
    fn cursors_round_trip() {
        assert_eq!(Cursor::parse("").unwrap(), Cursor::default());
        assert_eq!(Cursor::default().to_string(), "");
        let c = Cursor::parse("17.01ARZ").unwrap();
        assert_eq!((c.micros, c.id.as_str()), (17, "01ARZ"));
        assert_eq!(c.to_string(), "17.01ARZ");
        for bad in ["x", "1.", ".a", "-1.a", "a.b"] {
            assert!(Cursor::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn version_checks() {
        assert!(check_version(None, Some(3)).is_ok());
        assert!(check_version(Some(0), None).is_ok());
        assert!(check_version(Some(3), Some(3)).is_ok());
        for (e, c) in [(Some(0), Some(1)), (Some(2), Some(3)), (Some(2), None)] {
            assert_eq!(check_version(e, c), Err(SharedError::VersionConflict));
        }
    }

    #[test]
    fn errors_map_to_grpc_codes() {
        use tonic::Code;
        for (e, code) in [
            (SharedError::Denied, Code::PermissionDenied),
            (SharedError::NotFound, Code::NotFound),
            (SharedError::Exists, Code::AlreadyExists),
            (SharedError::VersionConflict, Code::Aborted),
            (SharedError::QuotaExceeded, Code::ResourceExhausted),
            (SharedError::ObjectMissing, Code::FailedPrecondition),
            (SharedError::Unavailable, Code::Unavailable),
            (SharedError::Invalid("x"), Code::InvalidArgument),
            (SharedError::Backend("x".into()), Code::Internal),
        ] {
            assert_eq!(Status::from(e).code(), code);
        }
    }
}

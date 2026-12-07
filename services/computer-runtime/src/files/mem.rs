//! In-memory file and object stores for tests.

// Test doubles: their mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]

mod attachments;
mod rooms;

pub use rooms::MemRooms;

use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::{json, Value};

use super::{
    FileStore, FileWrite, PinnedRef, Removed, Written, EVENT_CREATED, EVENT_DELETED, EVENT_UPDATED,
};
use crate::shared::{check_version, Caller, ObjectStore, SharedError, SharedFile};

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
    /// Version of the last file deleted at each (user, path); a re-created path continues past it.
    deleted: HashMap<(String, String), i32>,
    events: Vec<MemFileEvent>,
    /// `(user, object key)` of every release, as `computer.shared_object_release` records them.
    released: Vec<(String, String)>,
    clock: i64,
    /// How many of the next `write` and `remove` calls land and then fail (a lost commit reply).
    fail_after_commit: usize,
    /// References on the source message of each (user, agent, task).
    sources: HashMap<(String, String, String), Vec<PinnedRef>>,
}

/// A process-local [`FileStore`] with the same rules as the Postgres one.
#[derive(Default)]
pub struct MemFiles(Mutex<MemFilesInner>, MemRooms);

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

    /// The object keys `user_id` released so far (an overwrite or delete dropped them), in order.
    #[must_use]
    pub fn released_keys(&self, user_id: &str) -> Vec<String> {
        self.0
            .lock()
            .unwrap()
            .released
            .iter()
            .filter(|(u, _)| u == user_id)
            .map(|(_, k)| k.clone())
            .collect()
    }

    /// Every audit event so far, in order.
    #[must_use]
    pub fn events(&self) -> Vec<MemFileEvent> {
        self.0.lock().unwrap().events.clone()
    }

    /// Makes the next `times` `write` and `remove` calls land and then fail with a backend
    /// error, as when the commit's reply is lost.
    pub fn fail_after_commit(&self, times: usize) {
        self.0.lock().unwrap().fail_after_commit = times;
    }
}

/// `done`, or a backend error when a lost commit reply is injected.
fn reply<T>(g: &mut MemFilesInner, done: T) -> Result<T, SharedError> {
    if g.fail_after_commit > 0 {
        g.fail_after_commit -= 1;
        return Err(SharedError::Backend("commit reply lost".into()));
    }
    Ok(done)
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
            let version = g
                .deleted
                .remove(&(user.to_string(), w.path.clone()))
                .map_or(1, |v| v + 1);
            let row = SharedFile {
                id: format!("file{}", g.files.len()),
                path: w.path.clone(),
                object_key: w.object_key.clone(),
                size_bytes: w.size_bytes,
                content_type: w.content_type.clone(),
                sha256: w.sha256.clone(),
                version,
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
        if let Some(old) = old_key.as_ref().filter(|k| **k != w.object_key) {
            g.released.push((user.to_string(), old.clone()));
        }
        let discard =
            old_key.filter(|k| !g.files.iter().any(|(u, f)| u == user && &f.object_key == k));
        reply(
            &mut g,
            Written {
                file: row,
                created,
                discard,
            },
        )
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
        g.deleted
            .insert((user.to_string(), file.path.clone()), file.version);
        let event = event_of(agent, EVENT_DELETED, &file);
        g.events.push(event);
        g.released.push((user.to_string(), file.object_key.clone()));
        let discard = (!g
            .files
            .iter()
            .any(|(u, f)| u == user && f.object_key == file.object_key))
        .then(|| file.object_key.clone());
        reply(&mut g, Removed { file, discard })
    }
}

#[derive(Default)]
struct ObjectFaults {
    get: usize,
    put: usize,
}

/// `Err` while `left` injected failures of `op` remain; uses one up.
fn injected(left: &mut usize, op: &str) -> Result<(), String> {
    if *left == 0 {
        return Ok(());
    }
    *left -= 1;
    Err(format!("injected {op} failure"))
}

/// An in-memory [`ObjectStore`] for tests.
#[derive(Default)]
pub struct MemObjects(
    Mutex<HashMap<String, (Vec<u8>, String)>>,
    Mutex<ObjectFaults>,
);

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

    /// Makes the next `times` `get_object` calls fail.
    pub fn fail_get(&self, times: usize) {
        self.1.lock().unwrap().get = times;
    }

    /// Makes the next `times` `put_object` calls fail without storing anything.
    pub fn fail_put(&self, times: usize) {
        self.1.lock().unwrap().put = times;
    }
}

#[async_trait]
impl ObjectStore for MemObjects {
    fn put_url(
        &self,
        key: &str,
        sha256: &str,
        size_bytes: i64,
        now: i64,
    ) -> Result<String, String> {
        Ok(format!("mem-put:{key}:{sha256}:{size_bytes}:{now}"))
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
        injected(&mut self.1.lock().unwrap().put, "put_object")?;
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
        injected(&mut self.1.lock().unwrap().get, "get_object")?;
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

//! The fake Computer Runtime: the shared-file rpcs and the presigned object store in memory.

use super::*;

pub(super) struct StoredFile {
    pub(super) version: i32,
    pub(super) bytes: Vec<u8>,
    pub(super) actor: String,
    pub(super) seq: u64,
}

/// The last deleted (or moved away) version at a path, as the server's tombstone row.
pub(super) struct Tombstone {
    pub(super) version: i32,
    pub(super) sha256: String,
    pub(super) seq: u64,
}

#[derive(Default)]
pub(super) struct State {
    pub(super) files: BTreeMap<String, StoredFile>,
    /// Removed paths; writing a path again removes its tombstone.
    pub(super) tombstones: BTreeMap<String, Tombstone>,
    pub(super) objects: HashMap<String, Vec<u8>>,
    /// Every upload as (`x-amz-content-sha256` sent, body).
    pub(super) uploads: Vec<(String, Vec<u8>)>,
    pub(super) calls: Vec<String>,
    pub(super) seq: u64,
    /// Total bytes the user may store; `None` is unlimited.
    pub(super) quota: Option<i64>,
    /// An error every `put` answers with (a server outage).
    pub(super) put_error: Option<Code>,
    /// An error the put of this path answers with.
    pub(super) put_error_path: Option<(String, Code)>,
    /// An error the move of this source path answers with.
    pub(super) move_error: Option<(String, Code)>,
    /// Every put or commit sent without an expected version, as "put <path>" / "commit <path>".
    pub(super) unconditional: Vec<String>,
    /// Run inside every `download`, before the object is returned (an edit racing the pull).
    pub(super) on_download: Option<Box<dyn FnMut() + Send>>,
    /// Downloads of a URL still to fail, as url -> (remaining, error) (an expired presigned
    /// URL, a key the store keeps failing).
    pub(super) download_failures: HashMap<String, (u32, SyncError)>,
    /// An error every download answers with (an object store outage).
    pub(super) store_down: Option<SyncError>,
}

/// A Computer Runtime in memory: the five rpcs plus the presigned object store.
#[derive(Default)]
pub(super) struct Fake {
    pub(super) st: Mutex<State>,
}

fn status(code: Code, message: &str) -> SyncError {
    SyncError::Rpc {
        code,
        message: message.into(),
    }
}

fn check(expected: Option<i32>, current: Option<i32>) -> Result<(), SyncError> {
    match (expected, current) {
        (None, _) | (Some(0), None) => Ok(()),
        (Some(n), Some(c)) if n == c => Ok(()),
        _ => Err(status(Code::Aborted, "version_conflict")),
    }
}

/// The write checks of the real server (computer-runtime `shared.rs` `validate_write`,
/// `shared_path.rs`, the store's quota check), with its codes.
fn validate_write(st: &State, path: &str, size: i64) -> Result<(), SyncError> {
    if let Some(code) = st.put_error {
        return Err(status(code, "unavailable"));
    }
    if let Some((_, code)) = st.put_error_path.as_ref().filter(|(p, _)| p == path) {
        return Err(status(*code, "unavailable"));
    }
    if size > 100 * 1024 * 1024 {
        return Err(status(Code::InvalidArgument, "file_too_large"));
    }
    if path.len() > 1024 {
        return Err(status(Code::InvalidArgument, "path_too_long"));
    }
    if path.split('/').any(|s| s.len() > 255) {
        return Err(status(Code::InvalidArgument, "segment_too_long"));
    }
    if let Some(quota) = st.quota {
        let current = st.files.get(path).map_or(0, |f| f.bytes.len());
        let used: usize = st.files.values().map(|f| f.bytes.len()).sum();
        if i64::try_from(used - current).unwrap() + size > quota {
            return Err(status(Code::ResourceExhausted, "quota_exceeded"));
        }
    }
    Ok(())
}

fn meta(path: &str, f: &StoredFile) -> SharedFile {
    SharedFile {
        path: path.into(),
        version: f.version,
        size_bytes: i64::try_from(f.bytes.len()).unwrap(),
        sha256: sha_hex(&f.bytes),
        updated_by: format!("agent:{}", f.actor),
        ..SharedFile::default()
    }
}

impl State {
    /// The version a write of `path` gets: past the live file's, or past the deleted one's, as
    /// the server's version trigger (migration 0059) does, so a version never repeats at a path.
    fn next_version(&self, path: &str) -> i32 {
        let live = self.files.get(path).map(|f| f.version);
        live.or_else(|| self.tombstones.get(path).map(|t| t.version))
            .map_or(1, |v| v + 1)
    }

    /// Moves the live file `from` to the free name `to` as `actor`.
    fn move_live(&mut self, from: &str, to: &str, actor: String) -> SharedFile {
        let mut file = self.files.remove(from).unwrap();
        self.seq += 1;
        file.seq = self.seq;
        file.version += 1;
        file.actor = actor;
        self.bury(from, &file);
        file.version = file.version.max(self.next_version(to));
        self.tombstones.remove(to);
        let out = meta(to, &file);
        self.files.insert(to.into(), file);
        out
    }

    /// Records the tombstone of `path`'s live file `f` (deleted or moved away).
    fn bury(&mut self, path: &str, f: &StoredFile) {
        self.seq += 1;
        let tombstone = Tombstone {
            version: f.version,
            sha256: sha_hex(&f.bytes),
            seq: self.seq,
        };
        self.tombstones.insert(path.into(), tombstone);
    }
}

impl Fake {
    /// Another writer (the user, another VM) stores a new version.
    pub(super) fn server_write(&self, path: &str, content: &str, actor: &str) {
        let mut st = self.st.lock().unwrap();
        let bytes = content.as_bytes().to_vec();
        st.objects
            .insert(format!("mem://{}", sha_hex(&bytes)), bytes.clone());
        st.seq += 1;
        let seq = st.seq;
        let version = st.next_version(path);
        st.tombstones.remove(path);
        st.files.insert(
            path.into(),
            StoredFile {
                version,
                bytes,
                actor: actor.into(),
                seq,
            },
        );
    }

    /// Another writer deletes `path`.
    pub(super) fn server_delete(&self, path: &str) {
        let mut st = self.st.lock().unwrap();
        let file = st.files.remove(path).unwrap();
        st.bury(path, &file);
    }

    /// Another writer moves `from` to the free name `to`.
    pub(super) fn server_move(&self, from: &str, to: &str, actor: &str) {
        self.st.lock().unwrap().move_live(from, to, actor.into());
    }

    /// The next `times` downloads of `path`'s current object answer with an error (a 403).
    pub(super) fn fail_downloads(&self, path: &str, times: u32) {
        self.fail_downloads_with(path, times, SyncError::Store { status: 403 });
    }

    /// The next `times` downloads of `path`'s current object answer with `err`.
    pub(super) fn fail_downloads_with(&self, path: &str, times: u32, err: SyncError) {
        let mut st = self.st.lock().unwrap();
        let url = format!("mem://{}", sha_hex(&st.files[path].bytes));
        st.download_failures.insert(url, (times, err));
    }

    pub(super) fn unconditional_writes(&self) -> Vec<String> {
        self.st.lock().unwrap().unconditional.clone()
    }

    pub(super) fn uploads(&self) -> Vec<(String, Vec<u8>)> {
        self.st.lock().unwrap().uploads.clone()
    }

    pub(super) fn calls(&self) -> Vec<String> {
        self.st.lock().unwrap().calls.clone()
    }

    pub(super) fn clear_calls(&self) {
        self.st.lock().unwrap().calls.clear();
    }

    pub(super) fn content(&self, path: &str) -> Option<String> {
        let st = self.st.lock().unwrap();
        st.files
            .get(path)
            .map(|f| String::from_utf8(f.bytes.clone()).unwrap())
    }

    pub(super) fn paths(&self) -> Vec<String> {
        self.st.lock().unwrap().files.keys().cloned().collect()
    }
}

/// No test may see the daemon write without an expected version (last writer wins over a
/// server version it has not seen).
impl Drop for Fake {
    fn drop(&mut self) {
        if let (false, Ok(st)) = (std::thread::panicking(), self.st.get_mut()) {
            assert!(
                st.unconditional.is_empty(),
                "writes without an expected version: {:?}",
                st.unconditional
            );
        }
    }
}

#[async_trait]
impl SharedApi for Fake {
    async fn put(&self, req: PutSharedFileRequest) -> Result<PutSharedFileResponse, SyncError> {
        let mut st = self.st.lock().unwrap();
        st.calls.push(format!("put {} {}", req.path, req.agent_id));
        if req.expected_version.is_none() {
            st.unconditional.push(format!("put {}", req.path));
        }
        validate_write(&st, &req.path, req.size_bytes)?;
        check(
            req.expected_version,
            st.files.get(&req.path).map(|f| f.version),
        )?;
        Ok(PutSharedFileResponse {
            upload_url: format!("mem://{}", req.sha256),
            ..PutSharedFileResponse::default()
        })
    }

    async fn commit(&self, req: CommitSharedFileRequest) -> Result<SharedFile, SyncError> {
        let mut st = self.st.lock().unwrap();
        st.calls
            .push(format!("commit {} {}", req.path, req.agent_id));
        if req.expected_version.is_none() {
            st.unconditional.push(format!("commit {}", req.path));
        }
        validate_write(&st, &req.path, req.size_bytes)?;
        check(
            req.expected_version,
            st.files.get(&req.path).map(|f| f.version),
        )?;
        let Some(bytes) = st.objects.get(&format!("mem://{}", req.sha256)).cloned() else {
            return Err(status(Code::FailedPrecondition, "object_missing"));
        };
        st.seq += 1;
        let seq = st.seq;
        let version = st.next_version(&req.path);
        let file = StoredFile {
            version,
            bytes,
            actor: req.agent_id,
            seq,
        };
        let out = meta(&req.path, &file);
        st.tombstones.remove(&req.path);
        st.files.insert(req.path, file);
        Ok(out)
    }

    async fn move_file(&self, req: MoveSharedFileRequest) -> Result<SharedFile, SyncError> {
        let mut st = self.st.lock().unwrap();
        st.calls
            .push(format!("move {}>{} {}", req.from, req.to, req.agent_id));
        if let Some((_, code)) = st.move_error.as_ref().filter(|(p, _)| *p == req.from) {
            return Err(status(*code, "move failed"));
        }
        let Some(current) = st.files.get(&req.from).map(|f| f.version) else {
            return Err(status(Code::NotFound, "not_found"));
        };
        if st.files.contains_key(&req.to) {
            return Err(status(Code::AlreadyExists, "exists"));
        }
        check(req.expected_version, Some(current))?;
        Ok(st.move_live(&req.from, &req.to, req.agent_id))
    }

    async fn delete(&self, req: DeleteSharedFileRequest) -> Result<(), SyncError> {
        let mut st = self.st.lock().unwrap();
        st.calls
            .push(format!("delete {} {}", req.path, req.agent_id));
        let Some(current) = st.files.get(&req.path).map(|f| f.version) else {
            return Err(status(Code::NotFound, "not_found"));
        };
        check(req.expected_version, Some(current))?;
        let file = st.files.remove(&req.path).unwrap();
        st.bury(&req.path, &file);
        Ok(())
    }

    #[allow(clippy::needless_update)]
    async fn list(
        &self,
        req: ListSharedChangesRequest,
    ) -> Result<ListSharedChangesResponse, SyncError> {
        let mut st = self.st.lock().unwrap();
        st.calls.push(format!("list {}", req.cursor));
        let after: u64 = req.cursor.parse().unwrap_or(0);
        let live = st
            .files
            .iter()
            .filter(|(_, f)| f.seq > after)
            .map(|(path, f)| {
                let change = SharedFileChange {
                    file: Some(meta(path, f)),
                    download_url: format!("mem://{}", sha_hex(&f.bytes)),
                    ..Default::default()
                };
                (f.seq, change)
            });
        let gone = st
            .tombstones
            .iter()
            .filter(|(_, t)| t.seq > after)
            .map(|(path, t)| {
                let file = SharedFile {
                    path: path.clone(),
                    version: t.version,
                    sha256: t.sha256.clone(),
                    ..SharedFile::default()
                };
                let change = SharedFileChange {
                    file: Some(file),
                    deleted: true,
                    ..Default::default()
                };
                (t.seq, change)
            });
        let mut changed: Vec<_> = live.chain(gone).collect();
        changed.sort_by_key(|(seq, _)| *seq);
        let next = changed.last().map_or(after, |(seq, _)| *seq);
        let changes = changed.into_iter().map(|(_, c)| c).collect();
        Ok(ListSharedChangesResponse {
            changes,
            next_cursor: next.to_string(),
            expires_at: 0,
        })
    }
}

#[async_trait]
impl ObjectStore for Fake {
    async fn upload(
        &self,
        url: &str,
        body: Vec<u8>,
        sha256: &str,
        _content_type: &str,
    ) -> Result<(), SyncError> {
        let mut st = self.st.lock().unwrap();
        st.uploads.push((sha256.into(), body.clone()));
        st.objects.insert(url.into(), body);
        Ok(())
    }

    async fn download(&self, url: &str) -> Result<Vec<u8>, SyncError> {
        let hook = self.st.lock().unwrap().on_download.take();
        if let Some(mut hook) = hook {
            hook();
            self.st.lock().unwrap().on_download = Some(hook);
        }
        let mut st = self.st.lock().unwrap();
        if let Some(e) = st.store_down.clone() {
            return Err(e);
        }
        if let Some((left, err)) = st.download_failures.get_mut(url).filter(|f| f.0 > 0) {
            *left -= 1;
            return Err(err.clone());
        }
        st.objects
            .get(url)
            .cloned()
            .ok_or(SyncError::Store { status: 404 })
    }
}

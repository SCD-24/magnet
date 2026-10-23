//! In-process tests: a fake Computer Runtime (rpcs and object store in one) and a temp-dir
//! `/shared`; no docker, no fanotify, no root.

#![allow(clippy::assert_is_empty, clippy::similar_names)]

use std::collections::{BTreeMap, HashMap};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::sync::Mutex;

use guard_proto::computer::v1::{ListSharedChangesResponse, SharedFileChange};
use tokio::sync::mpsc;

use super::*;

const AGENT_A: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAA";
const AGENT_B: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAB";
const UID_A: u32 = 20_001;
const UID_B: u32 = 20_002;

struct StoredFile {
    version: i32,
    bytes: Vec<u8>,
    actor: String,
    seq: u64,
}

#[derive(Default)]
struct State {
    files: BTreeMap<String, StoredFile>,
    objects: HashMap<String, Vec<u8>>,
    /// Every upload as (`x-amz-content-sha256` sent, body).
    uploads: Vec<(String, Vec<u8>)>,
    calls: Vec<String>,
    seq: u64,
    /// Total bytes the user may store; `None` is unlimited.
    quota: Option<i64>,
    /// An error every `put` answers with (a server outage).
    put_error: Option<Code>,
}

/// A Computer Runtime in memory: the five rpcs plus the presigned object store.
#[derive(Default)]
struct Fake {
    st: Mutex<State>,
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

impl Fake {
    /// Another writer (the user, another VM) stores a new version.
    fn server_write(&self, path: &str, content: &str, actor: &str) {
        let mut st = self.st.lock().unwrap();
        let bytes = content.as_bytes().to_vec();
        st.objects
            .insert(format!("mem://{}", sha_hex(&bytes)), bytes.clone());
        st.seq += 1;
        let seq = st.seq;
        let version = st.files.get(path).map_or(1, |f| f.version + 1);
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

    fn uploads(&self) -> Vec<(String, Vec<u8>)> {
        self.st.lock().unwrap().uploads.clone()
    }

    fn calls(&self) -> Vec<String> {
        self.st.lock().unwrap().calls.clone()
    }

    fn clear_calls(&self) {
        self.st.lock().unwrap().calls.clear();
    }

    fn content(&self, path: &str) -> Option<String> {
        let st = self.st.lock().unwrap();
        st.files
            .get(path)
            .map(|f| String::from_utf8(f.bytes.clone()).unwrap())
    }

    fn paths(&self) -> Vec<String> {
        self.st.lock().unwrap().files.keys().cloned().collect()
    }
}

#[async_trait]
impl SharedApi for Fake {
    async fn put(&self, req: PutSharedFileRequest) -> Result<PutSharedFileResponse, SyncError> {
        let mut st = self.st.lock().unwrap();
        st.calls.push(format!("put {} {}", req.path, req.agent_id));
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
        let version = st.files.get(&req.path).map_or(1, |f| f.version + 1);
        let file = StoredFile {
            version,
            bytes,
            actor: req.agent_id,
            seq,
        };
        let out = meta(&req.path, &file);
        st.files.insert(req.path, file);
        Ok(out)
    }

    async fn move_file(&self, req: MoveSharedFileRequest) -> Result<SharedFile, SyncError> {
        let mut st = self.st.lock().unwrap();
        st.calls
            .push(format!("move {}>{} {}", req.from, req.to, req.agent_id));
        let Some(current) = st.files.get(&req.from).map(|f| f.version) else {
            return Err(status(Code::NotFound, "not_found"));
        };
        if st.files.contains_key(&req.to) {
            return Err(status(Code::AlreadyExists, "exists"));
        }
        check(req.expected_version, Some(current))?;
        let mut file = st.files.remove(&req.from).unwrap();
        st.seq += 1;
        file.seq = st.seq;
        file.version += 1;
        file.actor = req.agent_id;
        let out = meta(&req.to, &file);
        st.files.insert(req.to, file);
        Ok(out)
    }

    async fn delete(&self, req: DeleteSharedFileRequest) -> Result<(), SyncError> {
        let mut st = self.st.lock().unwrap();
        st.calls
            .push(format!("delete {} {}", req.path, req.agent_id));
        let Some(current) = st.files.get(&req.path).map(|f| f.version) else {
            return Err(status(Code::NotFound, "not_found"));
        };
        check(req.expected_version, Some(current))?;
        st.files.remove(&req.path);
        Ok(())
    }

    async fn list(
        &self,
        req: ListSharedChangesRequest,
    ) -> Result<ListSharedChangesResponse, SyncError> {
        let mut st = self.st.lock().unwrap();
        st.calls.push(format!("list {}", req.cursor));
        let after: u64 = req.cursor.parse().unwrap_or(0);
        let mut changed: Vec<_> = st.files.iter().filter(|(_, f)| f.seq > after).collect();
        changed.sort_by_key(|(_, f)| f.seq);
        let next = changed.last().map_or(after, |(_, f)| f.seq);
        let changes = changed
            .into_iter()
            .map(|(path, f)| SharedFileChange {
                file: Some(meta(path, f)),
                download_url: format!("mem://{}", sha_hex(&f.bytes)),
            })
            .collect();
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
        self.st
            .lock()
            .unwrap()
            .objects
            .get(url)
            .cloned()
            .ok_or_else(|| SyncError::Transfer("404".into()))
    }
}

struct Agents {
    any: Option<String>,
}

impl AgentResolver for Agents {
    fn agent_for_uid(&self, uid: u32) -> Option<String> {
        match uid {
            UID_A => Some(AGENT_A.into()),
            UID_B => Some(AGENT_B.into()),
            _ => None,
        }
    }

    fn any_agent(&self) -> Option<String> {
        self.any.clone()
    }
}

struct Env {
    dir: tempfile::TempDir,
    fake: Arc<Fake>,
    syncer: Syncer,
    t0: Instant,
}

fn config(dir: &Path) -> SyncConfig {
    let mut cfg = SyncConfig::new("USER".into(), "VM".into());
    cfg.root = dir.join("shared");
    cfg.cursor_path = dir.join("state/shared.cursor");
    cfg
}

fn syncer(cfg: SyncConfig, fake: &Arc<Fake>, any: Option<&str>) -> Syncer {
    Syncer::new(
        cfg,
        fake.clone(),
        fake.clone(),
        Arc::new(Agents {
            any: any.map(Into::into),
        }),
    )
}

fn env() -> Env {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    let syncer = syncer(config(dir.path()), &fake, Some(AGENT_A));
    Env {
        dir,
        fake,
        syncer,
        t0: Instant::now(),
    }
}

impl Env {
    fn path(&self, rel: &str) -> PathBuf {
        self.dir.path().join("shared").join(rel)
    }

    fn write(&self, rel: &str, content: &str) {
        let p = self.path(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, content).unwrap();
    }

    fn read(&self, rel: &str) -> String {
        std::fs::read_to_string(self.path(rel)).unwrap()
    }

    /// Feeds an event at `t0 + at_ms`.
    fn event(&mut self, change: FsChange, uid: Option<u32>, at_ms: u64) {
        let at = self.t0 + Duration::from_millis(at_ms);
        self.syncer.ingest(FsEvent { change, uid }, at);
    }

    async fn flush(&mut self, at_ms: u64) {
        self.syncer
            .flush_due(self.t0 + Duration::from_millis(at_ms))
            .await;
    }

    /// Feeds one event and lets its debounce window close.
    async fn settle(&mut self, change: FsChange, uid: Option<u32>) {
        self.event(change, uid, 0);
        self.flush(500).await;
    }
}

fn written(p: &str) -> FsChange {
    FsChange::Written { path: p.into() }
}

fn deleted(p: &str) -> FsChange {
    FsChange::Deleted { path: p.into() }
}

fn moved(from: &str, to: &str) -> FsChange {
    FsChange::Moved {
        from: from.into(),
        to: to.into(),
    }
}

// ---- upload ----------------------------------------------------------------------------

#[tokio::test]
async fn a_write_is_uploaded_as_the_agent_that_wrote_it() {
    let mut env = env();
    env.write("notes.txt", "hello");
    env.settle(written("notes.txt"), Some(UID_B)).await;
    assert_eq!(
        env.fake.calls(),
        [
            format!("put notes.txt {AGENT_B}"),
            format!("commit notes.txt {AGENT_B}")
        ]
    );
    assert_eq!(env.fake.content("notes.txt").as_deref(), Some("hello"));
    assert_eq!(env.syncer.known("notes.txt").unwrap().version, 1);
}

#[tokio::test]
async fn an_upload_carries_the_sha256_of_its_body() {
    let mut env = env();
    env.write("notes.txt", "hello");
    env.settle(written("notes.txt"), Some(UID_B)).await;
    let uploads = env.fake.uploads();
    assert_eq!(uploads.len(), 1);
    assert_eq!(uploads[0].1, b"hello");
    assert_eq!(uploads[0].0, sha_hex(b"hello"));
}

#[tokio::test]
async fn writes_are_debounced_per_path_for_500_ms() {
    let mut env = env();
    env.write("n.txt", "one");
    env.event(written("n.txt"), Some(UID_A), 0);
    env.write("n.txt", "two");
    env.event(written("n.txt"), Some(UID_A), 400);
    env.flush(500).await;
    assert!(
        env.fake.calls().is_empty(),
        "the window restarted at 400 ms"
    );
    env.write("n.txt", "three");
    env.flush(899).await;
    assert!(env.fake.calls().is_empty());
    env.flush(900).await;
    assert_eq!(env.fake.calls().len(), 2, "one put and one commit");
    assert_eq!(env.fake.content("n.txt").as_deref(), Some("three"));
}

#[tokio::test]
async fn a_second_write_replaces_the_file_at_the_known_version() {
    let mut env = env();
    env.write("a.txt", "one");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.write("a.txt", "two");
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("two"));
    assert_eq!(env.syncer.known("a.txt").unwrap().version, 2);
}

#[tokio::test]
async fn a_writer_without_an_agent_falls_back_to_the_default_agent() {
    let mut env = env();
    env.write("r.txt", "x");
    env.settle(written("r.txt"), Some(0)).await;
    assert_eq!(env.fake.calls()[0], format!("put r.txt {AGENT_A}"));
}

#[tokio::test]
async fn a_write_nobody_can_be_blamed_for_is_not_uploaded() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    let mut s = syncer(config(dir.path()), &fake, None);
    std::fs::write(dir.path().join("shared/x.txt"), "x").unwrap();
    let t0 = Instant::now();
    s.ingest(
        FsEvent {
            change: written("x.txt"),
            uid: Some(0),
        },
        t0,
    );
    s.flush_due(t0 + DEBOUNCE).await;
    assert!(fake.calls().is_empty());
}

#[tokio::test]
async fn a_rename_is_exactly_one_move_rpc_and_a_delete_exactly_one_delete_rpc() {
    let mut env = env();
    env.write("a.txt", "data");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.fake.clear_calls();

    std::fs::rename(env.path("a.txt"), env.path("b.txt")).unwrap();
    env.settle(moved("a.txt", "b.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.calls(), [format!("move a.txt>b.txt {AGENT_A}")]);
    assert_eq!(env.fake.paths(), ["b.txt"]);
    assert_eq!(env.syncer.known("b.txt").unwrap().version, 2);
    assert!(env.syncer.known("a.txt").is_none());
    env.fake.clear_calls();

    std::fs::remove_file(env.path("b.txt")).unwrap();
    env.settle(deleted("b.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.calls(), [format!("delete b.txt {AGENT_A}")]);
    assert!(env.fake.paths().is_empty());
}

#[tokio::test]
async fn renaming_a_directory_moves_each_synced_file_once() {
    let mut env = env();
    for f in ["d/x.txt", "d/y.txt"] {
        env.write(f, f);
        env.settle(written(f), Some(UID_A)).await;
    }
    env.fake.clear_calls();
    std::fs::rename(env.path("d"), env.path("e")).unwrap();
    env.settle(moved("d", "e"), Some(UID_A)).await;
    assert_eq!(
        env.fake.calls(),
        [
            format!("move d/x.txt>e/x.txt {AGENT_A}"),
            format!("move d/y.txt>e/y.txt {AGENT_A}")
        ]
    );
}

#[tokio::test]
async fn deleting_a_file_the_server_never_saw_sends_nothing() {
    let mut env = env();
    env.settle(deleted("ghost.txt"), Some(UID_A)).await;
    assert!(env.fake.calls().is_empty());
}

#[tokio::test]
async fn a_download_is_uploaded_once_under_its_final_name_only() {
    let mut env = env();
    env.write("dl.pdf.crdownload", "par");
    env.event(written("dl.pdf.crdownload"), Some(UID_A), 0);
    env.write("dl.pdf.crdownload", "partial");
    env.event(written("dl.pdf.crdownload"), Some(UID_A), 100);
    env.flush(700).await;
    assert!(
        env.fake.calls().is_empty(),
        "scratch names are never uploaded"
    );

    std::fs::rename(env.path("dl.pdf.crdownload"), env.path("dl.pdf")).unwrap();
    env.event(moved("dl.pdf.crdownload", "dl.pdf"), Some(UID_A), 800);
    env.flush(1300).await;
    assert_eq!(
        env.fake.calls(),
        [
            format!("put dl.pdf {AGENT_A}"),
            format!("commit dl.pdf {AGENT_A}")
        ]
    );
    assert_eq!(env.fake.paths(), ["dl.pdf"]);
}

#[tokio::test]
async fn editor_scratch_files_are_ignored() {
    let mut env = env();
    for name in [
        ".~lock.report.odt#",
        "doc.txt.swp",
        "big.zip.crdownload",
        "d/.~tmp",
    ] {
        env.write(name, "x");
        env.event(written(name), Some(UID_A), 0);
    }
    assert!(env.syncer.next_due().is_none(), "nothing was queued");
    env.flush(1000).await;
    assert!(env.fake.calls().is_empty());
}

// ---- pull ------------------------------------------------------------------------------

#[tokio::test]
async fn a_pulled_change_is_group_writable_and_is_not_uploaded_back() {
    let mut env = env();
    env.fake
        .server_write("docs/a/report.md", "from the user", AGENT_B);
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    assert_eq!(env.read("docs/a/report.md"), "from the user");
    let file = std::fs::metadata(env.path("docs/a/report.md")).unwrap();
    assert_eq!(file.mode() & 0o777, 0o660);
    for dir in ["docs", "docs/a"] {
        let m = std::fs::metadata(env.path(dir)).unwrap();
        assert_eq!(m.mode() & 0o7777, 0o2770, "{dir}");
    }
    env.fake.clear_calls();

    // The kernel reports the daemon's own write like any other; it must not echo back.
    env.settle(written("docs/a/report.md"), Some(0)).await;
    env.settle(moved(".~sync-1", "docs/a/report.md"), Some(0))
        .await;
    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
    assert_eq!(env.syncer.known("docs/a/report.md").unwrap().version, 1);
}

#[tokio::test]
async fn pull_leaves_no_scratch_file_behind() {
    let mut env = env();
    env.fake.server_write("a.txt", "x", AGENT_B);
    env.syncer.pull().await.unwrap();
    let names: Vec<_> = std::fs::read_dir(env.path(""))
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names, ["a.txt"]);
}

#[tokio::test]
async fn the_cursor_is_persisted_and_pulls_resume_from_it() {
    let mut env = env();
    env.fake.server_write("a.txt", "one", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.syncer.cursor(), "1");
    let saved = std::fs::read_to_string(env.dir.path().join("state/shared.cursor")).unwrap();
    assert_eq!(saved, "1");

    let mut again = syncer(config(env.dir.path()), &env.fake, Some(AGENT_A));
    again.load().await;
    assert_eq!(again.cursor(), "1");
    assert_eq!(again.known("a.txt").unwrap().version, 1);
    env.fake.clear_calls();
    assert_eq!(again.pull().await.unwrap(), 0);
    assert_eq!(env.fake.calls(), ["list 1"]);

    env.fake.server_write("b.txt", "two", AGENT_B);
    assert_eq!(again.pull().await.unwrap(), 1);
    assert_eq!(again.cursor(), "2");
}

#[tokio::test]
async fn pull_without_any_agent_on_the_vm_does_nothing() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    fake.server_write("a.txt", "x", AGENT_B);
    let mut s = syncer(config(dir.path()), &fake, None);
    assert_eq!(s.pull().await.unwrap(), 0);
    assert!(fake.calls().is_empty());
}

#[tokio::test]
async fn a_corrupt_download_is_refused_and_the_cursor_stays_put() {
    let mut env = env();
    env.fake.server_write("a.txt", "good", AGENT_B);
    env.fake
        .st
        .lock()
        .unwrap()
        .objects
        .insert(format!("mem://{}", sha_hex(b"good")), b"tampered".to_vec());
    assert!(env.syncer.pull().await.is_err());
    assert_eq!(env.syncer.cursor(), "");
    assert!(!env.path("a.txt").exists());
}

#[tokio::test]
async fn a_server_path_that_escapes_the_root_is_ignored() {
    let mut env = env();
    env.fake.server_write("../evil.txt", "x", AGENT_B);
    env.fake.server_write("ok.txt", "y", AGENT_B);
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    assert!(!env.dir.path().join("evil.txt").exists());
    assert_eq!(env.read("ok.txt"), "y");
}

#[tokio::test]
async fn a_planted_temp_name_symlink_is_never_written_through() {
    let mut env = env();
    let outside = env.dir.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    let target = outside.join("target");
    std::fs::write(&target, "orig").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::os::unix::fs::symlink(&target, env.path(".~sync-1")).unwrap();
    env.fake.server_write("a.txt", "remote", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "orig");
    assert_eq!(std::fs::metadata(&target).unwrap().mode() & 0o777, 0o600);
    assert_eq!(env.read("a.txt"), "remote");
    assert!(std::fs::symlink_metadata(env.path(".~sync-1"))
        .unwrap()
        .file_type()
        .is_symlink());
}

#[tokio::test]
async fn a_symlinked_file_is_not_read_into_a_conflict_copy() {
    let mut env = env();
    env.fake.server_write("report.txt", "v1", AGENT_B);
    env.syncer.pull().await.unwrap();
    let secret = env.dir.path().join("outside/secret");
    std::fs::create_dir_all(secret.parent().unwrap()).unwrap();
    std::fs::write(&secret, "TOPSECRET").unwrap();
    std::fs::remove_file(env.path("report.txt")).unwrap();
    std::os::unix::fs::symlink(&secret, env.path("report.txt")).unwrap();
    env.fake.server_write("report.txt", "v2", AGENT_B);
    env.syncer.pull().await.unwrap();
    for entry in std::fs::read_dir(env.path("")).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        assert!(!name.contains("(conflict"), "conflict copy {name}");
    }
    for p in env.fake.paths() {
        assert!(!p.contains("(conflict"), "uploaded {p}");
        assert_ne!(env.fake.content(&p).as_deref(), Some("TOPSECRET"));
    }
    assert!(std::fs::symlink_metadata(env.path("report.txt"))
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(env.syncer.known("report.txt").unwrap().version, 1);
}

#[tokio::test]
async fn a_symlinked_directory_does_not_redirect_writes() {
    let mut env = env();
    env.fake.server_write("docs/x", "v1", AGENT_B);
    env.syncer.pull().await.unwrap();
    let outside = env.dir.path().join("outside/d");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::remove_dir_all(env.path("docs")).unwrap();
    std::os::unix::fs::symlink(&outside, env.path("docs")).unwrap();
    env.fake.server_write("docs/y", "remote", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert!(!outside.join("y").exists());
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
    assert!(env.syncer.known("docs/y").is_none());
    assert_eq!(env.read("ok.txt"), "fine");
}

#[tokio::test]
async fn a_fifo_at_a_synced_path_is_skipped_without_stalling_the_pull() {
    let mut env = env();
    let fifo =
        std::ffi::CString::new(env.path("pipe").into_os_string().into_encoded_bytes()).unwrap();
    // SAFETY: `fifo` is a valid NUL-terminated path that outlives the call.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    env.fake.server_write("pipe", "remote", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert!(env.syncer.known("pipe").is_none());
    assert_eq!(env.read("ok.txt"), "fine");
}

#[tokio::test]
async fn poc_skipped_remote_version_is_silently_overwritten() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    let outside = env.dir.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("t"), "outside").unwrap();
    std::fs::remove_file(env.path("f.txt")).unwrap();
    std::os::unix::fs::symlink(outside.join("t"), env.path("f.txt")).unwrap();
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.syncer.pull().await.unwrap();
    std::fs::remove_file(env.path("f.txt")).unwrap();
    env.write("f.txt", "mine");
    env.settle(written("f.txt"), Some(UID_A)).await;

    assert_eq!(
        env.fake.content("f.txt").as_deref(),
        Some("v2"),
        "the version this VM never applied survives"
    );
    let copy = format!("f (conflict {}).txt", handle_of(AGENT_A));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("mine"));
    assert_eq!(
        std::fs::read_to_string(outside.join("t")).unwrap(),
        "outside"
    );
}

#[tokio::test]
async fn a_skipped_remote_version_survives_a_daemon_restart() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    std::fs::remove_file(env.path("f.txt")).unwrap();
    std::fs::create_dir(env.path("f.txt")).unwrap();
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.syncer.pull().await.unwrap();

    env.syncer = syncer(config(env.dir.path()), &env.fake, Some(AGENT_A));
    env.syncer.load().await;
    std::fs::remove_dir(env.path("f.txt")).unwrap();
    env.write("f.txt", "mine");
    env.settle(written("f.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.content("f.txt").as_deref(), Some("v2"));
    let copy = format!("f (conflict {}).txt", handle_of(AGENT_A));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("mine"));
}

#[tokio::test]
async fn a_skipped_remote_version_deleted_since_lets_the_local_file_be_created() {
    let mut env = env();
    std::fs::create_dir(env.path("f.txt")).unwrap();
    env.fake.server_write("f.txt", "remote", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.st.lock().unwrap().files.remove("f.txt");
    std::fs::remove_dir(env.path("f.txt")).unwrap();
    env.write("f.txt", "mine");
    env.settle(written("f.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.content("f.txt").as_deref(), Some("mine"));
    assert_eq!(env.fake.paths(), ["f.txt"], "no conflict copy needed");
}

#[tokio::test]
async fn a_blocked_conflict_name_does_not_lose_the_remote_version() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    let copy = format!("f (conflict {}).txt", handle_of(AGENT_A));
    std::fs::create_dir(env.path(&copy)).unwrap();
    env.write("f.txt", "mine");
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.settle(written("f.txt"), Some(UID_A)).await;

    assert_eq!(env.fake.content("f.txt").as_deref(), Some("v2"));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("mine"));
    assert_eq!(env.read("f.txt"), "v2");
    assert!(
        env.path(&copy).is_dir(),
        "the agent's directory is left alone"
    );
}

#[tokio::test]
async fn a_directory_at_a_synced_path_is_skipped_without_stalling_the_pull() {
    let mut env = env();
    env.fake.server_write("a.txt", "v1", AGENT_B);
    env.syncer.pull().await.unwrap();
    std::fs::remove_file(env.path("a.txt")).unwrap();
    std::fs::create_dir(env.path("a.txt")).unwrap();
    env.fake.server_write("a.txt", "v2", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert!(env.path("a.txt").is_dir());
    assert_eq!(env.syncer.known("a.txt").unwrap().version, 1);
}

#[tokio::test]
async fn a_too_long_conflict_name_does_not_stall_the_pull() {
    let mut env = env();
    // 250 bytes fit a name; the conflict copy's 268 do not.
    let name = format!("{}.txt", "n".repeat(246));
    env.write(&name, "mine");
    env.fake.server_write(&name, "theirs", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.server_write("later.txt", "later", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert_eq!(env.read("later.txt"), "later");
    assert_eq!(env.read(&name), "mine", "the local edit is kept in place");
    assert_eq!(env.syncer.diverged.get(&name).map(|d| d.version), Some(1));
    assert_eq!(env.fake.content(&name).as_deref(), Some("theirs"));
}

#[tokio::test]
async fn a_conflict_copy_too_large_for_the_server_does_not_stall_the_pull() {
    let mut env = env();
    env.write("big.bin", "v1");
    env.settle(written("big.bin"), Some(UID_A)).await;
    let size = 101 * 1024 * 1024;
    std::fs::write(env.path("big.bin"), vec![b'x'; size]).unwrap();
    env.fake.server_write("big.bin", "theirs", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.server_write("later.txt", "later", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert_eq!(env.read("later.txt"), "later");
    let len = std::fs::metadata(env.path("big.bin")).unwrap().len();
    assert_eq!(
        len,
        u64::try_from(size).unwrap(),
        "the local edit is kept in place"
    );
    assert_eq!(
        env.syncer.diverged.get("big.bin").map(|d| d.version),
        Some(2)
    );
    assert_eq!(env.fake.content("big.bin").as_deref(), Some("theirs"));
    assert!(
        !env.fake.calls().iter().any(|c| c.contains("(conflict")),
        "an oversized copy is never sent: {:?}",
        env.fake.calls()
    );
}

#[tokio::test]
async fn no_free_conflict_copy_name_does_not_stall_the_pull() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    let h = handle_of(AGENT_A);
    for n in 1..=COPY_NAMES {
        let tag = if n == 1 {
            h.clone()
        } else {
            format!("{h} {n}")
        };
        let copy = conflict_name("f.txt", &tag);
        std::fs::create_dir_all(env.path(&copy)).unwrap();
        env.fake.server_write(&copy, "x", AGENT_B);
    }
    env.syncer.pull().await.unwrap();
    env.write("f.txt", "mine");
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    env.fake.server_write("later.txt", "later", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert_eq!(env.read("later.txt"), "later");
    assert_eq!(env.read("f.txt"), "mine");
    assert_eq!(env.syncer.diverged.get("f.txt").map(|d| d.version), Some(2));
    assert_eq!(env.fake.content("f.txt").as_deref(), Some("v2"));
}

#[tokio::test]
async fn a_conflict_copy_over_quota_does_not_stall_the_pull() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    env.write("f.txt", "a much longer local edit");
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.fake.st.lock().unwrap().quota = Some(8);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert_eq!(env.read("f.txt"), "a much longer local edit");
    assert_eq!(env.syncer.diverged.get("f.txt").map(|d| d.version), Some(2));
}

#[tokio::test]
async fn a_conflict_copy_hitting_an_outage_stops_the_pull_for_a_retry() {
    let mut env = env();
    env.write("f.txt", "v1");
    env.settle(written("f.txt"), Some(UID_A)).await;
    let cursor = env.syncer.cursor().to_string();
    env.write("f.txt", "mine");
    env.fake.server_write("f.txt", "v2", AGENT_B);
    env.fake.st.lock().unwrap().put_error = Some(Code::Unavailable);
    assert!(env.syncer.pull().await.is_err());
    assert_eq!(env.syncer.cursor(), cursor);
    assert!(env.syncer.diverged.is_empty());
    assert_eq!(env.read("f.txt"), "mine");

    env.fake.st.lock().unwrap().put_error = None;
    env.syncer.pull().await.unwrap();
    let copy = format!("f (conflict {}).txt", handle_of(AGENT_A));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("mine"));
    assert_eq!(env.read("f.txt"), "v2");
}

#[tokio::test]
async fn a_move_onto_a_diverged_path_clears_it() {
    let mut env = env();
    env.fake.server_write("b.txt", "remote", AGENT_B);
    std::fs::create_dir(env.path("b.txt")).unwrap();
    env.syncer.pull().await.unwrap();
    assert!(env.syncer.diverged.contains_key("b.txt"));
    env.fake.st.lock().unwrap().files.remove("b.txt");
    std::fs::remove_dir(env.path("b.txt")).unwrap();
    env.write("a.txt", "A");
    env.settle(written("a.txt"), Some(UID_A)).await;
    std::fs::rename(env.path("a.txt"), env.path("b.txt")).unwrap();
    env.settle(moved("a.txt", "b.txt"), Some(UID_A)).await;
    assert!(!env.syncer.diverged.contains_key("b.txt"));
    env.write("b.txt", "edited");
    env.settle(written("b.txt"), Some(UID_A)).await;
    env.syncer.pull().await.unwrap();
    assert_eq!(env.fake.content("b.txt").as_deref(), Some("edited"));
    assert_eq!(env.read("b.txt"), "edited");
    assert_eq!(env.fake.paths(), ["b.txt"], "no conflict copy");
}

#[tokio::test]
async fn a_move_onto_a_diverged_path_whose_copy_is_refused_keeps_the_old_name() {
    let mut env = env();
    env.fake.server_write("b.txt", "remote", AGENT_B);
    std::fs::create_dir(env.path("b.txt")).unwrap();
    env.syncer.pull().await.unwrap();
    assert!(env.syncer.diverged.contains_key("b.txt"));
    std::fs::remove_dir(env.path("b.txt")).unwrap();
    env.write("a.txt", "A");
    env.settle(written("a.txt"), Some(UID_A)).await;
    // Room for what is stored (7 bytes), none for a conflict copy of a.txt.
    env.fake.st.lock().unwrap().quota = Some(7);
    std::fs::rename(env.path("a.txt"), env.path("b.txt")).unwrap();
    env.settle(moved("a.txt", "b.txt"), Some(UID_A)).await;

    assert_eq!(
        env.fake.content("a.txt").as_deref(),
        Some("A"),
        "the renamed content stays on the server under its old name"
    );
    assert_eq!(env.fake.content("b.txt").as_deref(), Some("remote"));
    assert!(
        !env.fake.calls().iter().any(|c| c.starts_with("delete ")),
        "nothing deleted: {:?}",
        env.fake.calls()
    );
    assert!(env.syncer.known("a.txt").is_some());
    assert!(env.syncer.diverged.contains_key("b.txt"));
    assert_eq!(env.read("b.txt"), "A");
}

#[tokio::test]
async fn a_huge_local_file_is_not_read_and_the_remote_version_is_kept_as_diverged() {
    let mut env = env();
    env.write("big.bin", "v1");
    env.settle(written("big.bin"), Some(UID_A)).await;
    let huge = 50 * 1024 * 1024 * 1024;
    std::fs::OpenOptions::new()
        .write(true)
        .open(env.path("big.bin"))
        .unwrap()
        .set_len(huge)
        .unwrap();
    env.fake.server_write("big.bin", "theirs", AGENT_B);
    env.fake.server_write("ok.txt", "fine", AGENT_B);
    env.syncer.pull().await.unwrap();
    assert_eq!(env.read("ok.txt"), "fine");
    assert_eq!(
        std::fs::metadata(env.path("big.bin")).unwrap().len(),
        huge,
        "the local file is left untouched"
    );
    assert_eq!(
        env.syncer.diverged.get("big.bin").map(|d| d.version),
        Some(2)
    );
    assert_eq!(env.fake.content("big.bin").as_deref(), Some("theirs"));
}

#[tokio::test]
async fn a_failed_state_write_leaves_no_temp_file() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("state");
    std::fs::create_dir_all(target.join("in-the-way")).unwrap();
    assert!(write_atomic(&target, b"x").await.is_err());
    assert!(!dir.path().join("state.tmp").exists());
}

#[tokio::test]
async fn state_files_are_replaced_without_leftover_temp_files() {
    let mut env = env();
    env.fake.server_write("a.txt", "v1", AGENT_B);
    env.syncer.pull().await.unwrap();
    let mut names: Vec<_> = std::fs::read_dir(env.dir.path().join("state"))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert_eq!(names, ["shared.cursor", "shared.diverged", "shared.index"]);
}

#[tokio::test]
async fn a_synced_file_replaced_by_a_symlink_is_not_uploaded_through_it() {
    let mut env = env();
    env.write("a.txt", "v1");
    env.settle(written("a.txt"), Some(UID_A)).await;
    let secret = env.dir.path().join("outside/secret");
    std::fs::create_dir_all(secret.parent().unwrap()).unwrap();
    std::fs::write(&secret, "TOPSECRET").unwrap();
    std::fs::remove_file(env.path("a.txt")).unwrap();
    std::os::unix::fs::symlink(&secret, env.path("a.txt")).unwrap();
    env.fake.clear_calls();
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert!(env.fake.calls().is_empty(), "{:?}", env.fake.calls());
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("v1"));
}

// ---- conflicts -------------------------------------------------------------------------

#[tokio::test]
async fn a_losing_local_edit_is_kept_as_a_conflict_copy_and_both_versions_are_stored() {
    let mut env = env();
    env.write("doc.txt", "v1");
    env.settle(written("doc.txt"), Some(UID_A)).await;
    // Meanwhile the user (or another VM) wrote version 2.
    env.fake.server_write("doc.txt", "server v2", AGENT_B);
    // This VM edits its copy of version 1.
    env.write("doc.txt", "local edit");
    env.fake.clear_calls();
    env.settle(written("doc.txt"), Some(UID_A)).await;

    let copy = format!("doc (conflict {}).txt", handle_of(AGENT_A));
    assert_eq!(env.read("doc.txt"), "server v2", "the higher version wins");
    assert_eq!(env.read(&copy), "local edit", "the losing copy is kept");
    assert_eq!(env.fake.content("doc.txt").as_deref(), Some("server v2"));
    assert_eq!(env.fake.content(&copy).as_deref(), Some("local edit"));
    assert_eq!(env.syncer.known("doc.txt").unwrap().version, 2);
    assert_eq!(env.syncer.known(&copy).unwrap().version, 1);
    let mode = std::fs::metadata(env.path(&copy)).unwrap().mode() & 0o777;
    assert_eq!(mode, 0o660);
}

#[tokio::test]
async fn a_pull_over_unsynced_local_edits_keeps_them_as_a_conflict_copy() {
    let mut env = env();
    env.write("plan.md", "mine");
    env.fake.server_write("plan.md", "theirs", AGENT_B);
    assert_eq!(env.syncer.pull().await.unwrap(), 1);
    let copy = format!("plan (conflict {}).md", handle_of(AGENT_A));
    assert_eq!(env.read("plan.md"), "theirs");
    assert_eq!(env.read(&copy), "mine");
    assert_eq!(env.fake.content(&copy).as_deref(), Some("mine"));
}

#[tokio::test]
async fn a_stale_view_with_nothing_newer_on_the_server_lets_the_write_win() {
    let mut env = env();
    // The index is lost (say, a fresh disk) while the server still holds the file.
    env.fake.server_write("a.txt", "old", AGENT_B);
    env.syncer.cursor = "1".into();
    env.write("a.txt", "new");
    env.settle(written("a.txt"), Some(UID_A)).await;
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("new"));
    assert_eq!(env.read("a.txt"), "new");
}

#[tokio::test]
async fn deleting_a_file_the_server_changed_meanwhile_restores_the_newer_version() {
    let mut env = env();
    env.write("a.txt", "one");
    env.settle(written("a.txt"), Some(UID_A)).await;
    env.fake.server_write("a.txt", "two", AGENT_B);
    std::fs::remove_file(env.path("a.txt")).unwrap();
    env.settle(deleted("a.txt"), Some(UID_A)).await;
    assert_eq!(env.read("a.txt"), "two");
    assert_eq!(env.fake.content("a.txt").as_deref(), Some("two"));
}

// ---- pieces ----------------------------------------------------------------------------

#[test]
fn conflict_names_keep_the_directory_and_extension() {
    assert_eq!(
        conflict_name("doc.txt", "ab12cd"),
        "doc (conflict ab12cd).txt"
    );
    assert_eq!(
        conflict_name("d/e/a.tar.gz", "h"),
        "d/e/a.tar (conflict h).gz"
    );
    assert_eq!(conflict_name("README", "h"), "README (conflict h)");
    assert_eq!(conflict_name(".bashrc", "h"), ".bashrc (conflict h)");
    assert_eq!(handle_of(AGENT_A), "9g5faa");
}

#[test]
fn scratch_names_are_recognised() {
    for n in [
        ".~lock.a#",
        "a.swp",
        "a.crdownload",
        "d/.~x/y",
        "x.crdownload/y",
    ] {
        assert!(is_ignored(n), "{n}");
    }
    for n in ["a.txt", "swp", "d/crdownload", "~backup"] {
        assert!(!is_ignored(n), "{n}");
    }
}

#[test]
fn renames_to_and_from_scratch_names_become_writes_and_deletes() {
    assert_eq!(
        normalize(moved("a.crdownload", "a.pdf")),
        Some(written("a.pdf"))
    );
    assert_eq!(
        normalize(moved("a.txt", "a.txt.swp")),
        Some(deleted("a.txt"))
    );
    assert_eq!(normalize(moved("a.swp", "b.swp")), None);
    assert_eq!(normalize(moved("a", "b")), Some(moved("a", "b")));
    assert_eq!(normalize(deleted("x.swp")), None);
}

#[test]
fn the_debouncer_folds_a_write_then_rename_into_one_write_of_the_new_name() {
    let t0 = Instant::now();
    let mut d = Debouncer::new(DEBOUNCE);
    d.push(
        FsEvent {
            change: written("a.txt"),
            uid: Some(1),
        },
        t0,
    );
    d.push(
        FsEvent {
            change: moved("a.txt", "b.txt"),
            uid: Some(2),
        },
        t0 + Duration::from_millis(10),
    );
    let due = d.take_due(t0 + Duration::from_secs(2));
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].event.change, written("b.txt"));
    assert_eq!(due[0].event.uid, Some(1), "the writer keeps the credit");
    assert!(d.is_empty());
}

#[test]
fn a_write_after_a_rename_keeps_both() {
    let t0 = Instant::now();
    let mut d = Debouncer::new(DEBOUNCE);
    d.push(
        FsEvent {
            change: moved("a", "b"),
            uid: None,
        },
        t0,
    );
    d.push(
        FsEvent {
            change: written("b"),
            uid: None,
        },
        t0 + Duration::from_millis(5),
    );
    let due = d.take_due(t0 + Duration::from_secs(1));
    assert_eq!(due.len(), 1);
    assert!(due[0].also_write);
    assert_eq!(due[0].event.change, moved("a", "b"));
}

#[test]
fn a_delete_supersedes_a_pending_write() {
    let t0 = Instant::now();
    let mut d = Debouncer::new(DEBOUNCE);
    d.push(
        FsEvent {
            change: written("a"),
            uid: None,
        },
        t0,
    );
    d.push(
        FsEvent {
            change: deleted("a"),
            uid: None,
        },
        t0,
    );
    let due = d.take_due(t0 + DEBOUNCE);
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].event.change, deleted("a"));
}

#[test]
fn wake_is_a_wall_clock_jump() {
    let now = SystemTime::now();
    assert!(!woke_up(now, now + Duration::from_secs(1), WAKE_GAP));
    assert!(woke_up(now, now + Duration::from_secs(600), WAKE_GAP));
    assert!(
        !woke_up(now + Duration::from_secs(5), now, WAKE_GAP),
        "clock went back"
    );
}

#[test]
fn the_passwd_resolver_maps_agent_users_in_the_agent_uid_range() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("passwd");
    std::fs::write(
        &file,
        "root:x:0:0:root:/root:/bin/bash\n\
         agent-01arz3ndektsv4rrffq69g5faa:x:20001:20001::/home/a:/bin/bash\n\
         agent-01arz3ndektsv4rrffq69g5fab:x:20002:20002::/home/b:/bin/bash\n\
         agent-01arz3ndektsv4rrffq69g5fac:x:5:5::/home/c:/bin/bash\n\
         agent-nonsense:x:20003:20003::/home/d:/bin/bash\n",
    )
    .unwrap();
    let r = PasswdResolver::new(&file);
    assert_eq!(r.agent_for_uid(20_001).as_deref(), Some(AGENT_A));
    assert_eq!(r.agent_for_uid(20_002).as_deref(), Some(AGENT_B));
    assert_eq!(r.agent_for_uid(0), None);
    assert_eq!(r.agent_for_uid(5), None);
    assert_eq!(r.agent_for_uid(20_003), None);
    assert_eq!(r.any_agent().as_deref(), Some(AGENT_A));
}

// ---- the loop --------------------------------------------------------------------------

#[tokio::test]
async fn run_pulls_on_start_then_uploads_debounced_local_writes_until_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    fake.server_write("welcome.txt", "hi", AGENT_B);
    let mut cfg = config(dir.path());
    cfg.debounce = Duration::from_millis(20);
    let s = syncer(cfg, &fake, Some(AGENT_A));

    let (tx, rx) = mpsc::channel(8);
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let task = tokio::spawn(s.run(rx, async move {
        let _ = stopped.await;
    }));

    std::fs::write(dir.path().join("shared/new.txt"), "fresh").unwrap();
    tx.send(FsEvent {
        change: written("new.txt"),
        uid: Some(UID_A),
    })
    .await
    .unwrap();
    for _ in 0..100 {
        if fake.content("new.txt").is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(fake.content("new.txt").as_deref(), Some("fresh"));
    assert_eq!(
        std::fs::read_to_string(dir.path().join("shared/welcome.txt")).unwrap(),
        "hi"
    );
    stop.send(()).unwrap();
    task.await.unwrap();
    assert_eq!(fake.calls()[0], "list ");
}

#[tokio::test]
async fn run_flushes_events_still_debouncing_when_the_source_closes() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("shared")).unwrap();
    let fake = Arc::new(Fake::default());
    let s = syncer(config(dir.path()), &fake, Some(AGENT_A));
    std::fs::write(dir.path().join("shared/last.txt"), "bye").unwrap();
    let (tx, rx) = mpsc::channel(8);
    tx.send(FsEvent {
        change: written("last.txt"),
        uid: Some(UID_A),
    })
    .await
    .unwrap();
    drop(tx);
    s.run(rx, std::future::pending()).await;
    assert_eq!(fake.content("last.txt").as_deref(), Some("bye"));
}

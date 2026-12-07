mod access;
mod scope;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use async_trait::async_trait;

use super::*;
use crate::clock::FakeClock;
use crate::machine::VmKind;
use crate::memory::MemStore;
use crate::settings::{Change, SettingsStore};
use crate::store::{NewVm, VmKey};

const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/// Live files and tombstones, at most one entry per path, each with its feed `seq`, the
/// object keys released so far (what `computer.shared_object_release` records in Postgres) and
/// the room memberships.
#[derive(Default)]
struct Mem(
    Mutex<Vec<super::Change>>,
    Mutex<Vec<String>>,
    crate::files::MemRooms,
);

impl Mem {
    /// Records that a row stopped referring to `key`, as the Postgres store does in the
    /// transaction of the change.
    fn release(&self, key: &str) {
        self.1.lock().unwrap().push(key.to_string());
    }

    /// Every key released so far, in order.
    fn released(&self) -> Vec<String> {
        self.1.lock().unwrap().clone()
    }

    /// Appends `file` at the next `seq`, replacing whatever entry its path had.
    fn record(&self, file: SharedFile, deleted: bool) {
        let mut all = self.0.lock().unwrap();
        let seq = all.iter().map(|c| c.seq).max().unwrap_or(0) + 1;
        all.retain(|c| c.file.path != file.path);
        all.push(super::Change { file, deleted, seq });
    }

    fn live(&self, path: &str) -> Option<SharedFile> {
        let all = self.0.lock().unwrap();
        all.iter()
            .find(|c| !c.deleted && c.file.path == path)
            .map(|c| c.file.clone())
    }

    /// The version a write at `path` gets: `base`, or past the tombstone left there, as in
    /// Postgres (migration 0059).
    fn next_version(&self, path: &str, base: i32) -> i32 {
        let all = self.0.lock().unwrap();
        let tombstone = all
            .iter()
            .find(|c| c.deleted && c.file.path == path)
            .map_or(0, |c| c.file.version + 1);
        base.max(tombstone)
    }

    /// Replaces the live file at `file.path` by its tombstone.
    fn bury(&self, file: &SharedFile) {
        let tombstone = SharedFile {
            id: String::new(),
            path: file.path.clone(),
            object_key: String::new(),
            size_bytes: 0,
            content_type: DEFAULT_CONTENT_TYPE.into(),
            sha256: file.sha256.clone(),
            version: file.version,
            updated_by: String::new(),
            updated_at_micros: 1,
        };
        self.record(tombstone, true);
    }
}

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
        let all = self.0.lock().unwrap();
        let files: Vec<_> = all.iter().filter(|c| !c.deleted).map(|c| &c.file).collect();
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
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<SharedFile, SharedError> {
        self.check_write(&c.user_id, &file.path, file.size_bytes, expected, quota)
            .await?;
        let key = object_key(&c.user_id, &c.agent_id, &file.sha256);
        ensure_object(objects, &key, file.size_bytes, now).await?;
        let before = self.live(&file.path);
        if let Some(old) = before.as_ref().filter(|f| f.object_key != key) {
            self.release(&old.object_key);
        }
        let base = before.map_or(1, |f| f.version + 1);
        let version = self.next_version(&file.path, base);
        let row = SharedFile {
            id: format!("id{}", self.0.lock().unwrap().len()),
            path: file.path.clone(),
            object_key: object_key(&c.user_id, &c.agent_id, &file.sha256),
            size_bytes: file.size_bytes,
            content_type: file.content_type.clone(),
            sha256: file.sha256.clone(),
            version,
            updated_by: c.actor(),
            updated_at_micros: 1,
        };
        self.record(row.clone(), false);
        Ok(row)
    }

    async fn rename(
        &self,
        c: &Caller,
        from: &str,
        to: &str,
        expected: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        let source = self.live(from).ok_or(SharedError::NotFound)?;
        check_version(expected, Some(source.version))?;
        if self.live(to).is_some() {
            return Err(SharedError::Exists);
        }
        let row = SharedFile {
            path: to.into(),
            version: self.next_version(to, source.version + 1),
            updated_by: c.actor(),
            ..source.clone()
        };
        // As in Postgres: the moved row is stamped first, then the old path's tombstone.
        self.record(row.clone(), false);
        self.bury(&source);
        Ok(row)
    }

    async fn remove(
        &self,
        _: &Caller,
        path: &str,
        expected: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        let current = self.live(path).ok_or(SharedError::NotFound)?;
        check_version(expected, Some(current.version))?;
        self.release(&current.object_key);
        self.bury(&current);
        Ok(current)
    }

    async fn changes(
        &self,
        _: &str,
        after: &Cursor,
        limit: i64,
    ) -> Result<Vec<super::Change>, SharedError> {
        let mut page: Vec<_> = self
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.seq > after.seq)
            .cloned()
            .collect();
        page.sort_by_key(|c| c.seq);
        page.truncate(usize::try_from(limit).unwrap_or(0));
        Ok(page)
    }
}

/// Only [`AGENT`] has uploaded: every object under its prefix has this size, no other exists.
struct Objects(Option<i64>);

#[async_trait]
impl ObjectStore for Objects {
    fn put_url(&self, key: &str, sha256: &str, size: i64, now: i64) -> Result<String, String> {
        Ok(format!("put:{key}:{sha256}:{size}:{now}"))
    }
    fn get_url(&self, key: &str, now: i64) -> String {
        format!("get:{key}:{now}")
    }
    async fn size(&self, key: &str, _: i64) -> Result<Option<i64>, String> {
        Ok(self
            .0
            .filter(|_| key.starts_with(&format!("shared/{USER}/{AGENT}/"))))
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
            ..Change::default()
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
                shared_enabled: false,
                start_until: 0,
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
    assert_eq!(up.object_key, format!("shared/{USER}/{AGENT}/{SHA}"));
    assert_eq!(
        up.url,
        format!("put:shared/{USER}/{AGENT}/{SHA}:{SHA}:10:1000")
    );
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
async fn commit_finds_only_the_calling_agents_upload() {
    let f = fixture(VmKind::Shared, Some(10), 100).await;
    let other = "01ARZ3NDEKTSV4RRFFQ69G5FB0";
    f.vms.add_agent(USER, other);
    let vm = f
        .vms
        .get_by_id(USER, &f.caller.vm_id)
        .await
        .unwrap()
        .unwrap();
    f.vms.open_desktop(&vm, other).await.unwrap();
    let theirs = Caller {
        agent_id: other.into(),
        ..f.caller.clone()
    };
    // The same bytes uploaded by AGENT live under AGENT's key, not the other agent's.
    let up = f
        .svc
        .put(&theirs, "a.txt", SHA, 10, "", None)
        .await
        .unwrap();
    assert_eq!(up.object_key, format!("shared/{USER}/{other}/{SHA}"));
    let err = f
        .svc
        .commit(&theirs, "a.txt", SHA, 10, "", None)
        .await
        .unwrap_err();
    assert_eq!(err, SharedError::ObjectMissing);
    let file = f
        .svc
        .commit(&f.caller, "a.txt", SHA, 10, "", None)
        .await
        .unwrap();
    assert_eq!(file.object_key, format!("shared/{USER}/{AGENT}/{SHA}"));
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

/// An object that exists for the first `present` probes and is gone afterwards, as if a sweep
/// removed it between the service's early check and the store's check under the user lock.
struct Vanishing {
    probes: AtomicUsize,
    present: usize,
}

#[async_trait]
impl ObjectStore for Vanishing {
    fn put_url(&self, _: &str, _: &str, _: i64, _: i64) -> Result<String, String> {
        Err("unused".into())
    }
    fn get_url(&self, key: &str, _: i64) -> String {
        key.into()
    }
    async fn size(&self, _: &str, _: i64) -> Result<Option<i64>, String> {
        let n = self.probes.fetch_add(1, Ordering::SeqCst);
        Ok((n < self.present).then_some(10))
    }
}

#[tokio::test]
async fn commit_rechecks_the_object_in_the_store_and_writes_no_row_when_it_vanished() {
    for (present, committed) in [(2, true), (1, false)] {
        let mut f = fixture(VmKind::Shared, None, 100).await;
        let objects = Arc::new(Vanishing {
            probes: AtomicUsize::new(0),
            present,
        });
        f.svc = SharedFiles::new(
            f.vms.clone(),
            f.store.clone(),
            Some(objects as Arc<dyn ObjectStore>),
            Arc::new(FakeClock::new(1_000)),
            100,
        );
        let result = f.svc.commit(&f.caller, "a.txt", SHA, 10, "", None).await;
        assert_eq!(result.is_ok(), committed, "present for {present} probes");
        if !committed {
            assert_eq!(result.unwrap_err(), SharedError::ObjectMissing);
        }
        assert_eq!(f.store.live("a.txt").is_some(), committed);
    }
}

/// #1430 step 2: the key a VM overwrite-commit or a VM delete drops is recorded as released, and
/// the key of a change that drops nothing is not. The Mem store mirrors `PgStore`, whose
/// `tests/shared` case checks the real `computer.shared_object_release` rows.
#[tokio::test]
async fn overwrite_commit_and_remove_release_the_dropped_object_key() {
    let f = fixture(VmKind::Shared, Some(10), 100).await;
    let (c, other) = (&f.caller, "b".repeat(64));
    let key = |sha: &str| format!("shared/{USER}/{AGENT}/{sha}");
    f.svc.commit(c, "a.txt", SHA, 10, "", None).await.unwrap();
    assert_eq!(
        f.store.released(),
        Vec::<String>::new(),
        "a create drops nothing"
    );
    f.svc.commit(c, "a.txt", SHA, 10, "", None).await.unwrap();
    assert_eq!(
        f.store.released(),
        Vec::<String>::new(),
        "the same bytes again keep the same key"
    );
    f.svc
        .commit(c, "a.txt", &other, 10, "", None)
        .await
        .unwrap();
    assert_eq!(
        f.store.released(),
        vec![key(SHA)],
        "an overwrite releases the old key"
    );
    f.svc.delete(c, "a.txt", None).await.unwrap();
    assert_eq!(f.store.released(), vec![key(SHA), key(other.as_str())]);
    assert_eq!(
        f.svc.delete(c, "a.txt", None).await.unwrap_err(),
        SharedError::NotFound
    );
    assert_eq!(
        f.store.released().len(),
        2,
        "a refused delete releases nothing"
    );
}

mod access;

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
            object_key: object_key(&c.user_id, &c.agent_id, &file.sha256),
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

    async fn remove(&self, _: &Caller, _: &str, _: Option<i32>) -> Result<SharedFile, SharedError> {
        Err(SharedError::NotFound)
    }

    async fn changes(&self, _: &str, _: &Cursor, _: i64) -> Result<Vec<SharedFile>, SharedError> {
        Ok(self.0.lock().unwrap().clone())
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

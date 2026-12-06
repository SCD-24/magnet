use std::sync::atomic::{AtomicBool, Ordering};

use computer_runtime::files::{FileActions, FileStore, FileWrite};
use computer_runtime::presign::object_key;
use computer_runtime::shared::ObjectStore;
use computer_runtime::shared::{
    key_belongs_to, sweep_releases, BucketVersioning, Caller, Discarded, ReleaseStore, SharedError,
    SweepLimits, RELEASE_WINDOW_SECS,
};

use super::*;

impl Env {
    /// Seeds `path` of `user` pointing at `object_key`, as the platform API's upload does.
    pub(super) async fn file_row(&self, user: &str, path: &str, object_key: &str) {
        let mut tx = scoped(&self.admin, "computer_service", user).await;
        sqlx::query(
            "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, \
             content_type, sha256, updated_by, created_at, updated_at) \
             VALUES ($1::text, $2::text, $3, $4, 4, 'text/plain', $5, 'user', \
             clock_timestamp(), clock_timestamp())",
        )
        .bind(ulid())
        .bind(user)
        .bind(path)
        .bind(object_key)
        .bind("ab".repeat(32))
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }
}

fn caller(user: &str, agent: &str) -> Caller {
    Caller {
        user_id: user.into(),
        vm_id: ulid(),
        agent_id: agent.into(),
    }
}

fn overwrite(path: &str, object_key: String) -> FileWrite {
    FileWrite {
        path: path.into(),
        folder: "agents/".into(),
        object_key,
        sha256: "cd".repeat(32),
        size_bytes: 4,
        content_type: "text/plain".into(),
        expected_version: None,
        folder_quota: 1_000_000,
        user_quota: 1_000_000,
    }
}

#[tokio::test]
async fn content_addressed_objects_are_never_discarded_inline() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let who = caller(&user, &agents[0]);
    let cas = object_key(&user, &agents[0], &"ab".repeat(32));
    e.file_row(&user, "agents/a/w.md", &cas).await;
    e.file_row(&user, "agents/a/r.md", &cas.replace("ab", "ef"))
        .await;

    let written = e
        .store
        .write(
            &who,
            &overwrite("agents/a/w.md", format!("shared/{user}/{}", ulid())),
        )
        .await
        .unwrap();
    assert_eq!(
        written.discard, None,
        "an overwrite keeps the content-addressed object"
    );

    let cas = cas.replace("ab", "ef");
    let removed = e.store.remove(&who, "agents/a/r.md", None).await.unwrap();
    assert_eq!(removed.file.object_key, cas);
    assert_eq!(
        removed.discard, None,
        "a delete keeps the content-addressed object"
    );
}

#[tokio::test]
async fn per_row_objects_are_still_discarded_when_unused() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let who = caller(&user, &agents[0]);
    let (old, gone) = (
        format!("shared/{user}/{}", ulid()),
        format!("shared/{user}/{}", ulid()),
    );
    e.file_row(&user, "agents/a/w.md", &old).await;
    e.file_row(&user, "agents/a/r.md", &gone).await;

    let written = e
        .store
        .write(
            &who,
            &overwrite("agents/a/w.md", format!("shared/{user}/{}", ulid())),
        )
        .await
        .unwrap();
    assert_eq!(written.discard, Some(old));
    let removed = e.store.remove(&who, "agents/a/r.md", None).await.unwrap();
    assert_eq!(removed.discard, Some(gone));
}

/// Object keys `user` released, oldest first (read as `computer_service`, which writes them).
async fn released(e: &Env, user: &str) -> Vec<String> {
    let mut tx = scoped(&e.admin, "computer_service", user).await;
    let keys: Vec<String> = sqlx::query_scalar(
        "SELECT object_key FROM computer.shared_object_release \
         WHERE user_id = $1::text ORDER BY released_at, object_key",
    )
    .bind(user)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    keys
}

#[tokio::test]
async fn an_overwrite_and_a_delete_record_a_release_even_for_kept_objects() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let who = caller(&user, &agents[0]);
    let cas = object_key(&user, &agents[0], &"ab".repeat(32));
    let (old, kept) = (format!("shared/{user}/{}", ulid()), cas.replace("ab", "ef"));
    e.file_row(&user, "agents/a/w.md", &old).await;
    e.file_row(&user, "agents/a/r.md", &kept).await;
    assert_eq!(released(&e, &user).await, Vec::<String>::new());

    let fresh = format!("shared/{user}/{}", ulid());
    e.store
        .write(&who, &overwrite("agents/a/w.md", fresh.clone()))
        .await
        .unwrap();
    assert_eq!(released(&e, &user).await, vec![old.clone()]);
    // Writing the same key again drops nothing.
    e.store
        .write(&who, &overwrite("agents/a/w.md", fresh))
        .await
        .unwrap();
    assert_eq!(released(&e, &user).await, vec![old.clone()]);

    // A refused delete records nothing; a delete releases the content-addressed key too.
    e.store
        .remove(&who, "agents/a/r.md", Some(7))
        .await
        .unwrap_err();
    assert_eq!(released(&e, &user).await, vec![old.clone()]);
    e.store.remove(&who, "agents/a/r.md", None).await.unwrap();
    let mut both = vec![old, kept];
    both.sort();
    let mut got = released(&e, &user).await;
    got.sort();
    assert_eq!(got, both);
}

/// `MemObjects` whose deletes can be made to fail, and that says its bucket was never versioned,
/// so the sweep runs against it.
struct Flaky {
    inner: Arc<MemObjects>,
    fail_delete: AtomicBool,
}

#[async_trait::async_trait]
impl ObjectStore for Flaky {
    fn put_url(&self, key: &str, sha: &str, size: i64, now: i64) -> Result<String, String> {
        self.inner.put_url(key, sha, size, now)
    }
    fn get_url(&self, key: &str, now: i64) -> String {
        self.inner.get_url(key, now)
    }
    async fn size(&self, key: &str, now: i64) -> Result<Option<i64>, String> {
        self.inner.size(key, now).await
    }
    async fn put_object(&self, key: &str, b: Vec<u8>, ct: &str, now: i64) -> Result<(), String> {
        self.inner.put_object(key, b, ct, now).await
    }
    async fn get_object(&self, key: &str, max: usize, now: i64) -> Result<Option<Vec<u8>>, String> {
        self.inner.get_object(key, max, now).await
    }
    async fn delete_object(&self, key: &str, now: i64) -> Result<(), String> {
        if self.fail_delete.load(Ordering::SeqCst) {
            return Err("object store answered 500".into());
        }
        self.inner.delete_object(key, now).await
    }
    async fn bucket_versioning(&self, _: i64) -> Result<BucketVersioning, String> {
        Ok(BucketVersioning::Unversioned)
    }
}

/// The real store, but listing only one user: the tests share a database and run in parallel, so
/// a sweep must not pick up another test's aged rows.
struct OnlyUser<'a>(&'a PgStore, &'a str);

#[async_trait::async_trait]
impl ReleaseStore for OnlyUser<'_> {
    async fn users_with_due_releases(&self, limit: i64) -> Result<Vec<String>, SharedError> {
        let all = self.0.users_with_due_releases(1_000).await?;
        Ok(all
            .into_iter()
            .filter(|u| u == self.1)
            .take(usize::try_from(limit).unwrap_or(0))
            .collect())
    }
    async fn due_releases(&self, user_id: &str, limit: i64) -> Result<Vec<String>, SharedError> {
        self.0.due_releases(user_id, limit).await
    }
    async fn discard_release(
        &self,
        user_id: &str,
        key: &str,
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<Discarded, SharedError> {
        self.0.discard_release(user_id, key, objects, now).await
    }
}

/// Moves every release row of `user` `secs` into the past, as if that much time had gone by.
async fn age(e: &Env, user: &str, secs: i64) {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    sqlx::query(
        "UPDATE computer.shared_object_release \
         SET released_at = released_at - $2 * interval '1 second', \
             delete_after = delete_after - $2 * interval '1 second' WHERE user_id = $1::text",
    )
    .bind(user)
    .bind(secs)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// R10 of #1430, the files tool when its inline discard fails: the old per-row object stays in
/// the bucket and its release row is all that brings it back. Still there at the window minus a
/// minute, gone at the window plus a minute. `remove` picks a delete over an overwrite.
async fn failed_inline_discard_is_swept_after_the_window(remove: bool) {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let agent = &agents[0];
    let objects = Arc::new(Flaky {
        inner: e.objects.clone(),
        fail_delete: AtomicBool::new(false),
    });
    let svc = Arc::new(FileActions::new(
        Arc::new(e.store.clone()),
        Arc::new(e.store.clone()),
        Some(objects.clone() as Arc<dyn ObjectStore>),
        e.control.clone(),
        e.clock.clone(),
        Arc::new(e.store.clone()),
        computer_runtime::files::FileLimits {
            agent_quota: 1_000_000,
            user_quota: 1_000_000,
        },
    ));
    let write = |content: &str| json!({ "path": "a.md", "content": content });
    e.run(&svc, &user, agent, "files@1:write", &write("one"))
        .await
        .unwrap();

    objects.fail_delete.store(true, Ordering::SeqCst);
    if remove {
        e.run(
            &svc,
            &user,
            agent,
            "files@1:delete",
            &json!({ "path": "a.md" }),
        )
        .await
        .unwrap();
    } else {
        e.run(&svc, &user, agent, "files@1:write", &write("two"))
            .await
            .unwrap();
    }
    objects.fail_delete.store(false, Ordering::SeqCst);

    let [old] = released(&e, &user).await.try_into().unwrap();
    assert!(
        key_belongs_to(&user, &old) && old.starts_with(&format!("shared/{user}/")),
        "the files tool's key shape is one the sweep accepts"
    );
    assert!(
        e.objects.bytes(&old).is_some(),
        "the failed discard left the object"
    );

    let sweep = || async {
        sweep_releases(
            &OnlyUser(&e.store, &user),
            objects.as_ref(),
            e.clock.as_ref(),
            SweepLimits::default(),
        )
        .await
        .unwrap()
    };
    age(&e, &user, RELEASE_WINDOW_SECS - 60).await;
    let early = sweep().await;
    assert_eq!((early.users, early.deleted, early.refused), (0, 0, 0));
    assert!(e.objects.bytes(&old).is_some());
    assert_eq!(released(&e, &user).await, vec![old.clone()]);

    age(&e, &user, 120).await;
    let late = sweep().await;
    assert_eq!((late.deleted, late.failed, late.refused), (1, 0, 0));
    assert!(
        e.objects.bytes(&old).is_none(),
        "gone at the window plus a minute"
    );
    assert_eq!(released(&e, &user).await, Vec::<String>::new());
}

#[tokio::test]
async fn t3_a_failed_inline_discard_on_overwrite_is_swept_after_the_window() {
    failed_inline_discard_is_swept_after_the_window(false).await;
}

#[tokio::test]
async fn t4_a_failed_inline_discard_on_delete_is_swept_after_the_window() {
    failed_inline_discard_is_swept_after_the_window(true).await;
}

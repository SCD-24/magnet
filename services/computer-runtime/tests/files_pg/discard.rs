use computer_runtime::files::{FileStore, FileWrite};
use computer_runtime::presign::object_key;
use computer_runtime::shared::Caller;

use super::*;

impl Env {
    /// Seeds `path` of `user` pointing at `object_key`, as the platform API's upload does.
    async fn file_row(&self, user: &str, path: &str, object_key: &str) {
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

//! `uploads/` holds the user's chat attachments: an agent's VM can neither change them nor receive
//! them. Exec in the VM only reaches `/shared`, which reaches the server through these same RPCs
//! (the sync daemon sends them for every local write, move and delete) and is fed by this same
//! change feed, so these tests cover it too.

use super::*;

const UPLOAD: &str = "uploads/01ARZ3NDEKTSV4RRFFQ69G5FAV/01ARZ3NDEKTSV4RRFFQ69G5FB0-photo.png";
const RESERVED: SharedError = SharedError::Invalid("reserved_path");

/// Stores a file as the platform API does when the user uploads it.
async fn user_upload(e: &Env, user: &str, path: &str) {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    sqlx::query(
        "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, sha256, \
         updated_by) VALUES ($1::text, $2::text, $3, 'k', 1, $4, 'platform-api')",
    )
    .bind(ulid())
    .bind(user)
    .bind(path)
    .bind(sha(9))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// `(version, sha256)` of the row at `path`.
async fn row_of(e: &Env, user: &str, path: &str) -> Option<(i32, String)> {
    let mut tx = scoped(&e.admin, "platform_api_files", user).await;
    let row = sqlx::query_as(
        "SELECT version, sha256::text FROM computer.shared_file \
         WHERE user_id = $1::text AND path = $2",
    )
    .bind(user)
    .bind(path)
    .fetch_optional(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    row
}

#[tokio::test]
async fn a_vm_cannot_overwrite_create_move_or_delete_under_uploads() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let svc = service(&e, 1, 1_000);
    user_upload(&e, &c.user_id, UPLOAD).await;
    let before = row_of(&e, &c.user_id, UPLOAD).await;
    assert!(before.is_some());
    let fresh = "uploads/planted.txt";

    for path in [UPLOAD, fresh] {
        let put = svc.put(&c, path, &sha(1), 1, "", None).await;
        assert_eq!(put.unwrap_err(), RESERVED, "put {path}");
        let commit = svc.commit(&c, path, &sha(1), 1, "", None).await;
        assert_eq!(commit.unwrap_err(), RESERVED, "commit {path}");
    }
    let away = svc.rename(&c, UPLOAD, "stolen.png", None).await;
    assert_eq!(away.unwrap_err(), RESERVED, "move out");
    svc.commit(&c, "mine.txt", &sha(1), 1, "", None)
        .await
        .unwrap();
    let onto = svc.rename(&c, "mine.txt", fresh, None).await;
    assert_eq!(onto.unwrap_err(), RESERVED, "move in");
    let gone = svc.delete(&c, UPLOAD, None).await;
    assert_eq!(gone.unwrap_err(), RESERVED, "delete");

    assert_eq!(row_of(&e, &c.user_id, UPLOAD).await, before);
    assert_eq!(row_of(&e, &c.user_id, fresh).await, None);
    assert_eq!(row_of(&e, &c.user_id, "stolen.png").await, None);
    assert!(row_of(&e, &c.user_id, "mine.txt").await.is_some());
}

#[tokio::test]
async fn the_change_feed_never_gives_a_vm_an_upload_or_its_tombstone() {
    let Some(e) = env().await else { return };
    let c = caller(&e).await;
    let svc = service(&e, 1, 1_000);
    let deleted = "uploads/deleted.png";
    user_upload(&e, &c.user_id, UPLOAD).await;
    user_upload(&e, &c.user_id, deleted).await;
    let mut tx = scoped(&e.admin, "platform_api_files", &c.user_id).await;
    sqlx::query("DELETE FROM computer.shared_file WHERE path = $1")
        .bind(deleted)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    svc.commit(&c, "mine.txt", &sha(1), 1, "", None)
        .await
        .unwrap();

    let page = svc.changes(&c, "", 0).await.unwrap();
    let paths: Vec<&str> = page
        .files
        .iter()
        .map(|(f, _)| f.file.path.as_str())
        .collect();
    assert_eq!(paths, ["mine.txt"]);
    assert_ne!(page.next_cursor, "");
}

#[tokio::test]
async fn the_database_itself_refuses_the_runtime_role_and_keeps_the_users_own_delete() {
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    user_upload(&e, &user, UPLOAD).await;

    let mut tx = scoped(&e.admin, "computer_service", &user).await;
    let seen: i64 = sqlx::query_scalar("SELECT count(*) FROM computer.shared_file WHERE path = $1")
        .bind(UPLOAD)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(seen, 1, "the runtime still reads the row for a pinned read");
    for sql in [
        "UPDATE computer.shared_file SET sha256 = repeat('a', 64) WHERE path = $1",
        "DELETE FROM computer.shared_file WHERE path = $1",
    ] {
        let done = sqlx::query(sql).bind(UPLOAD).execute(&mut *tx).await;
        assert_eq!(done.unwrap().rows_affected(), 0, "{sql}");
    }
    tx.rollback().await.unwrap();

    user_upload(&e, &user, "own.txt").await;
    for sql in [
        "UPDATE computer.shared_file SET path = 'uploads/in.txt' WHERE path = 'own.txt'",
        "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, sha256, \
         updated_by) VALUES ($1::text, current_setting('app.user_id'), 'uploads/new.txt', 'k', 1, \
         repeat('a', 64), 'x')",
    ] {
        let mut tx = scoped(&e.admin, "computer_service", &user).await;
        let query = sqlx::query(sql);
        let query = if sql.contains("$1") {
            query.bind(ulid())
        } else {
            query
        };
        let err = query.execute(&mut *tx).await.unwrap_err();
        let code = err.as_database_error().unwrap().code();
        assert_eq!(code.as_deref(), Some("42501"), "{sql}");
        tx.rollback().await.unwrap();
    }

    let mut tx = scoped(&e.admin, "platform_api_files", &user).await;
    let gone = sqlx::query("DELETE FROM computer.shared_file WHERE path = $1")
        .bind(UPLOAD)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(gone.rows_affected(), 1, "the user's own delete still works");
}

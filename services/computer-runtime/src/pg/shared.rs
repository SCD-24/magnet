//! `SharedStore` over `computer.shared_file`, plus the helpers `files` shares with it.

use async_trait::async_trait;
use serde_json::json;
use sqlx::postgres::PgRow;
use sqlx::Row;

use crate::files::{pinned_refs, refuse_upload, AttachmentSource, PinnedRef, UPLOADS_PREFIX};
use crate::presign::object_key;
use crate::shared::{
    check_version, ensure_object, Caller, Change, Cursor, NewFile, ObjectStore, SharedError,
    SharedFile, SharedStore, DEFAULT_CONTENT_TYPE, EVENT_DELETED, EVENT_MOVED, EVENT_WRITTEN,
};

use super::sweep::delete_attempted;
use super::{code_of, PgStore, Tx, UNIQUE_VIOLATION};

pub(super) const FILE_COLUMNS: &str =
    "id::text AS id, path, object_key, size_bytes, content_type, sha256, \
     version, updated_by, (extract(epoch FROM updated_at) * 1000000)::bigint AS micros";

pub(super) fn shared_err(e: &sqlx::Error) -> SharedError {
    SharedError::Backend(e.to_string())
}

pub(super) fn file_of(r: &PgRow) -> Result<SharedFile, sqlx::Error> {
    Ok(SharedFile {
        id: r.try_get("id")?,
        path: r.try_get("path")?,
        object_key: r.try_get("object_key")?,
        size_bytes: i64::from(r.try_get::<i32, _>("size_bytes")?),
        content_type: r.try_get("content_type")?,
        sha256: r.try_get("sha256")?,
        version: r.try_get("version")?,
        updated_by: r.try_get("updated_by")?,
        updated_at_micros: r.try_get("micros")?,
    })
}

fn change_of(r: &PgRow) -> Result<Change, sqlx::Error> {
    Ok(Change {
        file: file_of(r)?,
        deleted: r.try_get("deleted")?,
        seq: r.try_get("change_seq")?,
    })
}

/// Serialises one user's shared-file writers until the transaction ends. Held before any read,
/// so quota and version checks see every earlier writer's result. It is the very lock the
/// platform API's `putSharedFile` takes for its quota check (`packages/db/src/shared-files.ts`),
/// so both writers exclude each other; the unique `(user_id, path)` index still keeps paths
/// consistent for any writer that does not take it.
pub(super) async fn lock_user(tx: &mut Tx, user_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('shared_file_quota:' || $1::text, 0))",
    )
    .bind(user_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// The release upsert. The platform API writes the same statement (`RELEASE_SQL` in
/// `packages/db/src/shared-files-core.ts`); the `release_sql_matches_the_platform_api` test fails
/// when the two drift apart.
const RELEASE_SQL: &str =
    "INSERT INTO computer.shared_object_release (user_id, object_key, released_at) \
     VALUES ($1::text, $2, clock_timestamp()) \
     ON CONFLICT (user_id, object_key) DO UPDATE SET released_at = EXCLUDED.released_at, \
     delete_after = EXCLUDED.delete_after";

/// Refuses a write by an agent that is archived or gone (#1430 E1). A permanent agent delete
/// needs the agent archived first and releases its folder (`agents/<agent>/`) afterwards under
/// this same `lock_user`; a write that passes this check under the lock commits before that
/// release takes the lock, so the release sees its row, and a write that takes the lock later
/// reads the agent as archived and is refused. So nothing lands in a deleted agent's folder after
/// the release. Answers [`SharedError::Denied`]; the answer is the one of
/// `computer.agent_programs_should_stop` (0102, tenant-checked, no other agent data).
pub(super) async fn refuse_stopped_agent(tx: &mut Tx, agent_id: &str) -> Result<(), SharedError> {
    let stopped: bool = sqlx::query_scalar("SELECT computer.agent_programs_should_stop($1::text)")
        .bind(agent_id)
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| shared_err(&e))?;
    if stopped {
        return Err(SharedError::Denied);
    }
    Ok(())
}

/// Records, in the caller's transaction and under its `lock_user`, that a row of `user_id` stopped
/// referring to `key` (migrations 0305 and 0306): an upsert, so a repeated release moves
/// `released_at` and `delete_after` forward (`delete_after` is the column default, the database
/// clock plus the 7-day window, so the window runs from the last release). Both times are the
/// database clock, never a value from a request. It says only that `key` was released, never that
/// nothing references it now: the retention sweep (#1430) re-checks the rows under the same lock.
pub(super) async fn record_release(
    tx: &mut Tx,
    user_id: &str,
    key: &str,
) -> Result<(), SharedError> {
    sqlx::query(RELEASE_SQL)
        .bind(user_id)
        .bind(key)
        .execute(&mut **tx)
        .await
        .map_err(|e| shared_err(&e))?;
    Ok(())
}

pub(super) async fn file_at(
    tx: &mut Tx,
    user_id: &str,
    path: &str,
) -> Result<Option<SharedFile>, sqlx::Error> {
    let sql = format!(
        "SELECT {FILE_COLUMNS} FROM computer.shared_file WHERE user_id = $1::text AND path = $2"
    );
    sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(user_id)
        .bind(path)
        .fetch_optional(&mut **tx)
        .await?
        .map(|r| file_of(&r))
        .transpose()
}

pub(super) async fn used_bytes(tx: &mut Tx, user_id: &str) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM computer.shared_file \
         WHERE user_id = $1::text",
    )
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await
}

/// Appends the untrusted audit event of a change made by `caller`'s agent.
pub(super) async fn insert_shared_event(
    tx: &mut Tx,
    caller: &Caller,
    event_type: &str,
    payload: serde_json::Value,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
         user_id, source, trust) VALUES ($1::text, $2::text, NULL, $3, $4, clock_timestamp(), \
         $5::text, $6, 'untrusted')",
    )
    .bind(ulid::Ulid::generate().to_string())
    .bind(&caller.agent_id)
    .bind(event_type)
    .bind(payload)
    .bind(&caller.user_id)
    .bind(caller.actor())
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) fn check_quota(
    used: i64,
    replaced: i64,
    size: i64,
    quota: i64,
) -> Result<(), SharedError> {
    if used - replaced + size > quota {
        Err(SharedError::QuotaExceeded)
    } else {
        Ok(())
    }
}

/// Ends a writer's transaction on purpose: commit on `Ok`, roll back on `Err`. A dropped pooled
/// transaction is rolled back later, and until then its advisory lock may still be held on an idle
/// connection, so the same user's next writer or sweep would find it busy (#1461).
pub(super) async fn end_tx<T>(tx: Tx, done: Result<T, SharedError>) -> Result<T, SharedError> {
    match done {
        Ok(v) => {
            tx.commit().await.map_err(|e| shared_err(&e))?;
            Ok(v)
        }
        Err(e) => {
            let _ = tx.rollback().await;
            Err(e)
        }
    }
}

/// `commit` after the transaction is open: takes the user's lock and writes the row. It never ends
/// `tx`; the caller commits on `Ok` and rolls back on `Err`, so no early return leaves the lock to
/// a drop.
async fn commit_locked(
    tx: &mut Tx,
    caller: &Caller,
    file: &NewFile,
    expected_version: Option<i32>,
    quota: i64,
    objects: &dyn ObjectStore,
    now: i64,
) -> Result<SharedFile, SharedError> {
    let user = caller.user_id.as_str();
    lock_user(tx, user).await.map_err(|e| shared_err(&e))?;
    refuse_stopped_agent(tx, &caller.agent_id).await?;
    let current = file_at(tx, user, &file.path)
        .await
        .map_err(|e| shared_err(&e))?;
    check_version(expected_version, current.as_ref().map(|f| f.version))?;
    let spent = used_bytes(tx, user).await.map_err(|e| shared_err(&e))?;
    check_quota(
        spent,
        current.as_ref().map_or(0, |f| f.size_bytes),
        file.size_bytes,
        quota,
    )?;
    let key = object_key(user, &caller.agent_id, &file.sha256);
    // Under the lock, so nothing that takes the lock first can remove the object between this
    // check and the row's commit. That holds only if a remover keeps `lock_user` until its
    // `delete_object` has returned, which the #1430 sweep (`pg/sweep.rs`) does. Today's files
    // tool and web delete decide under the lock but delete after their transaction ends, so
    // they would not give this guarantee. Cost: one HEAD (5 s timeout) with the lock and a
    // connection held.
    //
    // The sweep may have left a delete without a clear result (timeout, reset, 5xx; #1450):
    // the store can still carry it out after the lock is free. A key whose release row is
    // marked and that no file references is treated as missing, so the VM uploads again once
    // a sweep run has got a clear result and removed the row.
    if delete_attempted(tx, user, &key)
        .await
        .map_err(|e| shared_err(&e))?
    {
        return Err(SharedError::ObjectMissing);
    }
    ensure_object(objects, &key, file.size_bytes, now).await?;
    let row = if current.is_some() {
        let sql = format!(
            "UPDATE computer.shared_file SET object_key = $3, size_bytes = $4::bigint::int, \
                 content_type = $5, sha256 = $6, version = version + 1, updated_by = $7, \
                 updated_at = clock_timestamp() \
                 WHERE user_id = $1::text AND path = $2 RETURNING {FILE_COLUMNS}"
        );
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(user)
            .bind(&file.path)
            .bind(&key)
            .bind(file.size_bytes)
            .bind(&file.content_type)
            .bind(&file.sha256)
            .bind(caller.actor())
            .fetch_one(&mut **tx)
            .await
    } else {
        let sql = format!(
            "INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, \
                 content_type, sha256, updated_by, created_at, updated_at) \
                 VALUES ($1::text, $2::text, $3, $4, $5::bigint::int, $6, $7, $8, \
                 clock_timestamp(), clock_timestamp()) RETURNING {FILE_COLUMNS}"
        );
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(ulid::Ulid::generate().to_string())
            .bind(user)
            .bind(&file.path)
            .bind(&key)
            .bind(file.size_bytes)
            .bind(&file.content_type)
            .bind(&file.sha256)
            .bind(caller.actor())
            .fetch_one(&mut **tx)
            .await
    }
    .map_err(|e| {
        if code_of(&e).as_deref() == Some(UNIQUE_VIOLATION) {
            SharedError::VersionConflict
        } else {
            shared_err(&e)
        }
    })?;
    let row = file_of(&row).map_err(|e| shared_err(&e))?;
    let payload = json!({
        "path": row.path, "sha256": row.sha256, "size_bytes": row.size_bytes,
        "content_type": row.content_type, "version": row.version, "vm_id": caller.vm_id,
    });
    insert_shared_event(tx, caller, EVENT_WRITTEN, payload)
        .await
        .map_err(|e| shared_err(&e))?;
    // The overwritten row's object is released unless the new row still has that very key
    // (the same bytes written again).
    if let Some(old) = current.as_ref().filter(|f| f.object_key != row.object_key) {
        record_release(tx, user, &old.object_key).await?;
    }
    Ok(row)
}

/// `rename` after the transaction is open; it never ends `tx` (see [`end_tx`]).
async fn rename_locked(
    tx: &mut Tx,
    caller: &Caller,
    from: &str,
    to: &str,
    expected_version: Option<i32>,
) -> Result<SharedFile, SharedError> {
    let user = caller.user_id.as_str();
    lock_user(tx, user).await.map_err(|e| shared_err(&e))?;
    refuse_stopped_agent(tx, &caller.agent_id).await?;
    let source = file_at(tx, user, from)
        .await
        .map_err(|e| shared_err(&e))?
        .ok_or(SharedError::NotFound)?;
    check_version(expected_version, Some(source.version))?;
    if file_at(tx, user, to)
        .await
        .map_err(|e| shared_err(&e))?
        .is_some()
    {
        return Err(SharedError::Exists);
    }
    let sql = format!(
        "UPDATE computer.shared_file SET path = $3, version = version + 1, updated_by = $4, \
             updated_at = clock_timestamp() WHERE user_id = $1::text AND path = $2 \
             RETURNING {FILE_COLUMNS}"
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(user)
        .bind(from)
        .bind(to)
        .bind(caller.actor())
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| {
            if code_of(&e).as_deref() == Some(UNIQUE_VIOLATION) {
                SharedError::Exists
            } else {
                shared_err(&e)
            }
        })?;
    let row = file_of(&row).map_err(|e| shared_err(&e))?;
    let payload = json!({
        "from": from, "to": to, "sha256": row.sha256, "version": row.version,
        "vm_id": caller.vm_id,
    });
    insert_shared_event(tx, caller, EVENT_MOVED, payload)
        .await
        .map_err(|e| shared_err(&e))?;
    Ok(row)
}

/// `remove` after the transaction is open; it never ends `tx` (see [`end_tx`]).
async fn remove_locked(
    tx: &mut Tx,
    caller: &Caller,
    path: &str,
    expected_version: Option<i32>,
) -> Result<SharedFile, SharedError> {
    let user = caller.user_id.as_str();
    lock_user(tx, user).await.map_err(|e| shared_err(&e))?;
    let current = file_at(tx, user, path)
        .await
        .map_err(|e| shared_err(&e))?
        .ok_or(SharedError::NotFound)?;
    check_version(expected_version, Some(current.version))?;
    sqlx::query("DELETE FROM computer.shared_file WHERE user_id = $1::text AND path = $2")
        .bind(user)
        .bind(path)
        .execute(&mut **tx)
        .await
        .map_err(|e| shared_err(&e))?;
    let payload = json!({
        "path": path, "sha256": current.sha256, "version": current.version,
        "vm_id": caller.vm_id,
    });
    insert_shared_event(tx, caller, EVENT_DELETED, payload)
        .await
        .map_err(|e| shared_err(&e))?;
    record_release(tx, user, &current.object_key).await?;
    Ok(current)
}

/// What `check_write` reads under the user's lock: the bytes used and the current file. The caller
/// rolls `tx` back on every exit (see [`end_tx`]).
async fn check_write_locked(
    tx: &mut Tx,
    user_id: &str,
    path: &str,
    expected_version: Option<i32>,
) -> Result<(i64, Option<SharedFile>), SharedError> {
    lock_user(tx, user_id).await.map_err(|e| shared_err(&e))?;
    let current = file_at(tx, user_id, path)
        .await
        .map_err(|e| shared_err(&e))?;
    check_version(expected_version, current.as_ref().map(|f| f.version))?;
    let used = used_bytes(tx, user_id).await.map_err(|e| shared_err(&e))?;
    Ok((used, current))
}

#[async_trait]
impl SharedStore for PgStore {
    async fn check_write(
        &self,
        user_id: &str,
        path: &str,
        size_bytes: i64,
        expected_version: Option<i32>,
        quota: i64,
    ) -> Result<(), SharedError> {
        refuse_upload(path)?;
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        let read = check_write_locked(&mut tx, user_id, path, expected_version).await;
        let _ = tx.rollback().await;
        let (used, current) = read?;
        check_quota(used, current.map_or(0, |f| f.size_bytes), size_bytes, quota)
    }

    async fn commit(
        &self,
        caller: &Caller,
        file: &NewFile,
        expected_version: Option<i32>,
        quota: i64,
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<SharedFile, SharedError> {
        refuse_upload(&file.path)?;
        let user = caller.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        let done =
            commit_locked(&mut tx, caller, file, expected_version, quota, objects, now).await;
        end_tx(tx, done).await
    }

    async fn rename(
        &self,
        caller: &Caller,
        from: &str,
        to: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        refuse_upload(from)?;
        refuse_upload(to)?;
        let user = caller.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        let done = rename_locked(&mut tx, caller, from, to, expected_version).await;
        end_tx(tx, done).await
    }

    async fn remove(
        &self,
        caller: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<SharedFile, SharedError> {
        refuse_upload(path)?;
        let user = caller.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        let done = remove_locked(&mut tx, caller, path, expected_version).await;
        end_tx(tx, done).await
    }

    async fn changes(
        &self,
        user_id: &str,
        after: &Cursor,
        limit: i64,
    ) -> Result<Vec<Change>, SharedError> {
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        let sql = format!(
            "SELECT {FILE_COLUMNS}, change_seq, false AS deleted FROM computer.shared_file \
             WHERE user_id = $1::text AND change_seq > $2::bigint \
             AND NOT starts_with(path COLLATE \"C\", $5::text COLLATE \"C\") \
             UNION ALL \
             SELECT ''::text, path, ''::text, 0, $4::text, sha256, version, ''::text, \
                 (extract(epoch FROM deleted_at) * 1000000)::bigint, change_seq, true \
             FROM computer.shared_file_tombstone \
             WHERE user_id = $1::text AND change_seq > $2::bigint \
             AND NOT starts_with(path COLLATE \"C\", $5::text COLLATE \"C\") \
             ORDER BY change_seq LIMIT $3"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(user_id)
            .bind(after.seq)
            .bind(limit)
            .bind(DEFAULT_CONTENT_TYPE)
            .bind(UPLOADS_PREFIX)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| shared_err(&e))?;
        tx.rollback().await.map_err(|e| shared_err(&e))?;
        rows.iter()
            .map(change_of)
            .collect::<Result<_, _>>()
            .map_err(|e| shared_err(&e))
    }
}

#[async_trait]
impl AttachmentSource for PgStore {
    async fn source_attachments(
        &self,
        user_id: &str,
        agent_id: &str,
        task_id: &str,
    ) -> Result<Vec<PinnedRef>, SharedError> {
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        let found: Option<serde_json::Value> =
            sqlx::query_scalar("SELECT computer.task_source_attachments($1, $2)")
                .bind(task_id)
                .bind(agent_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(|e| shared_err(&e))?;
        tx.rollback().await.map_err(|e| shared_err(&e))?;
        Ok(found.as_ref().map_or_else(Vec::new, pinned_refs))
    }
}

#[cfg(test)]
mod tests {
    use super::RELEASE_SQL;

    fn normalised(sql: &str) -> String {
        sql.replace("::text", "")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// Both writers must upsert the same way: a second release moves `released_at` and
    /// `delete_after` forward. A drift in either statement fails here.
    #[test]
    fn release_sql_matches_the_platform_api() {
        let ts = include_str!("../../../../packages/db/src/shared-files-core.ts");
        let start = ts
            .find("const RELEASE_SQL = `")
            .expect("RELEASE_SQL in shared-files-core.ts")
            + "const RELEASE_SQL = `".len();
        let end = start + ts[start..].find('`').expect("end of RELEASE_SQL");
        assert_eq!(normalised(&ts[start..end]), normalised(RELEASE_SQL));
    }
}

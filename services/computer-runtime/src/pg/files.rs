use std::collections::BTreeSet;

use async_trait::async_trait;
use serde_json::json;
use sqlx::Row;

use crate::files::{
    FileMove, FileStore, FileWrite, FolderRemoved, Removed, Written, EVENT_CREATED,
    EVENT_FOLDER_DELETED, EVENT_MOVED, EVENT_UPDATED,
};
use crate::presign::is_content_addressed;
use crate::shared::{
    check_version, Caller, RoomMembership, SharedError, SharedFile, EVENT_DELETED,
};

use super::shared::{
    check_quota, end_tx, file_at, file_of, insert_shared_event, lock_user, record_release,
    refuse_stopped_agent, shared_err, used_bytes, FILE_COLUMNS,
};
use super::{code_of, PgStore, Tx, UNIQUE_VIOLATION};

async fn object_in_use(tx: &mut Tx, user_id: &str, key: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM computer.shared_file \
         WHERE user_id = $1::text AND object_key = $2)",
    )
    .bind(user_id)
    .bind(key)
    .fetch_one(&mut **tx)
    .await
}

async fn discard_of(tx: &mut Tx, user_id: &str, key: &str) -> Result<Option<String>, SharedError> {
    if is_content_addressed(key)
        || object_in_use(tx, user_id, key)
            .await
            .map_err(|e| shared_err(&e))?
    {
        return Ok(None);
    }
    Ok(Some(key.to_string()))
}

fn file_event_payload(f: &SharedFile) -> serde_json::Value {
    json!({
        "path": f.path, "version": f.version, "size_bytes": f.size_bytes, "sha256": f.sha256,
    })
}

async fn write_locked(tx: &mut Tx, agent: &Caller, w: &FileWrite) -> Result<Written, SharedError> {
    let user = agent.user_id.as_str();
    lock_user(tx, user).await.map_err(|e| shared_err(&e))?;
    refuse_stopped_agent(tx, &agent.agent_id).await?;
    let current = file_at(tx, user, &w.path)
        .await
        .map_err(|e| shared_err(&e))?;
    check_version(w.expected_version, current.as_ref().map(|f| f.version))?;
    let replaced = current.as_ref().map_or(0, |f| f.size_bytes);
    let spent = used_bytes(tx, user).await.map_err(|e| shared_err(&e))?;
    check_quota(spent, replaced, w.size_bytes, w.user_quota)?;
    let in_folder: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM computer.shared_file \
             WHERE user_id = $1::text AND starts_with(path COLLATE \"C\", $2::text COLLATE \"C\")",
    )
    .bind(user)
    .bind(&w.folder)
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| shared_err(&e))?;
    check_quota(in_folder, replaced, w.size_bytes, w.folder_quota)?;
    let row = if current.is_some() {
        let sql = format!(
            "UPDATE computer.shared_file SET object_key = $3, size_bytes = $4::bigint::int, \
                 content_type = $5, sha256 = $6, version = version + 1, updated_by = $7, \
                 updated_at = clock_timestamp() \
                 WHERE user_id = $1::text AND path = $2 RETURNING {FILE_COLUMNS}"
        );
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(user)
            .bind(&w.path)
            .bind(&w.object_key)
            .bind(w.size_bytes)
            .bind(&w.content_type)
            .bind(&w.sha256)
            .bind(agent.actor())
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
            .bind(&w.path)
            .bind(&w.object_key)
            .bind(w.size_bytes)
            .bind(&w.content_type)
            .bind(&w.sha256)
            .bind(agent.actor())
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
    let file = file_of(&row).map_err(|e| shared_err(&e))?;
    let created = current.is_none();
    let kind = if created {
        EVENT_CREATED
    } else {
        EVENT_UPDATED
    };
    insert_shared_event(tx, agent, kind, file_event_payload(&file))
        .await
        .map_err(|e| shared_err(&e))?;
    let discard = match &current {
        Some(old) => {
            if old.object_key != file.object_key {
                record_release(tx, user, &old.object_key).await?;
            }
            discard_of(tx, user, &old.object_key).await?
        }
        None => None,
    };
    Ok(Written {
        file,
        created,
        discard,
    })
}

async fn remove_locked(
    tx: &mut Tx,
    agent: &Caller,
    path: &str,
    expected_version: Option<i32>,
) -> Result<Removed, SharedError> {
    let user = agent.user_id.as_str();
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
    insert_shared_event(tx, agent, EVENT_DELETED, file_event_payload(&current))
        .await
        .map_err(|e| shared_err(&e))?;
    record_release(tx, user, &current.object_key).await?;
    let discard = discard_of(tx, user, &current.object_key).await?;
    Ok(Removed {
        file: current,
        discard,
    })
}

async fn move_locked(
    tx: &mut Tx,
    agent: &Caller,
    mv: &FileMove,
) -> Result<SharedFile, SharedError> {
    let user = agent.user_id.as_str();
    lock_user(tx, user).await.map_err(|e| shared_err(&e))?;
    refuse_stopped_agent(tx, &agent.agent_id).await?;
    let source = file_at(tx, user, &mv.from)
        .await
        .map_err(|e| shared_err(&e))?
        .ok_or(SharedError::NotFound)?;
    check_version(mv.expected_version, Some(source.version))?;
    if mv.from == mv.to {
        return Ok(source);
    }
    if file_at(tx, user, &mv.to)
        .await
        .map_err(|e| shared_err(&e))?
        .is_some()
    {
        return Err(SharedError::Exists);
    }
    if !mv.to_folder.is_empty() && !mv.from.starts_with(&mv.to_folder) {
        let in_folder: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM computer.shared_file \
             WHERE user_id = $1::text AND starts_with(path COLLATE \"C\", $2::text COLLATE \"C\")",
        )
        .bind(user)
        .bind(&mv.to_folder)
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| shared_err(&e))?;
        check_quota(in_folder, 0, source.size_bytes, mv.folder_quota)?;
    }
    let sql = format!(
        "UPDATE computer.shared_file SET path = $3, version = version + 1, updated_by = $4, \
             updated_at = clock_timestamp() WHERE user_id = $1::text AND path = $2 \
             RETURNING {FILE_COLUMNS}"
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(user)
        .bind(&mv.from)
        .bind(&mv.to)
        .bind(agent.actor())
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| {
            if code_of(&e).as_deref() == Some(UNIQUE_VIOLATION) {
                SharedError::Exists
            } else {
                shared_err(&e)
            }
        })?;
    let file = file_of(&row).map_err(|e| shared_err(&e))?;
    let payload = json!({
        "from": mv.from,
        "to": mv.to,
        "sha256": file.sha256,
        "version": file.version,
    });
    insert_shared_event(tx, agent, EVENT_MOVED, payload)
        .await
        .map_err(|e| shared_err(&e))?;
    Ok(file)
}

async fn remove_prefix_locked(
    tx: &mut Tx,
    agent: &Caller,
    prefix: &str,
    limit: i64,
) -> Result<FolderRemoved, SharedError> {
    let user = agent.user_id.as_str();
    let cap = limit.clamp(1, 1_000);
    lock_user(tx, user).await.map_err(|e| shared_err(&e))?;
    refuse_stopped_agent(tx, &agent.agent_id).await?;
    let mut rows = sqlx::query(
        "SELECT id::text AS id, object_key FROM computer.shared_file \
         WHERE user_id = $1::text AND starts_with(path COLLATE \"C\", $2::text COLLATE \"C\") \
         ORDER BY path COLLATE \"C\" LIMIT $3::bigint FOR UPDATE",
    )
    .bind(user)
    .bind(prefix)
    .bind(cap + 1)
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| shared_err(&e))?;
    let cap_usize = usize::try_from(cap).unwrap_or(usize::MAX);
    let has_more = rows.len() > cap_usize;
    rows.truncate(cap_usize);
    if rows.is_empty() {
        return Ok(FolderRemoved {
            deleted_count: 0,
            has_more: false,
            discard: Vec::new(),
        });
    }
    let ids: Vec<String> = rows
        .iter()
        .map(|r| r.try_get::<String, _>("id"))
        .collect::<Result<_, _>>()
        .map_err(|e| shared_err(&e))?;
    let keys: BTreeSet<String> = rows
        .iter()
        .map(|r| r.try_get::<String, _>("object_key"))
        .collect::<Result<_, _>>()
        .map_err(|e| shared_err(&e))?;
    sqlx::query(
        "DELETE FROM computer.shared_file \
         WHERE user_id = $1::text AND id::text = ANY($2::text[])",
    )
    .bind(user)
    .bind(&ids)
    .execute(&mut **tx)
    .await
    .map_err(|e| shared_err(&e))?;
    let mut discard = Vec::new();
    for key in &keys {
        record_release(tx, user, key).await?;
        if let Some(unused) = discard_of(tx, user, key).await? {
            discard.push(unused);
        }
    }
    let deleted_count = ids.len();
    let payload = json!({
        "prefix": prefix,
        "deleted_count": deleted_count,
        "has_more": has_more,
    });
    insert_shared_event(tx, agent, EVENT_FOLDER_DELETED, payload)
        .await
        .map_err(|e| shared_err(&e))?;
    Ok(FolderRemoved {
        deleted_count,
        has_more,
        discard,
    })
}

#[async_trait]
impl FileStore for PgStore {
    async fn get(&self, user_id: &str, path: &str) -> Result<Option<SharedFile>, SharedError> {
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        let found = file_at(&mut tx, user_id, path)
            .await
            .map_err(|e| shared_err(&e))?;
        tx.rollback().await.map_err(|e| shared_err(&e))?;
        Ok(found)
    }

    async fn list(
        &self,
        user_id: &str,
        prefix: &str,
        after: Option<&str>,
        limit: i64,
    ) -> Result<Vec<SharedFile>, SharedError> {
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        let sql = format!(
            "SELECT {FILE_COLUMNS} FROM computer.shared_file WHERE user_id = $1::text \
             AND starts_with(path COLLATE \"C\", $2::text COLLATE \"C\") \
             AND ($3::text IS NULL OR path COLLATE \"C\" > $3::text COLLATE \"C\") \
             ORDER BY path COLLATE \"C\" LIMIT $4"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(user_id)
            .bind(prefix)
            .bind(after)
            .bind(limit)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| shared_err(&e))?;
        tx.rollback().await.map_err(|e| shared_err(&e))?;
        rows.iter()
            .map(file_of)
            .collect::<Result<_, _>>()
            .map_err(|e| shared_err(&e))
    }

    async fn write(&self, agent: &Caller, w: &FileWrite) -> Result<Written, SharedError> {
        let user = agent.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        let done = write_locked(&mut tx, agent, w).await;
        end_tx(tx, done).await
    }

    async fn remove(
        &self,
        agent: &Caller,
        path: &str,
        expected_version: Option<i32>,
    ) -> Result<Removed, SharedError> {
        let user = agent.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        let done = remove_locked(&mut tx, agent, path, expected_version).await;
        end_tx(tx, done).await
    }

    async fn move_file(&self, agent: &Caller, mv: &FileMove) -> Result<SharedFile, SharedError> {
        let user = agent.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        let done = move_locked(&mut tx, agent, mv).await;
        end_tx(tx, done).await
    }

    async fn remove_prefix(
        &self,
        agent: &Caller,
        prefix: &str,
        limit: i64,
    ) -> Result<FolderRemoved, SharedError> {
        let user = agent.user_id.as_str();
        let mut tx = self.begin(user).await.map_err(|e| shared_err(&e))?;
        let done = remove_prefix_locked(&mut tx, agent, prefix, limit).await;
        end_tx(tx, done).await
    }
}

#[async_trait]
impl RoomMembership for PgStore {
    async fn agent_in_room(
        &self,
        user_id: &str,
        agent_id: &str,
        room_id: &str,
    ) -> Result<bool, SharedError> {
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        let member: bool = sqlx::query_scalar("SELECT computer.agent_in_room($1, $2, $3)")
            .bind(user_id)
            .bind(agent_id)
            .bind(room_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| shared_err(&e))?;
        tx.rollback().await.map_err(|e| shared_err(&e))?;
        Ok(member)
    }
}

//! `ReleaseStore` over `computer.shared_object_release` (migrations 0305 and 0306): the SQL of the
//! retention sweep. See `crate::shared::sweep` for the rule it implements.

use std::time::Duration;

use async_trait::async_trait;

use crate::shared::{
    key_belongs_to, DeleteFailure, Discarded, ObjectStore, ReleaseStore, SharedError,
    DELETE_SETTLE_SECS,
};

use super::shared::shared_err;
use super::{PgStore, Tx};

/// Longest wait for the object store while the user's lock is held. Deliberately far below
/// [`IDLE_TX_TIMEOUT`] and below `S3Objects`' own 30 s `OBJECT_TIMEOUT` (which is what a delete
/// would otherwise get): the server must not end the session, and so free the lock, while the
/// delete is still in flight. A longer wait drops the delete future, which abandons the request; a
/// DELETE the store has already received may still be carried out. The row is marked
/// (`delete_attempted_at`) and committed before the request is sent, see [`write_mark_ahead`].
const DELETE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the server lets the sweep's transaction sit idle (the object delete is in flight)
/// before it ends the session, which frees the lock even if this process hangs.
const IDLE_TX_TIMEOUT: Duration = Duration::from_secs(20);
/// The delete must be given up with room to spare before the server ends the session.
const _: () = assert!(DELETE_TIMEOUT.as_secs() * 2 <= IDLE_TX_TIMEOUT.as_secs());

/// Server-side bounds of the sweep's transaction: no statement runs long, and an idle transaction
/// is ended by the server after [`IDLE_TX_TIMEOUT`].
fn tx_settings() -> [String; 2] {
    [
        "SET LOCAL statement_timeout = '5s'".to_string(),
        format!(
            "SET LOCAL idle_in_transaction_session_timeout = '{}s'",
            IDLE_TX_TIMEOUT.as_secs()
        ),
    ]
}

/// Takes the user's `lock_user` lock if it is free; `false` when another writer holds it. The very
/// lock `lock_user` waits for.
async fn try_lock_user(tx: &mut Tx, user_id: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('shared_file_quota:' || $1::text, 0))",
    )
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await
}

/// Whether a delete of `key` was attempted without a clear result and no shared file of the user
/// references the key now. Call under `lock_user`.
///
/// The sweep gives up on a delete that has no clear result (and frees the lock) but cannot take the
/// request back: a DELETE the store received may be carried out later. While the mark is there an
/// object that exists may be about to vanish, so no new row may point at it. A later run that gets
/// a clear result removes the row, and the key can be uploaded again.
pub(super) async fn delete_attempted(
    tx: &mut Tx,
    user_id: &str,
    key: &str,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM computer.shared_object_release r \
         WHERE r.user_id = $1::text AND r.object_key = $2 AND r.delete_attempted_at IS NOT NULL \
         AND NOT EXISTS (SELECT 1 FROM computer.shared_file f \
                         WHERE f.user_id = r.user_id AND f.object_key = r.object_key))",
    )
    .bind(user_id)
    .bind(key)
    .fetch_one(&mut **tx)
    .await
}

/// What the release row of `key` says about earlier delete attempts. Call under `lock_user`.
struct Mark {
    /// The row has `delete_attempted_at`.
    set: bool,
    /// The mark is younger than [`DELETE_SETTLE_SECS`]: a DELETE signed for an earlier attempt may
    /// still be on its way to the store.
    recent: bool,
}

async fn read_mark(tx: &mut Tx, user_id: &str, key: &str) -> Result<Option<Mark>, sqlx::Error> {
    let row: Option<(bool, bool)> = sqlx::query_as(
        "SELECT delete_attempted_at IS NOT NULL, \
                COALESCE(delete_attempted_at > clock_timestamp() - $3 * interval '1 second', false) \
         FROM computer.shared_object_release WHERE user_id = $1::text AND object_key = $2",
    )
    .bind(user_id)
    .bind(key)
    .bind(DELETE_SETTLE_SECS)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|(set, recent)| Mark { set, recent }))
}

/// Writes the mark in a transaction of its own and commits it, before the delete is sent (#1450):
/// a crash, a lost session or a failed commit during the delete then still leaves the mark, and
/// a missing mark can no longer mean a DELETE is in flight. It takes no lock and does not conflict
/// with the sweep's transaction, which holds no row lock on the release row. `false`: the row is
/// gone.
async fn write_mark_ahead(store: &PgStore, user_id: &str, key: &str) -> Result<bool, SharedError> {
    let mut tx = store.begin(user_id).await.map_err(|e| shared_err(&e))?;
    let done = sqlx::query(
        "UPDATE computer.shared_object_release SET delete_attempted_at = clock_timestamp() \
         WHERE user_id = $1::text AND object_key = $2",
    )
    .bind(user_id)
    .bind(key)
    .execute(&mut *tx)
    .await
    .map_err(|e| shared_err(&e))?;
    tx.commit().await.map_err(|e| shared_err(&e))?;
    Ok(done.rows_affected() > 0)
}

#[async_trait]
impl ReleaseStore for PgStore {
    async fn users_with_due_releases(&self, limit: i64) -> Result<Vec<String>, SharedError> {
        let limit = i32::try_from(limit.clamp(1, 1000)).unwrap_or(1000);
        sqlx::query_scalar("SELECT user_id FROM computer.users_with_due_releases($1)")
            .bind(limit)
            .fetch_all(&self.pool)
            .await
            .map_err(|e| shared_err(&e))
    }

    async fn due_releases(&self, user_id: &str, limit: i64) -> Result<Vec<String>, SharedError> {
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        let keys: Vec<String> = sqlx::query_scalar(
            "SELECT object_key FROM computer.shared_object_release \
             WHERE user_id = $1::text AND delete_after <= clock_timestamp() \
             ORDER BY delete_after, object_key LIMIT $2",
        )
        .bind(user_id)
        .bind(limit.clamp(1, 1000))
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| shared_err(&e))?;
        tx.rollback().await.map_err(|e| shared_err(&e))?;
        Ok(keys)
    }

    async fn discard_release(
        &self,
        user_id: &str,
        key: &str,
        objects: &dyn ObjectStore,
        now: i64,
    ) -> Result<Discarded, SharedError> {
        // Before anything else, in code and whatever the table's CHECK says.
        if !key_belongs_to(user_id, key) {
            return Err(SharedError::Invalid("key_outside_prefix"));
        }
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        for setting in tx_settings() {
            sqlx::query(sqlx::AssertSqlSafe(setting))
                .execute(&mut *tx)
                .await
                .map_err(|e| shared_err(&e))?;
        }
        // The lock is held from here to the commit below, across `delete_object`: dropping `tx`
        // on any early return rolls back and releases it.
        if !try_lock_user(&mut tx, user_id)
            .await
            .map_err(|e| shared_err(&e))?
        {
            return Ok(Discarded::Busy);
        }
        let due: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM computer.shared_object_release \
             WHERE user_id = $1::text AND object_key = $2 AND delete_after <= clock_timestamp())",
        )
        .bind(user_id)
        .bind(key)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| shared_err(&e))?;
        if !due {
            return Ok(Discarded::NotDue);
        }
        let referenced: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM computer.shared_file \
             WHERE user_id = $1::text AND object_key = $2)",
        )
        .bind(user_id)
        .bind(key)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| shared_err(&e))?;
        let outcome = if referenced {
            Discarded::StillReferenced
        } else {
            // An earlier attempt had no clear result and its DELETE (signed for EXPIRES_SECS) may
            // still reach the store: a clear answer now would not make the key safe to upload
            // again. Leave the row and the mark for a later run.
            let Some(before) = read_mark(&mut tx, user_id, key)
                .await
                .map_err(|e| shared_err(&e))?
            else {
                return Ok(Discarded::NotDue);
            };
            if before.recent {
                return Ok(Discarded::Unsettled);
            }
            // Durable before the request leaves (F1 of the #1451 review).
            if !write_mark_ahead(self, user_id, key).await? {
                return Ok(Discarded::NotDue);
            }
            match tokio::time::timeout(DELETE_TIMEOUT, objects.try_delete_object(key, now)).await {
                Ok(Ok(())) => Discarded::Deleted,
                Ok(Err(DeleteFailure::Refused(e))) => {
                    // Nothing was deleted and nothing is in flight now: a mark this attempt set
                    // is taken back (under the lock, so no commit sees it in between); one from
                    // an earlier unclear attempt stays. If this fails the mark stays, which only
                    // keeps the key refused for commits until a later run gets a clear result.
                    if !before.set {
                        let cleared = sqlx::query(
                            "UPDATE computer.shared_object_release \
                             SET delete_attempted_at = NULL \
                             WHERE user_id = $1::text AND object_key = $2",
                        )
                        .bind(user_id)
                        .bind(key)
                        .execute(&mut *tx)
                        .await;
                        if cleared.is_ok() {
                            let _ = tx.commit().await;
                        }
                    }
                    return Err(SharedError::Backend(e));
                }
                Ok(Err(DeleteFailure::Unclear(e))) => {
                    // The mark is already committed: roll back and free the lock.
                    let _ = tx.rollback().await;
                    return Err(SharedError::Backend(e));
                }
                Err(_) => {
                    // The delete future is dropped: the request is abandoned, not undone. Free
                    // the lock now, while the session is alive and not at the server's idle cap.
                    let _ = tx.rollback().await;
                    return Err(SharedError::Backend("object delete timed out".into()));
                }
            }
        };
        sqlx::query(
            "DELETE FROM computer.shared_object_release \
             WHERE user_id = $1::text AND object_key = $2",
        )
        .bind(user_id)
        .bind(key)
        .execute(&mut *tx)
        .await
        .map_err(|e| shared_err(&e))?;
        tx.commit().await.map_err(|e| shared_err(&e))?;
        Ok(outcome)
    }
}

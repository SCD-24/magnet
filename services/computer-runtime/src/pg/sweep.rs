//! `ReleaseStore` over `computer.shared_object_release` (migrations 0305 and 0306): the SQL of the
//! retention sweep. See `crate::shared::sweep` for the rule it implements.

use std::time::Duration;

use async_trait::async_trait;

use crate::shared::{key_belongs_to, Discarded, ObjectStore, ReleaseStore, SharedError};

use super::shared::shared_err;
use super::{PgStore, Tx};

/// Longest wait for the object store while the user's lock is held. Deliberately far below
/// [`IDLE_TX_TIMEOUT`] and below `S3Objects`' own 30 s `OBJECT_TIMEOUT` (which is what a delete
/// would otherwise get): the server must not end the session, and so free the lock, while the
/// delete is still in flight. A longer wait drops the delete (which cancels its request), fails
/// the call, rolls the transaction back and leaves the release row for the next run.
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
            match tokio::time::timeout(DELETE_TIMEOUT, objects.delete_object(key, now)).await {
                Ok(Ok(())) => Discarded::Deleted,
                Ok(Err(e)) => return Err(SharedError::Backend(e)),
                Err(_) => {
                    // The delete future is dropped (its request is cancelled). Roll back now, so
                    // the lock goes while the session is alive and not at the server's idle cap.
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

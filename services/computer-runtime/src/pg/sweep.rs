//! `ReleaseStore` over `computer.shared_object_release` (migrations 0305 and 0306): the SQL of the
//! retention sweep. See `crate::shared::sweep` for the rule it implements.

use std::time::Duration;

use async_trait::async_trait;

use crate::shared::{
    key_belongs_to, DeleteFailure, Discarded, ListedObject, ObjectStore, OrphanCounts, OrphanStore,
    ReleaseHealth, ReleaseStore, SharedError, DELETE_SETTLE_SECS,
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

/// Ends the transaction of a discard whose delete the store refused for good. A mark this attempt
/// set is taken back and committed; one from an earlier unclear attempt stays (rollback). Either
/// way the transaction is ended explicitly so that the user's lock is free when this returns.
async fn end_after_refusal(mut tx: Tx, user_id: &str, key: &str, mark_was_set: bool) {
    if mark_was_set {
        let _ = tx.rollback().await;
        return;
    }
    let cleared = sqlx::query(
        "UPDATE computer.shared_object_release SET delete_attempted_at = NULL \
         WHERE user_id = $1::text AND object_key = $2",
    )
    .bind(user_id)
    .bind(key)
    .execute(&mut *tx)
    .await;
    if cleared.is_ok() {
        let _ = tx.commit().await;
    } else {
        let _ = tx.rollback().await;
    }
}

#[async_trait]
impl ReleaseStore for PgStore {
    async fn release_health(
        &self,
        mark_age_secs: i64,
    ) -> Result<Option<ReleaseHealth>, SharedError> {
        let age = i32::try_from(mark_age_secs.clamp(0, i64::from(i32::MAX))).unwrap_or(i32::MAX);
        let row: (i64, i64, i64, i64, i64) = sqlx::query_as(
            "SELECT release_rows, marks_total, marks_stale, oldest_mark_age_secs, \
                    oldest_overdue_age_secs FROM computer.shared_release_health($1)",
        )
        .bind(age)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| shared_err(&e))?;
        Ok(Some(ReleaseHealth {
            release_rows: row.0,
            marks_total: row.1,
            marks_stale: row.2,
            oldest_mark_age_secs: row.3,
            oldest_overdue_age_secs: row.4,
        }))
    }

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
        // The lock is held from here to the commit below, across `delete_object`. Every early
        // return ends `tx` with an explicit `rollback`: a dropped `Transaction` is rolled back
        // lazily, so the lock could still be held on an idle pooled connection when the next
        // caller (the next sweep of the same user) asks for it and finds the user `Busy`.
        if !try_lock_user(&mut tx, user_id)
            .await
            .map_err(|e| shared_err(&e))?
        {
            let _ = tx.rollback().await;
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
            let _ = tx.rollback().await;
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
                let _ = tx.rollback().await;
                return Ok(Discarded::NotDue);
            };
            if before.recent {
                let _ = tx.rollback().await;
                return Ok(Discarded::Unsettled);
            }
            // Durable before the request leaves (F1 of the #1451 review).
            let marked = write_mark_ahead(self, user_id, key).await;
            if !matches!(marked, Ok(true)) {
                let _ = tx.rollback().await;
                return marked.map(|_| Discarded::NotDue);
            }
            match tokio::time::timeout(DELETE_TIMEOUT, objects.try_delete_object(key, now)).await {
                Ok(Ok(())) => Discarded::Deleted,
                Ok(Err(DeleteFailure::Refused(e))) => {
                    // Nothing was deleted and nothing is in flight now: a mark this attempt set
                    // is taken back (under the lock, so no commit sees it in between); one from
                    // an earlier unclear attempt stays. If this fails the mark stays, which only
                    // keeps the key refused for commits until a later run gets a clear result.
                    end_after_refusal(tx, user_id, key, before.set).await;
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

#[async_trait]
impl OrphanStore for PgStore {
    async fn record_orphans(
        &self,
        user_id: &str,
        objects: &[ListedObject],
        min_age_secs: i64,
        dry_run: bool,
    ) -> Result<OrphanCounts, SharedError> {
        // Before anything else, in code and whatever the table's CHECK says (R6: a mutant that
        // drops this is caught by the CHECK, and a test pins both).
        if objects.iter().any(|o| !key_belongs_to(user_id, &o.key)) {
            return Err(SharedError::Invalid("key_outside_prefix"));
        }
        let keys: Vec<&str> = objects.iter().map(|o| o.key.as_str()).collect();
        let modified: Vec<i64> = objects.iter().map(|o| o.last_modified).collect();
        let sizes: Vec<i64> = objects.iter().map(|o| o.size).collect();
        let mut tx = self.begin(user_id).await.map_err(|e| shared_err(&e))?;
        for setting in tx_settings() {
            sqlx::query(sqlx::AssertSqlSafe(setting))
                .execute(&mut *tx)
                .await
                .map_err(|e| shared_err(&e))?;
        }
        // Classifies every listed key at the database clock, in one statement, then (unless a dry
        // run) inserts the candidates. `ON CONFLICT DO NOTHING`, never an upsert: an existing
        // row keeps its `delete_after` and its `delete_attempted_at` mark.
        let classified = "WITH listed AS ( \
               SELECT k AS object_key, m AS modified, s AS size_bytes \
               FROM unnest($2::text[], $3::bigint[], $4::bigint[]) AS t(k, m, s)), \
             judged AS ( \
               SELECT l.object_key, l.size_bytes, \
                 to_timestamp(l.modified) >= clock_timestamp() - $5 * interval '1 second' AS young, \
                 EXISTS (SELECT 1 FROM computer.shared_file f \
                         WHERE f.user_id = $1::text AND f.object_key = l.object_key) AS referenced, \
                 EXISTS (SELECT 1 FROM computer.shared_object_release r \
                         WHERE r.user_id = $1::text AND r.object_key = l.object_key) AS released \
               FROM listed l)";
        let counts: (i64, i64, i64, i64, i64) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{classified} SELECT count(*) FILTER (WHERE young), \
                count(*) FILTER (WHERE NOT young AND referenced), \
                count(*) FILTER (WHERE NOT young AND NOT referenced AND released), \
                count(*) FILTER (WHERE NOT young AND NOT referenced AND NOT released), \
                coalesce(sum(size_bytes) FILTER (WHERE NOT young AND NOT referenced \
                                                  AND NOT released), 0)::bigint \
             FROM judged"
        )))
        .bind(user_id)
        .bind(&keys)
        .bind(&modified)
        .bind(&sizes)
        .bind(min_age_secs)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| shared_err(&e))?;
        let mut inserted = 0;
        if !dry_run {
            let done = sqlx::query(sqlx::AssertSqlSafe(format!(
                "{classified} INSERT INTO computer.shared_object_release (user_id, object_key) \
                 SELECT $1::text, object_key FROM judged \
                 WHERE NOT young AND NOT referenced AND NOT released \
                 ON CONFLICT (user_id, object_key) DO NOTHING"
            )))
            .bind(user_id)
            .bind(&keys)
            .bind(&modified)
            .bind(&sizes)
            .bind(min_age_secs)
            .execute(&mut *tx)
            .await
            .map_err(|e| shared_err(&e))?;
            inserted = done.rows_affected();
        }
        tx.commit().await.map_err(|e| shared_err(&e))?;
        let n = |v: i64| u64::try_from(v).unwrap_or(0);
        Ok(OrphanCounts {
            seen: objects.len() as u64,
            too_young: n(counts.0),
            referenced: n(counts.1),
            already_released: n(counts.2),
            candidates: n(counts.3),
            candidate_bytes: n(counts.4),
            inserted,
        })
    }
}

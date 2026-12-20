use std::time::Duration;

use async_trait::async_trait;

use crate::shared::{
    key_belongs_to, DeleteFailure, Discarded, ListedObject, ObjectStore, OrphanCounts, OrphanStore,
    ReleaseHealth, ReleaseStore, SharedError, DELETE_SETTLE_SECS,
};

use super::shared::shared_err;
use super::{PgStore, Tx};

const DELETE_TIMEOUT: Duration = Duration::from_secs(10);
const IDLE_TX_TIMEOUT: Duration = Duration::from_secs(20);
const _: () = assert!(DELETE_TIMEOUT.as_secs() * 2 <= IDLE_TX_TIMEOUT.as_secs());

fn tx_settings() -> [String; 2] {
    [
        "SET LOCAL statement_timeout = '5s'".to_string(),
        format!(
            "SET LOCAL idle_in_transaction_session_timeout = '{}s'",
            IDLE_TX_TIMEOUT.as_secs()
        ),
    ]
}

async fn try_lock_user(tx: &mut Tx, user_id: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('shared_file_quota:' || $1::text, 0))",
    )
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await
}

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

struct Mark {
    set: bool,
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
            let marked = write_mark_ahead(self, user_id, key).await;
            if !matches!(marked, Ok(true)) {
                let _ = tx.rollback().await;
                return marked.map(|_| Discarded::NotDue);
            }
            match tokio::time::timeout(DELETE_TIMEOUT, objects.try_delete_object(key, now)).await {
                Ok(Ok(())) => Discarded::Deleted,
                Ok(Err(DeleteFailure::Refused(e))) => {
                    end_after_refusal(tx, user_id, key, before.set).await;
                    return Err(SharedError::Backend(e));
                }
                Ok(Err(DeleteFailure::Unclear(e))) => {
                    let _ = tx.rollback().await;
                    return Err(SharedError::Backend(e));
                }
                Err(_) => {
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

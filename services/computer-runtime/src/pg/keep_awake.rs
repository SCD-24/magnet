//! `KeepAwakeStore` over `computer.program_keep_awake` (migration 0137). Every statement runs under
//! the row's user's `app.user_id`.

use async_trait::async_trait;
use serde_json::json;
use sqlx::Row;

use crate::desktop::ProgramLogMark;
use crate::keep_awake::{KeepAwakeRow, KeepAwakeStore, AUTO_RENEWED_EVENT, CHECK_DUE_EVENT};
use crate::store::{StoreError, VmRow};

use super::{backend, PgStore, EVENT_SOURCE};

const ROW_COLUMNS: &str = "vm_id::text AS vm_id, agent_id::text AS agent_id, \
     user_id::text AS user_id, name, task_id::text AS task_id, check_at, notified_at, \
     minutes, log_size, log_mtime_ns, auto_renewals";

/// Both halves of a log mark, or none: a row with only one of them has no baseline.
fn log_mark_of(size: Option<i64>, mtime_ns: Option<i64>) -> Option<ProgramLogMark> {
    Some(ProgramLogMark {
        size: size?,
        mtime_ns: mtime_ns?,
    })
}

fn row_of(row: &sqlx::postgres::PgRow) -> Result<KeepAwakeRow, sqlx::Error> {
    Ok(KeepAwakeRow {
        vm_id: row.try_get("vm_id")?,
        agent_id: row.try_get("agent_id")?,
        user_id: row.try_get("user_id")?,
        name: row.try_get("name")?,
        task_id: row.try_get("task_id")?,
        check_at: row.try_get("check_at")?,
        notified_at: row.try_get("notified_at")?,
        minutes: row.try_get::<Option<i32>, _>("minutes")?.map(i64::from),
        log_mark: log_mark_of(row.try_get("log_size")?, row.try_get("log_mtime_ns")?),
        auto_renewals: i64::from(row.try_get::<i32, _>("auto_renewals")?),
    })
}

impl PgStore {
    /// Runs `sql` under `user_id`, binding `binds` as text; the rows it touched.
    async fn keep_awake_write(
        &self,
        user_id: &str,
        sql: &'static str,
        binds: &[&str],
    ) -> Result<u64, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let mut query = sqlx::query(sql);
        for bind in binds {
            query = query.bind(*bind);
        }
        let done = query.execute(&mut *tx).await.map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(done.rows_affected())
    }

    /// Sets `notified_at = now` on `row` inside `tx` while it is unasked and still due at
    /// `row.check_at`; the stored task when it was. The guarded update decides, so two scans
    /// racing on one check append one event.
    async fn claim_check(
        tx: &mut super::Tx,
        row: &KeepAwakeRow,
        now: i64,
    ) -> Result<Option<String>, sqlx::Error> {
        let sql = "UPDATE computer.program_keep_awake SET notified_at = $5::text::bigint \
                   WHERE vm_id = $1::text AND agent_id = $2::text AND name = $3 \
                   AND check_at = $4::text::bigint AND notified_at = 0 \
                   RETURNING task_id::text";
        sqlx::query_scalar(sql)
            .bind(&row.vm_id)
            .bind(&row.agent_id)
            .bind(&row.name)
            .bind(row.check_at.to_string())
            .bind(now.to_string())
            .fetch_optional(&mut **tx)
            .await
    }

    /// Appends the check-due event of `row` inside `tx`.
    async fn append_check_due(tx: &mut super::Tx, row: &KeepAwakeRow) -> Result<(), sqlx::Error> {
        let payload = json!({
            "vm_id": row.vm_id,
            "agent_id": row.agent_id,
            "name": row.name,
            "task_id": row.task_id,
            "check_at": row.check_at,
        });
        sqlx::query(
            "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
             user_id, source, trust) VALUES ($1::text, NULL, NULL, $2, $3, now(), $4::text, $5, \
             'system')",
        )
        .bind(ulid::Ulid::generate().to_string())
        .bind(CHECK_DUE_EVENT)
        .bind(payload)
        .bind(&row.user_id)
        .bind(EVENT_SOURCE)
        .execute(&mut **tx)
        .await
        .map(|_| ())
    }

    /// Appends the auto-renewed event of `row`, renewed to `check_at`, inside `tx`: the row's
    /// own ids and name, the check time it had and has now, and the renewals made including this
    /// one. Only metadata; never the log's content.
    async fn append_auto_renewed(
        tx: &mut super::Tx,
        row: &KeepAwakeRow,
        check_at: i64,
    ) -> Result<(), sqlx::Error> {
        let payload = json!({
            "vm_id": row.vm_id,
            "agent_id": row.agent_id,
            "name": row.name,
            "task_id": row.task_id,
            "previous_check_at": row.check_at,
            "check_at": check_at,
            "renewals": row.auto_renewals + 1,
        });
        sqlx::query(
            "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, \
             user_id, source, trust) VALUES ($1::text, NULL, NULL, $2, $3, now(), $4::text, $5, \
             'system')",
        )
        .bind(ulid::Ulid::generate().to_string())
        .bind(AUTO_RENEWED_EVENT)
        .bind(payload)
        .bind(&row.user_id)
        .bind(EVENT_SOURCE)
        .execute(&mut **tx)
        .await
        .map(|_| ())
    }
}

#[async_trait]
impl KeepAwakeStore for PgStore {
    async fn put_keep_awake(&self, row: &KeepAwakeRow) -> Result<(), StoreError> {
        let sql = "INSERT INTO computer.program_keep_awake \
                   (vm_id, agent_id, user_id, name, task_id, check_at, notified_at, minutes, \
                    log_size, log_mtime_ns, auto_renewals) \
                   VALUES ($1::text, $2::text, $3::text, $4, $5::text, $6::text::bigint, \
                           $7::text::bigint, $8::text::integer, $9::text::bigint, \
                           $10::text::bigint, $11::text::integer) \
                   ON CONFLICT (vm_id, agent_id, name) DO UPDATE \
                   SET task_id = EXCLUDED.task_id, check_at = EXCLUDED.check_at, \
                       notified_at = EXCLUDED.notified_at, minutes = EXCLUDED.minutes, \
                       log_size = EXCLUDED.log_size, log_mtime_ns = EXCLUDED.log_mtime_ns, \
                       auto_renewals = EXCLUDED.auto_renewals";
        let (check_at, notified_at) = (row.check_at.to_string(), row.notified_at.to_string());
        let minutes = row.minutes.map(|m| m.to_string());
        let size = row.log_mark.map(|m| m.size.to_string());
        let mtime = row.log_mark.map(|m| m.mtime_ns.to_string());
        let renewals = row.auto_renewals.to_string();
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(sql)
            .bind(&row.vm_id)
            .bind(&row.agent_id)
            .bind(&row.user_id)
            .bind(&row.name)
            .bind(&row.task_id)
            .bind(&check_at)
            .bind(&notified_at)
            .bind(minutes)
            .bind(size)
            .bind(mtime)
            .bind(&renewals)
            .execute(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(())
    }

    async fn drop_keep_awake(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
        name: &str,
    ) -> Result<(), StoreError> {
        let sql = "DELETE FROM computer.program_keep_awake \
                   WHERE vm_id = $1::text AND agent_id = $2::text AND name = $3";
        self.keep_awake_write(user_id, sql, &[vm_id, agent_id, name])
            .await
            .map(|_| ())
    }

    async fn drop_agent_keep_awake(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
    ) -> Result<(), StoreError> {
        let sql = "DELETE FROM computer.program_keep_awake \
                   WHERE vm_id = $1::text AND agent_id = $2::text";
        self.keep_awake_write(user_id, sql, &[vm_id, agent_id])
            .await
            .map(|_| ())
    }

    async fn clear_vm_keep_awake(&self, vm: &VmRow) -> Result<(), StoreError> {
        // In one statement, as `clear_vm`: a read of the version first could pass just before a
        // takeover.
        let sql = "DELETE FROM computer.program_keep_awake WHERE vm_id = $1::text \
                   AND EXISTS (SELECT 1 FROM computer.vm \
                               WHERE id = $1::text AND version = $2::text::int)";
        let version = vm.version.to_string();
        self.keep_awake_write(&vm.user_id, sql, &[&vm.id, &version])
            .await
            .map(|_| ())
    }

    async fn keep_awake_rows(&self, vm: &VmRow) -> Result<Vec<KeepAwakeRow>, StoreError> {
        let sql = format!(
            "SELECT {ROW_COLUMNS} FROM computer.program_keep_awake WHERE vm_id = $1::text \
             ORDER BY agent_id, name"
        );
        let mut tx = self.begin(&vm.user_id).await.map_err(|e| backend(&e))?;
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&vm.id)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        rows.iter()
            .map(row_of)
            .collect::<Result<_, _>>()
            .map_err(|e| backend(&e))
    }

    async fn mark_check_due(&self, row: &KeepAwakeRow, now: i64) -> Result<bool, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let claimed = Self::claim_check(&mut tx, row, now).await;
        let Some(task_id) = claimed.map_err(|e| backend(&e))? else {
            return Ok(false);
        };
        let asked = KeepAwakeRow {
            task_id,
            ..row.clone()
        };
        Self::append_check_due(&mut tx, &asked)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(true)
    }

    async fn record_log_mark(
        &self,
        row: &KeepAwakeRow,
        mark: ProgramLogMark,
    ) -> Result<bool, StoreError> {
        let sql = "UPDATE computer.program_keep_awake \
                   SET log_size = $5::text::bigint, log_mtime_ns = $6::text::bigint \
                   WHERE vm_id = $1::text AND agent_id = $2::text AND name = $3 \
                   AND check_at = $4::text::bigint AND notified_at = 0";
        let (size, mtime) = (mark.size.to_string(), mark.mtime_ns.to_string());
        let check_at = row.check_at.to_string();
        let binds = [
            &row.vm_id,
            &row.agent_id,
            &row.name,
            &check_at,
            &size,
            &mtime,
        ];
        let binds = binds.map(String::as_str);
        let done = self.keep_awake_write(&row.user_id, sql, &binds).await?;
        Ok(done == 1)
    }

    async fn auto_renew(
        &self,
        row: &KeepAwakeRow,
        check_at: i64,
        mark: ProgramLogMark,
    ) -> Result<bool, StoreError> {
        let sql = "UPDATE computer.program_keep_awake \
                   SET check_at = $5::text::bigint, auto_renewals = auto_renewals + 1, \
                       log_size = $6::text::bigint, log_mtime_ns = $7::text::bigint \
                   WHERE vm_id = $1::text AND agent_id = $2::text AND name = $3 \
                   AND check_at = $4::text::bigint AND notified_at = 0 \
                   AND auto_renewals = $8::text::integer";
        let (next, size) = (check_at.to_string(), mark.size.to_string());
        let (mtime, renewals) = (mark.mtime_ns.to_string(), row.auto_renewals.to_string());
        let current = row.check_at.to_string();
        let binds = [
            &row.vm_id,
            &row.agent_id,
            &row.name,
            &current,
            &next,
            &size,
            &mtime,
            &renewals,
        ];
        let binds = binds.map(String::as_str);
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let mut query = sqlx::query(sql);
        for bind in binds {
            query = query.bind(bind);
        }
        let done = query.execute(&mut *tx).await.map_err(|e| backend(&e))?;
        if done.rows_affected() != 1 {
            return Ok(false);
        }
        Self::append_auto_renewed(&mut tx, row, check_at)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(true)
    }
}

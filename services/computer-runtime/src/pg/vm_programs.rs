//! `VmProgramStore` over `computer.vm_program` (migration 0158). Every statement runs under the
//! VM user's `app.user_id`.

use async_trait::async_trait;
use serde_json::Value;
use sqlx::Row;

use crate::store::{StoreError, VmRow};
use crate::vm_programs::{
    VmProgram, VmProgramStore, PROGRAMS_RESTORED_EVENT, RESTART_CAP, RESTART_WINDOW_S,
    RESTORE_FELL_BACK_EVENT,
};

use super::{backend, PgStore, EVENT_SOURCE};

const ROW_COLUMNS: &str = "vm_id::text AS vm_id, agent_id::text AS agent_id, \
     user_id::text AS user_id, name, command, desktop, keep_awake_minutes, args, \
     started_by_task_id::text AS started_by_task_id, decision_id::text AS decision_id, \
     restart_count, extract(epoch FROM restarts_window_start)::bigint AS restarts_window_start";

/// Upsert on the key; a conflict replaces the spec, task and decision and keeps the counters.
const RECORD_SQL: &str = "INSERT INTO computer.vm_program \
     (vm_id, agent_id, user_id, name, command, desktop, keep_awake_minutes, args, \
      started_by_task_id, decision_id) \
     VALUES ($1::text, $2::text, $3::text, $4, $5, $6, $7, $8, $9::text, $10::text) \
     ON CONFLICT (vm_id, agent_id, name) DO UPDATE \
     SET command = EXCLUDED.command, desktop = EXCLUDED.desktop, \
         keep_awake_minutes = EXCLUDED.keep_awake_minutes, args = EXCLUDED.args, \
         started_by_task_id = EXCLUDED.started_by_task_id, decision_id = EXCLUDED.decision_id";

/// Whether the row's restart window is absent or over at `$4`, `$5` seconds being its length.
macro_rules! window_over {
    () => {
        "(restarts_window_start IS NULL OR restarts_window_start <= to_timestamp($4 - $5))"
    };
}

/// One guarded statement, so concurrent restarts cannot pass the cap: an over window restarts
/// at `$4` with count 1, a live one counts up while under the cap `$6`, and a capped row matches
/// nothing and stays as it was.
const BUMP_SQL: &str = concat!(
    "UPDATE computer.vm_program SET restart_count = CASE WHEN ",
    window_over!(),
    " THEN 1 ELSE restart_count + 1 END, restarts_window_start = CASE WHEN ",
    window_over!(),
    " THEN to_timestamp($4) ELSE restarts_window_start END \
     WHERE vm_id = $1::text AND agent_id = $2::text AND name = $3 AND (",
    window_over!(),
    " OR restart_count < $6) RETURNING 1"
);

/// A system event of the user `$4`, as the runtime appends `computer.wake_fired` (migration 0160
/// lets it append this type).
const EVENT_SQL: &str = "INSERT INTO event_log.event (id, agent_id, task_id, type, payload, \
     occurred_at, user_id, source, trust) VALUES ($1::text, NULL, NULL, $2, $3, now(), $4::text, \
     $5, 'system')";

fn row_of(row: &sqlx::postgres::PgRow) -> Result<VmProgram, sqlx::Error> {
    Ok(VmProgram {
        vm_id: row.try_get("vm_id")?,
        agent_id: row.try_get("agent_id")?,
        user_id: row.try_get("user_id")?,
        name: row.try_get("name")?,
        command: row.try_get("command")?,
        desktop: row.try_get("desktop")?,
        keep_awake_minutes: row.try_get("keep_awake_minutes")?,
        args: row.try_get("args")?,
        started_by_task_id: row.try_get("started_by_task_id")?,
        decision_id: row.try_get("decision_id")?,
        restart_count: row.try_get("restart_count")?,
        restarts_window_start: row.try_get("restarts_window_start")?,
    })
}

#[async_trait]
impl VmProgramStore for PgStore {
    async fn record_program(&self, row: &VmProgram) -> Result<(), StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(RECORD_SQL)
            .bind(&row.vm_id)
            .bind(&row.agent_id)
            .bind(&row.user_id)
            .bind(&row.name)
            .bind(&row.command)
            .bind(row.desktop)
            .bind(row.keep_awake_minutes)
            .bind(&row.args)
            .bind(&row.started_by_task_id)
            .bind(&row.decision_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn forget_program(
        &self,
        vm: &VmRow,
        agent_id: &str,
        name: &str,
    ) -> Result<(), StoreError> {
        let sql = "DELETE FROM computer.vm_program \
                   WHERE vm_id = $1::text AND agent_id = $2::text AND name = $3";
        let mut tx = self.begin(&vm.user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(sql)
            .bind(&vm.id)
            .bind(agent_id)
            .bind(name)
            .execute(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn list_programs(&self, vm: &VmRow) -> Result<Vec<VmProgram>, StoreError> {
        let sql = format!(
            "SELECT {ROW_COLUMNS} FROM computer.vm_program WHERE vm_id = $1::text \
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

    async fn bump_restart(
        &self,
        vm: &VmRow,
        agent_id: &str,
        name: &str,
        now: i64,
    ) -> Result<bool, StoreError> {
        let mut tx = self.begin(&vm.user_id).await.map_err(|e| backend(&e))?;
        let bumped: Option<i32> = sqlx::query_scalar(BUMP_SQL)
            .bind(&vm.id)
            .bind(agent_id)
            .bind(name)
            .bind(now)
            .bind(RESTART_WINDOW_S)
            .bind(RESTART_CAP)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(bumped.is_some())
    }

    async fn append_programs_restored(
        &self,
        vm: &VmRow,
        payload: &Value,
    ) -> Result<(), StoreError> {
        self.append_system_event(vm, PROGRAMS_RESTORED_EVENT, payload)
            .await
    }

    async fn append_restore_fell_back(
        &self,
        vm: &VmRow,
        payload: &Value,
    ) -> Result<(), StoreError> {
        self.append_system_event(vm, RESTORE_FELL_BACK_EVENT, payload)
            .await
    }
}

impl PgStore {
    /// Appends one system event of `kind` for the user of `vm`, in its own transaction.
    async fn append_system_event(
        &self,
        vm: &VmRow,
        kind: &str,
        payload: &Value,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(&vm.user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(EVENT_SQL)
            .bind(ulid::Ulid::generate().to_string())
            .bind(kind)
            .bind(payload)
            .bind(&vm.user_id)
            .bind(EVENT_SOURCE)
            .execute(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }
}

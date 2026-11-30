//! `ProgramStore` over `computer.vm_program_owner` and the owner-fact functions (migrations
//! 0102 and 0269). Every tenant-scoped statement runs under the VM user's `app.user_id`.

use async_trait::async_trait;
use sqlx::Row;

use crate::programs::{HoldingTask, ProgramOwner, ProgramStore};
use crate::store::{IdleVm, StoreError, VmRow};

use super::{backend, PgStore};

const OWNER_COLUMNS: &str = "vm_id::text AS vm_id, agent_id::text AS agent_id, \
     user_id::text AS user_id, epoch, stop_pending, starts_open, start_until";

fn owner_of(row: &sqlx::postgres::PgRow) -> Result<ProgramOwner, sqlx::Error> {
    Ok(ProgramOwner {
        vm_id: row.try_get("vm_id")?,
        agent_id: row.try_get("agent_id")?,
        user_id: row.try_get("user_id")?,
        epoch: row.try_get("epoch")?,
        stop_pending: row.try_get("stop_pending")?,
        starts_open: row.try_get("starts_open")?,
        start_until: row.try_get("start_until")?,
    })
}

fn holding_of(row: &sqlx::postgres::PgRow) -> Result<HoldingTask, sqlx::Error> {
    Ok(HoldingTask {
        task_id: row.try_get("id")?,
        status: row.try_get("status")?,
    })
}

impl PgStore {
    /// Runs `sql` under `user_id`, binding `binds` as text.
    async fn program_write(
        &self,
        user_id: &str,
        sql: &'static str,
        binds: &[&str],
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let mut query = sqlx::query(sql);
        for bind in binds {
            query = query.bind(*bind);
        }
        query.execute(&mut *tx).await.map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    /// The owner rows `filter` selects under `user_id`.
    async fn program_owners(
        &self,
        user_id: &str,
        filter: &'static str,
        bind: &str,
    ) -> Result<Vec<ProgramOwner>, StoreError> {
        let sql = format!("SELECT {OWNER_COLUMNS} FROM computer.vm_program_owner WHERE {filter}");
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(bind)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        rows.iter()
            .map(owner_of)
            .collect::<Result<_, _>>()
            .map_err(|e| backend(&e))
    }

    /// The boolean `function` answers for `agent_id` under `user_id`.
    async fn owner_fact(
        &self,
        function: &'static str,
        user_id: &str,
        agent_id: &str,
    ) -> Result<bool, StoreError> {
        let sql = format!("SELECT computer.{function}($1::text)");
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let answer: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
            .bind(agent_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(answer)
    }
}

#[async_trait]
impl ProgramStore for PgStore {
    async fn record_owner(
        &self,
        vm: &VmRow,
        agent_id: &str,
        now: i64,
        until: i64,
    ) -> Result<(), StoreError> {
        // One statement, so two starts racing each other both count. EXCLUDED.epoch is the value
        // the column default drew for this statement, on a new row and on an existing one alike.
        let sql = "INSERT INTO computer.vm_program_owner \
                   (vm_id, agent_id, user_id, starts_open, start_until) \
                   VALUES ($1::text, $2::text, $3::text, 1, $5::text::bigint) \
                   ON CONFLICT (vm_id, agent_id) DO UPDATE \
                   SET epoch = EXCLUDED.epoch, \
                       starts_open = CASE \
                         WHEN computer.vm_program_owner.start_until > $4::text::bigint \
                         THEN computer.vm_program_owner.starts_open + 1 ELSE 1 END, \
                       start_until = EXCLUDED.start_until";
        let (now, until) = (now.to_string(), until.to_string());
        let binds: [&str; 5] = [&vm.id, agent_id, &vm.user_id, &now, &until];
        self.program_write(&vm.user_id, sql, &binds).await
    }

    async fn end_start(&self, vm: &VmRow, agent_id: &str) -> Result<(), StoreError> {
        let sql =
            "UPDATE computer.vm_program_owner SET starts_open = GREATEST(starts_open - 1, 0) \
                   WHERE vm_id = $1::text AND agent_id = $2::text";
        self.program_write(&vm.user_id, sql, &[&vm.id, agent_id])
            .await
    }

    async fn owners(&self, vm: &VmRow) -> Result<Vec<ProgramOwner>, StoreError> {
        self.program_owners(&vm.user_id, "vm_id = $1::text", &vm.id)
            .await
    }

    async fn owned_by(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Vec<ProgramOwner>, StoreError> {
        self.program_owners(user_id, "agent_id = $1::text", agent_id)
            .await
    }

    async fn mark_stop(&self, owner: &ProgramOwner) -> Result<(), StoreError> {
        let sql = "UPDATE computer.vm_program_owner SET stop_pending = true \
                   WHERE vm_id = $1::text AND agent_id = $2::text";
        self.program_write(&owner.user_id, sql, &[&owner.vm_id, &owner.agent_id])
            .await
    }

    async fn forget_owner(&self, owner: &ProgramOwner) -> Result<(), StoreError> {
        let sql = "DELETE FROM computer.vm_program_owner \
                   WHERE vm_id = $1::text AND agent_id = $2::text AND epoch = $3::text::bigint";
        let epoch = owner.epoch.to_string();
        self.program_write(
            &owner.user_id,
            sql,
            &[&owner.vm_id, &owner.agent_id, &epoch],
        )
        .await
    }

    async fn clear_vm(&self, vm: &VmRow, now: i64) -> Result<(), StoreError> {
        // In one statement: a read of the version first could pass just before a takeover.
        let sql = "DELETE FROM computer.vm_program_owner WHERE vm_id = $1::text \
                   AND NOT (starts_open > 0 AND start_until > $2::text::bigint) \
                   AND EXISTS (SELECT 1 FROM computer.vm \
                               WHERE id = $1::text AND version = $3::text::int)";
        let (now, version) = (now.to_string(), vm.version.to_string());
        self.program_write(&vm.user_id, sql, &[&vm.id, &now, &version])
            .await
    }

    async fn list_vms(&self, after: &str, limit: i64) -> Result<Vec<IdleVm>, StoreError> {
        // Cross-tenant like `list_idle`: only the SECURITY DEFINER function sees every tenant.
        let rows = sqlx::query(
            "SELECT id::text AS id, user_id::text AS user_id \
             FROM computer.list_program_vms($1::text, $2::bigint::int)",
        )
        .bind(after)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| backend(&e))?;
        rows.iter()
            .map(|r| {
                Ok(IdleVm {
                    id: r.try_get("id")?,
                    user_id: r.try_get("user_id")?,
                })
            })
            .collect::<Result<_, sqlx::Error>>()
            .map_err(|e| backend(&e))
    }

    async fn should_stop(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError> {
        self.owner_fact("agent_programs_should_stop", user_id, agent_id)
            .await
    }

    async fn has_unfinished_task(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError> {
        self.owner_fact("agent_has_unfinished_task", user_id, agent_id)
            .await
    }

    async fn wake_holding_task(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Option<HoldingTask>, StoreError> {
        let sql = "SELECT id::text AS id, status \
                   FROM computer.agent_wake_holding_task($1::text)";
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let row = sqlx::query(sql)
            .bind(agent_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        row.as_ref()
            .map(holding_of)
            .transpose()
            .map_err(|e| backend(&e))
    }
}

//! `VmStore` over `computer.vm` and `computer.desktop`.

use crate::machine::{DeleteReason, VmState};
use crate::settings::SettingsStore;
use crate::size::VmSize;
use crate::store::{
    fresh_root_after, starts_cold, DesktopRow, DesktopState, IdleVm, ImageVersionCount, NewVm,
    Pending, StoreError, VmKey, VmRow, VmStore,
};
use async_trait::async_trait;

use super::rows::{desktop_of, idle_vms, insert_event, row_of, COLUMNS, DESKTOP_COLUMNS};
use super::{backend, code_of, PgStore, INSUFFICIENT_PRIVILEGE, UNIQUE_VIOLATION};

/// How often a display allocation is retried after losing a race for the same number.
const DISPLAY_ATTEMPTS: usize = 5;

#[async_trait]
impl VmStore for PgStore {
    async fn get(&self, key: &VmKey) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(&key.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "SELECT {COLUMNS} FROM computer.vm WHERE user_id = $1::text AND kind = $2 \
             AND agent_id IS NOT DISTINCT FROM $3::text"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&key.user_id)
            .bind(key.kind.as_str())
            .bind(&key.agent_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        row.map(|r| row_of(&r)).transpose().map_err(|e| backend(&e))
    }

    async fn get_by_id(&self, user_id: &str, id: &str) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let sql =
            format!("SELECT {COLUMNS} FROM computer.vm WHERE user_id = $1::text AND id = $2::text");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(user_id)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        row.map(|r| row_of(&r)).transpose().map_err(|e| backend(&e))
    }

    async fn create(&self, new: &NewVm, now: i64) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self
            .begin(&new.key.user_id)
            .await
            .map_err(|e| backend(&e))?;
        let sql = format!(
            "INSERT INTO computer.vm (id, user_id, kind, agent_id, state, shared_enabled, \
             image_version, last_active_at, state_changed_at, pending_op, pending_until) \
             VALUES ($1::text, $2::text, $3, $4::text, 'starting', $7, $5, \
             to_timestamp($6::bigint), to_timestamp($6::bigint), 'start', \
             to_timestamp($8::bigint)) ON CONFLICT DO NOTHING RETURNING {COLUMNS}"
        );
        let inserted = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&new.id)
            .bind(&new.key.user_id)
            .bind(new.key.kind.as_str())
            .bind(&new.key.agent_id)
            .bind(&new.image_version)
            .bind(now)
            .bind(new.shared_enabled)
            .bind(new.start_until)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| {
                // The tenant policy only admits isolated VMs for agents the user owns.
                if code_of(&e).as_deref() == Some(INSUFFICIENT_PRIVILEGE) {
                    StoreError::AgentNotOwned
                } else {
                    backend(&e)
                }
            })?;
        let Some(r) = inserted else {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(None);
        };
        let row = row_of(&r).map_err(|e| backend(&e))?;
        insert_event(&mut tx, &row, None, "create", now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(Some(row))
    }

    async fn transition(
        &self,
        row: &VmRow,
        to: VmState,
        reason: &str,
        now: i64,
        active: bool,
        pending: Option<Pending>,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "UPDATE computer.vm SET state = $3, version = version + 1, \
             last_active_at = CASE WHEN $4 THEN to_timestamp($5::bigint) ELSE last_active_at END, \
             state_changed_at = to_timestamp($5::bigint), \
             pending_op = $7::text, pending_until = to_timestamp($8::bigint), \
             fresh_root_next = COALESCE($9, fresh_root_next), \
             root_tainted = CASE WHEN $10 AND fresh_root_next THEN false ELSE root_tainted END \
             WHERE id = $1::text AND user_id = $2::text AND version = $6 RETURNING {COLUMNS}"
        );
        let updated = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&row.id)
            .bind(&row.user_id)
            .bind(to.as_str())
            .bind(active)
            .bind(now)
            .bind(row.version)
            .bind(pending.map(|p| p.op.as_str()))
            .bind(pending.map(|p| p.until))
            .bind(fresh_root_after(to, reason))
            .bind(starts_cold(to, reason))
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        let Some(r) = updated else {
            tx.rollback().await.map_err(|e| backend(&e))?;
            return Ok(None);
        };
        let new_row = row_of(&r).map_err(|e| backend(&e))?;
        insert_event(&mut tx, &new_row, Some(row.state), reason, now)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        Ok(Some(new_row))
    }

    async fn claim(
        &self,
        row: &VmRow,
        pending: Option<Pending>,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "UPDATE computer.vm SET version = version + 1, pending_op = $3::text, \
             pending_until = to_timestamp($4::bigint) \
             WHERE id = $1::text AND user_id = $2::text AND version = $5 RETURNING {COLUMNS}"
        );
        let updated = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&row.id)
            .bind(&row.user_id)
            .bind(pending.map(|p| p.op.as_str()))
            .bind(pending.map(|p| p.until))
            .bind(row.version)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        updated
            .map(|r| row_of(&r))
            .transpose()
            .map_err(|e| backend(&e))
    }

    async fn list_user_vms(&self, user_id: &str) -> Result<Vec<VmRow>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let sql = format!("SELECT {COLUMNS} FROM computer.vm WHERE user_id = $1::text ORDER BY id");
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(user_id)
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        rows.iter()
            .map(row_of)
            .collect::<Result<_, _>>()
            .map_err(|e| backend(&e))
    }

    async fn erasure_running(&self, user_id: &str) -> Result<bool, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let running: bool = sqlx::query_scalar("SELECT computer.erasure_running($1::text)")
            .bind(user_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        Ok(running)
    }

    async fn delete_vm(
        &self,
        row: &VmRow,
        reason: DeleteReason,
        now: i64,
    ) -> Result<bool, StoreError> {
        self.delete_own_vm(row, reason, now).await
    }

    async fn delete_settings(&self, user_id: &str, agent_id: &str) -> Result<(), StoreError> {
        self.delete_agent_settings(user_id, agent_id).await
    }

    async fn shared_setting(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError> {
        // The one settings reader (RLS-scoped); a missing row is the default, i.e. off.
        Ok(SettingsStore::get(self, user_id, agent_id)
            .await?
            .shared_enabled)
    }

    async fn set_shared_enabled(
        &self,
        row: &VmRow,
        enabled: bool,
        now: i64,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        // A live claim means a driver call is in flight; its final write must not lose to this.
        let sql = format!(
            "UPDATE computer.vm SET shared_enabled = $3, version = version + 1 \
             WHERE id = $1::text AND user_id = $2::text AND version = $4 \
             AND (pending_op IS NULL OR pending_until <= to_timestamp($5::bigint)) \
             RETURNING {COLUMNS}"
        );
        let updated = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&row.id)
            .bind(&row.user_id)
            .bind(enabled)
            .bind(row.version)
            .bind(now)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        updated
            .map(|r| row_of(&r))
            .transpose()
            .map_err(|e| backend(&e))
    }

    async fn set_image(
        &self,
        row: &VmRow,
        image_version: &str,
        digest: Option<&str>,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "UPDATE computer.vm SET image_version = $5, image_digest = $3, version = version + 1 \
             WHERE id = $1::text AND user_id = $2::text AND version = $4 \
             RETURNING {COLUMNS}"
        );
        let updated = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&row.id)
            .bind(&row.user_id)
            .bind(digest)
            .bind(row.version)
            .bind(image_version)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        updated
            .map(|r| row_of(&r))
            .transpose()
            .map_err(|e| backend(&e))
    }

    async fn set_booted_size(
        &self,
        row: &VmRow,
        size: VmSize,
    ) -> Result<Option<VmRow>, StoreError> {
        self.write_booted_size(row, size).await
    }

    async fn set_fresh_root_next(
        &self,
        row: &VmRow,
        fresh: bool,
    ) -> Result<Option<VmRow>, StoreError> {
        self.write_fresh_root_next(row, fresh).await
    }

    async fn mark_root_tainted(&self, vm: &VmRow) -> Result<(), StoreError> {
        self.write_root_tainted(vm).await
    }

    async fn desktop_agents(&self, vm: &VmRow) -> Result<Vec<String>, StoreError> {
        let mut tx = self.begin(&vm.user_id).await.map_err(|e| backend(&e))?;
        let rows: Vec<(String,)> = sqlx::query_as(
            "SELECT agent_id::text FROM computer.desktop WHERE vm_id = $1::text ORDER BY agent_id",
        )
        .bind(&vm.id)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        Ok(rows.into_iter().map(|(agent,)| agent).collect())
    }

    async fn touch(&self, row: &VmRow, now: i64) -> Result<(), StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(
            "UPDATE computer.vm SET last_active_at = to_timestamp($3::bigint), \
             version = version + 1 \
             WHERE id = $1::text AND user_id = $2::text AND pending_op IS NULL",
        )
        .bind(&row.id)
        .bind(&row.user_id)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn mark_active(&self, row: &VmRow, now: i64) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "UPDATE computer.vm SET last_active_at = to_timestamp($3::bigint), \
             version = version + 1 \
             WHERE id = $1::text AND user_id = $2::text AND version = $4 \
             AND pending_op IS NULL RETURNING {COLUMNS}"
        );
        let updated = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&row.id)
            .bind(&row.user_id)
            .bind(now)
            .bind(row.version)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))?;
        updated
            .map(|r| row_of(&r))
            .transpose()
            .map_err(|e| backend(&e))
    }

    async fn open_desktop(&self, vm: &VmRow, agent_id: &str) -> Result<DesktopRow, StoreError> {
        // The lowest free display is chosen inside the statement; two callers racing for the
        // same number hit UNIQUE (vm_id, display) and the loser simply retries.
        let sql = format!(
            "INSERT INTO computer.desktop (vm_id, agent_id, user_id, display, state) \
             SELECT $1::text, $2::text, $3::text, \
               (SELECT n FROM generate_series(1, (SELECT COALESCE(MAX(display), 0) + 1 \
                  FROM computer.desktop WHERE vm_id = $1::text)) AS n \
                WHERE n NOT IN (SELECT display FROM computer.desktop WHERE vm_id = $1::text) \
                ORDER BY n LIMIT 1), 'active' \
             WHERE EXISTS (SELECT 1 FROM registry.agent WHERE id = $2::text \
                           AND owner_id = $3::text) \
             ON CONFLICT (vm_id, agent_id) DO UPDATE SET state = 'active' \
             RETURNING {DESKTOP_COLUMNS}"
        );
        let mut last = StoreError::Backend("display allocation kept colliding".into());
        for _ in 0..DISPLAY_ATTEMPTS {
            let mut tx = self.begin(&vm.user_id).await.map_err(|e| backend(&e))?;
            let res = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(&vm.id)
                .bind(agent_id)
                .bind(&vm.user_id)
                .fetch_optional(&mut *tx)
                .await;
            match res {
                Ok(Some(r)) => {
                    let row = desktop_of(&r).map_err(|e| backend(&e))?;
                    tx.commit().await.map_err(|e| backend(&e))?;
                    return Ok(row);
                }
                Ok(None) => return Err(StoreError::AgentNotOwned),
                Err(e) if code_of(&e).as_deref() == Some(UNIQUE_VIOLATION) => last = backend(&e),
                Err(e) => return Err(backend(&e)),
            }
        }
        Err(last)
    }

    async fn desktop(&self, vm: &VmRow, agent_id: &str) -> Result<Option<DesktopRow>, StoreError> {
        let mut tx = self.begin(&vm.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "SELECT {DESKTOP_COLUMNS} FROM computer.desktop \
             WHERE vm_id = $1::text AND agent_id = $2::text"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&vm.id)
            .bind(agent_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        row.map(|r| desktop_of(&r))
            .transpose()
            .map_err(|e| backend(&e))
    }

    async fn set_desktop_state(
        &self,
        vm: &VmRow,
        agent_id: &str,
        state: DesktopState,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(&vm.user_id).await.map_err(|e| backend(&e))?;
        sqlx::query(
            "UPDATE computer.desktop SET state = $3 \
             WHERE vm_id = $1::text AND agent_id = $2::text",
        )
        .bind(&vm.id)
        .bind(agent_id)
        .bind(state.as_str())
        .execute(&mut *tx)
        .await
        .map_err(|e| backend(&e))?;
        tx.commit().await.map_err(|e| backend(&e))
    }

    async fn list_idle(
        &self,
        state: VmState,
        before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError> {
        // Cross-tenant by design: the SECURITY DEFINER function is the only way to see rows
        // before any `app.user_id` is known.
        let rows = sqlx::query(
            "SELECT id::text AS id, user_id::text AS user_id \
             FROM computer.list_idle_vms($1, to_timestamp($2::bigint), $3::bigint::int)",
        )
        .bind(state.as_str())
        .bind(before)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| backend(&e))?;
        idle_vms(&rows)
    }

    async fn list_stale(
        &self,
        now: i64,
        start_before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError> {
        // Cross-tenant like `list_idle`: only the SECURITY DEFINER function sees every tenant.
        let rows = sqlx::query(
            "SELECT id::text AS id, user_id::text AS user_id \
             FROM computer.list_stale_vms(to_timestamp($1::bigint), to_timestamp($2::bigint), \
             $3::bigint::int)",
        )
        .bind(now)
        .bind(start_before)
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| backend(&e))?;
        idle_vms(&rows)
    }

    async fn image_version_counts(&self) -> Result<Vec<ImageVersionCount>, StoreError> {
        // Cross-tenant like `list_idle`: only the SECURITY DEFINER function sees every tenant.
        let rows: Vec<(String, i64)> = sqlx::query_as(
            "SELECT image_version, count FROM computer.image_version_counts() \
             ORDER BY image_version",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| backend(&e))?;
        Ok(rows
            .into_iter()
            .map(|(image_version, count)| ImageVersionCount {
                image_version,
                count,
            })
            .collect())
    }
}

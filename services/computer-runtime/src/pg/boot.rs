//! The `computer.vm` columns about how the VM cold-boots: the size it last booted at and whether
//! its next boot must use a fresh system disk. Written under the caller's own claim, with no event.

use crate::size::VmSize;
use crate::store::{StoreError, VmRow};

use super::rows::{row_of, COLUMNS};
use super::{backend, PgStore};

impl PgStore {
    /// `VmStore::set_booted_size`.
    pub(super) async fn write_booted_size(
        &self,
        row: &VmRow,
        size: VmSize,
    ) -> Result<Option<VmRow>, StoreError> {
        let column = |v: u32| i32::try_from(v).unwrap_or(i32::MAX);
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "UPDATE computer.vm SET booted_vcpus = $3, booted_mem_mib = $4, \
             booted_workspace_gib = $5, version = version + 1 \
             WHERE id = $1::text AND user_id = $2::text AND version = $6 \
             RETURNING {COLUMNS}"
        );
        let updated = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&row.id)
            .bind(&row.user_id)
            .bind(column(size.vcpus))
            .bind(column(size.mem_mib))
            .bind(column(size.workspace_gib))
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

    /// `VmStore::set_fresh_root_next`.
    pub(super) async fn write_fresh_root_next(
        &self,
        row: &VmRow,
        fresh: bool,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut tx = self.begin(&row.user_id).await.map_err(|e| backend(&e))?;
        let sql = format!(
            "UPDATE computer.vm SET fresh_root_next = $3, version = version + 1 \
             WHERE id = $1::text AND user_id = $2::text AND version = $4 \
             RETURNING {COLUMNS}"
        );
        let updated = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&row.id)
            .bind(&row.user_id)
            .bind(fresh)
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
}

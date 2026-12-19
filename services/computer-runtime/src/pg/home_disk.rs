//! `HomeDiskStore` over the placement columns of `computer.vm` (migration 0344). Runs under the
//! user's `app.user_id`, as the table's row-level security requires.

use async_trait::async_trait;
use sqlx::Row;

use crate::home_disk::{DurableDisk, HomeDisk, HomeDiskStore};
use crate::store::StoreError;

use super::{backend, PgStore};

const HOME_DISK_SQL: &str = "SELECT pinned_node_id, disk_generation, lease_epoch, \
     durable_disk_ref, durable_disk_generation \
     FROM computer.vm WHERE user_id = $1::text AND id = $2::text";

fn home_disk_of(r: &sqlx::postgres::PgRow) -> Result<HomeDisk, sqlx::Error> {
    let object_ref: Option<String> = r.try_get("durable_disk_ref")?;
    let generation: Option<i64> = r.try_get("durable_disk_generation")?;
    let durable = match (object_ref, generation) {
        (Some(object_ref), Some(generation)) => Some(DurableDisk {
            object_ref,
            generation,
        }),
        (None, None) => None,
        _ => {
            return Err(sqlx::Error::Decode(
                "durable_disk_ref and durable_disk_generation are not set together".into(),
            ))
        }
    };
    let disk = HomeDisk {
        pinned_node_id: r.try_get("pinned_node_id")?,
        disk_generation: r.try_get("disk_generation")?,
        lease_epoch: r.try_get("lease_epoch")?,
        durable,
    };
    disk.validate().map_err(|e| sqlx::Error::Decode(e.into()))?;
    Ok(disk)
}

#[async_trait]
impl HomeDiskStore for PgStore {
    async fn home_disk(&self, user_id: &str, vm_id: &str) -> Result<Option<HomeDisk>, StoreError> {
        let mut tx = self.begin(user_id).await.map_err(|e| backend(&e))?;
        let row = sqlx::query(HOME_DISK_SQL)
            .bind(user_id)
            .bind(vm_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| backend(&e))?;
        tx.rollback().await.map_err(|e| backend(&e))?;
        row.map(|r| home_disk_of(&r))
            .transpose()
            .map_err(|e| backend(&e))
    }
}

//! The in-memory [`HomeDiskStore`]: a VM without a recorded placement has the default one, as a
//! row of the column defaults does in Postgres.

use async_trait::async_trait;

use crate::home_disk::{HomeDisk, HomeDiskStore};
use crate::store::{StoreError, VmStore};

use super::MemStore;

impl MemStore {
    /// Records the placement of VM `vm_id` (a test stand-in for the later writers).
    pub fn set_home_disk(&self, vm_id: &str, disk: HomeDisk) {
        self.0
            .lock()
            .unwrap()
            .home_disks
            .insert(vm_id.to_string(), disk);
    }
}

#[async_trait]
impl HomeDiskStore for MemStore {
    async fn home_disk(&self, user_id: &str, vm_id: &str) -> Result<Option<HomeDisk>, StoreError> {
        if self.get_by_id(user_id, vm_id).await?.is_none() {
            return Ok(None);
        }
        let g = self.0.lock().unwrap();
        Ok(Some(g.home_disks.get(vm_id).cloned().unwrap_or_default()))
    }
}

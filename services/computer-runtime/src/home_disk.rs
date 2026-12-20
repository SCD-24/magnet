use async_trait::async_trait;

use crate::store::StoreError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DurableDisk {
    pub object_ref: String,
    pub generation: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HomeDisk {
    pub pinned_node_id: Option<String>,
    pub disk_generation: i64,
    pub lease_epoch: i64,
    pub durable: Option<DurableDisk>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BootPlacement {
    Allowed,
    Refused { stale_copy_available: bool },
}

impl HomeDisk {
    #[must_use]
    pub fn durable_is_current(&self) -> bool {
        self.durable
            .as_ref()
            .is_some_and(|d| d.generation == self.disk_generation)
    }

    #[must_use]
    pub fn boot_placement(&self, node: &str) -> BootPlacement {
        if self.durable_is_current() || self.pinned_node_id.as_deref() == Some(node) {
            return BootPlacement::Allowed;
        }
        if self.pinned_node_id.is_none() && self.disk_generation == 0 && self.durable.is_none() {
            return BootPlacement::Allowed;
        }
        BootPlacement::Refused {
            stale_copy_available: self.durable.is_some(),
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.disk_generation < 0 || self.lease_epoch < 0 {
            return Err("negative home disk counter".into());
        }
        if self.pinned_node_id.as_deref() == Some("") {
            return Err("empty pinned_node_id".into());
        }
        if let Some(d) = &self.durable {
            if d.object_ref.is_empty() || d.generation < 0 {
                return Err("invalid durable disk copy".into());
            }
            if d.generation > self.disk_generation {
                return Err("durable disk copy is ahead of the disk".into());
            }
        }
        Ok(())
    }
}

#[async_trait]
pub trait HomeDiskStore: Send + Sync {
    async fn home_disk(&self, user_id: &str, vm_id: &str) -> Result<Option<HomeDisk>, StoreError>;
}

#[cfg(test)]
mod tests;

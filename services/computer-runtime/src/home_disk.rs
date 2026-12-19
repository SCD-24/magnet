//! Where a VM's home disk lives and which copy is current (#165, `computer.vm` columns of
//! migration 0344), and the one rule that says whether a node may boot the VM from it.
//!
//! Read side only: nothing writes these columns yet, and the lifecycle does not consult the rule
//! yet (it needs a node identity first). Every VM today has the default placement (no pin,
//! generation 0, no durable copy), which the rule treats as "any node may boot it", so wiring the
//! rule in later changes nothing for a single-node deployment.

use async_trait::async_trait;

use crate::store::StoreError;

/// The durable (object storage) copy of a home disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DurableDisk {
    /// Object key of the copy. Never empty.
    pub object_ref: String,
    /// The [`HomeDisk::disk_generation`] the copy holds; never ahead of the disk's.
    pub generation: i64,
}

/// The placement of one VM's home disk, as stored on its `computer.vm` row.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HomeDisk {
    /// The node holding the only current copy of the disk; `None` when any node may boot the VM.
    pub pinned_node_id: Option<String>,
    /// Bumped on every cold shutdown; starts at 0.
    pub disk_generation: i64,
    /// Fencing token a boot takes; only ever grows; starts at 0.
    pub lease_epoch: i64,
    /// The durable copy, if one was uploaded.
    pub durable: Option<DurableDisk>,
}

/// Whether a node may boot a VM from its home disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BootPlacement {
    /// The node may boot the VM: the disk is not pinned elsewhere, or the durable copy is current.
    Allowed,
    /// The node must not boot the VM: it would start from a disk that is missing or out of date.
    /// The caller reports `home_disk_unavailable`; it never starts a fresh disk instead.
    Refused {
        /// A durable copy exists, but is older than the disk (restoring it rolls files back).
        stale_copy_available: bool,
    },
}

impl HomeDisk {
    /// Whether the durable copy holds the current generation of the disk.
    #[must_use]
    pub fn durable_is_current(&self) -> bool {
        self.durable
            .as_ref()
            .is_some_and(|d| d.generation == self.disk_generation)
    }

    /// Whether `node` may boot the VM (design note D2, D3).
    ///
    /// - A current durable copy: any node may boot it.
    /// - Otherwise the pinned node may, and no other.
    /// - A disk that has never been shut down cold (generation 0, no pin, no durable copy: a new
    ///   VM or one from before this column existed) is bootable anywhere, because there is
    ///   nothing to lose.
    /// - Anything else fails closed, whether the pinned node is gone or merely another node.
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

    /// Checks what the database constraints promise, so a row written around them is reported
    /// instead of acted on: no negative counter, no empty key, no copy newer than the disk.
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

/// Reads the home-disk placement of a VM. Every call runs under the user's tenant scope.
#[async_trait]
pub trait HomeDiskStore: Send + Sync {
    /// The placement of VM `vm_id` of `user_id`; `None` when the user has no such VM.
    async fn home_disk(&self, user_id: &str, vm_id: &str) -> Result<Option<HomeDisk>, StoreError>;
}

#[cfg(test)]
mod tests;

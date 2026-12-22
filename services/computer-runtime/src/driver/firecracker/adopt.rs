use super::layout::VmLayout;
use super::ImageDriver;
use crate::driver::DriverError;

impl ImageDriver {
    pub(super) async fn adopt(&self) -> Result<(), DriverError> {
        for id in self.launcher.known_vms()? {
            if let Ok(layout) = VmLayout::new(&self.cfg, &id) {
                if let Err(e) = self.reconcile(&layout).await {
                    tracing::error!(vm_id = layout.vm_id(), error = %e, "vmm not adopted");
                }
            }
        }
        Ok(())
    }

    pub(super) async fn reconcile(&self, layout: &VmLayout) -> Result<(), DriverError> {
        if self.prune_dead(layout.vm_id()) {
            return self.release(layout).await;
        }
        if self.registry().contains_key(layout.vm_id()) {
            return Ok(());
        }
        if let Some((vmm, state)) = self.launcher.reconcile(layout).await? {
            self.put(layout.vm_id(), vmm, state);
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "adopt_tests.rs"]
mod tests;

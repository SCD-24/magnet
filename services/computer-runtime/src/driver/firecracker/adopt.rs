//! Adopting the VMMs a previous run of the runtime left alive: the registry side. Finding,
//! identifying, adopting and killing them is the launcher's ([`crate::driver::launcher::VmLauncher::reconcile`]).

use super::layout::VmLayout;
use super::FirecrackerDriver;
use crate::driver::DriverError;

impl FirecrackerDriver {
    /// [`Self::reconcile`]s each VM the launcher knows ([`crate::driver::launcher::VmLauncher::known_vms`]); a VM whose
    /// VMM cannot be identified or killed is logged and left as it is.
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

    /// Makes the registry agree with the host; every operation runs it first (under the VM's
    /// lock), and so does startup. With a VMM registered nothing changes; otherwise the
    /// launcher adopts, kills or releases whatever it finds ([`crate::driver::launcher::VmLauncher::reconcile`]) and an
    /// adopted VMM is registered. `Err`, touching nothing, when the launcher cannot tell.
    pub(super) async fn reconcile(&self, layout: &VmLayout) -> Result<(), DriverError> {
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

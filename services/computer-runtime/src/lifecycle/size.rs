use crate::driver::{DriverError, DriverErrorKind, VmSpec};
use crate::machine::VmKind;
use crate::settings::Settings;
use crate::size::{boot_size, BootSize, SizeFailure, VmSize};
use crate::store::VmRow;

use super::lease::Fault;
use super::Lifecycle;

#[derive(Debug, Clone, Copy)]
pub(super) struct SizedBoot {
    settings: Settings,
    size: BootSize,
}

fn failure_of(fault: &Fault) -> Option<SizeFailure> {
    match fault {
        Fault::LeaseLost => None,
        Fault::Timeout => Some(SizeFailure::BootFailed),
        Fault::Driver(e) => match e.kind() {
            DriverErrorKind::Failed | DriverErrorKind::SnapshotUnusable(_) => {
                Some(SizeFailure::BootFailed)
            }
            DriverErrorKind::HostMemoryInsufficient => Some(SizeFailure::HostMemoryInsufficient),
            DriverErrorKind::WorkspaceGrowFailed => Some(SizeFailure::WorkspaceGrowFailed),
            DriverErrorKind::NothingArchived | DriverErrorKind::ColdTierUnavailable => None,
        },
    }
}

impl Lifecycle {
    pub(super) async fn sized_spec(
        &self,
        row: &VmRow,
        mut spec: VmSpec,
    ) -> Result<(VmSpec, Option<SizedBoot>), DriverError> {
        let (VmKind::Isolated, Some(agent)) = (row.kind, row.agent_id.as_deref()) else {
            return Ok((spec, None));
        };
        let settings = self.settings.get(&row.user_id, agent).await;
        let settings = settings.map_err(|e| DriverError::new(format!("size unreadable: {e}")))?;
        let limits = self.driver.size_limits();
        let size = boot_size(&settings.size, settings.size_failure, row.booted, &limits);
        if settings.size_failure.is_none() && settings.size.above(limits.max) {
            self.record_size_failure(row, SizeFailure::AboveCap).await;
        }
        spec.size = Some(size);
        Ok((spec, Some(SizedBoot { settings, size })))
    }

    pub(super) async fn note_failed_boot(
        &self,
        row: &VmRow,
        sized: Option<SizedBoot>,
        fault: &Fault,
    ) {
        let Some(sized) = sized else { return };
        if !sized.settings.size.is_set() || sized.settings.size_failure.is_some() {
            return;
        }
        if let Some(failure) = failure_of(fault) {
            tracing::warn!(vm_id = %row.id, reason = failure.as_str(), "boot at the stored size failed");
            self.record_size_failure(row, failure).await;
        }
    }

    async fn record_size_failure(&self, row: &VmRow, failure: SizeFailure) {
        let Some(agent) = row.agent_id.as_deref() else {
            return;
        };
        let saved = self
            .settings
            .set_size_failure(&row.user_id, agent, Some(failure));
        if let Err(e) = saved.await {
            tracing::error!(vm_id = %row.id, error = %e, "size failure not recorded");
        }
    }

    pub(super) async fn note_booted(
        &self,
        row: VmRow,
        sized: Option<SizedBoot>,
        spec: &VmSpec,
    ) -> VmRow {
        let Some(sized) = sized else { return row };
        let size = self.booted_size(&row, sized.size, spec).await;
        if row.booted == Some(size) {
            return row;
        }
        match self.store.set_booted_size(&row, size).await {
            Ok(Some(recorded)) => recorded,
            Ok(None) => {
                tracing::warn!(vm_id = %row.id, "booted size not recorded: row moved on");
                row
            }
            Err(e) => {
                tracing::error!(vm_id = %row.id, error = %e, "booted size not recorded");
                row
            }
        }
    }

    async fn booted_size(&self, row: &VmRow, size: BootSize, spec: &VmSpec) -> VmSize {
        let default = self.driver.size_limits().default;
        let asked = size.workspace_gib.unwrap_or(default.workspace_gib);
        let last = row.booted.map_or(asked, |b| b.workspace_gib.max(asked));
        let workspace_gib = match self.driver.workspace_gib(spec).await {
            Ok(Some(gib)) => gib,
            Ok(None) => last,
            Err(e) => {
                tracing::warn!(vm_id = %row.id, error = %e, "workspace size unreadable");
                last
            }
        };
        VmSize {
            vcpus: size.vcpus.unwrap_or(default.vcpus),
            mem_mib: size.mem_mib.unwrap_or(default.mem_mib),
            workspace_gib,
        }
    }
}

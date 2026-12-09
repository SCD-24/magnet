//! Adopting the VMMs a previous run of the runtime left alive.

use std::time::Duration;

use super::api::ApiClient;
use super::ident::Owner;
use super::layout::VmLayout;
use super::process::Vmm;
use super::transport;
use super::{archive, FirecrackerDriver, API_TIMEOUT, TERMINATE_WAIT};
use crate::driver::relay::Relays;
use crate::driver::{DriverError, VmmState};

/// How long an adoption probe waits for a VMM's API.
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

impl FirecrackerDriver {
    /// Walks `<state_dir>/<firecracker binary name>/*` and [`Self::reconcile`]s each VM; a VM
    /// whose VMM cannot be identified or killed is logged and left as it is.
    pub(super) async fn adopt(&self) -> Result<(), DriverError> {
        let base = self.cfg.state_dir.join(self.cfg.exec_name());
        let entries = match std::fs::read_dir(&base) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(super::files::io_err(&base, &e)),
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let layout = name
                .to_str()
                .and_then(|id| VmLayout::new(&self.cfg, id).ok());
            if let Some(layout) = layout {
                if let Err(e) = self.reconcile(&layout).await {
                    tracing::error!(vm_id = layout.vm_id(), error = %e, "vmm not adopted");
                }
            }
        }
        Ok(())
    }

    /// Makes the registry agree with the pidfile; every operation runs it first (under the
    /// VM's lock), and so does startup. With a VMM registered, or no pidfile pid, nothing
    /// changes. A pidfile naming this VM's own VMM ([`Owner::of`]) that answers `GET /` as
    /// running, or as paused without a restorable snapshot, is registered; any other VMM of
    /// its own is killed (a paused one beside a restorable snapshot never ran from it, so the
    /// VM stays hibernated). An adopted VMM gets its guest-to-host relays bound afresh (those
    /// of the run or operation that launched it stopped with it); when binding fails, that is
    /// logged and its host ports stay closed: it fails closed rather than killing the guest. A
    /// pidfile naming any other process is not trusted: that process is
    /// never signalled and the VMM counts as gone. Unless registered, the VM's sockets, pidfile
    /// and network are then removed. `Err`, touching nothing, when the kill fails or `/proc`
    /// cannot identify the pidfile's process: it may be this VM's VMM, so no VMM may be
    /// launched over it and its resources may not be released.
    pub(super) async fn reconcile(&self, layout: &VmLayout) -> Result<(), DriverError> {
        let vm_id = layout.vm_id();
        if self.registry().contains_key(vm_id) {
            return Ok(());
        }
        let Some(pid) = read_pid(layout) else {
            return Ok(());
        };
        match Owner::of(&self.proc, pid, layout) {
            Ok(Some(owner)) => {
                if self.adopt_or_kill(layout, owner).await? {
                    return Ok(());
                }
            }
            Ok(None) => tracing::warn!(
                vm_id,
                pid,
                "pidfile names a process that is not this vm's vmm; not adopted, not signalled"
            ),
            Err(e) => {
                return Err(DriverError::new(format!(
                    "vm {vm_id}: pidfile pid {pid} cannot be identified ({e}); {UNIDENTIFIED}"
                )))
            }
        }
        self.release(layout).await
    }

    /// Registers `owner`, this VM's VMM (`true`), or kills it; see [`Self::reconcile`].
    async fn adopt_or_kill(&self, layout: &VmLayout, owner: Owner) -> Result<bool, DriverError> {
        let (vm_id, pid) = (layout.vm_id(), owner.pid());
        let probe = ApiClient::new(layout.api_socket(), PROBE_TIMEOUT);
        let state = vmm_state(&probe).await;
        let restorable = archive::has_snapshot(layout);
        if let Some(state) = state.filter(|s| *s == VmmState::Running || !restorable) {
            let api = ApiClient::new(layout.api_socket(), API_TIMEOUT);
            let relays = transport::bind(&self.cfg, layout).unwrap_or_else(|e| {
                tracing::error!(vm_id, error = %e, "relays not bound; the guest's host ports stay closed");
                Relays::default()
            });
            let relayed = relays.len();
            self.put(vm_id, Vmm::adopted(owner, api).with_relays(relays), state);
            tracing::info!(vm_id, pid, ?state, relayed, "adopted running vmm");
            return Ok(true);
        }
        if state.is_some() {
            tracing::warn!(
                vm_id,
                pid,
                "paused vmm beside a restorable snapshot; killing it"
            );
        } else {
            tracing::warn!(vm_id, pid, "vmm api does not answer; killing it");
        }
        Vmm::adopted(owner, probe).terminate(TERMINATE_WAIT).await?;
        Ok(false)
    }
}

/// Why a VMM `/proc` cannot identify is left alone.
const UNIDENTIFIED: &str = "the pidfile's process cannot be identified (the runtime needs \
     CAP_SYS_PTRACE to read /proc/<pid>/root); it may be this vm's vmm, so it is not adopted, \
     signalled or cleaned up, and the vm cannot start until it is gone";

fn read_pid(layout: &VmLayout) -> Option<u32> {
    std::fs::read_to_string(layout.pidfile())
        .ok()?
        .trim()
        .parse()
        .ok()
}

/// The guest state `GET /` reports; `None` when the API does not answer or the guest never
/// started.
async fn vmm_state(api: &ApiClient) -> Option<VmmState> {
    match api.get("/").await.ok()?.get("state")?.as_str()? {
        "Running" => Some(VmmState::Running),
        "Paused" => Some(VmmState::Paused),
        _ => None,
    }
}

#[cfg(test)]
#[path = "adopt_tests.rs"]
mod tests;

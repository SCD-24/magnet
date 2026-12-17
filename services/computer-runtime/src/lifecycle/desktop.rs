//! Desktop operations of the orchestrator, and the gate that pushes control locks to the daemon.

use std::sync::Arc;

use tonic::Status;

use crate::control::{ControlSink, ControlState};
use crate::desktop::{DesktopDriver, DesktopHandle, DesktopSpec, DesktopStream};
use crate::machine::{VmKind, VmState};
use crate::metrics::{Outcome, Phase, Series};
use crate::store::{shared_access, DesktopRow, DesktopState, VmKey, VmRow, VmStore};

use super::{conflict, driver_status, vm_busy, Lifecycle, MAX_ATTEMPTS};

#[path = "verify.rs"]
mod verify;
#[path = "workspace.rs"]
mod workspace;

/// Pushes lock changes to the VM daemon that hosts the agent's desktop.
pub(super) struct DaemonGate {
    pub(super) store: Arc<dyn VmStore>,
    pub(super) desktops: Arc<dyn DesktopDriver>,
}

#[async_trait::async_trait]
impl ControlSink for DaemonGate {
    async fn changed(&self, user_id: &str, agent_id: &str, state: ControlState) {
        let keys = [
            VmKey {
                user_id: user_id.to_string(),
                kind: VmKind::Isolated,
                agent_id: Some(agent_id.to_string()),
            },
            VmKey {
                user_id: user_id.to_string(),
                kind: VmKind::Shared,
                agent_id: None,
            },
        ];
        for key in keys {
            let vm = match self.store.get(&key).await {
                Ok(Some(vm)) if vm.state == VmState::Running => vm,
                Ok(_) => continue,
                Err(e) => {
                    tracing::warn!(error = %e, "lock not pushed to the vm daemon");
                    return;
                }
            };
            // A VM without this agent's desktop has nothing to gate; the lock is pushed again
            // when the desktop starts.
            if !matches!(self.store.desktop(&vm, agent_id).await, Ok(Some(_))) {
                continue;
            }
            if let Err(e) = self
                .desktops
                .set_control(&vm.spec(), agent_id, state.blocks_agent())
                .await
            {
                tracing::warn!(error = %e, vm_id = %vm.id, "lock not pushed to the vm daemon");
            }
        }
    }
}

impl Lifecycle {
    /// Brings up `agent_id`'s desktop on the VM for `key` and records it in `computer.desktop`
    /// as `active`. The VM must be RUNNING and not held by a driver call (`UNAVAILABLE`,
    /// `vm_busy`); one whose guest identity is due for renewal is reset first
    /// ([`Self::renew_if_due`]). An isolated VM only hosts its own agent. The display number is allocated
    /// once per agent and VM and stays stable across restarts.
    pub async fn ensure_desktop(
        &self,
        key: &VmKey,
        agent_id: &str,
    ) -> Result<(DesktopRow, DesktopHandle), Status> {
        let mut vm = self.running_vm(key, agent_id).await?;
        if vm.pending.is_some_and(|p| p.live(self.clock.now_secs())) {
            return Err(vm_busy());
        }
        if let Some(renewed) = self.renew_if_due(key, &vm).await? {
            vm = renewed;
        }
        // The live setting decides the mount, not the value cached on the VM row at its last wake.
        let shared = shared_access(self.store.as_ref(), &vm, agent_id).await?;
        self.apply_shared(&mut vm, shared).await?;
        let desktop = self.store.open_desktop(&vm, agent_id).await?;
        let spec = DesktopSpec {
            agent_id: agent_id.to_string(),
            display: desktop.display,
            shared_enabled: shared,
        };
        let since = tokio::time::Instant::now();
        let ensured = self.desktops.ensure(&vm.spec(), &spec).await;
        self.time_desktop(Phase::EnsureDesktop, since, &ensured);
        match ensured {
            Ok(handle) => {
                // A restarted daemon forgot who holds the lock.
                self.control.resync(&vm.user_id, agent_id).await;
                let reconciled = if handle.display == desktop.display {
                    desktop
                } else {
                    tracing::warn!(
                        vm_id = %vm.id,
                        agent_id = %agent_id,
                        stored_display = desktop.display,
                        live_display = handle.display,
                        "reconciling stored desktop display with live daemon display"
                    );
                    DesktopRow {
                        display: handle.display,
                        ..desktop
                    }
                };
                Ok((reconciled, handle))
            }
            Err(e) => {
                self.close_desktop_best_effort(&vm, agent_id).await;
                Err(driver_status(&e))
            }
        }
    }

    /// Opens a byte relay to `agent_id`'s desktop on the VM for `key`, starting the desktop if
    /// needed. The VM must be RUNNING (`FAILED_PRECONDITION` otherwise) and not held by a driver
    /// call such as a pause (`UNAVAILABLE`, `vm_busy`); opening counts as VM activity so the idle
    /// loop does not pause a VM someone just opened.
    pub async fn open_stream(&self, key: &VmKey, agent_id: &str) -> Result<DesktopStream, Status> {
        let vm = self.running_vm(key, agent_id).await?;
        if vm.pending.is_some_and(|p| p.live(self.clock.now_secs())) {
            return Err(vm_busy());
        }
        self.ensure_desktop(key, agent_id).await?;
        let vm = self.active_vm(key, agent_id).await?;
        let since = tokio::time::Instant::now();
        let opened = self.desktops.open_stream(&vm.spec(), agent_id).await;
        self.time_desktop(Phase::StreamOpen, since, &opened);
        opened.map_err(|e| driver_status(&e))
    }

    /// Records the daemon call of `phase` that began at `since` and ended with `r`.
    fn time_desktop<T, E>(&self, phase: Phase, since: tokio::time::Instant, r: &Result<T, E>) {
        let series = Series::new(phase).outcome(Outcome::of(r));
        self.metrics.observe(series, since.elapsed());
    }

    /// Stops `agent_id`'s desktop and records it as `closed`. Idempotent; `NOT_FOUND` when the
    /// agent never had a desktop on that VM.
    pub async fn stop_desktop(&self, key: &VmKey, agent_id: &str) -> Result<DesktopRow, Status> {
        let vm = self.running_vm(key, agent_id).await?;
        let Some(desktop) = self.store.desktop(&vm, agent_id).await? else {
            return Err(Status::not_found("desktop_not_found"));
        };
        self.desktops
            .stop(&vm.spec(), agent_id)
            .await
            .map_err(|e| driver_status(&e))?;
        self.store
            .set_desktop_state(&vm, agent_id, DesktopState::Closed)
            .await?;
        Ok(DesktopRow {
            state: DesktopState::Closed,
            ..desktop
        })
    }

    /// The RUNNING VM a desktop of `agent_id` may live in.
    async fn running_vm(&self, key: &VmKey, agent_id: &str) -> Result<VmRow, Status> {
        if key.kind == VmKind::Isolated && key.agent_id.as_deref() != Some(agent_id) {
            return Err(Status::invalid_argument(
                "agent_id must own the isolated vm",
            ));
        }
        let vm = self.status(key).await?;
        if vm.state != VmState::Running {
            return Err(Status::failed_precondition("vm_not_running"));
        }
        Ok(vm)
    }

    /// The RUNNING VM for `key` with activity recorded on it; `UNAVAILABLE` (`vm_busy`) while a
    /// driver call holds it, so nothing is opened under an in-flight pause.
    async fn active_vm(&self, key: &VmKey, agent_id: &str) -> Result<VmRow, Status> {
        for _ in 0..MAX_ATTEMPTS {
            let vm = self.running_vm(key, agent_id).await?;
            let now = self.clock.now_secs();
            if vm.pending.is_some_and(|p| p.live(now)) {
                return Err(vm_busy());
            }
            // `None`: the row moved since the read (or holds an expired claim); look again.
            if let Some(active) = self.store.mark_active(&vm, now).await? {
                return Ok(active);
            }
        }
        Err(conflict())
    }

    /// A failed start must not leave the row claiming an active desktop.
    async fn close_desktop_best_effort(&self, vm: &VmRow, agent_id: &str) {
        if let Err(e) = self
            .store
            .set_desktop_state(vm, agent_id, DesktopState::Closed)
            .await
        {
            tracing::error!(error = %e, vm_id = %vm.id, "could not record desktop failure");
        }
    }
}

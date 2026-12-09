//! Secret windows: the secrets an agent may use on its VM right now although the VM would not
//! otherwise let its attached secrets through (#45).
//!
//! On a shared VM where an agent has root, the placement check says attached secrets may not be
//! injected (`attached_secrets` false): root there can act as a sibling. A secret window lifts that
//! for one secret of one agent for a while. The Guard keeps the windows; the proxy asks it with
//! `ListOpenSecretWindows` which handles are open for the agent on the VM.
//!
//! Order is the point: [`SecretWindows::open_for`] first confirms with the placement gate that the
//! agent is placed on the VM the connection came from, and asks about windows only then, for that
//! same VM id. An agent that is not placed, or whose placement the Guard could not confirm, has no
//! windows and costs no windows call.
//!
//! Fail closed: a Guard error, a timeout and a full check queue are an `Err`, never "no windows" and
//! never "open". The caller then refuses the request `secret_window_unavailable`: it neither sends
//! it without the secret nor with it. A warning names only a fixed reason label (the gRPC code
//! name), never a handle or a value. An agent that is not placed, or whose placement the Guard could
//! not answer, is not a lookup failure: no window is asked about, so it has none (`Ok`, empty), and
//! the request gets only the secrets its VM already allows, as before windows existed (#900).
//!
//! Bounded: at most [`MAX_CHECKS_PER_VM`] windows calls per VM and [`MAX_CONCURRENT_CHECKS`] in all
//! are in flight; past either, the lookup fails (`check_cap`) and the request is refused. Callers
//! look up windows only after the request's budget and size checks, so a refused request costs the
//! Guard nothing.
//!
//! Uncached on purpose: every call asks the Guard, so a window that closes stops injection on the
//! very next request, also on a connection that is already open. Calls are not shared either.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use guard_proto::guard::v1::ListOpenSecretWindowsRequest;
use tokio::sync::Semaphore;
use tokio::time::timeout;
use tonic::Status;

use super::placement::{PlacementGate, MAX_CHECKS_PER_VM};
use super::shadow::{
    code_reason, GuardCheck, CHECK_TIMEOUT, MAX_CONCURRENT_CHECKS, REASON_CAP, REASON_TIMEOUT,
};

/// The Guard's windows question, abstracted so tests need no network.
#[tonic::async_trait]
pub trait WindowBackend: Send + Sync {
    /// `ListOpenSecretWindows`: the handles of the open windows of `agent` of `user` on `vm`.
    async fn open_handles(&self, user: &str, agent: &str, vm: &str) -> Result<Vec<String>, Status>;
}

#[tonic::async_trait]
impl WindowBackend for GuardCheck {
    async fn open_handles(&self, user: &str, agent: &str, vm: &str) -> Result<Vec<String>, Status> {
        let req = ListOpenSecretWindowsRequest {
            user_id: user.to_owned(),
            agent_id: agent.to_owned(),
            vm_id: vm.to_owned(),
        };
        let resp = self
            .client
            .clone()
            .list_open_secret_windows(req)
            .await?
            .into_inner();
        Ok(resp.secret_handles)
    }
}

/// Asks, per request, which secret windows are open for an agent placed on a VM.
pub struct SecretWindows {
    backend: Arc<dyn WindowBackend>,
    placement: Arc<PlacementGate>,
    permits: Semaphore,
    /// Windows calls in flight per VM id (at most [`MAX_CHECKS_PER_VM`]); an entry exists only
    /// while its count is above zero. Without this share one VM's requests could take the whole
    /// shared pool and make other VMs' windows lookups fail (#903, infosec F2).
    per_vm: Arc<Mutex<HashMap<String, usize>>>,
}

/// One slot of a VM's share of the windows calls, given back on drop.
struct VmSlot {
    per_vm: Arc<Mutex<HashMap<String, usize>>>,
    vm: String,
}

impl Drop for VmSlot {
    fn drop(&mut self) {
        let mut per_vm = self.per_vm.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(n) = per_vm.get_mut(&self.vm) {
            *n -= 1;
            if *n == 0 {
                per_vm.remove(&self.vm);
            }
        }
    }
}

impl std::fmt::Debug for SecretWindows {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SecretWindows")
    }
}

impl SecretWindows {
    /// Windows asked of `backend`, only for agents `placement` confirms on the VM.
    #[must_use]
    pub fn new(backend: Arc<dyn WindowBackend>, placement: Arc<PlacementGate>) -> Self {
        Self {
            backend,
            placement,
            permits: Semaphore::new(MAX_CONCURRENT_CHECKS),
            per_vm: Arc::default(),
        }
    }

    /// A slot of `vm`'s share of the windows calls, or `None` when it already has its share running.
    fn take_vm_slot(&self, vm: &str) -> Option<VmSlot> {
        let mut per_vm = self.per_vm.lock().unwrap_or_else(PoisonError::into_inner);
        let n = per_vm.entry(vm.to_owned()).or_insert(0);
        if *n >= MAX_CHECKS_PER_VM {
            return None;
        }
        *n += 1;
        Some(VmSlot {
            per_vm: self.per_vm.clone(),
            vm: vm.to_owned(),
        })
    }

    /// The handles of the open windows of `agent` of `user` on `vm`; empty when the agent is not
    /// placed on `vm` (the Guard then is not asked about windows) or its placement could not be
    /// answered (no windows call either). Never cached.
    ///
    /// # Errors
    /// The fixed reason the Guard's windows answer failed: a gRPC code name, `timeout` or
    /// `check_cap`. Callers refuse the request; they never read it as "no windows".
    pub async fn open_for(
        &self,
        user: &str,
        agent: &str,
        vm: &str,
    ) -> Result<Vec<String>, &'static str> {
        if !self.placement.placement(user, agent, vm).await.placed {
            return Ok(Vec::new());
        }
        let Some(_slot) = self.take_vm_slot(vm) else {
            return Err(unavailable(vm, agent, REASON_CAP));
        };
        let Ok(_permit) = self.permits.try_acquire() else {
            return Err(unavailable(vm, agent, REASON_CAP));
        };
        match timeout(CHECK_TIMEOUT, self.backend.open_handles(user, agent, vm)).await {
            Ok(Ok(handles)) => Ok(handles),
            Ok(Err(status)) => Err(unavailable(vm, agent, code_reason(status.code()))),
            Err(_) => Err(unavailable(vm, agent, REASON_TIMEOUT)),
        }
    }
}

/// Logs a windows question that got no answer and returns its `reason`.
fn unavailable(vm: &str, agent: &str, reason: &'static str) -> &'static str {
    tracing::warn!(vm_id = %vm, agent_id = %agent, reason, "egress.secret_windows_unavailable");
    reason
}

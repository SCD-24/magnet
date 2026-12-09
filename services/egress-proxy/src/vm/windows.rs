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
//! Fail closed: a Guard error, a timeout and a full check queue mean no windows. A warning names
//! only a fixed reason label (the gRPC code name), never a handle or a value.
//!
//! Uncached on purpose: every call asks the Guard, so a window that closes stops injection on the
//! very next request, also on a connection that is already open. Calls are not shared either.

use std::sync::Arc;

use guard_proto::guard::v1::ListOpenSecretWindowsRequest;
use tokio::sync::Semaphore;
use tokio::time::timeout;
use tonic::Status;

use super::placement::PlacementGate;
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
        }
    }

    /// The handles of the open windows of `agent` of `user` on `vm`; empty when the agent is not
    /// placed on `vm` (the Guard then is not asked about windows), and when the Guard could not
    /// answer either question. Never cached.
    pub async fn open_for(&self, user: &str, agent: &str, vm: &str) -> Vec<String> {
        if !self.placement.placement(user, agent, vm).await.placed {
            return Vec::new();
        }
        let Ok(_permit) = self.permits.try_acquire() else {
            return unavailable(vm, agent, REASON_CAP);
        };
        match timeout(CHECK_TIMEOUT, self.backend.open_handles(user, agent, vm)).await {
            Ok(Ok(handles)) => handles,
            Ok(Err(status)) => unavailable(vm, agent, code_reason(status.code())),
            Err(_) => unavailable(vm, agent, REASON_TIMEOUT),
        }
    }
}

/// Logs a windows question that got no answer; no windows.
fn unavailable(vm: &str, agent: &str, reason: &'static str) -> Vec<String> {
    tracing::warn!(vm_id = %vm, agent_id = %agent, reason, "egress.secret_windows_unavailable");
    Vec::new()
}

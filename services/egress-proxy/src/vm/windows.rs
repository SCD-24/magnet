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

#[tonic::async_trait]
pub trait WindowBackend: Send + Sync {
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

pub struct SecretWindows {
    backend: Arc<dyn WindowBackend>,
    placement: Arc<PlacementGate>,
    permits: Semaphore,
    per_vm: Arc<Mutex<HashMap<String, usize>>>,
}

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
    #[must_use]
    pub fn new(backend: Arc<dyn WindowBackend>, placement: Arc<PlacementGate>) -> Self {
        Self {
            backend,
            placement,
            permits: Semaphore::new(MAX_CONCURRENT_CHECKS),
            per_vm: Arc::default(),
        }
    }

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

fn unavailable(vm: &str, agent: &str, reason: &'static str) -> &'static str {
    tracing::warn!(vm_id = %vm, agent_id = %agent, reason, "egress.secret_windows_unavailable");
    reason
}

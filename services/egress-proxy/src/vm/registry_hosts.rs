use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

pub const REGISTRY_ALLOW_TTL: Duration = Duration::from_secs(5);
pub const MAX_REGISTRY_ALLOWS: usize = 256;
pub const REGISTRY_REFUSE_TTL: Duration = Duration::from_secs(5);
pub const MAX_REGISTRY_REFUSALS: usize = 256;
pub const REGISTRY_ASKS_PER_VM: usize = 32;
pub const REGISTRY_ASK_WINDOW: Duration = Duration::from_secs(5);
pub const MAX_REGISTRY_VMS: usize = 1024;

pub type RegistryKey = (String, String, String);

#[derive(Debug, Default)]
pub struct RegistryAllows {
    entries: Mutex<HashMap<RegistryKey, Instant>>,
}

impl RegistryAllows {
    #[must_use]
    pub fn allowed(&self, key: &RegistryKey) -> bool {
        let entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        entries
            .get(key)
            .is_some_and(|at| at.elapsed() < REGISTRY_ALLOW_TTL)
    }

    pub fn store(&self, key: RegistryKey) {
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        if entries.len() >= MAX_REGISTRY_ALLOWS {
            entries.retain(|_, at| at.elapsed() < REGISTRY_ALLOW_TTL);
        }
        if entries.len() < MAX_REGISTRY_ALLOWS || entries.contains_key(&key) {
            entries.insert(key, Instant::now());
        }
    }
}

#[derive(Default)]
struct VmAsks {
    started: VecDeque<Instant>,
    refused: HashMap<String, Instant>,
}

impl VmAsks {
    fn expire(&mut self) {
        while self
            .started
            .front()
            .is_some_and(|at| at.elapsed() >= REGISTRY_ASK_WINDOW)
        {
            self.started.pop_front();
        }
        self.refused
            .retain(|_, at| at.elapsed() < REGISTRY_REFUSE_TTL);
    }

    fn idle(&mut self) -> bool {
        self.expire();
        self.started.is_empty() && self.refused.is_empty()
    }
}

#[derive(Default)]
pub struct RegistryAsks {
    vms: Mutex<HashMap<String, VmAsks>>,
}

impl std::fmt::Debug for RegistryAsks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RegistryAsks")
    }
}

impl RegistryAsks {
    #[must_use]
    pub fn refused(&self, vm_id: &str, host: &str) -> bool {
        let vms = self.vms.lock().unwrap_or_else(PoisonError::into_inner);
        vms.get(vm_id)
            .and_then(|vm| vm.refused.get(host))
            .is_some_and(|at| at.elapsed() < REGISTRY_REFUSE_TTL)
    }

    #[must_use]
    pub fn take(&self, vm_id: &str) -> bool {
        let mut vms = self.vms.lock().unwrap_or_else(PoisonError::into_inner);
        if !vms.contains_key(vm_id) && vms.len() >= MAX_REGISTRY_VMS {
            vms.retain(|_, vm| !vm.idle());
            if vms.len() >= MAX_REGISTRY_VMS {
                return false;
            }
        }
        let vm = vms.entry(vm_id.to_owned()).or_default();
        vm.expire();
        if vm.started.len() >= REGISTRY_ASKS_PER_VM {
            return false;
        }
        vm.started.push_back(Instant::now());
        true
    }

    pub fn store_refusal(&self, vm_id: &str, host: String) {
        let mut vms = self.vms.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(vm) = vms.get_mut(vm_id) else {
            return;
        };
        if vm.refused.len() >= MAX_REGISTRY_REFUSALS {
            vm.expire();
        }
        if vm.refused.len() < MAX_REGISTRY_REFUSALS || vm.refused.contains_key(&host) {
            vm.refused.insert(host, Instant::now());
        }
    }
}

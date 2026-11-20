//! Hosts a user added for the registries path, as the Guard last answered them:
//! a short cache of `CheckRegistryHost` answers that were `allowed`, a short
//! cache of definite refusals per VM, and a per-VM bound on the calls made.
//!
//! An allowed answer depends on whether that agent's run is attended, so its
//! key is user, agent and host and an entry is never shared between agents. A
//! refusal is kept per VM and host and is checked first, so it never turns into
//! an allow. An error or a timeout is never stored: the next connection asks
//! again, within the VM's bound.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use tokio::time::Instant;

/// Longest an allowed answer is reused. Never above 5 s: a run that stops
/// being attended loses its added hosts within this time.
pub const REGISTRY_ALLOW_TTL: Duration = Duration::from_secs(5);
/// Most allowed answers kept at once.
pub const MAX_REGISTRY_ALLOWS: usize = 256;
/// Longest a refusal is reused for the same VM and host. Never above 5 s: a
/// host the user adds is reachable within this time.
pub const REGISTRY_REFUSE_TTL: Duration = Duration::from_secs(5);
/// Most refusals kept per VM.
pub const MAX_REGISTRY_REFUSALS: usize = 256;
/// Most `CheckRegistryHost` calls one VM may start in [`REGISTRY_ASK_WINDOW`].
/// Every call ends within the Guard check timeout, which is shorter than the
/// window, so this also bounds the calls of one VM in flight.
pub const REGISTRY_ASKS_PER_VM: usize = 32;
/// The sliding window [`REGISTRY_ASKS_PER_VM`] counts in.
pub const REGISTRY_ASK_WINDOW: Duration = Duration::from_secs(5);
/// Most VMs tracked at once; a VM past it is refused without a call.
pub const MAX_REGISTRY_VMS: usize = 1024;

/// User id, agent id and normalised host.
pub type RegistryKey = (String, String, String);

/// Allowed answers by [`RegistryKey`], each with the time it was given.
#[derive(Debug, Default)]
pub struct RegistryAllows {
    entries: Mutex<HashMap<RegistryKey, Instant>>,
}

impl RegistryAllows {
    /// Whether `key` was allowed less than [`REGISTRY_ALLOW_TTL`] ago.
    #[must_use]
    pub fn allowed(&self, key: &RegistryKey) -> bool {
        let entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        entries
            .get(key)
            .is_some_and(|at| at.elapsed() < REGISTRY_ALLOW_TTL)
    }

    /// Keeps an allowed answer for `key`; a cache still full after dropping
    /// expired entries skips the insert.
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

/// One VM's recent calls and refusals.
#[derive(Default)]
struct VmAsks {
    /// Start times of the calls in the current window, oldest first.
    started: VecDeque<Instant>,
    /// Refused normalised hosts, each with the time of the refusal.
    refused: HashMap<String, Instant>,
}

impl VmAsks {
    /// Drops calls older than the window and expired refusals.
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

    /// True once nothing of this VM is live.
    fn idle(&mut self) -> bool {
        self.expire();
        self.started.is_empty() && self.refused.is_empty()
    }
}

/// Per-VM call bound and refusal cache, keyed by the preamble `vm_id`.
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
    /// Whether the Guard refused `host` for `vm_id` less than
    /// [`REGISTRY_REFUSE_TTL`] ago.
    #[must_use]
    pub fn refused(&self, vm_id: &str, host: &str) -> bool {
        let vms = self.vms.lock().unwrap_or_else(PoisonError::into_inner);
        vms.get(vm_id)
            .and_then(|vm| vm.refused.get(host))
            .is_some_and(|at| at.elapsed() < REGISTRY_REFUSE_TTL)
    }

    /// Takes one call of `vm_id`'s bound; false when [`REGISTRY_ASKS_PER_VM`]
    /// calls started in the last [`REGISTRY_ASK_WINDOW`], or when
    /// [`MAX_REGISTRY_VMS`] other VMs are live.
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

    /// Keeps a refusal of `host` for `vm_id`; a VM that is not tracked, or
    /// whose cache is still full after dropping expired entries, skips it.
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

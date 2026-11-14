//! Which VMs' program replays are due, which run, and which a newer cold boot superseded: one
//! replay runs per VM at a time ([`super::Lifecycle::replay_programs`]).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tokio::sync::watch;

use crate::store::VmRow;

/// The VMs whose replay is due and those whose replay runs.
#[derive(Debug, Clone, Default)]
pub(super) struct ReplayGate(Arc<Mutex<Replays>>);

#[derive(Debug, Default)]
struct Replays {
    due: HashSet<String>,
    /// Closed once its replay ended.
    running: HashMap<String, watch::Receiver<()>>,
    /// The row of a cold boot that settled while the replay of its VM ran; that replay runs it next.
    queued: HashMap<String, VmRow>,
    /// VMs whose running replay a cold boot is settling under.
    interrupted: HashSet<String>,
}

impl Replays {
    fn runs(&mut self, vm_id: &str) -> bool {
        self.running.retain(|_, ended| ended.has_changed().is_ok());
        self.running.contains_key(vm_id)
    }
}

impl ReplayGate {
    fn lock(&self) -> MutexGuard<'_, Replays> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Marks `vm_id`'s programs due to replay.
    pub(super) fn mark_due(&self, vm_id: &str) {
        self.lock().due.insert(vm_id.to_owned());
    }

    /// Takes `vm`'s due mark; the sender to drop once its replay ends. `None` when none was due,
    /// or when a replay of `vm` already runs: that one then replays `vm` next.
    pub(super) fn take(&self, vm: &VmRow) -> Option<watch::Sender<()>> {
        let mut replays = self.lock();
        if !replays.due.remove(&vm.id) {
            return None;
        }
        if replays.runs(&vm.id) {
            replays.queued.insert(vm.id.clone(), vm.clone());
            return None;
        }
        replays.interrupted.remove(&vm.id);
        let (done, ended) = watch::channel(());
        replays.running.insert(vm.id.clone(), ended);
        Some(done)
    }

    /// Notes that a cold boot of `vm_id` is settling, so a replay running for it stops.
    pub(super) fn interrupt(&self, vm_id: &str) {
        let mut replays = self.lock();
        if replays.runs(vm_id) {
            replays.interrupted.insert(vm_id.to_owned());
        }
    }

    /// Whether a newer cold boot of `vm_id` settles or waits while its replay runs.
    pub(super) fn superseded(&self, vm_id: &str) -> bool {
        let replays = self.lock();
        replays.queued.contains_key(vm_id) || replays.interrupted.contains(vm_id)
    }

    /// The row of the cold boot that waits for the replay of `vm_id`; `None` ends that replay.
    pub(super) fn next(&self, vm_id: &str) -> Option<VmRow> {
        let mut replays = self.lock();
        replays.interrupted.remove(vm_id);
        let next = replays.queued.remove(vm_id);
        if next.is_none() {
            replays.running.remove(vm_id);
        }
        next
    }

    /// The receiver that closes once the replay of `vm_id` in flight ends, if one runs.
    pub(super) fn running(&self, vm_id: &str) -> Option<watch::Receiver<()>> {
        self.lock().running.get(vm_id).cloned()
    }
}

//! Who may have background programs on which VM, and the facts about an owner that decide their
//! fate and that of its wakes. The daemon runs the programs; this record exists because the runtime must keep a VM
//! awake for them and must stop them when no action token can be minted any more.
//!
//! A start is recorded before it reaches the daemon and stays in flight until it ends. While it is,
//! its program may appear at any moment, so nothing may forget the owner: no stop or listing can
//! vouch for a program that does not exist yet. A runtime that crashes mid-start never ends it, so
//! the mark also expires on its own at `start_until`, past the last moment such a start can land.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;

use crate::desktop::START_PROGRAM_DEADLINE_S;
use crate::store::{IdleVm, StoreError, VmRow, VmStore};

/// Seconds a recorded start counts as in flight unless it ends first:
/// [`START_PROGRAM_DEADLINE_S`], plus time to dial the daemon before that deadline starts.
pub const PROGRAM_START_TRACK_S: i64 = 150;
const _: () = assert!(PROGRAM_START_TRACK_S.unsigned_abs() > START_PROGRAM_DEADLINE_S);

/// One agent that may have programs on one VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramOwner {
    /// The VM.
    pub vm_id: String,
    /// The agent.
    pub agent_id: String,
    /// Owning user.
    pub user_id: String,
    /// New with every start and never repeated, even when the row is forgotten and inserted again,
    /// so a finished stop cannot forget a start that raced it.
    pub epoch: i64,
    /// The agent's programs here must stop; survives the VM's sleep until the daemon confirmed it.
    pub stop_pending: bool,
    /// Starts recorded and not ended; meaningful only until `start_until`.
    pub starts_open: i32,
    /// When the open starts stop counting, in epoch seconds.
    pub start_until: i64,
}

impl ProgramOwner {
    /// Whether a start of this owner may still reach the daemon at `now`.
    #[must_use]
    pub fn start_in_flight(&self, now: i64) -> bool {
        self.starts_open > 0 && self.start_until > now
    }
}

/// A queued or running task that is holding its agent's due wakes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HoldingTask {
    /// The task.
    pub task_id: String,
    /// Its status: `queued` or `running`.
    pub status: String,
}

impl HoldingTask {
    /// When the task was created, in epoch seconds: the time in its ULID. 0 when its id is no ULID.
    #[must_use]
    pub fn created_at(&self) -> i64 {
        let parsed = ulid::Ulid::from_string(&self.task_id).ok();
        parsed.map_or(0, |u| i64::try_from(u.timestamp_ms() / 1000).unwrap_or(0))
    }
}

/// Persistence of [`ProgramOwner`] rows and the owner facts. A read that fails must never be
/// taken to mean "stop".
#[async_trait]
pub trait ProgramStore: Send + Sync {
    /// Records that `agent_id` may have programs on `vm`, giving it an `epoch` no record had before
    /// and opening a start that counts as in flight until `until`; open starts that expired by
    /// `now` are dropped. Runs before the start reaches the daemon, so no program runs untracked.
    /// Leaves `stop_pending` alone.
    async fn record_owner(
        &self,
        vm: &VmRow,
        agent_id: &str,
        now: i64,
        until: i64,
    ) -> Result<(), StoreError>;
    /// Ends one open start of `agent_id` on `vm`: the daemon answered, so it can land no more.
    async fn end_start(&self, vm: &VmRow, agent_id: &str) -> Result<(), StoreError>;
    /// The owners on `vm`.
    async fn owners(&self, vm: &VmRow) -> Result<Vec<ProgramOwner>, StoreError>;
    /// Every VM `agent_id` may have programs on.
    async fn owned_by(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Vec<ProgramOwner>, StoreError>;
    /// Marks `owner`'s programs for stopping, whatever its epoch.
    async fn mark_stop(&self, owner: &ProgramOwner) -> Result<(), StoreError>;
    /// Forgets `owner` after its programs stopped; a no-op when a start was recorded since it was
    /// read, on this row or on one inserted after it went, as the epoch then differs.
    async fn forget_owner(&self, owner: &ProgramOwner) -> Result<(), StoreError>;
    /// Forgets every owner on `vm`: it cold-booted, so its programs are gone and so is anything
    /// left to stop. An owner with a start in flight at `now` stays, as that start may land on the
    /// new guest. A no-op once the stored VM's version is no longer `vm.version`: the row moved on
    /// since this caller last held it, so the guest may be another holder's, with programs on it.
    async fn clear_vm(&self, vm: &VmRow, now: i64) -> Result<(), StoreError>;
    /// One page of VMs with an owner, ordered by id, after `after`, across users. A VM may have
    /// moved on by the time it is read; callers re-read it.
    async fn list_vms(&self, after: &str, limit: i64) -> Result<Vec<IdleVm>, StoreError>;
    /// Whether `agent_id`'s programs should stop: it was archived or no longer exists.
    async fn should_stop(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError>;
    /// Whether `agent_id` has an unfinished task.
    async fn has_unfinished_task(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError>;
    /// The task holding `agent_id`'s due wakes: a running one before a queued one, or `None`.
    /// A task that awaits approval, control or delegations holds none.
    async fn wake_holding_task(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Option<HoldingTask>, StoreError>;
}

#[derive(Debug, Default)]
struct MemState {
    owners: BTreeMap<(String, String), ProgramOwner>,
    /// The last epoch drawn, as the sequence of migration 0102: one counter that a row's removal
    /// does not touch.
    last_epoch: i64,
    stopping: HashSet<String>,
    unfinished: HashSet<String>,
    holding: HashMap<String, HoldingTask>,
    facts_fail: bool,
    writes_fail: bool,
    owners_fail: bool,
}

/// The in-memory [`ProgramStore`]: the lifecycle's default and the tests'. Agents have no task and
/// need no stop until told otherwise.
pub struct MemPrograms {
    state: Mutex<MemState>,
    /// Where [`ProgramStore::clear_vm`] reads the stored VM's version.
    vms: Arc<dyn VmStore>,
}

impl MemPrograms {
    /// Empty, judging [`ProgramStore::clear_vm`] by the VMs of `vms`.
    #[must_use]
    pub fn new(vms: Arc<dyn VmStore>) -> Self {
        Self {
            state: Mutex::default(),
            vms,
        }
    }

    fn state(&self) -> Result<std::sync::MutexGuard<'_, MemState>, StoreError> {
        self.state
            .lock()
            .map_err(|e| StoreError::Backend(e.to_string()))
    }

    fn set(&self, change: impl FnOnce(&mut MemState)) {
        if let Ok(mut s) = self.state.lock() {
            change(&mut s);
        }
    }

    /// Makes `agent_id` read as archived or deleted, or not.
    pub fn set_should_stop(&self, agent_id: &str, stop: bool) {
        self.set(|s| toggle(&mut s.stopping, agent_id, stop));
    }

    /// Makes `agent_id` read as having an unfinished task, or not.
    pub fn set_unfinished(&self, agent_id: &str, unfinished: bool) {
        self.set(|s| toggle(&mut s.unfinished, agent_id, unfinished));
    }

    /// Makes `task` read as holding `agent_id`'s due wakes, or none with `None`. Separate from
    /// [`Self::set_unfinished`].
    pub fn set_holding_task(&self, agent_id: &str, task: Option<HoldingTask>) {
        self.set(|s| match task {
            Some(task) => {
                s.holding.insert(agent_id.to_string(), task);
            }
            None => {
                s.holding.remove(agent_id);
            }
        });
    }

    /// Makes the owner facts fail to read, or not.
    pub fn fail_facts(&self, fail: bool) {
        self.set(|s| s.facts_fail = fail);
    }

    /// Makes marking a stop fail, or not.
    pub fn fail_writes(&self, fail: bool) {
        self.set(|s| s.writes_fail = fail);
    }

    /// Makes reading the owners on a VM fail, or not.
    pub fn fail_owners(&self, fail: bool) {
        self.set(|s| s.owners_fail = fail);
    }

    /// Every owner, ordered by VM then agent.
    #[must_use]
    pub fn rows(&self) -> Vec<ProgramOwner> {
        self.state
            .lock()
            .map_or_default(|s| s.owners.values().cloned().collect())
    }
}

fn toggle(set: &mut HashSet<String>, item: &str, on: bool) {
    if on {
        set.insert(item.to_string());
    } else {
        set.remove(item);
    }
}

/// A row of `agent_id` on `vm` before its first start is recorded.
fn new_owner(vm: &VmRow, agent_id: &str) -> ProgramOwner {
    ProgramOwner {
        vm_id: vm.id.clone(),
        agent_id: agent_id.to_string(),
        user_id: vm.user_id.clone(),
        epoch: 0,
        stop_pending: false,
        starts_open: 0,
        start_until: 0,
    }
}

fn facts_down() -> StoreError {
    StoreError::Backend("owner facts unavailable".into())
}

#[async_trait]
impl ProgramStore for MemPrograms {
    async fn record_owner(
        &self,
        vm: &VmRow,
        agent_id: &str,
        now: i64,
        until: i64,
    ) -> Result<(), StoreError> {
        let mut s = self.state()?;
        s.last_epoch += 1;
        let epoch = s.last_epoch;
        let key = (vm.id.clone(), agent_id.to_string());
        let owner = s.owners.entry(key);
        let owner = owner.or_insert_with(|| new_owner(vm, agent_id));
        owner.epoch = epoch;
        owner.starts_open = if owner.start_until > now {
            owner.starts_open + 1
        } else {
            1
        };
        owner.start_until = until;
        Ok(())
    }

    async fn end_start(&self, vm: &VmRow, agent_id: &str) -> Result<(), StoreError> {
        let mut s = self.state()?;
        let key = (vm.id.clone(), agent_id.to_string());
        if let Some(owner) = s.owners.get_mut(&key) {
            owner.starts_open = (owner.starts_open - 1).max(0);
        }
        Ok(())
    }

    async fn owners(&self, vm: &VmRow) -> Result<Vec<ProgramOwner>, StoreError> {
        let s = self.state()?;
        if s.owners_fail {
            return Err(StoreError::Backend("owners unavailable".into()));
        }
        let on_vm = s.owners.values().filter(|o| o.vm_id == vm.id);
        Ok(on_vm.cloned().collect())
    }

    async fn owned_by(
        &self,
        user_id: &str,
        agent_id: &str,
    ) -> Result<Vec<ProgramOwner>, StoreError> {
        let s = self.state()?;
        let mine = s.owners.values();
        let mine = mine.filter(|o| o.user_id == user_id && o.agent_id == agent_id);
        Ok(mine.cloned().collect())
    }

    async fn mark_stop(&self, owner: &ProgramOwner) -> Result<(), StoreError> {
        let mut s = self.state()?;
        if s.writes_fail {
            return Err(StoreError::Backend("mark_stop failed".into()));
        }
        let key = (owner.vm_id.clone(), owner.agent_id.clone());
        if let Some(found) = s.owners.get_mut(&key) {
            found.stop_pending = true;
        }
        Ok(())
    }

    async fn forget_owner(&self, owner: &ProgramOwner) -> Result<(), StoreError> {
        let mut s = self.state()?;
        let key = (owner.vm_id.clone(), owner.agent_id.clone());
        if s.owners.get(&key).is_some_and(|o| o.epoch == owner.epoch) {
            s.owners.remove(&key);
        }
        Ok(())
    }

    async fn clear_vm(&self, vm: &VmRow, now: i64) -> Result<(), StoreError> {
        let stored = self.vms.get_by_id(&vm.user_id, &vm.id).await?;
        if stored.is_none_or(|row| row.version != vm.version) {
            return Ok(());
        }
        let mut s = self.state()?;
        s.owners
            .retain(|(id, _), owner| *id != vm.id || owner.start_in_flight(now));
        Ok(())
    }

    async fn list_vms(&self, after: &str, limit: i64) -> Result<Vec<IdleVm>, StoreError> {
        let s = self.state()?;
        let mut vms: Vec<IdleVm> = Vec::new();
        for o in s.owners.values().filter(|o| o.vm_id.as_str() > after) {
            if vms.last().is_none_or(|v| v.id != o.vm_id) {
                vms.push(IdleVm {
                    id: o.vm_id.clone(),
                    user_id: o.user_id.clone(),
                });
            }
        }
        vms.truncate(usize::try_from(limit).unwrap_or(0));
        Ok(vms)
    }

    async fn should_stop(&self, _user_id: &str, agent_id: &str) -> Result<bool, StoreError> {
        let s = self.state()?;
        if s.facts_fail {
            return Err(facts_down());
        }
        Ok(s.stopping.contains(agent_id))
    }

    async fn has_unfinished_task(
        &self,
        _user_id: &str,
        agent_id: &str,
    ) -> Result<bool, StoreError> {
        let s = self.state()?;
        if s.facts_fail {
            return Err(facts_down());
        }
        Ok(s.unfinished.contains(agent_id))
    }

    async fn wake_holding_task(
        &self,
        _user_id: &str,
        agent_id: &str,
    ) -> Result<Option<HoldingTask>, StoreError> {
        let s = self.state()?;
        if s.facts_fail {
            return Err(facts_down());
        }
        Ok(s.holding.get(agent_id).cloned())
    }
}

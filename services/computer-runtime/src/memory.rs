//! In-memory `VmStore` used by unit tests and by anything that needs the lifecycle without a
//! database. Mirrors the Postgres rules: one shared VM per user, one isolated VM per agent,
//! optimistic versioning and one event per state change.

// Test double: its mutex locks only panic if poisoned.
#![allow(clippy::missing_panics_doc)]

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use async_trait::async_trait;

use crate::machine::{DeleteReason, VmKind, VmState};
use crate::settings::{Settings, SettingsChange, SettingsStore};
use crate::size::VmSize;
use crate::store::{
    clears_root_taint, fresh_root_after, DesktopRow, DesktopState, IdleVm, ImageVersionCount,
    NewVm, Pending, StateChange, StoreError, VmDeleted, VmKey, VmOp, VmRow, VmStore,
};

mod agent_rows;
mod home_disk;
mod scratch;
mod settings;
mod wake;

pub use scratch::MemScratchClears;
pub use wake::MemWakes;

#[derive(Default)]
struct Inner {
    rows: Vec<VmRow>,
    events: Vec<StateChange>,
    deleted: Vec<VmDeleted>,
    desktops: Vec<DesktopRow>,
    /// Home-disk placement by VM id ([`MemStore::set_home_disk`]); absent means the default.
    home_disks: HashMap<String, crate::home_disk::HomeDisk>,
    /// `(user_id, agent_id)` pairs that exist; an isolated VM needs its pair here.
    agents: HashSet<(String, String)>,
    /// `(user_id, agent_id)` pairs [`MemStore::remove_agent`] purged: the `agent.deleted` evidence
    /// the folder reconcile requires.
    purged_agents: HashSet<(String, String)>,
    settings: HashMap<(String, String), Settings>,
    settings_events: Vec<SettingsChange>,
    /// `(user_id, agent_id)` pairs with a `computer.control_lock` row ([`MemStore::add_control_lock`]).
    control_locks: HashSet<(String, String)>,
    /// Injected failures of the next `claim`, `transition` and `touch` calls (see
    /// [`MemStore::fail_writes`]).
    claim_faults: Option<(WriteFault, usize)>,
    transition_faults: Option<(WriteFault, usize)>,
    touch_faults: Option<(WriteFault, usize)>,
    taint_faults: Option<(WriteFault, usize)>,
    /// Shared files as `(user_id, path, object_key)` ([`MemStore::add_folder_file`]).
    folder_files: Vec<(String, String, String)>,
    /// Release rows as `(user_id, object_key)` recorded by `release_folder_batch`.
    folder_releases: std::collections::BTreeSet<(String, String)>,
    /// One entry per non-empty folder release batch: `(user_id, agent_id, counts)`.
    folder_events: Vec<(String, String, crate::store::FolderBatch)>,
    /// How many more folder release batches succeed before they fail (`None`: never fail).
    folder_ok_left: Option<usize>,
    /// Users with a running erasure request ([`MemStore::set_erasure_running`]).
    erasures_running: HashSet<String>,
    /// Whether `erasure_running` fails ([`MemStore::fail_erasure_reads`]).
    erasure_read_fails: bool,
}

/// A VM write whose failures a test injects with [`MemStore::fail_writes`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Write {
    /// [`VmStore::claim`].
    Claim,
    /// [`VmStore::transition`].
    Transition,
    /// [`VmStore::touch`].
    Touch,
    /// [`VmStore::mark_root_tainted`].
    Taint,
}

/// How an injected write failure behaves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteFault {
    /// The write does not land and the call errs (the database is down).
    Lost,
    /// The write lands but the call errs (the commit's reply was lost).
    Committed,
    /// The write lands but the call never answers (the connection hung after the commit).
    Hung,
}

impl Inner {
    /// The fault the next `write` must suffer, if one is injected; uses it up.
    fn take_fault(&mut self, write: Write) -> Option<WriteFault> {
        let slot = match write {
            Write::Claim => &mut self.claim_faults,
            Write::Transition => &mut self.transition_faults,
            Write::Touch => &mut self.touch_faults,
            Write::Taint => &mut self.taint_faults,
        };
        let (fault, left) = slot.as_mut()?;
        let fault = *fault;
        *left -= 1;
        if *left == 0 {
            *slot = None;
        }
        Some(fault)
    }

    /// `transition` on the stored row whose version is `row`'s; `None` when there is none.
    fn transition(
        &mut self,
        row: &VmRow,
        to: VmState,
        reason: &str,
        now: i64,
        active: bool,
        pending: Option<Pending>,
    ) -> Option<VmRow> {
        let stored = self
            .rows
            .iter_mut()
            .find(|r| r.id == row.id && r.user_id == row.user_id && r.version == row.version)?;
        let from = stored.state;
        stored.state = to;
        stored.state_changed_at = now;
        stored.version += 1;
        stored.pending = pending;
        if active {
            stored.last_active_at = now;
        }
        if clears_root_taint(to, reason, stored.fresh_root_next) {
            stored.root_tainted = false;
        }
        if let Some(fresh) = fresh_root_after(to, reason) {
            stored.fresh_root_next = fresh;
        }
        let updated = stored.clone();
        self.events.push(StateChange {
            vm_id: updated.id.clone(),
            user_id: updated.user_id.clone(),
            agent_id: updated.agent_id.clone(),
            from: Some(from),
            to,
            reason: reason.to_string(),
            at: now,
        });
        Some(updated)
    }

    /// `claim` on the stored row whose version is `row`'s; `None` when there is none.
    fn claim(&mut self, row: &VmRow, pending: Option<Pending>) -> Option<VmRow> {
        let stored = self
            .rows
            .iter_mut()
            .find(|r| r.id == row.id && r.user_id == row.user_id && r.version == row.version)?;
        stored.pending = pending;
        stored.version += 1;
        Some(stored.clone())
    }
}

fn injected(write: Write) -> StoreError {
    StoreError::Backend(format!("injected {write:?} failure"))
}

/// A process-local store.
#[derive(Default)]
pub struct MemStore(Mutex<Inner>);

impl MemStore {
    /// An empty store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Declares that `user_id` owns `agent_id`, so an isolated VM may be created for it.
    pub fn add_agent(&self, user_id: &str, agent_id: &str) {
        self.0
            .lock()
            .unwrap()
            .agents
            .insert((user_id.to_string(), agent_id.to_string()));
    }

    /// Declares whether `user_id` has a running account erasure request, which
    /// `Lifecycle::erase_user_computers` requires.
    pub fn set_erasure_running(&self, user_id: &str, running: bool) {
        let mut g = self.0.lock().unwrap();
        if running {
            g.erasures_running.insert(user_id.to_string());
        } else {
            g.erasures_running.remove(user_id);
        }
    }

    /// Makes every `erasure_running` read fail (test hook; `false` clears it).
    pub fn fail_erasure_reads(&self, fails: bool) {
        self.0.lock().unwrap().erasure_read_fails = fails;
    }

    /// Every event appended so far, in order.
    #[must_use]
    pub fn events(&self) -> Vec<StateChange> {
        self.0.lock().unwrap().events.clone()
    }

    /// Every `computer.deleted` event appended so far, in order.
    #[must_use]
    pub fn deleted_events(&self) -> Vec<VmDeleted> {
        self.0.lock().unwrap().deleted.clone()
    }

    /// Every `computer.settings_changed` event appended so far, in order.
    #[must_use]
    pub fn settings_events(&self) -> Vec<SettingsChange> {
        self.0.lock().unwrap().settings_events.clone()
    }

    /// Every stored VM.
    #[must_use]
    pub fn rows(&self) -> Vec<VmRow> {
        self.0.lock().unwrap().rows.clone()
    }

    /// Every stored desktop.
    #[must_use]
    pub fn desktops(&self) -> Vec<DesktopRow> {
        self.0.lock().unwrap().desktops.clone()
    }

    /// Makes the next `times` calls of `write` fail with `fault` (test hook; `0` clears it).
    pub fn fail_writes(&self, write: Write, fault: WriteFault, times: usize) {
        let mut g = self.0.lock().unwrap();
        let slot = match write {
            Write::Claim => &mut g.claim_faults,
            Write::Transition => &mut g.transition_faults,
            Write::Touch => &mut g.touch_faults,
            Write::Taint => &mut g.taint_faults,
        };
        *slot = (times > 0).then_some((fault, times));
    }

    /// Overwrites a stored VM's `last_active_at` (test setup).
    pub fn set_last_active(&self, id: &str, at: i64) {
        for r in &mut self.0.lock().unwrap().rows {
            if r.id == id {
                r.last_active_at = at;
            }
        }
    }
}

fn matches(r: &VmRow, key: &VmKey) -> bool {
    r.user_id == key.user_id && r.kind == key.kind && r.agent_id == key.agent_id
}

#[async_trait]
impl VmStore for MemStore {
    async fn get(&self, key: &VmKey) -> Result<Option<VmRow>, StoreError> {
        let g = self.0.lock().unwrap();
        Ok(g.rows.iter().find(|r| matches(r, key)).cloned())
    }

    async fn get_by_id(&self, user_id: &str, id: &str) -> Result<Option<VmRow>, StoreError> {
        let g = self.0.lock().unwrap();
        Ok(g.rows
            .iter()
            .find(|r| r.id == id && r.user_id == user_id)
            .cloned())
    }

    async fn create(&self, new: &NewVm, now: i64) -> Result<Option<VmRow>, StoreError> {
        let mut g = self.0.lock().unwrap();
        if new.key.kind == VmKind::Isolated {
            let agent = new.key.agent_id.clone().unwrap_or_default();
            if !g.agents.contains(&(new.key.user_id.clone(), agent)) {
                return Err(StoreError::AgentNotOwned);
            }
        }
        if g.rows.iter().any(|r| matches(r, &new.key)) {
            return Ok(None);
        }
        let row = VmRow {
            id: new.id.clone(),
            user_id: new.key.user_id.clone(),
            kind: new.key.kind,
            agent_id: new.key.agent_id.clone(),
            state: VmState::Starting,
            shared_enabled: new.shared_enabled,
            image_version: new.image_version.clone(),
            image_digest: None,
            booted: None,
            fresh_root_next: false,
            root_tainted: false,
            last_active_at: now,
            state_changed_at: now,
            version: 1,
            pending: Some(Pending {
                op: VmOp::Start,
                until: new.start_until,
            }),
        };
        g.events.push(StateChange {
            vm_id: row.id.clone(),
            user_id: row.user_id.clone(),
            agent_id: row.agent_id.clone(),
            from: None,
            to: VmState::Starting,
            reason: "create".into(),
            at: now,
        });
        g.rows.push(row.clone());
        Ok(Some(row))
    }

    async fn transition(
        &self,
        row: &VmRow,
        to: VmState,
        reason: &str,
        now: i64,
        active: bool,
        pending: Option<Pending>,
    ) -> Result<Option<VmRow>, StoreError> {
        let (fault, landed) = {
            let mut g = self.0.lock().unwrap();
            let fault = g.take_fault(Write::Transition);
            if fault == Some(WriteFault::Lost) {
                return Err(injected(Write::Transition));
            }
            (fault, g.transition(row, to, reason, now, active, pending))
        };
        match (fault, landed) {
            (Some(WriteFault::Hung), _) => std::future::pending().await,
            (Some(WriteFault::Committed), Some(_)) => Err(injected(Write::Transition)),
            (_, landed) => Ok(landed),
        }
    }

    async fn claim(
        &self,
        row: &VmRow,
        pending: Option<Pending>,
    ) -> Result<Option<VmRow>, StoreError> {
        let (fault, landed) = {
            let mut g = self.0.lock().unwrap();
            let fault = g.take_fault(Write::Claim);
            if fault == Some(WriteFault::Lost) {
                return Err(injected(Write::Claim));
            }
            (fault, g.claim(row, pending))
        };
        match (fault, landed) {
            (Some(WriteFault::Hung), _) => std::future::pending().await,
            (Some(WriteFault::Committed), Some(_)) => Err(injected(Write::Claim)),
            (_, landed) => Ok(landed),
        }
    }

    async fn list_user_vms(&self, user_id: &str) -> Result<Vec<VmRow>, StoreError> {
        let g = self.0.lock().unwrap();
        let mut rows: Vec<VmRow> = g
            .rows
            .iter()
            .filter(|r| r.user_id == user_id)
            .cloned()
            .collect();
        rows.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(rows)
    }

    async fn erasure_running(&self, user_id: &str) -> Result<bool, StoreError> {
        let g = self.0.lock().unwrap();
        if g.erasure_read_fails {
            return Err(StoreError::Backend(
                "injected erasure_running failure".into(),
            ));
        }
        Ok(g.erasures_running.contains(user_id))
    }

    async fn delete_vm(
        &self,
        row: &VmRow,
        reason: DeleteReason,
        now: i64,
    ) -> Result<bool, StoreError> {
        let mut g = self.0.lock().unwrap();
        let before = g.rows.len();
        g.rows
            .retain(|r| !(r.id == row.id && r.user_id == row.user_id && r.version == row.version));
        if g.rows.len() == before {
            return Ok(false);
        }
        g.desktops.retain(|d| d.vm_id != row.id);
        let agent_id = row.agent_id.clone().unwrap_or_default();
        if reason == DeleteReason::AgentDeleted {
            g.settings.remove(&(row.user_id.clone(), agent_id.clone()));
        }
        g.deleted.push(VmDeleted {
            vm_id: row.id.clone(),
            user_id: row.user_id.clone(),
            agent_id,
            reason,
            at: now,
        });
        Ok(true)
    }

    async fn delete_settings(&self, user_id: &str, agent_id: &str) -> Result<(), StoreError> {
        let mut g = self.0.lock().unwrap();
        g.settings
            .remove(&(user_id.to_string(), agent_id.to_string()));
        Ok(())
    }

    async fn shared_setting(&self, user_id: &str, agent_id: &str) -> Result<bool, StoreError> {
        Ok(SettingsStore::get(self, user_id, agent_id)
            .await?
            .shared_enabled)
    }

    async fn set_shared_enabled(
        &self,
        row: &VmRow,
        enabled: bool,
        now: i64,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut g = self.0.lock().unwrap();
        let Some(stored) = g.rows.iter_mut().find(|r| {
            r.id == row.id
                && r.user_id == row.user_id
                && r.version == row.version
                && !r.pending.is_some_and(|p| p.live(now))
        }) else {
            return Ok(None);
        };
        stored.shared_enabled = enabled;
        stored.version += 1;
        Ok(Some(stored.clone()))
    }

    async fn set_image(
        &self,
        row: &VmRow,
        image_version: &str,
        digest: Option<&str>,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut g = self.0.lock().unwrap();
        let Some(stored) = g
            .rows
            .iter_mut()
            .find(|r| r.id == row.id && r.user_id == row.user_id && r.version == row.version)
        else {
            return Ok(None);
        };
        image_version.clone_into(&mut stored.image_version);
        stored.image_digest = digest.map(str::to_string);
        stored.version += 1;
        Ok(Some(stored.clone()))
    }

    async fn set_booted_size(
        &self,
        row: &VmRow,
        size: VmSize,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut g = self.0.lock().unwrap();
        let Some(stored) = g
            .rows
            .iter_mut()
            .find(|r| r.id == row.id && r.user_id == row.user_id && r.version == row.version)
        else {
            return Ok(None);
        };
        stored.booted = Some(size);
        stored.version += 1;
        Ok(Some(stored.clone()))
    }

    async fn set_fresh_root_next(
        &self,
        row: &VmRow,
        fresh: bool,
    ) -> Result<Option<VmRow>, StoreError> {
        let mut g = self.0.lock().unwrap();
        let Some(stored) = g
            .rows
            .iter_mut()
            .find(|r| r.id == row.id && r.user_id == row.user_id && r.version == row.version)
        else {
            return Ok(None);
        };
        stored.fresh_root_next = fresh;
        stored.version += 1;
        Ok(Some(stored.clone()))
    }

    async fn mark_root_tainted(&self, vm: &VmRow) -> Result<(), StoreError> {
        let fault = {
            let mut g = self.0.lock().unwrap();
            let fault = g.take_fault(Write::Taint);
            if fault == Some(WriteFault::Lost) {
                return Err(injected(Write::Taint));
            }
            for r in &mut g.rows {
                if r.id == vm.id && r.user_id == vm.user_id {
                    r.root_tainted = true;
                }
            }
            fault
        };
        match fault {
            Some(WriteFault::Hung) => std::future::pending().await,
            Some(WriteFault::Committed) => Err(injected(Write::Taint)),
            _ => Ok(()),
        }
    }

    async fn desktop_agents(&self, vm: &VmRow) -> Result<Vec<String>, StoreError> {
        let g = self.0.lock().unwrap();
        let on_vm = g.desktops.iter().filter(|d| d.vm_id == vm.id);
        Ok(on_vm.map(|d| d.agent_id.clone()).collect())
    }

    async fn touch(&self, row: &VmRow, now: i64) -> Result<(), StoreError> {
        let fault = {
            let mut g = self.0.lock().unwrap();
            let fault = g.take_fault(Write::Touch);
            if fault == Some(WriteFault::Lost) {
                return Err(injected(Write::Touch));
            }
            for r in &mut g.rows {
                if r.id == row.id && r.user_id == row.user_id && r.pending.is_none() {
                    r.last_active_at = now;
                    r.version += 1;
                }
            }
            fault
        };
        match fault {
            Some(WriteFault::Hung) => std::future::pending().await,
            Some(WriteFault::Committed) => Err(injected(Write::Touch)),
            _ => Ok(()),
        }
    }

    async fn mark_active(&self, row: &VmRow, now: i64) -> Result<Option<VmRow>, StoreError> {
        let mut g = self.0.lock().unwrap();
        let Some(stored) = g.rows.iter_mut().find(|r| {
            r.id == row.id
                && r.user_id == row.user_id
                && r.version == row.version
                && r.pending.is_none()
        }) else {
            return Ok(None);
        };
        stored.last_active_at = now;
        stored.version += 1;
        Ok(Some(stored.clone()))
    }

    async fn open_desktop(&self, vm: &VmRow, agent_id: &str) -> Result<DesktopRow, StoreError> {
        let mut g = self.0.lock().unwrap();
        if !g
            .agents
            .contains(&(vm.user_id.clone(), agent_id.to_string()))
        {
            return Err(StoreError::AgentNotOwned);
        }
        if let Some(d) = g
            .desktops
            .iter_mut()
            .find(|d| d.vm_id == vm.id && d.agent_id == agent_id)
        {
            d.state = DesktopState::Active;
            return Ok(d.clone());
        }
        let display = (1..=i32::MAX)
            .find(|n| {
                !g.desktops
                    .iter()
                    .any(|d| d.vm_id == vm.id && d.display == *n)
            })
            .unwrap_or(1);
        let row = DesktopRow {
            vm_id: vm.id.clone(),
            agent_id: agent_id.to_string(),
            user_id: vm.user_id.clone(),
            display,
            state: DesktopState::Active,
        };
        g.desktops.push(row.clone());
        Ok(row)
    }

    async fn desktop(&self, vm: &VmRow, agent_id: &str) -> Result<Option<DesktopRow>, StoreError> {
        let g = self.0.lock().unwrap();
        Ok(g.desktops
            .iter()
            .find(|d| d.vm_id == vm.id && d.agent_id == agent_id)
            .cloned())
    }

    async fn set_desktop_state(
        &self,
        vm: &VmRow,
        agent_id: &str,
        state: DesktopState,
    ) -> Result<(), StoreError> {
        for d in &mut self.0.lock().unwrap().desktops {
            if d.vm_id == vm.id && d.agent_id == agent_id {
                d.state = state;
            }
        }
        Ok(())
    }

    async fn list_idle(
        &self,
        state: VmState,
        before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError> {
        let g = self.0.lock().unwrap();
        let mut idle: Vec<&VmRow> = g
            .rows
            .iter()
            .filter(|r| r.state == state && r.idle_since() <= before)
            .collect();
        idle.sort_by_key(|r| r.idle_since());
        Ok(idle
            .into_iter()
            .take(usize::try_from(limit).unwrap_or(0))
            .map(|r| IdleVm {
                id: r.id.clone(),
                user_id: r.user_id.clone(),
            })
            .collect())
    }

    async fn list_stale(
        &self,
        now: i64,
        start_before: i64,
        limit: i64,
    ) -> Result<Vec<IdleVm>, StoreError> {
        let g = self.0.lock().unwrap();
        let mut stale: Vec<&VmRow> = g
            .rows
            .iter()
            .filter(|r| match r.pending {
                Some(p) => p.until <= now,
                None => r.state == VmState::Starting && r.last_active_at <= start_before,
            })
            .collect();
        // Rows without a claim first, then by deadline, as `ORDER BY pending_until NULLS FIRST`.
        stale.sort_by_key(|r| r.pending.map(|p| p.until));
        Ok(stale
            .into_iter()
            .take(usize::try_from(limit).unwrap_or(0))
            .map(|r| IdleVm {
                id: r.id.clone(),
                user_id: r.user_id.clone(),
            })
            .collect())
    }

    async fn image_version_counts(&self) -> Result<Vec<ImageVersionCount>, StoreError> {
        let g = self.0.lock().unwrap();
        let mut counts = std::collections::BTreeMap::<&str, i64>::new();
        for r in &g.rows {
            *counts.entry(r.image_version.as_str()).or_default() += 1;
        }
        Ok(counts
            .into_iter()
            .map(|(v, count)| ImageVersionCount {
                image_version: v.to_string(),
                count,
            })
            .collect())
    }
}

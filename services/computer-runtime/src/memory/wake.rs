//! The in-memory [`WakeStore`]: the lifecycle's default and the tests'. Mirrors the Postgres rules:
//! the caps, a wake ending once, a fired wake's event and a cancelled one's absence of one, and a
//! restart marking program wakes once.

use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;

use crate::config::WakeLimits;
use crate::store::{StoreError, VmRow, VmStore};
use crate::wake::{
    FiredReason, FiredWake, PendingWake, Registered, WakeKind, WakeRow, WakeStore, CANCELLED_REASON,
};

/// One stored wake and how it ended: `(fired_at, fired_reason)`, `None` while pending.
#[derive(Debug, Clone)]
struct Stored {
    row: WakeRow,
    ended: Option<(i64, &'static str)>,
}

#[derive(Debug, Default)]
struct MemState {
    wakes: BTreeMap<String, Stored>,
    events: Vec<FiredWake>,
    /// Tasks that read as cancelled (a Stop).
    cancelled_tasks: HashSet<String>,
    events_fail: bool,
    reads_fail: bool,
}

/// The in-memory [`WakeStore`].
pub struct MemWakes {
    state: Mutex<MemState>,
    /// Where [`WakeStore::mark_restarted_wakes`] reads the stored VM's version.
    vms: Arc<dyn VmStore>,
}

fn down(what: &str) -> StoreError {
    StoreError::Backend(format!("{what} unavailable"))
}

/// Whether `s` is a pending wake of `user_id`.
fn pending_of(s: &Stored, user_id: &str) -> bool {
    s.ended.is_none() && s.row.user_id == user_id
}

/// `rows` by deadline then id.
fn by_deadline(mut rows: Vec<WakeRow>) -> Vec<WakeRow> {
    rows.sort_by(|a, b| (a.deadline_at, &a.id).cmp(&(b.deadline_at, &b.id)));
    rows
}

impl MemWakes {
    /// Empty, judging [`WakeStore::mark_restarted_wakes`] by the VMs of `vms`.
    #[must_use]
    pub fn new(vms: Arc<dyn VmStore>) -> Self {
        Self {
            state: Mutex::default(),
            vms,
        }
    }

    fn state(&self) -> Result<MutexGuard<'_, MemState>, StoreError> {
        self.state
            .lock()
            .map_err(|e| StoreError::Backend(e.to_string()))
    }

    fn set(&self, change: impl FnOnce(&mut MemState)) {
        if let Ok(mut s) = self.state.lock() {
            change(&mut s);
        }
    }

    /// Makes task `task_id` read as cancelled by a Stop, or not.
    pub fn set_task_cancelled(&self, task_id: &str, cancelled: bool) {
        self.set(|s| {
            if cancelled {
                s.cancelled_tasks.insert(task_id.to_owned());
            } else {
                s.cancelled_tasks.remove(task_id);
            }
        });
    }

    /// Makes firing fail, or not.
    pub fn fail_events(&self, fail: bool) {
        self.set(|s| s.events_fail = fail);
    }

    /// Makes every read of pending wakes fail, or not.
    pub fn fail_reads(&self, fail: bool) {
        self.set(|s| s.reads_fail = fail);
    }

    /// Every wake with how it ended, `(fired_at, fired_reason)`, by id.
    #[must_use]
    pub fn wakes(&self) -> Vec<(WakeRow, Option<(i64, String)>)> {
        let all = |s: &MemState| {
            let ended = |w: &Stored| w.ended.map(|(at, why)| (at, why.to_owned()));
            s.wakes
                .values()
                .map(|w| (w.row.clone(), ended(w)))
                .collect()
        };
        self.state.lock().map_or_default(|s| all(&s))
    }

    /// The fired wakes, in order.
    #[must_use]
    pub fn events(&self) -> Vec<FiredWake> {
        self.state.lock().map_or_default(|s| s.events.clone())
    }

    /// The pending rows of `s` that `keep` selects, by deadline.
    fn pending(&self, keep: impl Fn(&WakeRow) -> bool) -> Result<Vec<WakeRow>, StoreError> {
        let s = self.state()?;
        if s.reads_fail {
            return Err(down("wake reads"));
        }
        let rows = s.wakes.values().filter(|w| w.ended.is_none());
        Ok(by_deadline(
            rows.map(|w| w.row.clone()).filter(|r| keep(r)).collect(),
        ))
    }

    /// Ends every pending wake `select` picks as cancelled at `now`; how many.
    fn cancel_where(&self, now: i64, select: impl Fn(&MemState, &Stored) -> bool) -> u64 {
        let Ok(mut s) = self.state() else { return 0 };
        let picked = s.wakes.iter().filter(|(_, w)| select(&s, w));
        let ids: Vec<String> = picked.map(|(id, _)| id.clone()).collect();
        for id in &ids {
            if let Some(w) = s.wakes.get_mut(id) {
                w.ended = Some((now, CANCELLED_REASON));
            }
        }
        u64::try_from(ids.len()).unwrap_or(u64::MAX)
    }
}

/// Which cap of `limits`, if any, refuses `row` among the stored `wakes`.
fn refusal(
    wakes: &BTreeMap<String, Stored>,
    row: &WakeRow,
    limits: &WakeLimits,
    released: &[String],
) -> Registered {
    let mine = wakes.values().filter(|w| w.row.user_id == row.user_id);
    let mine: Vec<&Stored> = mine.collect();
    let agent = |w: &&&Stored| w.row.agent_id == row.agent_id;
    let counts = |w: &&&Stored| w.ended.is_none() && !released.contains(&w.row.id);
    let pending_agent = mine.iter().filter(counts).filter(agent);
    let raw_agent = mine
        .iter()
        .filter(|w| w.ended.is_none())
        .filter(agent)
        .count();
    let raw_user = mine.iter().filter(|w| w.ended.is_none()).count();
    let since = row.created_at - limits.window_secs;
    let recent = mine
        .iter()
        .filter(agent)
        .filter(|w| w.row.created_at > since);
    let count = |n: usize| i64::try_from(n).unwrap_or(i64::MAX);
    let agent_full = count(pending_agent.count()) >= limits.agent_pending
        || count(raw_agent) >= limits.agent_pending_ceiling();
    let user_full = count(mine.iter().filter(counts).count()) >= limits.user_pending
        || count(raw_user) >= limits.user_pending_ceiling();
    if agent_full {
        Registered::AgentPendingFull
    } else if user_full {
        Registered::UserPendingFull
    } else if count(recent.count()) >= limits.agent_daily {
        Registered::AgentDailyFull
    } else {
        Registered::Stored
    }
}

#[async_trait]
impl WakeStore for MemWakes {
    async fn register_wake_releasing(
        &self,
        row: &WakeRow,
        limits: &WakeLimits,
        released: &[String],
    ) -> Result<Registered, StoreError> {
        let mut s = self.state()?;
        let verdict = refusal(&s.wakes, row, limits, released);
        if verdict == Registered::Stored {
            let stored = Stored {
                row: row.clone(),
                ended: None,
            };
            s.wakes.insert(row.id.clone(), stored);
        }
        Ok(verdict)
    }

    async fn pending_wakes(
        &self,
        user_id: &str,
        agent_id: Option<&str>,
    ) -> Result<Vec<WakeRow>, StoreError> {
        self.pending(|r| r.user_id == user_id && agent_id.is_none_or(|a| r.agent_id == a))
    }

    async fn vm_pending_wakes(&self, vm: &VmRow) -> Result<Vec<WakeRow>, StoreError> {
        self.pending(|r| r.user_id == vm.user_id && r.vm_id == vm.id)
    }

    async fn cancel_wake(
        &self,
        user_id: &str,
        wake_id: &str,
        agent_id: Option<&str>,
        now: i64,
    ) -> Result<bool, StoreError> {
        let agent_ok = |w: &Stored| agent_id.is_none_or(|a| w.row.agent_id == a);
        let hit =
            |_: &MemState, w: &Stored| w.row.id == wake_id && pending_of(w, user_id) && agent_ok(w);
        Ok(self.cancel_where(now, hit) > 0)
    }

    async fn cancel_agent_wakes(
        &self,
        user_id: &str,
        vm_id: &str,
        agent_id: &str,
        now: i64,
    ) -> Result<u64, StoreError> {
        let hit = |_: &MemState, w: &Stored| {
            pending_of(w, user_id) && w.row.vm_id == vm_id && w.row.agent_id == agent_id
        };
        Ok(self.cancel_where(now, hit))
    }

    async fn cancel_stopped_task_wakes(&self, user_id: &str, now: i64) -> Result<u64, StoreError> {
        let hit = |s: &MemState, w: &Stored| {
            pending_of(w, user_id) && s.cancelled_tasks.contains(&w.row.task_id)
        };
        Ok(self.cancel_where(now, hit))
    }

    async fn fire_wake(
        &self,
        user_id: &str,
        wake_id: &str,
        reason: FiredReason,
        now: i64,
    ) -> Result<bool, StoreError> {
        let mut s = self.state()?;
        if s.events_fail {
            return Err(down("wake events"));
        }
        let Some(w) = s.wakes.get_mut(wake_id).filter(|w| pending_of(w, user_id)) else {
            return Ok(false);
        };
        w.ended = Some((now, reason.as_str()));
        let fired = FiredWake {
            wake: w.row.clone(),
            reason,
            fired_at: now,
        };
        s.events.push(fired);
        Ok(true)
    }

    async fn mark_restarted_wakes(&self, vm: &VmRow, now: i64) -> Result<u64, StoreError> {
        let stored = self.vms.get_by_id(&vm.user_id, &vm.id).await?;
        if stored.is_none_or(|row| row.version != vm.version) {
            return Ok(0);
        }
        let mut s = self.state()?;
        let unmarked = |w: &Stored| w.row.kind == WakeKind::Program && !w.row.restarted();
        let on_vm = s.wakes.values_mut().filter(|w| pending_of(w, &vm.user_id));
        let mut marked = 0;
        for w in on_vm.filter(|w| w.row.vm_id == vm.id && unmarked(w)) {
            w.row.restarted_at = now;
            marked += 1;
        }
        Ok(marked)
    }

    async fn list_pending(
        &self,
        after_deadline: i64,
        after_id: &str,
        limit: i64,
    ) -> Result<Vec<PendingWake>, StoreError> {
        let after = |r: &WakeRow| (r.deadline_at, r.id.as_str()) > (after_deadline, after_id);
        let rows = self.pending(after)?;
        let limit = usize::try_from(limit).unwrap_or(0);
        Ok(rows.into_iter().take(limit).map(pending_of_row).collect())
    }
}

/// The scheduling fields of `r`.
fn pending_of_row(r: WakeRow) -> PendingWake {
    PendingWake {
        id: r.id,
        user_id: r.user_id,
        vm_id: r.vm_id,
        agent_id: r.agent_id,
        kind: r.kind,
        deadline_at: r.deadline_at,
    }
}

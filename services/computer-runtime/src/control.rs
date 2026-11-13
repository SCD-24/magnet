//! The control lock: who drives an agent's desktop, the agent or the user who took over.
//!
//! One lock per `(user, agent)`. No row means the agent holds it at version 0. Every change
//! bumps the version (callers pass the version they saw as `expected_version`) and appends one
//! `computer.control_changed` event in the same transaction. States and edges:
//!
//! ```text
//! agent  --take_over--> user          agent --request--> requested
//! requested --take_over--> user       requested --hand_back / timeout--> agent
//! user --hand_back / idle timeout--> agent
//! user --last viewer left--> handoff_pending --viewer back--> user
//! handoff_pending --hand_back / grace elapsed--> agent
//! ```
//!
//! The agent may only drive in `agent` and `requested`; `user` and `handoff_pending` keep it out.

#![allow(clippy::missing_panics_doc)]

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use tonic::Status;

use crate::clock::Clock;
use crate::store::StoreError;

/// Event type appended with every lock change.
pub const EVENT_TYPE: &str = "computer.control_changed";
/// Idle time of a user hold after which the lock returns to the agent (5 minutes).
pub const IDLE_SECS: i64 = 300;
/// How long before the idle timeout the user is warned (30 seconds, i.e. at 4:30).
pub const WARN_AHEAD_SECS: i64 = 30;
/// Grace after the last viewer disconnected before the lock returns to the agent.
pub const VIEWER_GONE_SECS: i64 = 60;
/// How long an agent's request for control stays open.
pub const REQUEST_SECS: i64 = 300;
/// Minimum seconds between two persisted activity refreshes of one lock.
const ACTIVITY_THROTTLE_SECS: i64 = 5;
/// Most locks handled per tick.
const BATCH: i64 = 100;
/// How many times a change re-reads after losing a race before giving up.
const MAX_ATTEMPTS: usize = 5;

/// Who holds the lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControlState {
    /// The agent drives.
    Agent,
    /// The user holds it, but the last viewer left: it returns to the agent when the grace ends.
    HandoffPending,
    /// The user drives.
    User,
    /// The agent asked the user for control and waits.
    Requested,
}

impl ControlState {
    /// Database / event name.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::HandoffPending => "handoff_pending",
            Self::User => "user",
            Self::Requested => "requested",
        }
    }

    /// Parses [`Self::as_str`].
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "agent" => Self::Agent,
            "handoff_pending" => Self::HandoffPending,
            "user" => Self::User,
            "requested" => Self::Requested,
            _ => return None,
        })
    }

    /// Whether the user's hold keeps the agent's input out.
    #[must_use]
    pub fn blocks_agent(self) -> bool {
        matches!(self, Self::User | Self::HandoffPending)
    }
}

impl fmt::Display for ControlState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One lock.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockRow {
    /// Owning user.
    pub user_id: String,
    /// The agent whose desktop is locked.
    pub agent_id: String,
    /// Current state.
    pub state: ControlState,
    /// Optimistic-concurrency version; 0 while the lock never changed.
    pub version: i32,
    /// When the state lapses back to the agent; `None` at rest.
    pub expires_at: Option<i64>,
    /// Whether the idle warning of the current user hold was already emitted.
    pub warned: bool,
}

impl LockRow {
    /// The lock nobody ever changed: the agent holds it.
    #[must_use]
    pub fn initial(user_id: &str, agent_id: &str) -> Self {
        Self {
            user_id: user_id.to_string(),
            agent_id: agent_id.to_string(),
            state: ControlState::Agent,
            version: 0,
            expires_at: None,
            warned: false,
        }
    }

    /// The principal that holds the input.
    #[must_use]
    pub fn holder(&self) -> &str {
        if self.state.blocks_agent() {
            &self.user_id
        } else {
            &self.agent_id
        }
    }
}

/// What a caller asks of the lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// The user takes the lock.
    TakeOver,
    /// The user gives it back (or declines a request).
    HandBack,
    /// The agent asks the user for control.
    Request,
    /// The last viewer disconnected.
    ViewerGone,
    /// A viewer connected again.
    ViewerBack,
    /// The timer of the current state elapsed.
    Expire,
}

/// The state a lock moves to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Next {
    /// New state.
    pub state: ControlState,
    /// New expiry.
    pub expires_at: Option<i64>,
    /// Why: recorded on the event.
    pub reason: &'static str,
}

/// Why a lock change was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlError {
    /// The caller's `expected_version` is stale; carries the current lock.
    Conflict(LockRow),
    /// The action does not apply in the current state.
    Invalid(ControlState),
    /// The agent is not the user's.
    AgentNotOwned,
    /// The database failed.
    Backend(String),
}

impl From<StoreError> for ControlError {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::AgentNotOwned => Self::AgentNotOwned,
            StoreError::Backend(m) => Self::Backend(m),
        }
    }
}

impl From<ControlError> for Status {
    fn from(e: ControlError) -> Self {
        match e {
            ControlError::Conflict(_) => Status::aborted("lock_conflict"),
            ControlError::Invalid(s) => Status::failed_precondition(format!("lock_state_{s}")),
            ControlError::AgentNotOwned => Status::permission_denied("agent_not_owned"),
            ControlError::Backend(m) => {
                tracing::error!(error = %m, "control lock store failure");
                Status::internal("store failure")
            }
        }
    }
}

/// Timers of the lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ControlTimers {
    /// Idle time of a user hold before the lock returns to the agent.
    pub idle: i64,
    /// Warning lead time before the idle timeout.
    pub warn_ahead: i64,
    /// Grace after the last viewer left.
    pub viewer_gone: i64,
    /// Lifetime of an agent's request.
    pub request: i64,
}

impl Default for ControlTimers {
    fn default() -> Self {
        Self {
            idle: IDLE_SECS,
            warn_ahead: WARN_AHEAD_SECS,
            viewer_gone: VIEWER_GONE_SECS,
            request: REQUEST_SECS,
        }
    }
}

/// Decides the move `action` makes from `row`: `Ok(None)` when it changes nothing (already
/// there, or a timer that has not elapsed), `Err` when it does not apply.
pub fn plan(
    row: &LockRow,
    action: Action,
    now: i64,
    t: &ControlTimers,
) -> Result<Option<Next>, ControlError> {
    use ControlState::{Agent, HandoffPending, Requested, User};
    let next = |state, expires_at, reason| {
        Some(Next {
            state,
            expires_at,
            reason,
        })
    };
    let user_hold = |reason| next(User, Some(now + t.idle), reason);
    Ok(match (action, row.state) {
        (Action::TakeOver, Agent | Requested | HandoffPending) => user_hold("take_over"),
        (Action::HandBack, Requested) => next(Agent, None, "request_denied"),
        (Action::HandBack, User | HandoffPending) => next(Agent, None, "hand_back"),
        (Action::Request, Agent) => next(Requested, Some(now + t.request), "request"),
        (Action::Request, s @ (User | HandoffPending)) => return Err(ControlError::Invalid(s)),
        (Action::ViewerGone, User) => {
            next(HandoffPending, Some(now + t.viewer_gone), "viewer_gone")
        }
        (Action::ViewerBack, HandoffPending) => user_hold("viewer_back"),
        (Action::TakeOver, User)
        | (Action::HandBack | Action::Expire, Agent)
        | (Action::Request, Requested)
        | (Action::ViewerGone | Action::ViewerBack, _) => None,
        (Action::Expire, s) => match row.expires_at {
            Some(at) if at <= now => next(
                Agent,
                None,
                match s {
                    User => "idle_timeout",
                    HandoffPending => "viewer_gone_timeout",
                    _ => "request_timeout",
                },
            ),
            _ => None,
        },
    })
}

/// Lock persistence. Every change also appends one `computer.control_changed` event in the same
/// transaction.
#[async_trait]
pub trait LockStore: Send + Sync {
    /// The lock of `(user_id, agent_id)`; [`LockRow::initial`] when it never changed.
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<LockRow, StoreError>;

    /// Moves `row` to `next` if its stored version still equals `row.version` (0: no row yet),
    /// bumping the version and appending the event. `Ok(None)` when another writer got there
    /// first. `AgentNotOwned` when the user does not own the agent.
    async fn transition(
        &self,
        row: &LockRow,
        next: &Next,
        now: i64,
    ) -> Result<Option<LockRow>, StoreError>;

    /// Pushes the expiry of a user hold out to `expires_at` and re-arms its warning. Neither
    /// bumps the version nor appends an event: the state did not change.
    async fn extend(&self, row: &LockRow, expires_at: i64) -> Result<(), StoreError>;

    /// Marks the idle warning as sent and appends a `computer.control_changed` event with reason
    /// `idle_warning`, without bumping the version. `Ok(None)` when the lock moved on.
    async fn warn(&self, row: &LockRow, now: i64) -> Result<Option<LockRow>, StoreError>;

    /// Locks across users that lapsed by `now`, or whose user hold is within `warn_ahead`
    /// seconds of lapsing and unwarned, soonest first.
    async fn list_due(
        &self,
        now: i64,
        warn_ahead: i64,
        limit: i64,
    ) -> Result<Vec<(String, String)>, StoreError>;
}

/// One `computer.control_changed` event, as appended with every change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlChange {
    /// Owning user.
    pub user_id: String,
    /// The agent whose lock changed.
    pub agent_id: String,
    /// State before.
    pub from: ControlState,
    /// State after.
    pub to: ControlState,
    /// Version after.
    pub version: i32,
    /// Why.
    pub reason: String,
    /// Unix seconds.
    pub at: i64,
}

#[derive(Default)]
struct MemInner {
    rows: Vec<LockRow>,
    events: Vec<ControlChange>,
    agents: Vec<(String, String)>,
}

/// A process-local [`LockStore`].
#[derive(Default)]
pub struct MemLockStore(Mutex<MemInner>);

impl MemLockStore {
    /// An empty store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Declares that `user_id` owns `agent_id`.
    ///
    /// # Panics
    /// Only if the mutex is poisoned.
    pub fn add_agent(&self, user_id: &str, agent_id: &str) {
        self.0
            .lock()
            .unwrap()
            .agents
            .push((user_id.to_string(), agent_id.to_string()));
    }

    /// Every event appended so far, in order.
    ///
    /// # Panics
    /// Only if the mutex is poisoned.
    #[must_use]
    pub fn events(&self) -> Vec<ControlChange> {
        self.0.lock().unwrap().events.clone()
    }
}

#[async_trait]
impl LockStore for MemLockStore {
    async fn get(&self, user_id: &str, agent_id: &str) -> Result<LockRow, StoreError> {
        let g = self.0.lock().unwrap();
        Ok(g.rows
            .iter()
            .find(|r| r.user_id == user_id && r.agent_id == agent_id)
            .cloned()
            .unwrap_or_else(|| LockRow::initial(user_id, agent_id)))
    }

    async fn transition(
        &self,
        row: &LockRow,
        next: &Next,
        now: i64,
    ) -> Result<Option<LockRow>, StoreError> {
        let mut g = self.0.lock().unwrap();
        let owned = g
            .agents
            .iter()
            .any(|(u, a)| *u == row.user_id && *a == row.agent_id);
        if !owned {
            return Err(StoreError::AgentNotOwned);
        }
        let idx = g
            .rows
            .iter()
            .position(|r| r.user_id == row.user_id && r.agent_id == row.agent_id);
        let current = idx.map_or(0, |i| g.rows[i].version);
        if current != row.version {
            return Ok(None);
        }
        let updated = LockRow {
            state: next.state,
            version: current + 1,
            expires_at: next.expires_at,
            warned: false,
            ..row.clone()
        };
        match idx {
            Some(i) => g.rows[i] = updated.clone(),
            None => g.rows.push(updated.clone()),
        }
        g.events.push(ControlChange {
            user_id: row.user_id.clone(),
            agent_id: row.agent_id.clone(),
            from: row.state,
            to: next.state,
            version: updated.version,
            reason: next.reason.to_string(),
            at: now,
        });
        Ok(Some(updated))
    }

    async fn extend(&self, row: &LockRow, expires_at: i64) -> Result<(), StoreError> {
        for r in &mut self.0.lock().unwrap().rows {
            if r.user_id == row.user_id
                && r.agent_id == row.agent_id
                && r.version == row.version
                && r.state == ControlState::User
            {
                r.expires_at = Some(expires_at);
                r.warned = false;
            }
        }
        Ok(())
    }

    async fn warn(&self, row: &LockRow, now: i64) -> Result<Option<LockRow>, StoreError> {
        let mut g = self.0.lock().unwrap();
        let Some(stored) = g.rows.iter_mut().find(|r| {
            r.user_id == row.user_id
                && r.agent_id == row.agent_id
                && r.version == row.version
                && r.state == ControlState::User
                && !r.warned
        }) else {
            return Ok(None);
        };
        stored.warned = true;
        let updated = stored.clone();
        g.events.push(ControlChange {
            user_id: updated.user_id.clone(),
            agent_id: updated.agent_id.clone(),
            from: updated.state,
            to: updated.state,
            version: updated.version,
            reason: "idle_warning".into(),
            at: now,
        });
        Ok(Some(updated))
    }

    async fn list_due(
        &self,
        now: i64,
        warn_ahead: i64,
        limit: i64,
    ) -> Result<Vec<(String, String)>, StoreError> {
        let g = self.0.lock().unwrap();
        let mut due: Vec<&LockRow> = g
            .rows
            .iter()
            .filter(|r| {
                r.expires_at.is_some_and(|at| {
                    at <= now
                        || (r.state == ControlState::User && !r.warned && at <= now + warn_ahead)
                })
            })
            .collect();
        due.sort_by_key(|r| r.expires_at);
        Ok(due
            .into_iter()
            .take(usize::try_from(limit).unwrap_or(0))
            .map(|r| (r.user_id.clone(), r.agent_id.clone()))
            .collect())
    }
}

type Key = (String, String);

/// Told after every lock change so the VM daemon can gate the agent's input.
#[async_trait]
pub trait ControlSink: Send + Sync {
    /// The lock of `(user_id, agent_id)` now is `state`. Failures are the sink's to log: the
    /// lock change itself already happened.
    async fn changed(&self, user_id: &str, agent_id: &str, state: ControlState);
}

/// One counted viewer of a desktop. Dropping it lowers the count exactly once, on every exit
/// path: a cancelled call, an early error, or the end of the relay it moves into.
pub struct ViewerGuard {
    control: Arc<Control>,
    key: Key,
    closed: bool,
}

impl ViewerGuard {
    /// Lowers the count and waits for the lock change the last viewer leaving causes.
    pub async fn close(mut self) {
        self.closed = true;
        let (user_id, agent_id) = &self.key;
        self.control.viewer_closed(user_id, agent_id).await;
    }
}

impl Drop for ViewerGuard {
    /// The count drops at once; the lock change follows on a task, as a drop cannot await.
    fn drop(&mut self) {
        if self.closed {
            return;
        }
        let (user_id, agent_id) = &self.key;
        if !self.control.lower(user_id, agent_id) {
            return;
        }
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            let (control, user_id, agent_id) =
                (self.control.clone(), user_id.clone(), agent_id.clone());
            rt.spawn(async move {
                control
                    .best_effort(&user_id, &agent_id, Action::ViewerGone)
                    .await;
            });
        }
    }
}

/// The control-lock service: applies [`Action`]s, tracks viewers and activity, and expires locks.
pub struct Control {
    locks: Arc<dyn LockStore>,
    clock: Arc<dyn Clock>,
    timers: ControlTimers,
    sink: Option<Arc<dyn ControlSink>>,
    viewers: Mutex<HashMap<Key, usize>>,
    touched: Mutex<HashMap<Key, i64>>,
}

impl Control {
    /// Creates the service over `locks` with the default timers.
    #[must_use]
    pub fn new(locks: Arc<dyn LockStore>, clock: Arc<dyn Clock>) -> Self {
        Self {
            locks,
            clock,
            timers: ControlTimers::default(),
            sink: None,
            viewers: Mutex::new(HashMap::new()),
            touched: Mutex::new(HashMap::new()),
        }
    }

    /// Reports every lock change to `sink`.
    #[must_use]
    pub fn with_sink(mut self, sink: Arc<dyn ControlSink>) -> Self {
        self.sink = Some(sink);
        self
    }

    /// Tells the sink about a user hold when a desktop starts: a daemon that restarted forgot it
    /// and would let the agent drive. A lock the agent holds is the daemon's default, so it is
    /// not pushed.
    pub async fn resync(&self, user_id: &str, agent_id: &str) {
        if let (Some(sink), Ok(row)) = (&self.sink, self.locks.get(user_id, agent_id).await) {
            if row.state.blocks_agent() {
                sink.changed(user_id, agent_id, row.state).await;
            }
        }
    }

    /// The current lock.
    pub async fn get(&self, user_id: &str, agent_id: &str) -> Result<LockRow, ControlError> {
        Ok(self.locks.get(user_id, agent_id).await?)
    }

    /// Applies `action`. With `expected_version`, a stale version is a [`ControlError::Conflict`]
    /// carrying the current lock; without it, a lost race is simply retried.
    pub async fn apply(
        &self,
        user_id: &str,
        agent_id: &str,
        action: Action,
        expected_version: Option<i32>,
    ) -> Result<LockRow, ControlError> {
        for _ in 0..MAX_ATTEMPTS {
            let row = self.locks.get(user_id, agent_id).await?;
            if expected_version.is_some_and(|v| v != row.version) {
                return Err(ControlError::Conflict(row));
            }
            let now = self.clock.now_secs();
            let Some(next) = plan(&row, action, now, &self.timers)? else {
                return Ok(row);
            };
            if let Some(updated) = self.locks.transition(&row, &next, now).await? {
                if let Some(sink) = &self.sink {
                    sink.changed(user_id, agent_id, updated.state).await;
                }
                return Ok(updated);
            }
            if expected_version.is_some() {
                return Err(ControlError::Conflict(
                    self.locks.get(user_id, agent_id).await?,
                ));
            }
        }
        Err(ControlError::Backend("lock kept changing".into()))
    }

    /// A viewer opened a stream on the desktop: a lock in its viewer-gone grace is the user's
    /// again.
    pub async fn viewer_opened(&self, user_id: &str, agent_id: &str) {
        self.raise(user_id, agent_id);
        self.best_effort(user_id, agent_id, Action::ViewerBack)
            .await;
    }

    /// [`Self::viewer_opened`], returning the [`ViewerGuard`] that lowers the count again. The
    /// count is raised before the first await, so the guard covers a cancellation anywhere after.
    pub async fn open_viewer(self: &Arc<Self>, user_id: &str, agent_id: &str) -> ViewerGuard {
        self.raise(user_id, agent_id);
        let guard = ViewerGuard {
            control: self.clone(),
            key: key(user_id, agent_id),
            closed: false,
        };
        self.best_effort(user_id, agent_id, Action::ViewerBack)
            .await;
        guard
    }

    /// A viewer's stream ended: when it was the last, a user hold enters its grace period.
    pub async fn viewer_closed(&self, user_id: &str, agent_id: &str) {
        if self.lower(user_id, agent_id) {
            self.best_effort(user_id, agent_id, Action::ViewerGone)
                .await;
        }
    }

    fn raise(&self, user_id: &str, agent_id: &str) {
        *self
            .viewers
            .lock()
            .unwrap()
            .entry(key(user_id, agent_id))
            .or_default() += 1;
    }

    /// Lowers the viewer count; whether that was the last viewer.
    fn lower(&self, user_id: &str, agent_id: &str) -> bool {
        let mut v = self.viewers.lock().unwrap();
        let k = key(user_id, agent_id);
        let n = v.get(&k).copied().unwrap_or(0).saturating_sub(1);
        if n == 0 {
            v.remove(&k);
        } else {
            v.insert(k, n);
        }
        n == 0
    }

    /// Whether a viewer has a stream open on `agent_id`'s desktop: one opened
    /// ([`Self::viewer_opened`]) and not yet closed ([`Self::viewer_closed`]).
    #[must_use]
    pub fn viewing(&self, user_id: &str, agent_id: &str) -> bool {
        self.viewers
            .lock()
            .unwrap()
            .contains_key(&key(user_id, agent_id))
    }

    /// The user acted on the desktop: pushes the idle timeout out (persisted at most every few
    /// seconds).
    pub async fn activity(&self, user_id: &str, agent_id: &str) {
        let now = self.clock.now_secs();
        {
            let mut t = self.touched.lock().unwrap();
            let last = t.entry(key(user_id, agent_id)).or_insert(i64::MIN);
            if now.saturating_sub(*last) < ACTIVITY_THROTTLE_SECS {
                return;
            }
            *last = now;
        }
        match self.locks.get(user_id, agent_id).await {
            Ok(row) if row.state == ControlState::User => {
                if let Err(e) = self.locks.extend(&row, now + self.timers.idle).await {
                    tracing::warn!(error = %e, "lock activity not recorded");
                }
            }
            Ok(_) => {}
            Err(e) => tracing::warn!(error = %e, "lock activity not recorded"),
        }
    }

    async fn best_effort(&self, user_id: &str, agent_id: &str, action: Action) {
        if let Err(e) = self.apply(user_id, agent_id, action, None).await {
            tracing::warn!(error = ?e, ?action, "lock change skipped");
        }
    }

    /// One expiry scan: lapsed locks return to the agent, user holds near their idle timeout are
    /// warned. Returns the changes made.
    pub async fn tick(&self) -> usize {
        let now = self.clock.now_secs();
        let due = match self
            .locks
            .list_due(now, self.timers.warn_ahead, BATCH)
            .await
        {
            Ok(due) => due,
            Err(e) => {
                tracing::error!(error = %e, "lock scan failed");
                return 0;
            }
        };
        let mut changed = 0;
        for (user_id, agent_id) in due {
            let Ok(row) = self.locks.get(&user_id, &agent_id).await else {
                continue;
            };
            let expired = row.expires_at.is_some_and(|at| at <= now);
            let res = if expired {
                self.apply(&user_id, &agent_id, Action::Expire, None)
                    .await
                    .map(|_| true)
            } else if row.state == ControlState::User && !row.warned {
                self.locks
                    .warn(&row, now)
                    .await
                    .map(|r| r.is_some())
                    .map_err(ControlError::from)
            } else {
                Ok(false)
            };
            match res {
                Ok(true) => changed += 1,
                Ok(false) => {}
                Err(e) => tracing::warn!(error = ?e, %agent_id, "lock expiry skipped"),
            }
        }
        changed
    }
}

fn key(user_id: &str, agent_id: &str) -> Key {
    (user_id.to_string(), agent_id.to_string())
}

/// Runs [`Control::tick`] every `interval` until the task is dropped.
pub async fn run_control_loop(control: Arc<Control>, interval: std::time::Duration) {
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        let n = control.tick().await;
        if n > 0 {
            tracing::info!(changes = n, "control lock scan changed locks");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clock::FakeClock;

    const USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const T0: i64 = 1_000;

    struct Fx {
        store: Arc<MemLockStore>,
        clock: Arc<FakeClock>,
        control: Control,
    }

    fn fx() -> Fx {
        let store = Arc::new(MemLockStore::new());
        store.add_agent(USER, AGENT);
        let clock = Arc::new(FakeClock::new(T0));
        let control = Control::new(store.clone(), clock.clone());
        Fx {
            store,
            clock,
            control,
        }
    }

    async fn act(f: &Fx, a: Action, v: Option<i32>) -> Result<LockRow, ControlError> {
        f.control.apply(USER, AGENT, a, v).await
    }

    #[tokio::test]
    async fn untouched_lock_is_the_agents_at_version_zero() {
        let f = fx();
        let row = f.control.get(USER, AGENT).await.unwrap();
        assert_eq!((row.state, row.version), (ControlState::Agent, 0));
        assert_eq!(row.holder(), AGENT);
    }

    #[tokio::test]
    async fn take_over_and_hand_back_bump_the_version_and_append_events() {
        let f = fx();
        let held = act(&f, Action::TakeOver, Some(0)).await.unwrap();
        assert_eq!((held.state, held.version), (ControlState::User, 1));
        assert_eq!(held.holder(), USER);
        assert_eq!(held.expires_at, Some(T0 + IDLE_SECS));
        let back = act(&f, Action::HandBack, Some(1)).await.unwrap();
        assert_eq!(
            (back.state, back.version, back.expires_at),
            (ControlState::Agent, 2, None)
        );
        let ev = f.store.events();
        assert_eq!(ev.len(), 2);
        assert_eq!(
            (ev[0].reason.as_str(), ev[0].to, ev[0].version),
            ("take_over", ControlState::User, 1)
        );
        assert_eq!(
            (ev[1].reason.as_str(), ev[1].to, ev[1].version),
            ("hand_back", ControlState::Agent, 2)
        );
    }

    #[tokio::test]
    async fn stale_expected_version_is_a_conflict_carrying_the_current_lock() {
        let f = fx();
        act(&f, Action::TakeOver, Some(0)).await.unwrap();
        let err = act(&f, Action::HandBack, Some(0)).await.unwrap_err();
        let ControlError::Conflict(cur) = err else {
            panic!("expected conflict")
        };
        assert_eq!((cur.state, cur.version), (ControlState::User, 1));
        assert_eq!(f.store.events().len(), 1);
    }

    #[tokio::test]
    async fn repeating_an_action_changes_nothing() {
        let f = fx();
        act(&f, Action::TakeOver, None).await.unwrap();
        let again = act(&f, Action::TakeOver, None).await.unwrap();
        assert_eq!(again.version, 1);
        let idle = fx();
        assert_eq!(act(&idle, Action::HandBack, None).await.unwrap().version, 0);
        assert_eq!(idle.store.events().len(), 0);
    }

    #[tokio::test]
    async fn the_agent_can_request_control_and_the_user_can_take_or_deny() {
        let f = fx();
        let r = act(&f, Action::Request, None).await.unwrap();
        assert_eq!(r.state, ControlState::Requested);
        assert!(!r.state.blocks_agent());
        let denied = act(&f, Action::HandBack, None).await.unwrap();
        assert_eq!(denied.state, ControlState::Agent);
        assert_eq!(f.store.events()[1].reason, "request_denied");
        act(&f, Action::Request, None).await.unwrap();
        assert_eq!(
            act(&f, Action::TakeOver, None).await.unwrap().state,
            ControlState::User
        );
    }

    #[tokio::test]
    async fn the_agent_cannot_request_while_the_user_drives() {
        let f = fx();
        act(&f, Action::TakeOver, None).await.unwrap();
        let err = act(&f, Action::Request, None).await.unwrap_err();
        assert_eq!(err, ControlError::Invalid(ControlState::User));
    }

    #[tokio::test]
    async fn a_user_hold_lapses_to_the_agent_after_five_idle_minutes() {
        let f = fx();
        act(&f, Action::TakeOver, None).await.unwrap();
        f.clock.advance(IDLE_SECS - 1);
        assert_eq!(f.control.tick().await, 1, "warning only");
        assert_eq!(
            f.control.get(USER, AGENT).await.unwrap().state,
            ControlState::User
        );
        f.clock.advance(1);
        assert_eq!(f.control.tick().await, 1);
        let row = f.control.get(USER, AGENT).await.unwrap();
        assert_eq!((row.state, row.version), (ControlState::Agent, 2));
        assert_eq!(f.store.events().last().unwrap().reason, "idle_timeout");
    }

    #[tokio::test]
    async fn the_idle_warning_fires_once_thirty_seconds_early() {
        let f = fx();
        act(&f, Action::TakeOver, None).await.unwrap();
        f.clock.advance(IDLE_SECS - WARN_AHEAD_SECS - 1);
        assert_eq!(f.control.tick().await, 0);
        f.clock.advance(1);
        assert_eq!(f.control.tick().await, 1);
        assert_eq!(f.control.tick().await, 0, "warned once");
        let ev = f.store.events();
        assert_eq!(ev.last().unwrap().reason, "idle_warning");
        assert_eq!(
            ev.last().unwrap().version,
            1,
            "a warning is not a state change"
        );
    }

    #[tokio::test]
    async fn activity_pushes_the_timeout_out_and_rearms_the_warning() {
        let f = fx();
        act(&f, Action::TakeOver, None).await.unwrap();
        f.clock.advance(IDLE_SECS - WARN_AHEAD_SECS);
        f.control.tick().await;
        f.control.activity(USER, AGENT).await;
        let row = f.control.get(USER, AGENT).await.unwrap();
        assert_eq!(row.expires_at, Some(f.clock.now_secs() + IDLE_SECS));
        assert!(!row.warned);
        assert_eq!(row.version, 1);
        f.clock.advance(IDLE_SECS - 1);
        assert_eq!(
            f.control.get(USER, AGENT).await.unwrap().state,
            ControlState::User
        );
    }

    #[tokio::test]
    async fn the_last_viewer_leaving_returns_the_lock_after_sixty_seconds() {
        let f = fx();
        act(&f, Action::TakeOver, None).await.unwrap();
        f.control.viewer_opened(USER, AGENT).await;
        f.control.viewer_opened(USER, AGENT).await;
        f.control.viewer_closed(USER, AGENT).await;
        assert_eq!(
            f.control.get(USER, AGENT).await.unwrap().state,
            ControlState::User
        );
        f.control.viewer_closed(USER, AGENT).await;
        let row = f.control.get(USER, AGENT).await.unwrap();
        assert_eq!(row.state, ControlState::HandoffPending);
        assert!(row.state.blocks_agent());
        f.clock.advance(VIEWER_GONE_SECS - 1);
        assert_eq!(f.control.tick().await, 0);
        f.clock.advance(1);
        assert_eq!(f.control.tick().await, 1);
        assert_eq!(
            f.control.get(USER, AGENT).await.unwrap().state,
            ControlState::Agent
        );
        assert_eq!(
            f.store.events().last().unwrap().reason,
            "viewer_gone_timeout"
        );
    }

    #[tokio::test]
    async fn a_dropped_viewer_guard_lowers_the_count() {
        let f = fx();
        let control = Arc::new(f.control);
        let guard = control.open_viewer(USER, AGENT).await;
        assert!(control.viewing(USER, AGENT));
        drop(guard);
        assert!(!control.viewing(USER, AGENT));
    }

    #[tokio::test]
    async fn a_closed_viewer_guard_lowers_the_count_once() {
        let f = fx();
        let control = Arc::new(f.control);
        let first = control.open_viewer(USER, AGENT).await;
        let _second = control.open_viewer(USER, AGENT).await;
        first.close().await;
        assert!(control.viewing(USER, AGENT), "the other viewer remains");
    }

    /// A sink that never answers once its flag is set.
    struct Stalled(std::sync::atomic::AtomicBool);

    #[async_trait]
    impl ControlSink for Stalled {
        async fn changed(&self, _: &str, _: &str, _: ControlState) {
            if self.0.load(std::sync::atomic::Ordering::SeqCst) {
                std::future::pending::<()>().await;
            }
        }
    }

    #[tokio::test]
    async fn a_cancelled_open_leaves_no_viewer_counted() {
        let store = Arc::new(MemLockStore::new());
        store.add_agent(USER, AGENT);
        let clock = Arc::new(FakeClock::new(T0));
        let sink = Arc::new(Stalled(std::sync::atomic::AtomicBool::new(false)));
        let control = Arc::new(Control::new(store, clock).with_sink(sink.clone()));
        control.viewer_opened(USER, AGENT).await;
        control
            .apply(USER, AGENT, Action::TakeOver, None)
            .await
            .unwrap();
        control.viewer_closed(USER, AGENT).await;
        sink.0.store(true, std::sync::atomic::Ordering::SeqCst);
        // The lock is in its grace, so reopening changes it and reaches the stalled sink.
        tokio::select! {
            biased;
            _ = control.open_viewer(USER, AGENT) => panic!("the sink never answers"),
            () = std::future::ready(()) => {}
        }
        assert!(!control.viewing(USER, AGENT));
    }

    #[tokio::test]
    async fn a_viewer_returning_within_the_grace_keeps_the_user_in_control() {
        let f = fx();
        act(&f, Action::TakeOver, None).await.unwrap();
        f.control.viewer_opened(USER, AGENT).await;
        f.control.viewer_closed(USER, AGENT).await;
        f.clock.advance(VIEWER_GONE_SECS - 1);
        f.control.viewer_opened(USER, AGENT).await;
        assert_eq!(
            f.control.get(USER, AGENT).await.unwrap().state,
            ControlState::User
        );
        f.clock.advance(VIEWER_GONE_SECS);
        assert_eq!(f.control.tick().await, 0);
    }

    #[tokio::test]
    async fn an_unanswered_request_lapses_to_the_agent() {
        let f = fx();
        act(&f, Action::Request, None).await.unwrap();
        f.clock.advance(REQUEST_SECS);
        assert_eq!(f.control.tick().await, 1);
        assert_eq!(
            f.control.get(USER, AGENT).await.unwrap().state,
            ControlState::Agent
        );
        assert_eq!(f.store.events().last().unwrap().reason, "request_timeout");
    }

    #[tokio::test]
    async fn a_foreign_agent_is_refused() {
        let f = fx();
        let err = f
            .control
            .apply("01ARZ3NDEKTSV4RRFFQ69G5FAX", AGENT, Action::TakeOver, None)
            .await
            .unwrap_err();
        assert_eq!(err, ControlError::AgentNotOwned);
    }

    #[test]
    fn errors_map_to_grpc_codes() {
        let row = LockRow::initial(USER, AGENT);
        assert_eq!(
            Status::from(ControlError::Conflict(row)).code(),
            tonic::Code::Aborted
        );
        assert_eq!(
            Status::from(ControlError::Invalid(ControlState::User)).code(),
            tonic::Code::FailedPrecondition
        );
        assert_eq!(
            Status::from(ControlError::AgentNotOwned).code(),
            tonic::Code::PermissionDenied
        );
    }
}

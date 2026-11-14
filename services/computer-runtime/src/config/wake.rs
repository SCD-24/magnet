//! Bounds of `wake_when`: its timeout and how many wakes an agent and a user may have.
//!
//! Why a wake fires (the `reason` of `computer.wake_fired`): `condition` when a timer reaches its
//! deadline or a waited-on program exits; `timeout` only when a program wake's deadline passes
//! before its program exits; `vm_restarted` when the VM of a pending program wake cold-boots, which
//! ends the program. A cancelled wake (by the agent, the user, a Stop of its task, or its agent
//! leaving the VM) appends no event.

/// Minutes a wake waits when `wake_when` names no `timeout_minutes` (an hour).
pub const DEFAULT_WAKE_TIMEOUT_MINUTES: i64 = 60;
/// Most minutes a `wake_when` may wait (four hours); the codec alone would allow a day.
pub const MAX_WAKE_TIMEOUT_MINUTES: i64 = 240;
/// Most pending wakes one agent may have.
pub const MAX_PENDING_WAKES_PER_AGENT: i64 = 3;
/// Most pending wakes one user may have across all their agents.
pub const MAX_PENDING_WAKES_PER_USER: i64 = 10;
/// Most wakes one agent may register in [`WAKE_DAILY_WINDOW_SECS`]. It counts registrations (rows
/// whose `created_at` lies in the window), whether or not they fired: that bounds how many woken
/// tasks an agent can cause and can be checked when the next one is registered.
pub const MAX_WAKES_PER_AGENT_PER_DAY: i64 = 48;
/// The rolling window of [`MAX_WAKES_PER_AGENT_PER_DAY`]: 24 hours.
pub const WAKE_DAILY_WINDOW_SECS: i64 = 86_400;

/// The deployment's `wake_when` bounds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WakeLimits {
    /// Minutes of a wake without `timeout_minutes`.
    pub default_timeout_minutes: i64,
    /// Most minutes of a wake.
    pub max_timeout_minutes: i64,
    /// Most pending wakes per agent.
    pub agent_pending: i64,
    /// Most pending wakes per user.
    pub user_pending: i64,
    /// Most registrations per agent per [`Self::window_secs`].
    pub agent_daily: i64,
    /// The rolling window of `agent_daily`, in seconds.
    pub window_secs: i64,
}

impl Default for WakeLimits {
    fn default() -> Self {
        Self {
            default_timeout_minutes: DEFAULT_WAKE_TIMEOUT_MINUTES,
            max_timeout_minutes: MAX_WAKE_TIMEOUT_MINUTES,
            agent_pending: MAX_PENDING_WAKES_PER_AGENT,
            user_pending: MAX_PENDING_WAKES_PER_USER,
            agent_daily: MAX_WAKES_PER_AGENT_PER_DAY,
            window_secs: WAKE_DAILY_WINDOW_SECS,
        }
    }
}

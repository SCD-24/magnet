//! Bounds of `wake_when`: its timeout and how many wakes an agent and a user may have.
//!
//! Why a wake fires (the `reason` of `computer.wake_fired`): `condition` when a timer reaches its
//! deadline or a waited-on program exits; `timeout` only when a program wake's deadline passes
//! before its program exits; `vm_restarted` when the VM of a pending program wake cold-boots, which
//! ends the program. A pending wake counts toward the pending caps until it fires or is cancelled,
//! except that a program wake whose program has exited is left out of the counts when a
//! registration the caps would refuse is retried (`Lifecycle::exited_program_wakes`); the raw
//! count, those wakes included, stays under twice each cap ([`WakeLimits::agent_pending_ceiling`],
//! [`WakeLimits::user_pending_ceiling`]). A cancelled
//! wake (by the agent, the user, a Stop of its task, or its agent leaving the VM) appends no
//! event.

/// Minutes a wake waits when `wake_when` names no `timeout_minutes` (an hour).
pub const DEFAULT_WAKE_TIMEOUT_MINUTES: i64 = 60;
/// Most minutes a `wake_when` may wait (four hours); the codec alone would allow a day.
pub const MAX_WAKE_TIMEOUT_MINUTES: i64 = 240;
/// Most pending wakes one agent may have when `WAKE_MAX_PENDING_PER_AGENT` is unset.
pub const MAX_PENDING_WAKES_PER_AGENT: i64 = 5;
/// Most pending wakes one user may have across all their agents when `WAKE_MAX_PENDING_PER_USER`
/// is unset.
pub const MAX_PENDING_WAKES_PER_USER: i64 = 30;
/// Most wakes one agent may register in [`WAKE_DAILY_WINDOW_SECS`] when
/// `WAKE_MAX_PER_AGENT_PER_DAY` is unset. It counts registrations (rows
/// whose `created_at` lies in the window), whether or not they fired: that bounds how many woken
/// tasks an agent can cause and can be checked when the next one is registered.
pub const MAX_WAKES_PER_AGENT_PER_DAY: i64 = 48;
/// The rolling window of [`MAX_WAKES_PER_AGENT_PER_DAY`]: 24 hours.
pub const WAKE_DAILY_WINDOW_SECS: i64 = 86_400;

/// Seconds a due wake may be held by a task of its agent before the listing flags it stale and the
/// sweep logs it at warn (six hours). Only a flag: a held wake is never fired, dropped or cancelled
/// for its age, because firing it would start a second task for an agent whose task is still
/// working, and dropping it would lose the user's intent. Not configurable.
pub const MAX_WAKE_HOLD_SECS: i64 = 21_600;

const AGENT_PENDING_KEY: &str = "WAKE_MAX_PENDING_PER_AGENT";
const USER_PENDING_KEY: &str = "WAKE_MAX_PENDING_PER_USER";
const AGENT_DAILY_KEY: &str = "WAKE_MAX_PER_AGENT_PER_DAY";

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
    /// Seconds a due wake may be held before it is flagged stale ([`MAX_WAKE_HOLD_SECS`]).
    pub max_hold_secs: i64,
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
            max_hold_secs: MAX_WAKE_HOLD_SECS,
        }
    }
}

/// `key` as a positive whole number, else `default`. A set value that is empty, not a number or
/// not above zero is ignored with a warning: a typo in a cap must not stop the runtime.
fn positive_or(get: &impl Fn(&str) -> Option<String>, key: &str, default: i64) -> i64 {
    let Some(raw) = get(key) else { return default };
    match raw.trim().parse::<i64>() {
        Ok(n) if n > 0 => n,
        _ => {
            tracing::warn!(key, value = %raw, default, "invalid wake limit; using the default");
            default
        }
    }
}

/// How many times a pending cap the raw pending count (released wakes included) may reach.
pub const RAW_PENDING_CEILING_FACTOR: i64 = 2;

impl WakeLimits {
    /// Most pending wakes one agent may hold, those of exited programs included: a registration
    /// the agent cap refuses leaves such wakes out of the count (they wait for the sweep, which
    /// defers while the agent has a queued or running task), and without this bound one task could
    /// start and exit program after program and pile up wakes without limit (up to the daily cap).
    #[must_use]
    pub const fn agent_pending_ceiling(&self) -> i64 {
        self.agent_pending
            .saturating_mul(RAW_PENDING_CEILING_FACTOR)
    }

    /// [`Self::agent_pending_ceiling`] for all the agents of one user.
    #[must_use]
    pub const fn user_pending_ceiling(&self) -> i64 {
        self.user_pending.saturating_mul(RAW_PENDING_CEILING_FACTOR)
    }

    /// The defaults with the caps `WAKE_MAX_PENDING_PER_USER`, `WAKE_MAX_PENDING_PER_AGENT` and
    /// `WAKE_MAX_PER_AGENT_PER_DAY` read through `get` (an environment lookup). A value that is
    /// unset keeps its default; one that is empty, zero, negative or not a whole number does too,
    /// and logs a warning. The timeouts, the window and the hold ages are not configurable.
    pub fn from_lookup(get: &impl Fn(&str) -> Option<String>) -> Self {
        let defaults = Self::default();
        Self {
            agent_pending: positive_or(get, AGENT_PENDING_KEY, defaults.agent_pending),
            user_pending: positive_or(get, USER_PENDING_KEY, defaults.user_pending),
            agent_daily: positive_or(get, AGENT_DAILY_KEY, defaults.agent_daily),
            ..defaults
        }
    }
}

pub const DEFAULT_WAKE_TIMEOUT_MINUTES: i64 = 60;
pub const MAX_WAKE_TIMEOUT_MINUTES: i64 = 240;
pub const MAX_PENDING_WAKES_PER_AGENT: i64 = 5;
pub const MAX_PENDING_WAKES_PER_USER: i64 = 30;

pub const MAX_WAKE_HOLD_SECS: i64 = 21_600;

const AGENT_PENDING_KEY: &str = "WAKE_MAX_PENDING_PER_AGENT";
const USER_PENDING_KEY: &str = "WAKE_MAX_PENDING_PER_USER";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WakeLimits {
    pub default_timeout_minutes: i64,
    pub max_timeout_minutes: i64,
    pub agent_pending: i64,
    pub user_pending: i64,
    pub max_hold_secs: i64,
}

impl Default for WakeLimits {
    fn default() -> Self {
        Self {
            default_timeout_minutes: DEFAULT_WAKE_TIMEOUT_MINUTES,
            max_timeout_minutes: MAX_WAKE_TIMEOUT_MINUTES,
            agent_pending: MAX_PENDING_WAKES_PER_AGENT,
            user_pending: MAX_PENDING_WAKES_PER_USER,
            max_hold_secs: MAX_WAKE_HOLD_SECS,
        }
    }
}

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

pub const RAW_PENDING_CEILING_FACTOR: i64 = 2;

impl WakeLimits {
    #[must_use]
    pub const fn agent_pending_ceiling(&self) -> i64 {
        self.agent_pending
            .saturating_mul(RAW_PENDING_CEILING_FACTOR)
    }

    #[must_use]
    pub const fn user_pending_ceiling(&self) -> i64 {
        self.user_pending.saturating_mul(RAW_PENDING_CEILING_FACTOR)
    }

    pub fn from_lookup(get: &impl Fn(&str) -> Option<String>) -> Self {
        let defaults = Self::default();
        Self {
            agent_pending: positive_or(get, AGENT_PENDING_KEY, defaults.agent_pending),
            user_pending: positive_or(get, USER_PENDING_KEY, defaults.user_pending),
            ..defaults
        }
    }
}

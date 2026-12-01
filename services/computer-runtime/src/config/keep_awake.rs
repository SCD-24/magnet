//! Bounds of a background program's keep-awake time, the grace time of an unanswered check and
//! the most minutes a `run_job` may run.

use token_verify::input::{KEEP_AWAKE_MINUTES_CODEC_MAX, RUN_JOB_MINUTES_CODEC_MAX};

use super::ConfigError;

/// Fewest minutes a keep-awake time may have when `PROGRAM_KEEP_AWAKE_MIN_MINUTES` is unset.
pub const DEFAULT_KEEP_AWAKE_MIN_MINUTES: i64 = 10;
/// Most minutes a keep-awake time may have when `PROGRAM_KEEP_AWAKE_MAX_MINUTES` is unset (a day).
pub const DEFAULT_KEEP_AWAKE_MAX_MINUTES: i64 = 1_440;
/// Seconds an asked check keeps the VM awake without an answer when
/// `PROGRAM_KEEP_AWAKE_GRACE_SECS` is unset (15 minutes).
pub const DEFAULT_KEEP_AWAKE_GRACE_SECS: i64 = 900;
/// Most minutes a `run_job` may run when `RUN_JOB_MAX_MINUTES` is unset.
pub const DEFAULT_RUN_JOB_MAX_MINUTES: i64 = 120;
/// Automatic renewals in a row when `PROGRAM_KEEP_AWAKE_AUTO_RENEW_MAX` is unset: none, so a check
/// that comes due always asks the agent.
pub const DEFAULT_KEEP_AWAKE_AUTO_RENEW_MAX: i64 = 0;
/// Most automatic renewals in a row the setting may allow.
pub const KEEP_AWAKE_AUTO_RENEW_MAX_CEILING: i64 = 10;
/// Most minutes of automatic renewals in a row, all together, when
/// `PROGRAM_KEEP_AWAKE_AUTO_RENEW_TOTAL_MINUTES` is unset (a day).
pub const DEFAULT_KEEP_AWAKE_AUTO_RENEW_TOTAL_MINUTES: i64 = 1_440;

const MIN_KEY: &str = "PROGRAM_KEEP_AWAKE_MIN_MINUTES";
const MAX_KEY: &str = "PROGRAM_KEEP_AWAKE_MAX_MINUTES";
const GRACE_KEY: &str = "PROGRAM_KEEP_AWAKE_GRACE_SECS";
const RUN_JOB_MAX_KEY: &str = "RUN_JOB_MAX_MINUTES";
const AUTO_RENEW_KEY: &str = "PROGRAM_KEEP_AWAKE_AUTO_RENEW_MAX";
const AUTO_RENEW_TOTAL_KEY: &str = "PROGRAM_KEEP_AWAKE_AUTO_RENEW_TOTAL_MINUTES";

/// The deployment's keep-awake bounds: `start_program`'s `keep_awake_minutes` and
/// `keep_program_awake`'s `minutes` must lie in `min_minutes..=max_minutes`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeepAwakeLimits {
    /// Fewest minutes (`PROGRAM_KEEP_AWAKE_MIN_MINUTES`).
    pub min_minutes: i64,
    /// Most minutes (`PROGRAM_KEEP_AWAKE_MAX_MINUTES`), at most the codec's own bound.
    pub max_minutes: i64,
    /// Seconds an asked, unanswered check keeps holding (`PROGRAM_KEEP_AWAKE_GRACE_SECS`).
    pub grace_secs: i64,
    /// Most minutes a `run_job` may run (`RUN_JOB_MAX_MINUTES`), at most the codec's own bound.
    pub run_job_max_minutes: i64,
    /// Most renewals in a row a due check makes without asking the agent, because its program's
    /// log changed since the last look (`PROGRAM_KEEP_AWAKE_AUTO_RENEW_MAX`, 0 to 10). 0, the
    /// default, turns it off: every due check asks the agent.
    pub auto_renew_max: i64,
    /// Most minutes all the automatic renewals since the agent's own last renewal may add up to
    /// (`PROGRAM_KEEP_AWAKE_AUTO_RENEW_TOTAL_MINUTES`, default a day). A renewal that would pass
    /// it asks the agent instead, so a long `minutes` cannot be repeated `auto_renew_max` times.
    pub auto_renew_total_minutes: i64,
}

impl Default for KeepAwakeLimits {
    fn default() -> Self {
        Self {
            min_minutes: DEFAULT_KEEP_AWAKE_MIN_MINUTES,
            max_minutes: DEFAULT_KEEP_AWAKE_MAX_MINUTES,
            grace_secs: DEFAULT_KEEP_AWAKE_GRACE_SECS,
            run_job_max_minutes: DEFAULT_RUN_JOB_MAX_MINUTES,
            auto_renew_max: DEFAULT_KEEP_AWAKE_AUTO_RENEW_MAX,
            auto_renew_total_minutes: DEFAULT_KEEP_AWAKE_AUTO_RENEW_TOTAL_MINUTES,
        }
    }
}

/// `key` as a positive whole number no larger than `most`, or `default` when unset.
fn positive(
    get: &impl Fn(&str) -> Option<String>,
    key: &str,
    default: i64,
    most: i64,
) -> Result<i64, ConfigError> {
    match get(key) {
        None => Ok(default),
        Some(v) => v
            .parse::<i64>()
            .ok()
            .filter(|n| (1..=most).contains(n))
            .ok_or_else(|| ConfigError(key.to_owned())),
    }
}

impl KeepAwakeLimits {
    /// Reads the limits through `get` (an environment lookup). A minimum above the maximum is an
    /// error on `PROGRAM_KEEP_AWAKE_MIN_MINUTES`.
    pub fn from_lookup(get: &impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let defaults = Self::default();
        let most = KEEP_AWAKE_MINUTES_CODEC_MAX;
        let max_minutes = positive(get, MAX_KEY, defaults.max_minutes, most)?;
        let min_minutes = positive(get, MIN_KEY, defaults.min_minutes, most)?;
        if min_minutes > max_minutes {
            return Err(ConfigError(MIN_KEY.to_owned()));
        }
        let grace_secs = positive(get, GRACE_KEY, defaults.grace_secs, i64::MAX)?;
        let run_job_max_minutes = positive(
            get,
            RUN_JOB_MAX_KEY,
            defaults.run_job_max_minutes,
            RUN_JOB_MINUTES_CODEC_MAX,
        )?;
        let auto_renew_max = match get(AUTO_RENEW_KEY) {
            None => defaults.auto_renew_max,
            Some(v) => v
                .parse::<i64>()
                .ok()
                .filter(|n| (0..=KEEP_AWAKE_AUTO_RENEW_MAX_CEILING).contains(n))
                .ok_or_else(|| ConfigError(AUTO_RENEW_KEY.to_owned()))?,
        };
        let auto_renew_total_minutes = positive(
            get,
            AUTO_RENEW_TOTAL_KEY,
            defaults.auto_renew_total_minutes,
            most * KEEP_AWAKE_AUTO_RENEW_MAX_CEILING,
        )?;
        Ok(Self {
            min_minutes,
            max_minutes,
            grace_secs,
            run_job_max_minutes,
            auto_renew_max,
            auto_renew_total_minutes,
        })
    }
}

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

const MIN_KEY: &str = "PROGRAM_KEEP_AWAKE_MIN_MINUTES";
const MAX_KEY: &str = "PROGRAM_KEEP_AWAKE_MAX_MINUTES";
const GRACE_KEY: &str = "PROGRAM_KEEP_AWAKE_GRACE_SECS";
const RUN_JOB_MAX_KEY: &str = "RUN_JOB_MAX_MINUTES";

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
}

impl Default for KeepAwakeLimits {
    fn default() -> Self {
        Self {
            min_minutes: DEFAULT_KEEP_AWAKE_MIN_MINUTES,
            max_minutes: DEFAULT_KEEP_AWAKE_MAX_MINUTES,
            grace_secs: DEFAULT_KEEP_AWAKE_GRACE_SECS,
            run_job_max_minutes: DEFAULT_RUN_JOB_MAX_MINUTES,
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
        Ok(Self {
            min_minutes,
            max_minutes,
            grace_secs,
            run_job_max_minutes,
        })
    }
}

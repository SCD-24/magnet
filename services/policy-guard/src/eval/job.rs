//! The user's own cap on a `computer` `run_job`: a job whose minutes exceed the user's
//! `job_minutes_max` setting is refused. The cap only narrows; the Computer Runtime still enforces
//! the deployment ceiling, and with the default cap of 120 nothing is refused here.

use serde_json::Value;

/// Refusal: a `run_job` whose minutes exceed the user's `job_minutes_max` setting.
pub const REASON_RUN_JOB_OVER_SETTING: &str = "run_job_minutes_over_setting";

/// Minutes a `run_job` runs when the call names none. The same default as
/// `RUN_JOB_MINUTES_DEFAULT` in `crates/token-verify/src/input_job.rs`, a private module of that
/// crate, so it is restated here.
pub const RUN_JOB_MINUTES_DEFAULT: u32 = 30;

/// The minutes `args` asks for: its `minutes` when that is a whole non-negative number (saturated
/// at `u32::MAX`), else [`RUN_JOB_MINUTES_DEFAULT`].
#[must_use]
pub fn job_minutes(args: &Value) -> u32 {
    args.get("minutes")
        .and_then(Value::as_u64)
        .map_or(RUN_JOB_MINUTES_DEFAULT, |n| {
            u32::try_from(n).unwrap_or(u32::MAX)
        })
}

/// Whether the job of `args` runs longer than `cap` minutes. A cap below 1 refuses every job.
#[must_use]
pub fn job_over_cap(args: &Value, cap: i32) -> bool {
    i64::from(job_minutes(args)) > i64::from(cap)
}

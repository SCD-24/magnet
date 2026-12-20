use serde_json::Value;

pub const REASON_RUN_JOB_OVER_SETTING: &str = "run_job_minutes_over_setting";

pub const RUN_JOB_MINUTES_DEFAULT: u32 = 30;

#[must_use]
pub fn job_minutes(args: &Value) -> u32 {
    args.get("minutes")
        .and_then(Value::as_u64)
        .map_or(RUN_JOB_MINUTES_DEFAULT, |n| {
            u32::try_from(n).unwrap_or(u32::MAX)
        })
}

#[must_use]
pub fn job_over_cap(args: &Value, cap: i32) -> bool {
    i64::from(job_minutes(args)) > i64::from(cap)
}

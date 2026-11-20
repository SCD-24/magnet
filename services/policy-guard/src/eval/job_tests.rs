//! Tests of the minutes a `run_job` asks for and of the user's cap on them.

use serde_json::json;

use super::job::{job_minutes, job_over_cap, RUN_JOB_MINUTES_DEFAULT};

#[test]
fn minutes_are_the_whole_number_given_else_the_default() {
    let cases = [
        (
            json!({"name": "b", "command": "c"}),
            RUN_JOB_MINUTES_DEFAULT,
        ),
        (json!({"minutes": 1}), 1),
        (json!({"minutes": 30}), 30),
        (json!({"minutes": 120}), 120),
        (json!({"minutes": "200"}), RUN_JOB_MINUTES_DEFAULT),
        (json!({"minutes": 21.5}), RUN_JOB_MINUTES_DEFAULT),
        (json!({"minutes": -5}), RUN_JOB_MINUTES_DEFAULT),
        (json!({"minutes": u64::MAX}), u32::MAX),
    ];
    for (args, want) in cases {
        assert_eq!(job_minutes(&args), want, "{args}");
    }
    assert_eq!(RUN_JOB_MINUTES_DEFAULT, 30);
}

#[test]
fn only_minutes_above_the_cap_are_over_it() {
    assert!(!job_over_cap(&json!({"minutes": 20}), 20));
    assert!(job_over_cap(&json!({"minutes": 21}), 20));
    assert!(job_over_cap(&json!({}), 20), "an absent minutes is 30");
    assert!(!job_over_cap(&json!({}), 30));
    assert!(!job_over_cap(&json!({"minutes": 120}), 120));
    assert!(job_over_cap(&json!({"minutes": 1}), 0), "a cap below 1");
}

//! The runtime's start of an agent's recorded programs takes the same start as `start_program`.

use std::sync::Arc;

use super::programs_tests::{start_args, started, vsock};
use crate::host::FakeHost;

const AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

#[tokio::test]
async fn a_recorded_program_starts_through_the_start_program_path() {
    let host = Arc::new(FakeHost::new());
    let m = vsock(&host);
    let results = m
        .start_agent_programs(AGENT, &[start_args()])
        .await
        .unwrap();
    assert_eq!(results, [("web".to_string(), Ok(()))]);
    assert!(started(&host), "{:?}", host.lines());
}

#[tokio::test]
async fn a_desktop_program_without_a_desktop_is_refused_alone() {
    let host = Arc::new(FakeHost::new());
    let m = vsock(&host);
    let desktop = vec![
        "gui".to_string(),
        "xterm".to_string(),
        "desktop".to_string(),
    ];
    let results = m
        .start_agent_programs(AGENT, &[desktop, start_args()])
        .await
        .unwrap();
    let gui = results[0].1.as_ref().unwrap_err();
    assert_eq!(gui, "a desktop program needs a running desktop");
    assert_eq!(results[1], ("web".to_string(), Ok(())));
}

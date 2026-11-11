//! Tests of `keep_program_awake`: a read-only question whether the named program is running.

use serde_json::json;
use token_verify::input::{KEEP_AWAKE_MINUTES_CODEC_MAX, KEEP_AWAKE_MINUTES_MIN};

use super::programs_tests::{json_of, unit_line, vsock_running, ID, LIST, RANDOM};
use super::session_tests::{healthy_host, strings, AGENT};
use crate::error::DesktopError;

const KIND: &str = "keep_program_awake";

#[tokio::test]
async fn answers_whether_the_named_program_is_running() {
    let host = healthy_host();
    let (m, before) = vsock_running(&host).await;
    let units = [
        unit_line(ID, RANDOM, "web", "active", "running"),
        unit_line(ID, RANDOM, "done", "active", "exited"),
    ]
    .concat();
    host.reply(LIST, 0, &units);
    for (name, running) in [("web", true), ("done", false), ("ghost", false)] {
        let out = m.agent_input(AGENT, 3, KIND, &strings(&[name, "30"])).await;
        let expected = json!({"name": name, "running": running});
        assert_eq!(json_of(&out.unwrap()), expected, "{name}");
    }
    let calls = host.lines();
    assert!(
        calls[before..].iter().all(|l| l.contains("list-units")),
        "{calls:?}"
    );
}

#[tokio::test]
async fn refuses_bad_minutes_and_bad_names() {
    let host = healthy_host();
    let (m, _) = vsock_running(&host).await;
    host.reply(LIST, 0, &unit_line(ID, RANDOM, "web", "active", "running"));
    let too_few = (KEEP_AWAKE_MINUTES_MIN - 1).to_string();
    let too_many = (KEEP_AWAKE_MINUTES_CODEC_MAX + 1).to_string();
    let minutes = ["", "abc", "-5", "+5", "1.5", " 5", &too_few, &too_many];
    let names = ["", "web/../x", "a b", &"x".repeat(33)];
    let mut bad: Vec<Vec<String>> = Vec::new();
    bad.extend(minutes.iter().map(|x| strings(&["web", x])));
    bad.extend(names.iter().map(|x| strings(&[x, "30"])));
    bad.extend([strings(&["web"]), strings(&["web", "30", "extra"])]);
    for args in bad {
        let err = m.agent_input(AGENT, 3, KIND, &args).await;
        assert!(
            matches!(err, Err(DesktopError::InvalidArgument(_))),
            "{args:?}: {err:?}"
        );
    }
}

#[tokio::test]
async fn is_served_while_the_user_holds_control() {
    let host = healthy_host();
    let (m, _) = vsock_running(&host).await;
    host.reply(LIST, 0, &unit_line(ID, RANDOM, "web", "active", "running"));
    m.set_control(AGENT, true).unwrap();
    for display in [0, 3, 4] {
        let out = m
            .agent_input(AGENT, display, KIND, &strings(&["web", "30"]))
            .await;
        assert_eq!(
            json_of(&out.unwrap()),
            json!({"name": "web", "running": true})
        );
    }
}

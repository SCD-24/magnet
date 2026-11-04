//! Tests of `wait_for`: its arguments, the helper it polls, its result, timeout and `gone`.

use std::time::Duration;

use serde_json::{json, Value};

use super::capture::UI_TREE_SCRIPT;
use super::capture_tests::{helper_prefix, mode_line, reply_mode};
use super::session::DesktopManager;
use super::session_tests::{healthy_host, running, strings, AGENT};
use super::set_value_tests::run_helper_defs;
use super::wait::{parse, WaitFor, FIND_TIMEOUT, POLL_INTERVAL};
use crate::error::DesktopError;
use crate::host::{FakeHost, LimitedReply};

fn saved() -> Value {
    json!({"match": {"role": "label", "name": "Saved", "bounds": [1, 2, 3, 4], "x": 9}})
}

async fn wait(m: &DesktopManager, args: &[&str]) -> Result<Value, DesktopError> {
    let out = m.agent_input(AGENT, 3, "wait_for", &strings(args)).await?;
    Ok(serde_json::from_slice(&out.result).unwrap())
}

fn finds(host: &FakeHost, m: &DesktopManager) -> usize {
    host.lines()
        .iter()
        .filter(|l| l.starts_with(&mode_line(m, "find")))
        .count()
}

#[test]
fn wait_for_takes_text_timeout_and_gone_within_bounds() {
    let ok = parse(&strings(&["Saved", "30", "true"])).unwrap();
    let expected = WaitFor {
        text: "Saved".into(),
        timeout: Duration::from_secs(30),
        gone: true,
    };
    assert_eq!(ok, expected);
    assert!(parse(&strings(&[&"é".repeat(200), "1", "false"])).is_ok());
    for bad in [
        &["Saved", "10"][..],
        &["Saved", "10", "false", "x"],
        &["", "10", "false"],
        &[&"a".repeat(201), "10", "false"],
        &["a\0b", "10", "false"],
        &["Saved", "0", "false"],
        &["Saved", "31", "false"],
        &["Saved", "-1", "false"],
        &["Saved", "1.5", "false"],
        &["Saved", "10", "yes"],
    ] {
        let err = parse(&strings(bad));
        assert!(
            matches!(err, Err(DesktopError::InvalidArgument(_))),
            "{bad:?}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_present_text_is_found_at_once_by_the_find_helper_run_as_the_agent() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    reply_mode(&host, &m, "find", &saved());
    let out = wait(&m, &["Saved", "10", "false"]).await.unwrap();
    let bounds = json!({"role": "label", "name": "Saved", "bounds": [1, 2, 3, 4]});
    assert_eq!(out, json!({"found": true, "waited_ms": 0, "match": bounds}));
    let mut expected = helper_prefix(&m);
    expected.extend(strings(&[
        "python3",
        "-I",
        "-c",
        UI_TREE_SCRIPT,
        "find",
        "Saved",
    ]));
    assert_eq!(host.calls()[before].args, expected);
    assert_eq!(host.limits()[0].timeout, FIND_TIMEOUT);
}

#[tokio::test(start_paused = true)]
async fn a_text_that_never_appears_times_out_as_a_normal_result() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    reply_mode(&host, &m, "find", &json!({"match": null}));
    let out = wait(&m, &["Saved", "2", "false"]).await.unwrap();
    assert_eq!(out, json!({"found": false, "waited_ms": 2000}));
    let polls = 2000 / POLL_INTERVAL.as_millis() + 1;
    assert_eq!(finds(&host, &m), usize::try_from(polls).unwrap());
}

#[tokio::test(start_paused = true)]
async fn a_text_that_appears_later_is_found_on_the_next_poll() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    reply_mode(&host, &m, "find", &json!({"match": null}));
    let appear = async {
        tokio::time::sleep(Duration::from_millis(600)).await;
        reply_mode(&host, &m, "find", &saved());
    };
    let (out, ()) = tokio::join!(wait(&m, &["Saved", "10", "false"]), appear);
    let out = out.unwrap();
    assert_eq!(
        (&out["found"], &out["waited_ms"]),
        (&json!(true), &json!(750))
    );
}

#[tokio::test(start_paused = true)]
async fn gone_waits_for_the_text_to_disappear() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    reply_mode(&host, &m, "find", &json!({"match": null}));
    let out = wait(&m, &["Saved", "5", "true"]).await.unwrap();
    assert_eq!(out, json!({"found": true, "waited_ms": 0}));

    reply_mode(&host, &m, "find", &saved());
    let out = wait(&m, &["Saved", "1", "true"]).await.unwrap();
    assert_eq!(
        (&out["found"], &out["waited_ms"]),
        (&json!(false), &json!(1000))
    );
    assert_eq!(
        out["match"]["name"],
        json!("Saved"),
        "the node still present"
    );

    reply_mode(
        &host,
        &m,
        "find",
        &json!({"match": null, "error": "accessibility"}),
    );
    let out = wait(&m, &["Saved", "1", "true"]).await.unwrap();
    assert_eq!(
        out["found"],
        json!(false),
        "an unreadable tree is not proof of absence"
    );
}

#[tokio::test(start_paused = true)]
async fn a_failing_helper_fails_the_wait() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    let failed = LimitedReply {
        status: 1,
        ..LimitedReply::default()
    };
    host.reply_limited(&mode_line(&m, "find"), failed);
    let err = wait(&m, &["Saved", "5", "false"]).await.unwrap_err();
    assert!(
        matches!(err, DesktopError::CommandFailed { status: 1, .. }),
        "{err}"
    );
}

#[tokio::test]
async fn malformed_wait_for_runs_nothing() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let err = wait(&m, &["", "10", "false"]).await.unwrap_err();
    assert!(matches!(err, DesktopError::InvalidArgument(_)), "{err}");
    assert_eq!(host.lines().len(), before);
}

#[test]
fn the_find_mode_matches_node_names_and_values_of_the_active_frame() {
    let out = run_helper_defs(
        "find_window = lambda text: None\n\
         print(json.dumps([mode_find(['Blue']), mode_find(['hell']), mode_find(['zzz'])]))",
    );
    assert_eq!(
        out[0]["match"],
        json!({"role": "list item", "name": "Blue", "bounds": [0, 0, 0, 0]})
    );
    assert_eq!(
        out[1]["match"]["role"],
        json!("entry"),
        "matched by its value"
    );
    assert_eq!(out[2], json!({"match": null}));
}

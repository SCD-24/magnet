//! Tests of the covered-click guard: what a `ui_tree` records, which clicks are guarded, the
//! refusal, and every case that must let the click through.

use serde_json::{json, Value};

use super::capture_tests::{mode_line, reply_mode};
use super::input::CONTENT_TYPE_JSON;
use super::session_tests::{healthy_host, running, strings, AGENT, USER};
use super::set_value_tests::run_helper_defs;
use crate::error::DesktopError;
use crate::host::{FakeHost, LimitedReply};

/// A `ui_tree` helper JSON whose window stack is `stack`.
fn tree_with(stack: &Value) -> Vec<u8> {
    let t =
        json!({"windows": [], "focused_window": null, "records": [], "dropped": 0, "stack": stack});
    t.to_string().into_bytes()
}

async fn read_tree(host: &FakeHost, m: &super::session::DesktopManager, stack: &Value) {
    let reply = LimitedReply {
        stdout: tree_with(stack),
        ..LimitedReply::default()
    };
    host.reply_limited("runuser", reply);
    m.agent_input(AGENT, 3, "ui_tree", &[]).await.unwrap();
}

/// The plain `xdotool` invocations run so far (not the helper, whose script names xdotool).
fn xdotool_runs(host: &FakeHost) -> Vec<String> {
    let prefix = format!("runuser -u {USER} -- env DISPLAY=:3 XAUTHORITY=");
    let all = host.lines();
    all.into_iter().filter(|l| l.starts_with(&prefix)).collect()
}

fn click_runs(host: &FakeHost, m: &super::session::DesktopManager) -> Vec<String> {
    let guarded = mode_line(m, "guarded_click");
    host.lines()
        .into_iter()
        .filter(|l| l.starts_with(&guarded))
        .collect()
}

#[tokio::test(start_paused = true)]
async fn a_click_after_a_ui_tree_runs_in_the_guarded_helper_with_the_recorded_stack() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    read_tree(&host, &m, &json!([[10, 0, 0, 100, 100]])).await;
    reply_mode(&host, &m, "guarded_click", &json!({"clicked": true}));
    reply_mode(
        &host,
        &m,
        "observe",
        &json!({"hash": null, "focused": null}),
    );
    let out = m
        .agent_input(AGENT, 3, "click", &strings(&["1", "5", "6"]))
        .await
        .unwrap();
    assert_eq!(out.content_type, CONTENT_TYPE_JSON);
    let runs = click_runs(&host, &m);
    assert_eq!(runs.len(), 1, "{runs:?}");
    assert!(
        runs[0].ends_with("guarded_click [[10,0,0,100,100]] 1 5 6"),
        "{}",
        runs[0]
    );
    assert!(
        xdotool_runs(&host).is_empty(),
        "the helper clicks, not a second xdotool"
    );
}

#[tokio::test(start_paused = true)]
async fn a_covered_click_is_refused_with_a_ui_tree_hint_and_nothing_else_runs() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    read_tree(&host, &m, &json!([[10, 0, 0, 100, 100]])).await;
    let covered = json!({"clicked": false, "covering": {"id": 99, "name": "Ads"}});
    reply_mode(&host, &m, "guarded_click", &covered);
    let before = host.lines().len();
    let out = m
        .agent_input(AGENT, 3, "click", &strings(&["1"]))
        .await
        .unwrap();
    let v: Value = serde_json::from_slice(&out.result).unwrap();
    assert_eq!(v["clicked"], json!(false));
    assert_eq!(v["error"], json!("covered_by_other_window"));
    assert_eq!(v["covering"], json!({"id": 99, "name": "Ads"}));
    assert!(v["hint"].as_str().unwrap().contains("call ui_tree again"));
    let ran = host.lines()[before..].to_vec();
    assert!(xdotool_runs(&host).is_empty(), "{ran:?}");
    assert!(
        ran.iter()
            .all(|l| !l.contains("python3 -I -c") || !l.ends_with(" observe")),
        "{ran:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn clicks_without_a_ui_tree_and_non_clicks_are_never_guarded() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    reply_mode(&host, &m, "hash", &json!({"hash": "a"}));
    reply_mode(&host, &m, "observe", &json!({"hash": "b", "focused": null}));
    m.agent_input(AGENT, 3, "click", &strings(&["1", "5", "6"]))
        .await
        .unwrap();
    read_tree(&host, &m, &json!([[10, 0, 0, 100, 100]])).await;
    for (kind, args) in [
        ("scroll", &["down", "2", "5", "6"][..]),
        ("move", &["5", "6"]),
        ("key", &["Return"]),
        ("type", &["hi"]),
    ] {
        m.agent_input(AGENT, 3, kind, &strings(args)).await.unwrap();
    }
    assert_eq!(click_runs(&host, &m).len(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_ui_tree_without_a_stack_turns_the_guard_off() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    read_tree(&host, &m, &json!([[10, 0, 0, 100, 100]])).await;
    let bare = br#"{"windows":[],"focused_window":null,"records":[],"dropped":0}"#;
    let reply = LimitedReply {
        stdout: bare.to_vec(),
        ..LimitedReply::default()
    };
    host.reply_limited("runuser", reply);
    m.agent_input(AGENT, 3, "ui_tree", &[]).await.unwrap();
    reply_mode(&host, &m, "hash", &json!({"hash": "a"}));
    reply_mode(&host, &m, "observe", &json!({"hash": "b", "focused": null}));
    m.agent_input(AGENT, 3, "click", &strings(&["1"]))
        .await
        .unwrap();
    assert_eq!(click_runs(&host, &m).len(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_guard_helper_that_cannot_run_fails_open_to_a_plain_click() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    read_tree(&host, &m, &json!([[10, 0, 0, 100, 100]])).await;
    let broken = LimitedReply {
        status: 127,
        ..LimitedReply::default()
    };
    host.reply_limited(&mode_line(&m, "guarded_click"), broken);
    reply_mode(&host, &m, "hash", &json!({"hash": "a"}));
    reply_mode(&host, &m, "observe", &json!({"hash": "b", "focused": null}));
    let out = m
        .agent_input(AGENT, 3, "click", &strings(&["1", "5", "6"]))
        .await
        .unwrap();
    let v: Value = serde_json::from_slice(&out.result).unwrap();
    assert_eq!(v["changed"], json!(true));
    assert!(xdotool_runs(&host)
        .iter()
        .any(|l| l.ends_with("xdotool mousemove 5 6 click 1")));
}

#[tokio::test(start_paused = true)]
async fn a_guard_helper_that_started_and_failed_is_an_error_not_a_second_click() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    read_tree(&host, &m, &json!([[10, 0, 0, 100, 100]])).await;
    let crashed = LimitedReply {
        status: 1,
        ..LimitedReply::default()
    };
    host.reply_limited(&mode_line(&m, "guarded_click"), crashed);
    let err = m
        .agent_input(AGENT, 3, "click", &strings(&["1", "5", "6"]))
        .await
        .unwrap_err();
    assert!(
        matches!(err, DesktopError::CommandFailed { status: 1, .. }),
        "{err}"
    );
    assert_eq!(xdotool_runs(&host).len(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_covering_window_name_with_a_token_is_redacted_in_the_refusal() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    read_tree(&host, &m, &json!([[10, 0, 0, 100, 100]])).await;
    let token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    let covered = json!({"clicked": false, "covering": {"id": 99, "name": format!("Ads {token}")}});
    reply_mode(&host, &m, "guarded_click", &covered);
    let out = m
        .agent_input(AGENT, 3, "click", &strings(&["1"]))
        .await
        .unwrap();
    let text = String::from_utf8(out.result).unwrap();
    assert!(!text.contains(token), "{text}");
    assert!(text.contains("[redacted]"), "{text}");
}

#[tokio::test(start_paused = true)]
async fn a_helper_timeout_is_an_error_not_a_second_click() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    read_tree(&host, &m, &json!([[10, 0, 0, 100, 100]])).await;
    let hung = LimitedReply {
        hangs: true,
        ..LimitedReply::default()
    };
    host.reply_limited(&mode_line(&m, "guarded_click"), hung);
    let err = m
        .agent_input(AGENT, 3, "click", &strings(&["1"]))
        .await
        .unwrap_err();
    assert!(matches!(err, DesktopError::Host(_)), "{err}");
    assert_eq!(xdotool_runs(&host).len(), 0);
}

#[tokio::test(start_paused = true)]
async fn the_recorded_stack_is_per_agent_and_dropped_when_the_desktop_stops() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    read_tree(&host, &m, &json!([[10, 0, 0, 100, 100]])).await;
    assert_eq!(m.ui_stacks.lock().unwrap().len(), 1);
    m.stop(AGENT).await.unwrap();
    assert!(m.ui_stacks.lock().unwrap().is_empty());
}

#[test]
fn the_helper_blocks_a_point_only_when_a_different_window_is_now_on_top_of_it() {
    let out = run_helper_defs(
        r#"
snap = [[1, 0, 0, 100, 100], [2, 50, 50, 100, 100]]
same = [[1, 0, 0, 100, 100], [2, 50, 50, 100, 100]]
covered = same + [[3, 40, 40, 30, 30]]
moved = [[1, 0, 0, 100, 100]]
print(json.dumps({
    "same": covering_window(snap, same, 60, 60),
    "covered": covering_window(snap, covered, 45, 45),
    "uncovered_part": covering_window(snap, covered, 5, 5),
    "closed_top": covering_window(snap, moved, 60, 60),
    "was_empty": covering_window(snap, covered, 500, 500),
    "no_snapshot": covering_window([], covered, 45, 45),
    "edge": [topmost_at(snap, 100, 100), topmost_at(snap, 49, 49), topmost_at(snap, 150, 150)],
}))
"#,
    );
    assert_eq!(out["same"], Value::Null);
    assert_eq!(out["covered"], json!([true, 3]));
    assert_eq!(out["uncovered_part"], Value::Null);
    assert_eq!(out["closed_top"], json!([true, 1]));
    assert_eq!(
        out["was_empty"],
        Value::Null,
        "a point the tree saw no window at"
    );
    assert_eq!(out["no_snapshot"], Value::Null);
    assert_eq!(out["edge"], json!([2, 1, null]));
}

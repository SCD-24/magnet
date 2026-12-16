//! Tests of the `ui_tree` and `screenshot` inputs, of the observation after an input, and of
//! the X cookie every client presents.

use serde_json::{json, Value};
use tokio::time::Instant;

use super::capture::{
    CONTENT_TYPE_PNG, FIELD_MAX_CHARS, MODE_MAX_BYTES, OBSERVE_TIMEOUT, PNG_SIGNATURE,
    SCREENSHOT_MAX_BYTES, SCREENSHOT_TIMEOUT, SETTLE, UI_TREE_MAX_BYTES, UI_TREE_MAX_NODES,
    UI_TREE_SCRIPT, UI_TREE_TIMEOUT,
};
use super::input::{user_name, InputOutput, CONTENT_TYPE_JSON};
use super::session::{DesktopManager, DesktopRequest};
use super::session_tests::{healthy_host, req, running, strings, AGENT, OTHER, USER};
use crate::error::DesktopError;
use crate::host::{FakeHost, LimitedReply};
use crate::shared::VmKind;

/// The `runuser ... env -i` prefix every helper of `AGENT` on display 3 starts with.
pub(super) fn helper_prefix(m: &DesktopManager) -> Vec<String> {
    strings(&[
        "-u",
        USER,
        "--",
        "env",
        "-i",
        "PATH=/usr/local/bin:/usr/bin:/bin",
        &format!("HOME={}", m.home(USER)),
        "DISPLAY=:3",
        &format!("XAUTHORITY=/run/magnet/{USER}/Xauthority"),
        &format!("DBUS_SESSION_BUS_ADDRESS=unix:path=/run/magnet/{USER}/bus"),
    ])
}

#[tokio::test]
async fn ui_tree_runs_the_helper_as_the_agent_on_its_own_display() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let tree = br#"{"windows":[],"focused_window":null,"records":[],"dropped":0}"#;
    let reply = LimitedReply {
        stdout: tree.to_vec(),
        ..LimitedReply::default()
    };
    host.reply_limited("runuser", reply);
    let out = m.agent_input(AGENT, 3, "ui_tree", &[]).await.unwrap();
    assert_eq!(out.content_type, CONTENT_TYPE_JSON);
    let text = String::from_utf8(out.result).unwrap();
    assert!(text.starts_with("UI tree; [n] role"), "{text}");
    let call = &host.calls()[before];
    assert_eq!(call.program, "runuser");
    let mut expected = helper_prefix(&m);
    expected.extend(strings(&[
        "python3",
        "-I",
        "-c",
        UI_TREE_SCRIPT,
        &UI_TREE_MAX_NODES.to_string(),
        &UI_TREE_MAX_BYTES.to_string(),
    ]));
    assert_eq!(call.args, expected);
    let limits = host.limits()[0];
    assert_eq!(
        (limits.timeout, limits.max_stdout),
        (UI_TREE_TIMEOUT, UI_TREE_MAX_BYTES)
    );

    let reply = LimitedReply {
        stdout: b"not json".to_vec(),
        ..LimitedReply::default()
    };
    host.reply_limited("runuser", reply);
    let err = m.agent_input(AGENT, 3, "ui_tree", &[]).await.unwrap_err();
    assert!(err.to_string().contains("no JSON"), "{err}");
}

#[tokio::test]
async fn screenshot_captures_only_the_agents_display_scaled_and_capped() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let png = [PNG_SIGNATURE, b"rest"].concat();
    let reply = LimitedReply {
        stdout: png.clone(),
        ..LimitedReply::default()
    };
    host.reply_limited("runuser", reply);
    let out = m.agent_input(AGENT, 3, "screenshot", &[]).await.unwrap();
    assert_eq!(
        out,
        InputOutput {
            result: png,
            content_type: CONTENT_TYPE_PNG
        }
    );
    let call = &host.calls()[before];
    let mut expected = helper_prefix(&m);
    expected.extend(strings(&[
        "import",
        "-window",
        "root",
        "-resize",
        "1280x800>",
        "png:-",
    ]));
    assert_eq!(call.args, expected);
    let limits = host.limits()[0];
    assert_eq!(
        (limits.timeout, limits.max_stdout),
        (SCREENSHOT_TIMEOUT, SCREENSHOT_MAX_BYTES)
    );

    for (reply, why) in [
        (
            LimitedReply {
                stdout: b"GIF89a".to_vec(),
                ..LimitedReply::default()
            },
            "no PNG",
        ),
        (
            LimitedReply {
                stdout: vec![0; SCREENSHOT_MAX_BYTES + 1],
                ..LimitedReply::default()
            },
            "exceeds",
        ),
        (
            LimitedReply {
                hangs: true,
                ..LimitedReply::default()
            },
            "timed out",
        ),
    ] {
        host.reply_limited("runuser", reply);
        let err = m
            .agent_input(AGENT, 3, "screenshot", &[])
            .await
            .unwrap_err();
        assert!(err.to_string().contains(why), "{why}: {err}");
    }
    host.reply_limited(
        "runuser",
        LimitedReply {
            status: 1,
            ..LimitedReply::default()
        },
    );
    let err = m
        .agent_input(AGENT, 3, "screenshot", &[])
        .await
        .unwrap_err();
    assert!(
        matches!(err, DesktopError::CommandFailed { status: 1, .. }),
        "{err}"
    );
}

#[tokio::test]
async fn new_kinds_act_only_for_the_agent_whose_desktop_runs_on_the_display() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    m.ensure(&DesktopRequest {
        agent_id: OTHER.into(),
        display: 4,
        ..req(VmKind::Shared, false)
    })
    .await
    .unwrap();
    let before = host.lines().len();
    let exec = strings(&["id", "5"]);
    for (kind, args) in [
        ("exec", exec.clone()),
        ("ui_tree", vec![]),
        ("screenshot", vec![]),
    ] {
        let err = m.agent_input(AGENT, 4, kind, &args).await;
        assert_eq!(
            err,
            Err(DesktopError::DisplayMismatch),
            "{kind} on the other's display"
        );
        let unknown = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
        let err = m.agent_input(unknown, 3, kind, &args).await;
        assert_eq!(
            err,
            Err(DesktopError::DisplayMismatch),
            "{kind} of an unknown agent"
        );
        let err = m.agent_input("agent-x", 3, kind, &args).await;
        assert!(
            matches!(err, Err(DesktopError::InvalidArgument(_))),
            "{kind}"
        );
    }
    assert_eq!(host.lines().len(), before);
}

#[tokio::test(start_paused = true)]
async fn every_x_client_of_an_agent_presents_its_own_cookie_and_never_another_agents() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    let other = DesktopRequest {
        agent_id: OTHER.into(),
        display: 4,
        ..req(VmKind::Isolated, false)
    };
    m.ensure(&other).await.unwrap();
    let other_user = user_name(&OTHER.to_ascii_lowercase());
    host.reply_limited(
        "runuser",
        LimitedReply {
            stdout: [PNG_SIGNATURE, b"{}"].concat(),
            ..LimitedReply::default()
        },
    );
    for (agent, display, user, foreign) in [
        (AGENT, 3, USER, other_user.as_str()),
        (OTHER, 4, other_user.as_str(), USER),
    ] {
        let before = host.calls().len();
        for (kind, args) in [
            ("click", strings(&["1"])),
            ("exec", strings(&["id", "5"])),
            ("ui_tree", vec![]),
            ("screenshot", vec![]),
        ] {
            // The canned reply fits only one of ui_tree / screenshot; the call is what counts.
            let _ = m.agent_input(agent, display, kind, &args).await;
        }
        let own = format!("XAUTHORITY=/run/magnet/{user}/Xauthority");
        let (caps, clients): (Vec<_>, Vec<_>) = host.calls()[before..]
            .iter()
            .cloned()
            .partition(|c| c.line().starts_with("systemctl set-property"));
        assert_eq!(caps.len(), 1, "{agent}: exec caps its slice once");
        assert_eq!(clients.len(), 6, "{agent}: click also hashes and observes");
        for call in &clients {
            let line = call.line();
            let cookies: Vec<_> = call
                .args
                .iter()
                .filter(|a| a.contains("XAUTHORITY="))
                .collect();
            assert_eq!(cookies.len(), 1, "one cookie per client: {line}");
            assert!(cookies[0].ends_with(&own), "{agent}: {line}");
            assert!(!line.contains(foreign), "{agent} touches {foreign}: {line}");
        }
    }
    let units: Vec<_> = host
        .lines()
        .into_iter()
        .filter(|l| l.starts_with("systemd-run --unit=magnet-desktop-"))
        .collect();
    assert_eq!(units.len(), 2);
    assert!(units[0].contains(&format!(
        "Environment=XAUTHORITY=/run/magnet/{USER}/Xauthority"
    )));
    assert!(units[1].contains(&format!(
        "Environment=XAUTHORITY=/run/magnet/{other_user}/Xauthority"
    )));
}

/// The command line of `AGENT`'s helper in `mode` on display 3, up to the mode's arguments.
pub(super) fn mode_line(m: &DesktopManager, mode: &str) -> String {
    format!(
        "runuser {} python3 -I -c {UI_TREE_SCRIPT} {mode}",
        helper_prefix(m).join(" ")
    )
}

/// Makes `AGENT`'s helper in `mode` print `json`.
pub(super) fn reply_mode(host: &FakeHost, m: &DesktopManager, mode: &str, json: &Value) {
    let reply = LimitedReply {
        stdout: json.to_string().into_bytes(),
        ..LimitedReply::default()
    };
    host.reply_limited(&mode_line(m, mode), reply);
}

/// `set_value` at 5,6 to `7`, with the element set as a slider.
async fn set_slider(host: &FakeHost, m: &DesktopManager) -> Value {
    let ok = json!({"ok": true, "role": "slider", "name": "Volume", "value_after": "7.0"});
    reply_mode(host, m, "set_value", &ok);
    let out = m
        .agent_input(AGENT, 3, "set_value", &strings(&["5", "6", "7"]))
        .await
        .unwrap();
    assert_eq!(out.content_type, CONTENT_TYPE_JSON);
    serde_json::from_slice(&out.result).unwrap()
}

#[tokio::test(start_paused = true)]
async fn an_input_reports_whether_the_screen_changed_and_what_has_focus_after_settling() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    reply_mode(&host, &m, "hash", &json!({"hash": "aa"}));
    let long = "v".repeat(FIELD_MAX_CHARS + 1);
    let focused =
        json!({"window_title": "Shop", "role": "entry", "name": "Qty", "value": long, "x": 1});
    reply_mode(
        &host,
        &m,
        "observe",
        &json!({"hash": "bb", "focused": focused}),
    );
    let start = Instant::now();
    let out = set_slider(&host, &m).await;
    assert!(
        start.elapsed() >= SETTLE,
        "the observation waits for the input to settle"
    );
    let value = "v".repeat(FIELD_MAX_CHARS);
    let shown = json!({"window_title": "Shop", "role": "entry", "name": "Qty", "value": value});
    assert_eq!(out["changed"], json!(true));
    assert_eq!(out["focused"], shown, "known fields only, capped");
    let modes: Vec<String> = host.calls()[before..]
        .iter()
        .map(|c| c.args[helper_prefix(&m).len() + 4].clone())
        .collect();
    assert_eq!(modes, ["hash", "set_value", "observe"]);
    let limits = host.limits();
    assert_eq!(
        (limits[0].timeout, limits[2].timeout),
        (OBSERVE_TIMEOUT, OBSERVE_TIMEOUT)
    );
    assert!(limits.iter().all(|l| l.max_stdout == MODE_MAX_BYTES));

    reply_mode(
        &host,
        &m,
        "observe",
        &json!({"hash": "aa", "focused": null}),
    );
    let out = set_slider(&host, &m).await;
    assert_eq!(
        (&out["changed"], &out["focused"]),
        (&json!(false), &Value::Null)
    );
}

#[tokio::test(start_paused = true)]
async fn tokens_in_the_observed_focus_are_redacted_before_the_cap() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    reply_mode(&host, &m, "hash", &json!({"hash": "aa"}));
    let token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    let focused = json!({"window_title": format!("Page {token}"), "role": "entry",
        "name": "API_TOKEN=abc123def456", "value": format!("{}{token}", "x ".repeat(95))});
    reply_mode(
        &host,
        &m,
        "observe",
        &json!({"hash": "bb", "focused": focused}),
    );
    let out = set_slider(&host, &m).await;
    let text = out["focused"].to_string();
    assert!(
        !text.contains("ghp_") && !text.contains("abc123def456"),
        "{text}"
    );
    assert_eq!(out["focused"]["name"], json!("[redacted]"));
}

#[test]
fn a_hostile_focus_field_is_cut_before_redaction_and_fast() {
    let hostile = json!("token=x,".repeat(16_000));
    let start = std::time::Instant::now();
    let out = super::capture::capped(&hostile);
    assert!(
        start.elapsed() < std::time::Duration::from_secs(2),
        "{:?}",
        start.elapsed()
    );
    assert!(out.chars().count() <= FIELD_MAX_CHARS, "{}", out.len());
    // A secret split by the input cut is gone whole.
    let split = json!(format!(
        "{}ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        "x ".repeat(FIELD_MAX_CHARS * 2 - 3)
    ));
    let shown = super::capture::capped(&split);
    assert!(!shown.contains("ghp") && !shown.contains("abcd"), "{shown}");
}

#[tokio::test(start_paused = true)]
async fn an_observation_that_cannot_be_made_says_so_and_the_input_still_succeeds() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    let failed = LimitedReply {
        status: 1,
        ..LimitedReply::default()
    };
    host.reply_limited(&mode_line(&m, "hash"), failed.clone());
    reply_mode(
        &host,
        &m,
        "observe",
        &json!({"hash": "bb", "focused": null}),
    );
    let out = set_slider(&host, &m).await;
    assert_eq!(out["changed"], Value::Null, "no hash before the input");
    assert_eq!(out["ok"], json!(true));

    host.reply_limited(&mode_line(&m, "observe"), failed);
    let out = set_slider(&host, &m).await;
    assert_eq!(out["changed"], Value::Null);
    assert_eq!(out["focused"], Value::Null);
    assert_eq!(out["observation_error"], json!("observe failed"));
    assert_eq!(
        out["value_after"],
        json!("7.0"),
        "the input itself is still reported"
    );
}

#[tokio::test(start_paused = true)]
async fn a_failing_type_does_not_put_the_typed_text_in_its_error() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    host.reply("runuser", 1, "");
    let err = m
        .agent_input(AGENT, 3, "type", &["hunter2-secret".to_string()])
        .await
        .unwrap_err();
    let shown = err.to_string();
    assert!(matches!(err, DesktopError::CommandFailed { status: 1, .. }));
    assert!(!shown.contains("hunter2"), "{shown}");
    assert!(shown.contains("<14 bytes>"), "{shown}");
}

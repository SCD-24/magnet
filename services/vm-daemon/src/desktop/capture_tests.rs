//! Tests of the `ui_tree` and `screenshot` inputs, and of the X cookie every client presents.

use super::capture::{
    CONTENT_TYPE_PNG, PNG_SIGNATURE, SCREENSHOT_MAX_BYTES, SCREENSHOT_TIMEOUT, UI_TREE_MAX_BYTES,
    UI_TREE_MAX_NODES, UI_TREE_SCRIPT, UI_TREE_TIMEOUT,
};
use super::input::{user_name, InputOutput, CONTENT_TYPE_JSON};
use super::session::DesktopRequest;
use super::session_tests::{healthy_host, req, running, strings, AGENT, OTHER, USER};
use crate::error::DesktopError;
use crate::host::LimitedReply;
use crate::shared::VmKind;

/// The `runuser ... env -i` prefix every helper of `AGENT` on display 3 starts with.
fn helper_prefix() -> Vec<String> {
    strings(&[
        "-u",
        USER,
        "--",
        "env",
        "-i",
        "PATH=/usr/local/bin:/usr/bin:/bin",
        &format!("HOME=/home/{USER}"),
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
    let mut expected = helper_prefix();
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
    let mut expected = helper_prefix();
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

#[tokio::test]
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
        let calls = &host.calls()[before..];
        assert_eq!(calls.len(), 4, "{agent}");
        for call in calls {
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

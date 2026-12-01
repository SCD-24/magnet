//! Tests of what an unattended task (the Guard's token says `una`) may not run in the daemon:
//! `exec_root` and `install` are refused before any command, whatever the Guard decided, and
//! `exec` and `start_program` run unattended on the vsock transport only (#860).

use super::programs_tests::{start_args, vsock_running};
use super::session_tests::{healthy_host, running, strings, AGENT};
use crate::error::DesktopError;
use crate::host::LimitedReply;

#[tokio::test]
async fn an_unattended_token_never_runs_exec_root_or_install() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let cases: [(&str, Vec<String>); 3] = [
        ("exec_root", strings(&["id -u", "20"])),
        ("exec_root", strings(&["dpkg -i ./hello.deb", "20"])),
        ("install", strings(&["hello"])),
    ];
    for (kind, args) in cases {
        let err = m
            .agent_input_as(AGENT, 3, kind, &args, true)
            .await
            .unwrap_err();
        assert!(
            matches!(err, DesktopError::UnattendedRefused),
            "{kind}: {err}"
        );
    }
    assert_eq!(host.lines().len(), before, "nothing reached the host");
}

#[tokio::test]
async fn an_attended_token_still_runs_exec_root() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    host.reply_limited(
        "systemd-run --unit=magnet-execroot-",
        LimitedReply::default(),
    );
    m.agent_input_as(AGENT, 3, "exec_root", &strings(&["true", "5"]), false)
        .await
        .unwrap();
    assert!(
        host.lines()[before..]
            .iter()
            .any(|l| l.starts_with("systemd-run --unit=magnet-execroot-")),
        "{:?}",
        host.lines()
    );
}

#[tokio::test]
async fn a_malformed_root_input_is_still_malformed_when_unattended() {
    // The kind is parsed first: a bad argument list is an invalid argument, not a policy refusal,
    // so the refusal never hides a client bug.
    let host = healthy_host();
    let (m, _) = running(&host).await;
    let err = m
        .agent_input_as(AGENT, 3, "exec_root", &strings(&["only-one"]), true)
        .await
        .unwrap_err();
    assert!(matches!(err, DesktopError::InvalidArgument(_)), "{err}");
}

#[tokio::test]
async fn an_unattended_token_still_runs_exec_on_vsock() {
    let host = healthy_host();
    let (m, _) = vsock_running(&host).await;
    host.reply_limited("systemd-run --unit=magnet-exec-", LimitedReply::default());
    m.agent_input_as(AGENT, 3, "exec", &strings(&["true", "5"]), true)
        .await
        .unwrap();
}

#[tokio::test]
async fn an_unattended_token_never_runs_exec_or_start_program_on_tcp() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let cases: [(&str, Vec<String>); 3] = [
        ("exec", strings(&["true", "5"])),
        ("exec", strings(&["true", "5", "proj", "", "registries"])),
        ("start_program", start_args()),
    ];
    for (kind, args) in cases {
        let err = m
            .agent_input_as(AGENT, 3, kind, &args, true)
            .await
            .unwrap_err();
        assert!(
            matches!(err, DesktopError::UnattendedNeedsVsock),
            "{kind}: {err}"
        );
    }
    assert_eq!(host.lines().len(), before, "nothing reached the host");
}

#[tokio::test]
async fn an_attended_token_still_runs_exec_on_tcp() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    host.reply_limited("systemd-run --unit=magnet-exec-", LimitedReply::default());
    m.agent_input_as(AGENT, 3, "exec", &strings(&["true", "5"]), false)
        .await
        .unwrap();
    assert!(
        host.lines()[before..]
            .iter()
            .any(|l| l.starts_with("systemd-run --unit=magnet-exec-")),
        "{:?}",
        host.lines()
    );
}

#[tokio::test]
async fn the_tcp_refusal_comes_after_the_arguments_are_checked() {
    // A bad argument list is an invalid argument, whatever the transport.
    let host = healthy_host();
    let (m, _) = running(&host).await;
    let err = m
        .agent_input_as(AGENT, 3, "exec", &strings(&["only-one"]), true)
        .await
        .unwrap_err();
    assert!(matches!(err, DesktopError::InvalidArgument(_)), "{err}");
}

//! Tests of `exec_root`: the root unit, its result, the setuid strip, the single-run guard and
//! the local `.deb` files it reports.

use std::sync::Arc;
use std::time::Duration;

use super::exec::{EXEC_STDERR_MAX_BYTES, EXEC_STDOUT_MAX_BYTES, EXEC_UNIT_GRACE_S};
use super::exec_root::{ROOT_HOME, STRIP_SUID_ARGS};
use super::input::CONTENT_TYPE_JSON;
use super::session::{DesktopConfig, DesktopManager};
use super::session_tests::{healthy_host, running, strings, AGENT, TEST_CAP, USER};
use crate::desktop_ready::fake::FakeProbe;
use crate::error::DesktopError;
use crate::host::{FakeHost, LimitedReply};
use crate::pkg_change::DEB_DIR;
use crate::transport::Transport;

const ROOT_UNIT: &str = "systemd-run --unit=magnet-execroot-";
const UNIT_NAME: &str = "magnet-execroot-01arz3ndektsv4rrffq69g5faw-1";
const PROXY: &str = "http://127.0.0.1:3128";
const CA_ENV: &str = "Environment=SSL_CERT_FILE=/test/ca.pem";
/// Properties of the agents' sandbox that would stop root from working.
const DROPPED: &[&str] = &[
    "NoNewPrivileges=",
    "RestrictSUIDSGID=",
    "ProtectSystem=",
    "ProtectHome=",
    "BindPaths=",
    "ReadWritePaths=",
];

fn cap_line() -> String {
    "systemctl set-property --runtime magnet_agent_01arz3ndektsv4rrffq69g5faw.slice TasksMax=1024"
        .into()
}

fn strip_line() -> String {
    format!("find {}", STRIP_SUID_ARGS.join(" "))
}

fn manager_on(home: &tempfile::TempDir, transport: Transport) -> DesktopManager {
    let cfg = DesktopConfig {
        home_root: home.path().to_str().unwrap().into(),
        transport,
        ready_timeout: TEST_CAP,
        ..DesktopConfig::default()
    };
    DesktopManager::with_probe(healthy_host(), cfg, FakeProbe::ready_after(0))
}

fn vsock_manager(home: &tempfile::TempDir) -> DesktopManager {
    manager_on(home, Transport::Vsock)
}

#[test]
fn the_root_unit_drops_the_sandbox_and_keeps_limits_proxy_and_timeout() {
    let home = tempfile::tempdir().unwrap();
    let m = vsock_manager(&home);
    let id = AGENT.to_ascii_lowercase();
    let cmd = m.exec_root_unit(
        &id,
        UNIT_NAME,
        "apt-get -y upgrade",
        30,
        &strings(&[CA_ENV]),
    );
    assert_eq!(cmd.program, "systemd-run");
    let args = &cmd.args;
    for arg in [
        format!("--unit={UNIT_NAME}"),
        "--uid=0".into(),
        "--gid=0".into(),
        "--slice=magnet_agent_01arz3ndektsv4rrffq69g5faw.slice".into(),
        format!("--working-directory={}", m.home(USER)),
        "--wait".into(),
        "--pipe".into(),
        "MemoryMax=2G".into(),
        "CPUQuota=200%".into(),
        "TasksMax=512".into(),
        format!("RuntimeMaxSec={}", 30 + EXEC_UNIT_GRACE_S),
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6".into(),
        "IPAddressDeny=any".into(),
        "IPAddressAllow=127.0.0.0/8 ::1/128 198.18.0.0/15".into(),
        format!("Environment=HTTP_PROXY={PROXY} HTTPS_PROXY={PROXY} http_proxy={PROXY} https_proxy={PROXY} NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost NODE_USE_ENV_PROXY=1"),
        format!("Environment=HOME={ROOT_HOME}"),
        CA_ENV.into(),
    ] {
        assert!(args.contains(&arg), "missing {arg}\n{args:?}");
    }
    for dropped in DROPPED {
        assert!(
            !args.iter().any(|a| a.starts_with(dropped)),
            "{dropped} kept\n{args:?}"
        );
    }
    assert!(!args
        .iter()
        .any(|a| a.contains(USER) && a.starts_with("--uid")));
    assert_eq!(
        args[args.len() - 4..],
        strings(&["--", "/bin/sh", "-c", "apt-get -y upgrade"]),
        "the command is one argv element of the only shell"
    );
}

#[test]
fn tcp_root_units_get_no_proxy_env() {
    let home = tempfile::tempdir().unwrap();
    let m = manager_on(&home, Transport::Tcp);
    let id = AGENT.to_ascii_lowercase();
    let cmd = m.exec_root_unit(&id, UNIT_NAME, "true", 30, &strings(&[]));
    assert!(
        !cmd.args.iter().any(|a| a.contains("PROXY")),
        "{:?}",
        cmd.args
    );
}

#[tokio::test]
async fn exec_root_returns_the_exec_result_and_strips_setuid_bits_afterwards() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let reply = LimitedReply {
        status: 3,
        stdout: b"out\n".to_vec(),
        stderr: b"err\n".to_vec(),
        hangs: false,
    };
    host.reply_limited(ROOT_UNIT, reply);
    let out = m
        .agent_input(AGENT, 3, "exec_root", &strings(&["id -u", "20"]))
        .await
        .unwrap();
    assert_eq!(out.content_type, CONTENT_TYPE_JSON);
    let json: serde_json::Value = serde_json::from_slice(&out.result).unwrap();
    assert_eq!(json["exit_code"], 3);
    assert_eq!(json["stdout"], "out\n");
    assert_eq!(json["stderr"], "err\n");
    assert_eq!(json["stdout_truncated"], false);
    assert_eq!(json["stderr_truncated"], false);
    assert_eq!(json["timed_out"], false);
    let lines = host.lines();
    assert_eq!(lines[before], cap_line());
    assert!(lines[before + 1].starts_with(&format!("systemd-run --unit={UNIT_NAME} ")));
    assert_eq!(lines[before + 2..], [strip_line()]);
    let limits = host.limits()[0];
    assert_eq!(limits.timeout, Duration::from_secs(20));
    assert_eq!(
        (limits.max_stdout, limits.max_stderr),
        (EXEC_STDOUT_MAX_BYTES, EXEC_STDERR_MAX_BYTES)
    );
}

#[tokio::test]
async fn exec_root_at_its_timeout_stops_its_unit_then_strips() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let reply = LimitedReply {
        hangs: true,
        ..LimitedReply::default()
    };
    host.reply_limited(ROOT_UNIT, reply);
    let out = m
        .agent_input(AGENT, 3, "exec_root", &strings(&["sleep 999", "1"]))
        .await
        .unwrap();
    let json: serde_json::Value = serde_json::from_slice(&out.result).unwrap();
    assert_eq!(json["timed_out"], true);
    assert_eq!(
        host.lines()[before + 2..],
        [format!("systemctl stop {UNIT_NAME}.service"), strip_line()]
    );
}

#[tokio::test]
async fn a_failed_agent_slice_cap_fails_exec_root_before_the_unit() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    host.reply("systemctl set-property --runtime magnet_agent_", 1, "");
    let err = m
        .agent_input(AGENT, 3, "exec_root", &strings(&["id -u", "20"]))
        .await
        .unwrap_err();
    assert!(
        matches!(err, DesktopError::CommandFailed { status: 1, .. }),
        "{err}"
    );
    assert_eq!(host.lines().len(), before + 1, "{:?}", host.lines());
    assert!(host.limits().is_empty(), "the unit did not run");
}

#[tokio::test]
async fn exec_root_is_refused_while_an_install_or_root_command_runs() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let guard = m.installer.running.lock().await;
    let err = m
        .agent_input(AGENT, 3, "exec_root", &strings(&["true", "5"]))
        .await
        .unwrap_err();
    assert_eq!(err, DesktopError::InstallRunning);
    assert_eq!(host.lines().len(), before, "nothing runs");
    drop(guard);
}

#[tokio::test]
async fn malformed_exec_root_arguments_are_refused_before_anything_runs() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    for args in [
        vec!["", "5"],
        vec!["true", "0"],
        vec!["true", "x"],
        vec!["true"],
    ] {
        let err = m
            .agent_input(AGENT, 3, "exec_root", &strings(&args))
            .await
            .unwrap_err();
        assert!(
            matches!(err, DesktopError::InvalidArgument(_)),
            "{args:?}: {err:?}"
        );
    }
    assert_eq!(host.lines().len(), before);
}

const SHA: &str = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

/// Scripts `host` so that `<home>/hello.deb` is a regular file in the agent's home whose copy is
/// package hello 1.0 and dpkg lists hello 1.0, and the root command answers `reply`.
fn script_deb(host: &FakeHost, home: &str, reply: LimitedReply) -> String {
    let deb = format!("{home}/hello.deb");
    for path in [home, deb.as_str()] {
        host.reply(&format!("readlink -e -- {path}"), 0, &format!("{path}\n"));
    }
    for path in [deb.as_str(), DEB_DIR] {
        host.reply(&format!("stat -c %F:%s -- {path}"), 0, "regular file:9\n");
    }
    host.reply("sha256sum -- ", 0, &format!("{SHA}  copy\n"));
    host.reply("dpkg-deb -f", 0, "Package: hello\nVersion: 1.0\n");
    host.reply(
        "dpkg-query -W --showformat=${Version} ${Status}\\n hello",
        0,
        "1.0 install ok installed\n",
    );
    host.reply_limited(ROOT_UNIT, reply);
    deb
}

/// Runs `command` as an `exec_root` and returns its result and `.deb` list.
async fn run_root(
    host: &Arc<FakeHost>,
    reply: LimitedReply,
    command: &str,
) -> (Vec<u8>, Vec<(String, String)>, Vec<String>) {
    let (m, _) = running(host).await;
    let deb = script_deb(host, &m.home(USER), reply);
    let (out, debs) = m
        .agent_input_with_debs(AGENT, 3, "exec_root", &strings(&[command, "20"]))
        .await
        .unwrap();
    assert!(debs.iter().all(|d| d.path == deb && d.sha256 == SHA));
    let found = debs.into_iter().map(|d| (d.package, d.version)).collect();
    let removed = host
        .lines()
        .into_iter()
        .filter(|l| l.starts_with("rm -f -- "))
        .collect();
    (out.result, found, removed)
}

fn exited(status: i32) -> LimitedReply {
    LimitedReply {
        status,
        stdout: b"done\n".to_vec(),
        ..LimitedReply::default()
    }
}

#[tokio::test]
async fn exec_root_reports_the_local_debs_it_installed_only_after_a_clean_exit() {
    let host = healthy_host();
    let (result, found, removed) = run_root(&host, exited(0), "dpkg -i ./hello.deb").await;
    assert_eq!(found, [("hello".to_string(), "1.0".to_string())]);
    assert_eq!(removed.len(), 1, "the copy is deleted");
    let lines = host.lines();
    let at = |prefix: &str| lines.iter().position(|l| l.starts_with(prefix)).unwrap();
    assert!(
        at("dpkg-deb -f") < at("rm -f -- ") && at("rm -f -- ") < at(ROOT_UNIT),
        "the copy is gone before the command runs: {lines:?}"
    );
    let plain = run_root(&healthy_host(), exited(0), "dpkg -i ./hello").await;
    assert_eq!(result, plain.0, "the result bytes do not change");
    assert!(plain.1.is_empty(), "no .deb named");

    let (_, found, removed) = run_root(&healthy_host(), exited(1), "dpkg -i ./hello.deb").await;
    assert!(found.is_empty(), "nothing after a non-zero exit");
    assert_eq!(removed.len(), 1, "the copy is still deleted");
}

#[tokio::test]
async fn exec_root_reports_no_debs_after_a_timeout() {
    let host = healthy_host();
    let hangs = LimitedReply {
        hangs: true,
        ..LimitedReply::default()
    };
    let (_, found, removed) = run_root(&host, hangs, "dpkg -i ./hello.deb").await;
    assert!(found.is_empty(), "nothing after a timeout");
    assert_eq!(removed.len(), 1);
    assert!(!host.lines().iter().any(|l| l.starts_with("dpkg-query")));
}

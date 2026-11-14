//! Tests of `exec` and of the `systemd-run` units' sandbox.

use std::time::Duration;

use super::capture::RESULT_MAX_BYTES;
use super::exec::{
    exec_result, AGENT_BIN_DIR, EXEC_COMMAND_MAX_BYTES, EXEC_STDERR_MAX_BYTES,
    EXEC_STDOUT_MAX_BYTES, EXEC_UNIT_GRACE_S, SYSTEMD_DEFAULT_PATH,
};
use super::input::{InputOutput, CONTENT_TYPE_JSON};
use super::session::{DesktopConfig, DesktopManager};
use super::session_tests::{healthy_host, manager, req, running, strings, AGENT, TEST_CAP, USER};
use crate::desktop_ready::fake::FakeProbe;
use crate::error::DesktopError;
use crate::host::{FakeHost, LimitedReply};
use crate::shared::VmKind;
use crate::transport::Transport;
use token_verify::input::{EXEC_TIMEOUT_MAX_S, EXEC_TIMEOUT_MIN_S};

fn json_of(out: &InputOutput) -> serde_json::Value {
    assert_eq!(out.content_type, CONTENT_TYPE_JSON);
    serde_json::from_slice(&out.result).unwrap()
}

fn expected_path(home: &str) -> String {
    format!("Environment=PATH={home}/{AGENT_BIN_DIR}:{SYSTEMD_DEFAULT_PATH}")
}

const EXEC_UNIT: &str = "systemd-run --unit=magnet-exec-";

#[tokio::test]
async fn exec_runs_sh_c_as_the_agent_in_a_sandboxed_unit_in_its_home() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let reply = LimitedReply {
        status: 0,
        stdout: b"hi\n".to_vec(),
        stderr: b"warn\n".to_vec(),
        hangs: false,
    };
    host.reply_limited(EXEC_UNIT, reply);
    let out = m
        .agent_input(
            AGENT,
            3,
            "exec",
            &strings(&["echo hi; echo warn >&2", "30"]),
        )
        .await
        .unwrap();
    let json = json_of(&out);
    assert_eq!(json["exit_code"], 0);
    assert_eq!(json["stdout"], "hi\n");
    assert_eq!(json["stderr"], "warn\n");
    assert_eq!(json["timed_out"], false);
    assert_eq!(json["stdout_truncated"], false);
    let calls = host.calls();
    assert_eq!(
        calls.len(),
        before + 2,
        "nothing but the cap and the unit run"
    );
    assert_eq!(
        host.lines()[before],
        "systemctl set-property --runtime magnet_agent_01arz3ndektsv4rrffq69g5faw.slice TasksMax=1024"
    );
    let run = &calls[before + 1];
    assert_eq!(run.program, "systemd-run");
    assert_eq!(
        run.args[run.args.len() - 4..],
        strings(&["--", "/bin/sh", "-c", "echo hi; echo warn >&2"]),
        "the command is one argv element of the only shell"
    );
    for arg in [
        format!("--uid={USER}"),
        format!("--gid={USER}"),
        format!("--working-directory={}", m.home(USER)),
        "--slice=magnet_agent_01arz3ndektsv4rrffq69g5faw.slice".into(),
        "--wait".into(),
        "--pipe".into(),
        "NoNewPrivileges=yes".into(),
        "ProtectHome=tmpfs".into(),
        format!("BindPaths={}", m.home(USER)),
        "RestrictAddressFamilies=AF_UNIX".into(),
        "Environment=DISPLAY=:3".into(),
        expected_path(&m.home(USER)),
        format!("Environment=XAUTHORITY=/run/magnet/{USER}/Xauthority"),
        format!("RuntimeMaxSec={}", 30 + EXEC_UNIT_GRACE_S),
    ] {
        assert!(run.args.contains(&arg), "missing {arg}\n{:?}", run.args);
    }
    assert!(!run.args.iter().any(|a| a.starts_with("Restart=")));
    let limits = host.limits()[0];
    assert_eq!(limits.timeout, Duration::from_secs(30));
    assert_eq!(
        (limits.max_stdout, limits.max_stderr),
        (EXEC_STDOUT_MAX_BYTES, EXEC_STDERR_MAX_BYTES)
    );
}

#[tokio::test]
async fn a_failed_agent_slice_cap_fails_exec_before_the_unit() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    host.reply("systemctl set-property --runtime magnet_agent_", 1, "");
    let err = m
        .agent_input(AGENT, 3, "exec", &strings(&["true", "30"]))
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
async fn exec_cuts_stdout_and_stderr_at_their_caps_and_says_so() {
    let host = healthy_host();
    let (m, _) = running(&host).await;
    let reply = LimitedReply {
        status: 1,
        stdout: vec![b'o'; EXEC_STDOUT_MAX_BYTES + 1],
        stderr: vec![b'e'; EXEC_STDERR_MAX_BYTES + 7],
        hangs: false,
    };
    host.reply_limited(EXEC_UNIT, reply);
    let out = m
        .agent_input(AGENT, 3, "exec", &strings(&["yes", "5"]))
        .await
        .unwrap();
    let json = json_of(&out);
    assert_eq!(json["exit_code"], 1);
    assert_eq!(
        json["stdout"].as_str().unwrap().len(),
        EXEC_STDOUT_MAX_BYTES
    );
    assert_eq!(
        json["stderr"].as_str().unwrap().len(),
        EXEC_STDERR_MAX_BYTES
    );
    assert_eq!(json["stdout_truncated"], true);
    assert_eq!(json["stderr_truncated"], true);
}

#[tokio::test]
async fn exec_at_its_timeout_reports_timed_out_and_stops_its_unit() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let reply = LimitedReply {
        stdout: b"partial".to_vec(),
        hangs: true,
        ..LimitedReply::default()
    };
    host.reply_limited(EXEC_UNIT, reply);
    let out = m
        .agent_input(AGENT, 3, "exec", &strings(&["sleep 999", "1"]))
        .await
        .unwrap();
    let json = json_of(&out);
    assert_eq!(json["timed_out"], true);
    assert_eq!(json["exit_code"], serde_json::Value::Null);
    assert_eq!(json["stdout"], "partial");
    let lines = host.lines();
    assert!(lines[before + 1]
        .starts_with("systemd-run --unit=magnet-exec-01arz3ndektsv4rrffq69g5faw-1 "));
    assert_eq!(
        lines[before + 2..],
        ["systemctl stop magnet-exec-01arz3ndektsv4rrffq69g5faw-1.service".to_string()]
    );
}

#[test]
fn the_largest_exec_result_fits_the_daemon_result_cap() {
    // Worst case exec JSON: every byte a control character, escaped as \u00XX.
    let full = crate::host::Limited {
        stdout: vec![1; EXEC_STDOUT_MAX_BYTES],
        stderr: vec![1; EXEC_STDERR_MAX_BYTES],
        ..crate::host::Limited::default()
    };
    assert!(exec_result(&full).len() <= RESULT_MAX_BYTES);
}

#[tokio::test]
async fn the_unit_is_sandboxed_limited_and_listens_on_a_unix_socket_only() {
    let host = healthy_host();
    let m = manager(&host);
    m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
    let run = host.lines().pop().unwrap();
    for needle in [
        &format!("--uid={USER}"),
        "--slice=magnet_agent_01arz3ndektsv4rrffq69g5faw.slice",
        "NoNewPrivileges=yes",
        "PrivateTmp=yes",
        "ProtectHome=tmpfs",
        &format!("BindPaths={}", m.home(USER)),
        "RestrictAddressFamilies=AF_UNIX",
        "UMask=0077",
        "MemoryMax=2G",
        "CPUQuota=200%",
        "TasksMax=512",
        &format!("Environment=XAUTHORITY=/run/magnet/{USER}/Xauthority"),
    ] {
        assert!(run.contains(needle), "missing {needle}\n{run}");
    }
    assert!(run.ends_with(&format!(
        "-- /usr/local/libexec/magnet/desktop-session 3 /run/magnet/{USER}/vnc.sock"
    )));
    assert!(!run.contains("/shared"));
    assert!(!run.contains("tcp") && !run.contains("5900"));
}

async fn unit_args(transport: Transport) -> Vec<String> {
    let host = healthy_host();
    let home = tempfile::tempdir().unwrap();
    let cfg = DesktopConfig {
        home_root: home.path().to_str().unwrap().into(),
        transport,
        ready_timeout: TEST_CAP,
        ..DesktopConfig::default()
    };
    DesktopManager::with_probe(host.clone(), cfg, FakeProbe::ready_after(0))
        .ensure(&req(VmKind::Isolated, false))
        .await
        .unwrap();
    host.calls().pop().unwrap().args
}

#[tokio::test]
async fn tcp_desktops_are_unix_only_with_no_ip_rules_or_proxy_env() {
    let args = unit_args(Transport::Tcp).await;
    assert!(args.contains(&"RestrictAddressFamilies=AF_UNIX".to_string()));
    for banned in [
        "AF_INET",
        "IPAddressDeny",
        "IPAddressAllow",
        "SocketBindDeny",
        "PROXY",
        "proxy",
    ] {
        assert!(
            !args.iter().any(|a| a.contains(banned)),
            "{banned} in {args:?}"
        );
    }
}

#[tokio::test]
async fn vsock_desktops_reach_loopback_and_never_bind_ip() {
    let args = unit_args(Transport::Vsock).await;
    let proxy = "http://127.0.0.1:3128";
    // NO_PROXY names the destination host, not the relay: the relay (127.0.0.1:3128) is still
    // reached through the proxy, while loopback destinations such as a test server go direct.
    for prop in [
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6".to_string(),
        "IPAddressDeny=any".to_string(),
        "IPAddressAllow=127.0.0.0/8 ::1/128 198.18.0.0/15".to_string(),
        "SocketBindDeny=any".to_string(),
        format!("Environment=HTTP_PROXY={proxy} HTTPS_PROXY={proxy} http_proxy={proxy} https_proxy={proxy} NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost NODE_USE_ENV_PROXY=1"),
    ] {
        assert!(args.contains(&prop), "missing {prop}\n{args:?}");
    }
    let families = args
        .iter()
        .filter(|a| a.starts_with("RestrictAddressFamilies="));
    assert_eq!(families.count(), 1, "{args:?}");
}

#[tokio::test]
async fn vsock_desktops_carry_exactly_one_ip_allow_entry_for_loopback_and_pool() {
    let args = unit_args(Transport::Vsock).await;
    let allows: Vec<&str> = args
        .iter()
        .map(String::as_str)
        .filter(|a| a.starts_with("IPAddressAllow="))
        .collect();
    assert_eq!(
        allows,
        vec!["IPAddressAllow=127.0.0.0/8 ::1/128 198.18.0.0/15"],
        "{args:?}"
    );
}

#[test]
fn ip_allow_property_is_one_value_of_ip_prefixes() {
    let prop = crate::netsetup::ip_allow_property();
    let value = prop.strip_prefix("IPAddressAllow=").expect("property name");
    let words: Vec<&str> = value.split(' ').collect();
    for word in &words {
        let (addr, len) = word
            .split_once('/')
            .unwrap_or_else(|| panic!("not a prefix: {word:?}"));
        let addr: std::net::IpAddr = addr
            .parse()
            .unwrap_or_else(|_| panic!("bad address: {word:?}"));
        let len: u8 = len
            .parse()
            .unwrap_or_else(|_| panic!("bad length: {word:?}"));
        let max = if addr.is_ipv4() { 32 } else { 128 };
        assert!(len <= max, "length out of range: {word:?}");
    }
    assert_eq!(value, words.join(" "));
    assert!(words.iter().all(|w| !w.is_empty()), "{value:?}");
    assert!(words.contains(&crate::netsetup::POOL_CIDR), "{value:?}");
}

#[test]
fn exec_units_tell_node_to_use_the_proxy_on_vsock_only() {
    let exec_args = |transport| {
        let cfg = DesktopConfig {
            transport,
            ..DesktopConfig::default()
        };
        DesktopManager::with_probe(healthy_host(), cfg, FakeProbe::ready_after(0))
            .exec_unit("01arz3ndektsv4rrffq69g5faw", "u", 3, "true", 30, false)
            .args
    };
    let proxy = "http://127.0.0.1:3128";
    let vsock = format!("Environment=HTTP_PROXY={proxy} HTTPS_PROXY={proxy} http_proxy={proxy} https_proxy={proxy} NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost NODE_USE_ENV_PROXY=1");
    assert!(exec_args(Transport::Vsock).contains(&vsock));
    assert!(!exec_args(Transport::Tcp)
        .iter()
        .any(|a| a.contains("NODE_USE_ENV_PROXY")));
}

#[tokio::test]
async fn shared_access_is_wired_only_when_allowed() {
    let host = healthy_host();
    let m = manager(&host);
    m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
    let lines = host.lines();
    assert!(lines.contains(&format!("gpasswd --delete {USER} shared")));
    assert!(!lines.iter().any(|l| l.starts_with("usermod")));
    assert!(!lines.contains(&"mkdir -p /shared".to_string()));

    let host = healthy_host();
    let m = manager(&host);
    m.ensure(&req(VmKind::Isolated, true)).await.unwrap();
    let lines = host.lines();
    assert!(lines.contains(&format!("usermod --append --groups shared {USER}")));
    assert!(lines.contains(&"chmod 2770 /shared".to_string()));
    assert!(
        lines.last().unwrap().contains("ReadWritePaths=")
            && lines.last().unwrap().contains(" /shared")
    );

    let host = healthy_host();
    manager(&host)
        .ensure(&req(VmKind::Shared, false))
        .await
        .unwrap();
    assert!(host
        .lines()
        .contains(&format!("usermod --append --groups shared {USER}")));
}

#[tokio::test]
async fn new_kinds_are_refused_while_the_user_holds_the_lock() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    m.set_control(AGENT, true).unwrap();
    let exec = strings(&["id", "5"]);
    for (kind, args) in [("exec", exec), ("ui_tree", vec![]), ("screenshot", vec![])] {
        let err = m.agent_input(AGENT, 3, kind, &args).await;
        assert_eq!(err, Err(DesktopError::ControlHeldByUser), "{kind}");
    }
    assert_eq!(host.lines().len(), before);
}

#[tokio::test]
async fn new_kinds_reject_malformed_arguments_before_touching_the_host() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let long = "x".repeat(EXEC_COMMAND_MAX_BYTES + 1);
    let below = (EXEC_TIMEOUT_MIN_S - 1).to_string();
    let above = (EXEC_TIMEOUT_MAX_S + 1).to_string();
    for (kind, args) in [
        ("exec", strings(&["", "5"])),
        ("exec", strings(&["id", &below])),
        ("exec", strings(&["id", &above])),
        ("exec", strings(&["id", "+5"])),
        ("exec", strings(&["id"])),
        ("exec", strings(&["a\0b", "5"])),
        ("exec", vec![long, "5".into()]),
        ("ui_tree", strings(&["1"])),
        ("screenshot", strings(&["1"])),
    ] {
        let err = m.agent_input(AGENT, 3, kind, &args).await;
        assert!(
            matches!(err, Err(DesktopError::InvalidArgument(_))),
            "{kind} {args:?}"
        );
    }
    assert_eq!(host.lines().len(), before);
}

#[tokio::test]
async fn desktop_and_exec_units_get_the_vm_ca_environment_only_when_given() {
    let m = manager(&healthy_host());
    let ca = strings(&["Environment=NODE_EXTRA_CA_CERTS=/ca.crt"]);
    assert!(m
        .sandbox_props_with(USER, false, ca.clone())
        .contains(&ca[0]));
    let plain = m.sandbox_props_with(USER, false, Vec::new());
    assert!(!plain.iter().any(|p| p.contains("NODE_EXTRA_CA_CERTS")));
}

#[test]
fn the_agent_bin_dir_leads_a_path_that_keeps_every_systemd_default_directory() {
    let m = manager(&healthy_host());
    let path = m
        .exec_unit("01arz3ndektsv4rrffq69g5faw", "u", 3, "true", 30, false)
        .args
        .into_iter()
        .find(|a| a.starts_with("Environment=PATH="))
        .unwrap();
    let dirs: Vec<&str> = path["Environment=PATH=".len()..].split(':').collect();
    assert_eq!(dirs[0], format!("{}/{AGENT_BIN_DIR}", m.home(USER)));
    assert_eq!(dirs[1..].join(":"), SYSTEMD_DEFAULT_PATH);
}

#[tokio::test]
async fn a_new_user_gets_the_vm_ca_and_a_failing_install_does_not_fail_ensure_user() {
    for status in [0, 1] {
        let host = std::sync::Arc::new(FakeHost::new());
        host.reply("id -u", 1, "");
        host.reply("getent group", 2, "");
        let reply = LimitedReply {
            status,
            ..LimitedReply::default()
        };
        host.reply_limited("systemd-run", reply);
        let m = manager(&host);
        host.add_path(&m.home(USER));
        host.add_path(crate::trust::INSTALLED_CA);
        // The scripted host never reports the user afterwards: that, not the install, is the error.
        m.ensure_user(USER).await.unwrap_err();
        let lines = host.lines();
        let add = format!("certutil -d sql:{}/.pki/nssdb -A ", m.home(USER));
        let added = lines.iter().any(|l| l.contains(&add));
        assert_eq!(added, status == 0, "{lines:?}");
        assert_eq!(lines.last().unwrap(), &format!("id -u {USER}"), "{lines:?}");
    }
}

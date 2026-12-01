//! Tests of the `exec` options: their validation, the unit of each mode, and the call flow.

use super::super::programs_tests::vsock_running;
use super::super::programs_unit::{pid_namespace_prefix, WRAPPER_CAPABILITIES};
use super::super::session::{DesktopConfig, DesktopManager};
use super::super::session_tests::{healthy_host, running, strings, AGENT, USER};
use super::{parse, ExecMode, ExecOpts, ExecRequest};
use crate::desktop_ready::fake::FakeProbe;
use crate::error::DesktopError;
use crate::host::LimitedReply;
use crate::shared::SHARED_GROUP;
use crate::transport::Transport;

const ID: &str = "01arz3ndektsv4rrffq69g5faw";
const PROXY_ENV: &str = "Environment=HTTP_PROXY=";

fn policy(message: &str) -> DesktopError {
    DesktopError::Policy(message.into())
}

/// A manager on `transport` with the image's default paths.
fn manager_on(transport: Transport) -> DesktopManager {
    let cfg = DesktopConfig {
        transport,
        ..DesktopConfig::default()
    };
    DesktopManager::with_probe(healthy_host(), cfg, FakeProbe::ready_after(0))
}

/// The unit arguments of an `exec` in `mode` on `transport`.
fn mode_args(transport: Transport, mode: ExecMode) -> Vec<String> {
    let opts = ExecOpts {
        working_dir: Some("/home/agent-x/proj".into()),
        mode,
        unattended: false,
    };
    manager_on(transport)
        .exec_unit_with(ID, "u", 3, "true", 30, false, &opts)
        .args
}

fn has_prefix(args: &[String], prefix: &str) -> bool {
    args.iter().any(|a| a.starts_with(prefix))
}

#[test]
fn parse_accepts_a_folder_alone_with_safe_or_with_registries() {
    let request = |safe, registries| ExecRequest {
        cwd_rel: Some("proj/sub".into()),
        safe,
        registries,
        unattended: false,
    };
    assert_eq!(parse("proj/sub", "", ""), Ok(request(false, false)));
    assert_eq!(parse("proj/sub", "true", ""), Ok(request(true, false)));
    assert_eq!(
        parse("proj/sub", "", "registries"),
        Ok(request(false, true))
    );
    // A plain folder may hold what a property value may not.
    for cwd in ["my proj", "a:b", "a,b", "./proj", "proj/"] {
        let parsed = parse(cwd, "", "").unwrap();
        assert_eq!(parsed.cwd_rel.as_deref(), Some(cwd));
    }
    assert!(parse(&"a".repeat(1024), "true", "").is_ok());
}

#[test]
fn parse_refuses_bad_folders_values_and_combinations() {
    let long = "a".repeat(1025);
    for (cwd, safe, net) in [
        ("", "", ""),
        ("", "true", ""),
        ("", "", "registries"),
        ("proj", "true", "registries"),
        ("proj", "false", ""),
        ("proj", "TRUE", ""),
        ("proj", "", "all"),
        ("proj", "", "Registries"),
        ("/etc", "", ""),
        ("..", "", ""),
        ("a/../b", "", ""),
        ("a/..", "", ""),
        (".", "", ""),
        ("./", "", ""),
        ("./.", "", ""),
        ("//", "", ""),
        ("a\\b", "", ""),
        ("a\0b", "", ""),
        (long.as_str(), "", ""),
    ] {
        let err = parse(cwd, safe, net).unwrap_err();
        let expected = DesktopError::InvalidArgument("malformed input arguments".into());
        assert_eq!(err, expected, "{cwd:?} {safe:?} {net:?}");
    }
}

#[test]
fn safe_and_registries_refuse_a_folder_that_cannot_stand_in_a_property() {
    for cwd in [
        "my proj", "a\tb", "a\nb", "a\u{a0}b", "a\u{1}b", "a\u{7f}b", "a\u{85}b", "a:b", "a,b",
    ] {
        for (safe, net) in [("true", ""), ("", "registries")] {
            assert!(
                matches!(parse(cwd, safe, net), Err(DesktopError::InvalidArgument(_))),
                "{cwd:?} {safe:?} {net:?}"
            );
        }
    }
}

#[test]
fn the_plain_unit_is_the_unit_with_default_options() {
    for transport in [Transport::Tcp, Transport::Vsock] {
        let m = manager_on(transport);
        for shared in [false, true] {
            let plain = m.exec_unit(ID, "u", 3, "echo $HOME", 30, shared);
            let with = m.exec_unit_with(ID, "u", 3, "echo $HOME", 30, shared, &ExecOpts::default());
            assert_eq!(plain, with);
            assert_eq!(plain.line(), with.line());
        }
    }
}

#[tokio::test]
async fn a_folder_becomes_the_working_directory_of_a_plain_exec() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    host.reply_limited("systemd-run --unit=magnet-exec-", LimitedReply::default());
    let args = strings(&["pwd", "30", "proj/sub", "", ""]);
    let out = m.agent_input(AGENT, 3, "exec", &args).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&out.result).unwrap();
    assert!(json.get("discarded_writes").is_none(), "{json}");
    let run = &host.calls()[before + 1];
    let dir = format!("--working-directory={}/proj/sub", m.home(USER));
    assert!(run.args.contains(&dir), "{:?}", run.args);
    assert!(run.args.contains(&format!("BindPaths={}", m.home(USER))));
    assert!(run.args.contains(&"Environment=DISPLAY=:3".to_string()));
}

#[test]
fn a_safe_unit_has_no_network_display_or_writable_home_and_carries_its_properties() {
    let extra = strings(&[
        "BindPaths=/run/overlay:/home/agent-x",
        "Environment=HOME=/x",
    ]);
    for transport in [Transport::Tcp, Transport::Vsock] {
        let args = mode_args(transport, ExecMode::Safe(extra.clone()));
        let home = format!("/home/{USER}");
        for kept in [
            "PrivateNetwork=yes",
            "PrivateTmp=yes",
            "ProtectHome=tmpfs",
            "NoNewPrivileges=yes",
            "UMask=0077",
            "RuntimeMaxSec=35",
            "--working-directory=/home/agent-x/proj",
            extra[0].as_str(),
            extra[1].as_str(),
        ] {
            assert!(args.contains(&kept.to_string()), "missing {kept}\n{args:?}");
        }
        for gone in [
            "Environment=DISPLAY=",
            PROXY_ENV,
            "Environment=XAUTHORITY=",
            "ReadWritePaths=",
            "IPAddressDeny=",
            "IPAddressAllow=",
            "SocketBindDeny=",
            &format!("BindPaths={home}"),
            &format!("Environment=HOME={home}"),
        ] {
            assert!(!has_prefix(&args, gone), "{gone} in {args:?}");
        }
        assert!(!args.iter().any(|a| a.contains("PROXY")), "{args:?}");
    }
}

#[test]
fn a_registries_unit_keeps_the_proxy_and_display_and_sets_its_own_writable_paths() {
    let extra = strings(&["ReadWritePaths=/home/agent-x/proj"]);
    let args = mode_args(Transport::Vsock, ExecMode::Registries(extra.clone()));
    assert!(has_prefix(&args, PROXY_ENV), "{args:?}");
    assert!(args.contains(&"Environment=DISPLAY=:3".to_string()));
    assert!(args.contains(&format!("BindPaths=/home/{USER}")));
    let writable: Vec<&String> = args
        .iter()
        .filter(|a| a.starts_with("ReadWritePaths="))
        .collect();
    assert_eq!(writable, [&extra[0]], "{args:?}");
}

#[tokio::test]
async fn registries_on_the_tcp_transport_are_refused_before_the_host() {
    let host = healthy_host();
    let (m, before) = running(&host).await;
    let args = strings(&["npm ci", "30", "proj", "", "registries"]);
    let err = m.agent_input(AGENT, 3, "exec", &args).await.unwrap_err();
    assert_eq!(err, policy("registries need the vsock transport"));
    assert_eq!(host.lines().len(), before, "{:?}", host.lines());
}

/// The plain `exec` options of an unattended task.
fn unattended_opts() -> ExecOpts {
    ExecOpts {
        unattended: true,
        ..ExecOpts::default()
    }
}

#[test]
fn an_unattended_exec_unit_has_no_display_cookie_or_run_directory() {
    for transport in [Transport::Tcp, Transport::Vsock] {
        let m = manager_on(transport);
        let run_dir = m.run_dir(USER);
        let args = m
            .exec_unit_with(ID, "u", 3, "true", 30, false, &unattended_opts())
            .args;
        for gone in ["Environment=DISPLAY=", "Environment=XAUTHORITY="] {
            assert!(!has_prefix(&args, gone), "{gone} in {args:?}");
        }
        assert!(
            args.contains(&format!("InaccessiblePaths={run_dir}")),
            "{args:?}"
        );
        let writable = args
            .iter()
            .find(|a| a.starts_with("ReadWritePaths="))
            .unwrap_or_else(|| panic!("no ReadWritePaths in {args:?}"));
        assert!(!writable.contains(&run_dir), "{writable}");
        assert!(writable.contains(&m.home(USER)), "{writable}");
        // The rest of the sandbox is the plain one.
        for kept in [
            "NoNewPrivileges=yes",
            "PrivateTmp=yes",
            "ProtectHome=tmpfs",
            "UMask=0077",
        ] {
            assert!(args.contains(&kept.to_string()), "missing {kept}\n{args:?}");
        }
    }
}

#[test]
fn an_unattended_exec_unit_has_its_own_pid_namespace_and_no_debug_calls() {
    // /proc/<pid>/root and ptrace of the agent's desktop processes (same uid) would reach the
    // hidden run directory and the X connection: the unit gets a fresh /proc and no ptrace.
    for transport in [Transport::Tcp, Transport::Vsock] {
        let m = manager_on(transport);
        let opts = ExecOpts {
            working_dir: Some("/home/agent-x/proj".into()),
            unattended: true,
            ..ExecOpts::default()
        };
        let args = m
            .exec_unit_with(ID, "u", 3, "echo $HOME", 30, false, &opts)
            .args;
        let sep = args.iter().position(|a| a == "--").expect("no -- in args");
        let (head, tail) = args.split_at(sep);
        assert!(
            head.contains(
                &"SystemCallFilter=~@debug process_vm_readv process_vm_writev".to_string()
            ),
            "{args:?}"
        );
        // A refused call returns EPERM; the default would kill the process with SIGSYS.
        assert!(
            head.contains(&"SystemCallErrorNumber=EPERM".to_string()),
            "{args:?}"
        );
        assert!(
            head.contains(&format!("CapabilityBoundingSet={WRAPPER_CAPABILITIES}")),
            "{args:?}"
        );
        // Starts as root (no --uid), the wrapper becomes the agent with no capabilities.
        assert!(!has_prefix(head, "--uid="), "{args:?}");
        assert!(!has_prefix(head, "--working-directory="), "{args:?}");
        let wrapper = pid_namespace_prefix(USER);
        assert_eq!(&tail[1..=wrapper.len()], wrapper.as_slice(), "{args:?}");
        for needed in ["--pid", "--mount-proc", "--fork", "--no-new-privs"] {
            assert!(tail.contains(&needed.to_string()), "{needed} in {tail:?}");
        }
        // The folder reaches the shell as an argument, the command as the next one, with `$`
        // doubled for systemd.
        let last = tail.len();
        assert_eq!(tail[last - 2], "/home/agent-x/proj");
        assert_eq!(tail[last - 1], "echo $$HOME");
    }
}

#[test]
fn an_unattended_exec_keeps_the_shared_group_only_when_shared_is_allowed() {
    let group_arg = |shared: bool| -> String {
        let args = manager_on(Transport::Tcp)
            .exec_unit_with(ID, "u", 3, "true", 30, shared, &unattended_opts())
            .args;
        let groups: Vec<_> = args
            .iter()
            .filter(|a| a.starts_with("--groups=") || *a == "--clear-groups")
            .cloned()
            .collect();
        assert_eq!(groups.len(), 1, "{args:?}");
        groups[0].clone()
    };
    assert_eq!(group_arg(false), "--clear-groups");
    assert_eq!(group_arg(true), format!("--groups={USER},{SHARED_GROUP}"));
}

#[test]
fn an_unattended_exec_without_a_folder_enters_the_home() {
    let m = manager_on(Transport::Tcp);
    let args = m
        .exec_unit_with(ID, "u", 3, "true", 30, false, &unattended_opts())
        .args;
    let last = args.len();
    assert_eq!(args[last - 2], m.home(USER));
}

#[test]
fn an_attended_exec_unit_runs_as_the_agent_in_no_namespace() {
    let args = manager_on(Transport::Tcp)
        .exec_unit(ID, "u", 3, "true", 30, false)
        .args;
    assert!(has_prefix(&args, "--uid="), "{args:?}");
    assert!(!has_prefix(&args, "SystemCallFilter="), "{args:?}");
    assert!(!args.iter().any(|a| a == "--pid"), "{args:?}");
}

#[test]
fn an_unattended_exec_unit_on_vsock_cannot_open_a_local_socket_and_on_tcp_keeps_its_family() {
    let vsock = manager_on(Transport::Vsock)
        .exec_unit_with(ID, "u", 3, "true", 30, false, &unattended_opts())
        .args;
    let families: Vec<_> = vsock
        .iter()
        .filter(|a| a.starts_with("RestrictAddressFamilies="))
        .collect();
    assert_eq!(
        families,
        ["RestrictAddressFamilies=AF_INET AF_INET6"],
        "{vsock:?}"
    );
    // On tcp AF_UNIX is the only family the unit has: removing it would remove the network
    // namespace's last socket type, so the fence there is the hidden run directory alone.
    let tcp = manager_on(Transport::Tcp)
        .exec_unit_with(ID, "u", 3, "true", 30, false, &unattended_opts())
        .args;
    assert!(
        tcp.contains(&"RestrictAddressFamilies=AF_UNIX".to_string()),
        "{tcp:?}"
    );
}

#[test]
fn an_attended_exec_unit_is_unchanged_by_the_fence() {
    for transport in [Transport::Tcp, Transport::Vsock] {
        let m = manager_on(transport);
        let args = m.exec_unit(ID, "u", 3, "true", 30, false).args;
        assert!(
            args.contains(&"Environment=DISPLAY=:3".to_string()),
            "{args:?}"
        );
        assert!(has_prefix(&args, "Environment=XAUTHORITY="));
        assert!(!has_prefix(&args, "InaccessiblePaths="), "{args:?}");
        let writable = args
            .iter()
            .find(|a| a.starts_with("ReadWritePaths="))
            .unwrap();
        assert!(writable.contains(&m.run_dir(USER)), "{writable}");
    }
}

#[tokio::test]
async fn only_an_unattended_token_fences_the_exec_and_the_arguments_cannot_ask_for_it() {
    let host = healthy_host();
    // Unattended work runs on vsock only (#860), so the manager is the vsock one.
    let (m, before) = vsock_running(&host).await;
    host.reply_limited("systemd-run --unit=magnet-exec-", LimitedReply::default());
    host.reply_limited("systemd-run --unit=magnet-exec-", LimitedReply::default());
    let args = strings(&["true", "30"]);
    m.agent_input_as(AGENT, 3, "exec", &args, true)
        .await
        .unwrap();
    m.agent_input_as(AGENT, 3, "exec", &args, false)
        .await
        .unwrap();
    let calls = host.calls();
    let unattended = &calls[before + 1];
    let attended = &calls[before + 3];
    assert!(
        !has_prefix(&unattended.args, "Environment=DISPLAY="),
        "{:?}",
        unattended.args
    );
    assert!(
        has_prefix(&unattended.args, "InaccessiblePaths="),
        "{:?}",
        unattended.args
    );
    assert!(
        attended
            .args
            .contains(&"Environment=DISPLAY=:3".to_string()),
        "{:?}",
        attended.args
    );
    // No argument shape sets the flag: a parsed request is always attended.
    assert!(!parse("proj", "", "").unwrap().unattended);
}

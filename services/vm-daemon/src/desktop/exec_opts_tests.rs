//! Tests of the `exec` options: their validation, the unit of each mode, and the call flow.

use super::super::session::{DesktopConfig, DesktopManager};
use super::super::session_tests::{healthy_host, running, strings, AGENT, USER};
use super::{parse, ExecMode, ExecOpts, ExecRequest};
use crate::desktop_ready::fake::FakeProbe;
use crate::error::DesktopError;
use crate::host::LimitedReply;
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

//! Tests of background programs: their unit, the cap, and the takeover and broken-desktop gates.

use std::ops::Deref;
use std::sync::Arc;

use serde_json::{json, Value};

use super::exec::{AGENT_BIN_DIR, SYSTEMD_DEFAULT_PATH};
use super::programs::{
    raise_port_floor, MAX_PROGRAMS_PER_AGENT, PROGRAM_PORT_MAX, PROGRAM_PORT_MIN,
};
use super::programs_unit::{program_unit_name, NAMESPACE_INIT};
use super::session::{DesktopConfig, DesktopManager};
use super::session_tests::{healthy_host, req, running, strings, AGENT, USER};
use crate::desktop_ready::fake::FakeProbe;
use crate::error::DesktopError;
use crate::host::{FakeHost, Host};
use crate::shared::VmKind;
use crate::transport::{Transport, EGRESS_PROXY_PORT};

pub(super) const ID: &str = "01arz3ndektsv4rrffq69g5faw";
pub(super) const OTHER_ID: &str = "01arz3ndektsv4rrffq69g5fax";
pub(super) const LIST: &str =
    "systemctl list-units --all --plain --no-legend magnet-prog-01arz3ndektsv4rrffq69g5faw-";
pub(super) const RANDOM: &str = "0123456789abcdef";

/// A manager on the vsock transport with the port floor set, and its temp files.
pub(super) struct Vsock {
    manager: DesktopManager,
    pub(super) floor: String,
    range: String,
    _dir: tempfile::TempDir,
}

impl Deref for Vsock {
    type Target = DesktopManager;

    fn deref(&self) -> &DesktopManager {
        &self.manager
    }
}

pub(super) fn vsock(host: &Arc<FakeHost>) -> Vsock {
    vsock_on(host.clone())
}

pub(super) fn vsock_on(host: Arc<dyn Host>) -> Vsock {
    let dir = tempfile::tempdir().unwrap();
    let floor = dir.path().join("floor").to_str().unwrap().to_string();
    std::fs::write(&floor, "41000\n").unwrap();
    let range = dir.path().join("range").to_str().unwrap().to_string();
    std::fs::write(&range, "49000\t60999\n").unwrap();
    let cfg = DesktopConfig {
        home_root: dir.path().to_str().unwrap().into(),
        transport: Transport::Vsock,
        port_floor_path: floor.clone(),
        ephemeral_range_path: range.clone(),
        ..DesktopConfig::default()
    };
    Vsock {
        manager: DesktopManager::with_probe(host, cfg, FakeProbe::ready_after(0)),
        floor,
        range,
        _dir: dir,
    }
}

pub(super) async fn vsock_running(host: &Arc<FakeHost>) -> (Vsock, usize) {
    let m = vsock(host);
    m.ensure(&req(VmKind::Isolated, false)).await.unwrap();
    (m, host.lines().len())
}

/// A line of `systemctl list-units --all --plain --no-legend`, as systemd 252 prints it.
pub(super) fn unit_line(id: &str, random: &str, name: &str, active: &str, sub: &str) -> String {
    let unit = program_unit_name(id, random, name);
    format!("{unit}.service loaded {active} {sub} program {name}\n")
}

/// `running` units named `p0`, `p1`... then `exited` units named `done0`, `done1`...
pub(super) fn listing(running: usize, exited: usize) -> String {
    let run = (0..running).map(|i| unit_line(ID, RANDOM, &format!("p{i}"), "active", "running"));
    let done = (0..exited).map(|i| unit_line(ID, RANDOM, &format!("done{i}"), "active", "exited"));
    run.chain(done).collect()
}

pub(super) fn json_of(out: &super::input::InputOutput) -> Value {
    serde_json::from_slice(&out.result).unwrap()
}

pub(super) fn start_args() -> Vec<String> {
    strings(&["web", "python3 -m http.server 41000"])
}

/// The `systemctl stop` lines run so far.
pub(super) fn stops(host: &FakeHost) -> Vec<String> {
    let lines = host.lines().into_iter();
    lines.filter(|l| l.starts_with("systemctl stop")).collect()
}

pub(super) fn started(host: &FakeHost) -> bool {
    let unit = "systemd-run --unit=magnet-prog-";
    host.lines().iter().any(|l| l.starts_with(unit))
}

#[test]
fn the_unit_has_the_limits_and_none_of_the_desktop_access() {
    let m = vsock(&healthy_host());
    let unit = program_unit_name(ID, RANDOM, "web");
    let args = m.program_unit(ID, &unit, "web", "serve", false).args;
    let home = m.home(USER);
    let run_dir = format!("/run/magnet/{USER}");
    for arg in [
        format!("--unit=magnet-prog-{ID}-{RANDOM}-web"),
        format!("--slice=magnet_agent_{ID}-programs.slice"),
        format!("--reuid={USER}"),
        format!("--regid={USER}"),
        "--clear-groups".into(),
        "--inh-caps=-all".into(),
        "--bounding-set=-all".into(),
        "--no-new-privs".into(),
        "CapabilityBoundingSet=CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SETPCAP".into(),
        format!("Environment=USER={USER} LOGNAME={USER}"),
        format!("Environment=PATH={home}/{AGENT_BIN_DIR}:{SYSTEMD_DEFAULT_PATH}"),
        "MemoryMax=768M".into(),
        "MemorySwapMax=0".into(),
        "OOMScoreAdjust=500".into(),
        "CPUWeight=20".into(),
        "TasksMax=128".into(),
        "RemainAfterExit=yes".into(),
        "ExitType=cgroup".into(),
        "NoNewPrivileges=yes".into(),
        "IPAddressDeny=any".into(),
        format!("InaccessiblePaths={run_dir}"),
        format!("ReadWritePaths={home}"),
        "RestrictAddressFamilies=AF_INET AF_INET6".into(),
        "SystemCallFilter=~@debug process_vm_readv process_vm_writev".into(),
        "SystemCallErrorNumber=EPERM".into(),
        "Environment=NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost".into(),
    ] {
        assert!(args.contains(&arg), "missing {arg}\n{args:?}");
    }
    let wrapper = args.iter().position(|a| a == "--").unwrap();
    assert_eq!(
        args[wrapper + 1..wrapper + 6],
        strings(&[
            "/usr/bin/unshare",
            "--pid",
            "--fork",
            "--mount-proc",
            "--kill-child"
        ]),
    );
    let init = args.iter().position(|a| a == "/usr/bin/perl").unwrap();
    assert_eq!(
        args[init - 1],
        "--",
        "the init runs as the agent, past setpriv"
    );
    assert_eq!(
        args[init + 4..init + 6],
        strings(&["/bin/sh", "-c"]),
        "the init runs the wrapper"
    );
    assert_eq!(
        args[init + 2],
        NAMESPACE_INIT.replace('$', "$$"),
        "the init reaches perl past systemd's expansion"
    );
    assert_eq!(args[init + 8], "serve", "the command stays an argument");
    assert!(
        !unit.starts_with("magnet-desktop-"),
        "the display scan reads those"
    );
    for banned in [
        "DISPLAY",
        "XAUTHORITY",
        "AF_UNIX",
        "SocketBind",
        "RuntimeMaxSec",
        "Restart=",
        "--collect",
        "--uid=",
        "MemoryMax=2G",
        "TasksMax=512",
    ] {
        assert!(
            !args.iter().any(|a| a.contains(banned)),
            "{banned} in {args:?}"
        );
    }
    let rw = args
        .iter()
        .find(|a| a.starts_with("ReadWritePaths="))
        .unwrap();
    assert!(!rw.contains(&run_dir), "{rw}");
}

#[test]
fn the_port_range_excludes_the_relay_and_the_daemons_ports() {
    let range = PROGRAM_PORT_MIN..=PROGRAM_PORT_MAX;
    for port in [EGRESS_PROXY_PORT, 4230, 4231] {
        assert!(!range.contains(&port), "{port}");
    }
    assert_eq!((PROGRAM_PORT_MIN, PROGRAM_PORT_MAX), (41_000, 48_999));
}

#[test]
fn the_port_limits_are_written_range_first_and_read_back() {
    let dir = tempfile::tempdir().unwrap();
    let path = |name: &str| dir.path().join(name).to_str().unwrap().to_string();
    let (floor, range) = (path("floor"), path("range"));
    raise_port_floor(&floor, &range).unwrap();
    assert_eq!(std::fs::read_to_string(&floor).unwrap(), "41000");
    assert_eq!(std::fs::read_to_string(&range).unwrap(), "49000 60999");

    std::fs::remove_file(&floor).unwrap();
    assert!(raise_port_floor(&path("no/such/file"), &range).is_err());
    assert!(!std::path::Path::new(&floor).exists());
    assert!(
        raise_port_floor(&floor, &path("no/such/file")).is_err(),
        "the range comes first: the kernel refuses the floor otherwise"
    );
    assert!(!std::path::Path::new(&floor).exists());
}

#[tokio::test]
async fn start_caps_the_slice_then_starts_the_unit_and_says_where_the_log_is() {
    let host = healthy_host();
    let (m, before) = vsock_running(&host).await;
    let out = m
        .agent_input(AGENT, 3, "start_program", &start_args())
        .await
        .unwrap();
    let log = format!("{}/.magnet-programs/web.log", m.home(USER));
    let expected = json!({"name": "web", "running": true, "log": log, "ports": "41000-48999"});
    assert_eq!(json_of(&out), expected);
    let lines = &host.lines()[before..];
    assert_eq!(lines.len(), 4, "{lines:?}");
    assert!(lines[0].starts_with(LIST));
    assert_eq!(
        lines[1],
        format!("systemctl set-property --runtime magnet_agent_{ID}.slice TasksMax=1024")
    );
    assert_eq!(
        lines[2],
        format!("systemctl set-property --runtime magnet_agent_{ID}-programs.slice MemoryMax=768M MemorySwapMax=0")
    );
    assert!(lines[3].contains(&format!("--unit=magnet-prog-{ID}-")));
    assert!(lines[3].contains("-web "), "{}", lines[3]);
}

#[tokio::test]
async fn a_failed_agent_slice_cap_fails_the_start_before_the_unit() {
    let host = healthy_host();
    let (m, _) = vsock_running(&host).await;
    host.reply(
        &format!("systemctl set-property --runtime magnet_agent_{ID}.slice"),
        1,
        "",
    );
    let err = m
        .agent_input(AGENT, 3, "start_program", &start_args())
        .await
        .unwrap_err();
    assert!(matches!(err, DesktopError::CommandFailed { status: 1, .. }));
    assert!(!started(&host));
}

#[tokio::test]
async fn the_command_reaches_the_shell_literally_past_systemds_expansion() {
    let m = vsock(&healthy_host());
    let args = m
        .program_unit(ID, "u", "web", "echo ${HOME} $$", false)
        .args;
    assert!(args.contains(&"echo $${HOME} $$$$".to_string()), "{args:?}");
}

#[tokio::test]
async fn a_failed_start_does_not_put_the_command_in_the_error() {
    let host = healthy_host();
    let (m, _) = vsock_running(&host).await;
    host.reply("systemd-run --unit=magnet-prog-", 1, "");
    let secret = strings(&["web", "serve --token=hunter2"]);
    let err = m
        .agent_input(AGENT, 3, "start_program", &secret)
        .await
        .unwrap_err();
    assert!(matches!(err, DesktopError::CommandFailed { status: 1, .. }));
    assert!(!err.to_string().contains("hunter2"), "{err}");
}

#[tokio::test]
async fn a_name_still_running_is_refused_and_a_finished_one_is_replaced() {
    let host = healthy_host();
    let (m, _) = vsock_running(&host).await;
    host.reply(LIST, 0, &unit_line(ID, RANDOM, "web", "active", "running"));
    let err = m
        .agent_input(AGENT, 3, "start_program", &start_args())
        .await;
    assert_eq!(
        err,
        Err(DesktopError::InvalidArgument(
            "program web is already running".into()
        ))
    );
    assert!(!started(&host));

    for (active, sub) in [("active", "exited"), ("failed", "failed")] {
        host.reply(LIST, 0, &unit_line(ID, RANDOM, "web", active, sub));
        m.agent_input(AGENT, 3, "start_program", &start_args())
            .await
            .unwrap();
        let unit = program_unit_name(ID, RANDOM, "web");
        assert_eq!(
            stops(&host).pop(),
            Some(format!("systemctl stop {unit}.service"))
        );
    }
    assert!(started(&host));
}

#[tokio::test]
async fn the_cap_counts_running_programs_and_finished_ones_make_room() {
    let host = healthy_host();
    let (m, _) = vsock_running(&host).await;
    host.reply(LIST, 0, &listing(MAX_PROGRAMS_PER_AGENT, 0));
    let err = m
        .agent_input(AGENT, 3, "start_program", &start_args())
        .await;
    assert!(matches!(err, Err(DesktopError::InvalidArgument(m)) if m.contains("at most 5")));
    assert!(!started(&host));

    host.reply(LIST, 0, &listing(MAX_PROGRAMS_PER_AGENT - 1, 3));
    m.agent_input(AGENT, 3, "start_program", &start_args())
        .await
        .unwrap();
    let cleared = stops(&host);
    assert_eq!(
        cleared.len(),
        3,
        "room for one, in a full list: {cleared:?}"
    );
    assert!(cleared.iter().all(|l| l.contains("-done")), "{cleared:?}");
    assert!(started(&host));
}

#[tokio::test]
async fn invalid_arguments_are_refused_before_the_host() {
    let host = healthy_host();
    let (m, before) = vsock_running(&host).await;
    let long_name = "a".repeat(33);
    let long_command = "x".repeat(4_097);
    for (kind, args) in [
        ("start_program", strings(&["web"])),
        ("start_program", strings(&["web", ""])),
        ("start_program", strings(&["web", "a\0b"])),
        ("start_program", vec!["web".into(), long_command]),
        ("start_program", strings(&["Web", "x"])),
        ("start_program", strings(&["-web", "x"])),
        ("start_program", vec![long_name, "x".into()]),
        ("start_program", strings(&["web", "x", "false"])),
        ("start_program", strings(&["web", "x", "True"])),
        ("start_program", strings(&["web", "x", ""])),
        ("start_program", strings(&["web", "x", "true", "true"])),
        ("start_program", strings(&["web", "x", "Desktop"])),
        ("start_program", strings(&["web", "x", "desktop", "true"])),
        ("list_programs", strings(&["web"])),
        ("program_logs", strings(&["web"])),
        ("program_logs", strings(&["web", "0"])),
        ("program_logs", strings(&["web", "1001"])),
        ("program_logs", strings(&["web", "+5"])),
        ("program_logs", strings(&["../x", "5"])),
        ("stop_program", strings(&[])),
        ("stop_program", strings(&["a/b"])),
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
async fn start_is_refused_on_tcp_and_without_the_port_floor() {
    let host = healthy_host();
    let (tcp, before) = running(&host).await;
    let err = tcp
        .agent_input(AGENT, 3, "start_program", &start_args())
        .await;
    assert!(matches!(err, Err(DesktopError::Policy(_))), "{err:?}");
    assert_eq!(host.lines().len(), before);

    let host = healthy_host();
    let (m, before) = vsock_running(&host).await;
    for value in ["1024\n", ""] {
        std::fs::write(&m.floor, value).unwrap();
        let err = m
            .agent_input(AGENT, 3, "start_program", &start_args())
            .await;
        assert!(matches!(err, Err(DesktopError::Policy(_))), "{err:?}");
    }
    std::fs::remove_file(&m.floor).unwrap();
    let err = m
        .agent_input(AGENT, 3, "start_program", &start_args())
        .await;
    assert!(matches!(err, Err(DesktopError::Policy(_))), "{err:?}");
    std::fs::write(&m.floor, "41000\n").unwrap();
    std::fs::write(&m.range, "32768\t60999\n").unwrap();
    let err = m
        .agent_input(AGENT, 3, "start_program", &start_args())
        .await;
    assert!(matches!(err, Err(DesktopError::Policy(_))), "{err:?}");
    assert_eq!(host.lines().len(), before);
}

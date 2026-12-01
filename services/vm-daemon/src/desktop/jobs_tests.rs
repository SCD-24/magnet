//! Tests of `run_job`: its arguments, its unit, the cap it shares with programs, and how a job is
//! told from a program afterwards.

use std::os::unix::fs::MetadataExt;

use serde_json::json;

use super::super::programs::{State, MAX_PROGRAMS_PER_AGENT};
use super::super::programs_tests::{
    json_of, listing, started, unit_line, vsock, vsock_running, ID, LIST, RANDOM,
};
use super::super::programs_unit::program_unit_name;
use super::super::session_tests::{healthy_host, running, strings, AGENT, USER};
use super::{is_dir_of, parse, RunJob};
use crate::error::DesktopError;

const KIND: &str = "run_job";

fn job(cwd_rel: Option<&str>, registries: bool) -> RunJob {
    RunJob {
        name: "build".into(),
        command: "make $TARGET".into(),
        minutes: 30,
        cwd_rel: cwd_rel.map(String::from),
        registries,
        unattended: false,
    }
}

fn job_args() -> Vec<String> {
    strings(&["build", "make", "30", "", ""])
}

/// A line of `systemctl list-units --all --plain --no-legend` for a job unit.
fn job_line(name: &str, active: &str, sub: &str) -> String {
    let unit = program_unit_name(ID, RANDOM, name);
    format!("{unit}.service loaded {active} {sub} job {name}\n")
}

#[test]
fn parse_accepts_the_five_arguments_with_and_without_a_folder_and_the_registries() {
    let plain = parse(&job_args()).unwrap();
    let expected = RunJob {
        name: "build".into(),
        command: "make".into(),
        minutes: 30,
        cwd_rel: None,
        registries: false,
        unattended: false,
    };
    assert_eq!(plain, expected);

    let net = parse(&strings(&[
        "build",
        "make",
        "120",
        "proj/app",
        "registries",
    ]))
    .unwrap();
    assert_eq!(
        (net.minutes, net.cwd_rel.as_deref(), net.registries),
        (120, Some("proj/app"), true)
    );
    let spaced = parse(&strings(&["build", "make", "1", "my proj:a,b", ""])).unwrap();
    assert_eq!(spaced.cwd_rel.as_deref(), Some("my proj:a,b"));
    let longest = "x".repeat(4_096);
    assert!(parse(&strings(&["build", &longest, "30", "", ""])).is_ok());
}

#[test]
fn parse_refuses_every_other_shape() {
    let long_command = "x".repeat(4_097);
    let long_cwd = "d".repeat(1_025);
    for args in [
        strings(&["build", "make", "30", ""]),
        strings(&["build", "make", "30", "", "", ""]),
        strings(&["Build", "make", "30", "", ""]),
        strings(&["a/b", "make", "30", "", ""]),
        strings(&["build", "", "30", "", ""]),
        strings(&["build", "a\0b", "30", "", ""]),
        strings(&["build", &long_command, "30", "", ""]),
        strings(&["build", "make", "", "", ""]),
        strings(&["build", "make", "0", "", ""]),
        strings(&["build", "make", "121", "", ""]),
        strings(&["build", "make", "+5", "", ""]),
        strings(&["build", "make", "-5", "", ""]),
        strings(&["build", "make", "1.5", "", ""]),
        strings(&["build", "make", " 5", "", ""]),
        strings(&["build", "make", "30", "/etc", ""]),
        strings(&["build", "make", "30", "a/../b", ""]),
        strings(&["build", "make", "30", "..", ""]),
        strings(&["build", "make", "30", "a\\b", ""]),
        strings(&["build", "make", "30", "a\0b", ""]),
        strings(&["build", "make", "30", &long_cwd, ""]),
        strings(&["build", "make", "30", ".", ""]),
        strings(&["build", "make", "30", "./", ""]),
        strings(&["build", "make", "30", "./.", ""]),
        strings(&["build", "make", "30", ".", "registries"]),
        strings(&["build", "make", "30", "./", "registries"]),
        strings(&["build", "make", "30", "./.", "registries"]),
        strings(&["build", "make", "30", "proj", "all"]),
        strings(&["build", "make", "30", "proj", "Registries"]),
        strings(&["build", "make", "30", "", "registries"]),
        strings(&["build", "make", "30", "my proj", "registries"]),
        strings(&["build", "make", "30", "a:b", "registries"]),
        strings(&["build", "make", "30", "a,b", "registries"]),
        strings(&["build", "make", "30", "a\tb", "registries"]),
        strings(&["build", "make", "30", "a\u{7f}b", "registries"]),
    ] {
        let err = parse(&args);
        let malformed = DesktopError::InvalidArgument("malformed input arguments".into());
        assert_eq!(err, Err(malformed), "{args:?}");
    }
}

#[test]
fn the_unit_is_a_program_unit_with_exec_limits_an_end_and_no_network() {
    let m = vsock(&healthy_host());
    let unit = program_unit_name(ID, RANDOM, "build");
    let args = m.job_unit(ID, &unit, &job(None, false), false, &[]).args;
    let home = m.home(USER);
    for arg in [
        format!("--unit=magnet-prog-{ID}-{RANDOM}-build"),
        format!("--slice=magnet_agent_{ID}.slice"),
        "--description=job build".into(),
        "--quiet".into(),
        "RuntimeMaxSec=1800".into(),
        "RemainAfterExit=yes".into(),
        "ExitType=cgroup".into(),
        "TasksMax=512".into(),
        "MemoryMax=2G".into(),
        "PrivateNetwork=yes".into(),
        format!("ReadWritePaths={home}"),
        format!("InaccessiblePaths=/run/magnet/{USER}"),
        "RestrictAddressFamilies=AF_INET AF_INET6".into(),
        "SystemCallFilter=~@debug process_vm_readv process_vm_writev".into(),
        "SystemCallErrorNumber=EPERM".into(),
        "CapabilityBoundingSet=CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SETPCAP".into(),
        format!("Environment=USER={USER} LOGNAME={USER}"),
        "/usr/bin/unshare".into(),
        format!("--reuid={USER}"),
        "/usr/bin/perl".into(),
        "make $$TARGET".into(),
    ] {
        assert!(args.contains(&arg), "missing {arg}\n{args:?}");
    }
    for banned in [
        "DISPLAY",
        "XAUTHORITY",
        "AF_UNIX",
        "HTTP_PROXY",
        "IPAddress",
        "SocketBind",
        "-programs.slice",
        "TasksMax=128",
        "MemoryMax=768M",
        "--collect",
        "--uid=",
    ] {
        assert!(
            !args.iter().any(|a| a.contains(banned)),
            "{banned} in {args:?}"
        );
    }
    let log = format!("{home}/.magnet-programs/build.log");
    let wrapped = &args[args.len() - 5..];
    assert_eq!(wrapped[2], log);
    assert_eq!(wrapped[4], home, "no folder: the wrapper runs in the home");
}

#[test]
fn a_folder_is_the_wrappers_working_folder_and_shared_stays_writable() {
    let m = vsock(&healthy_host());
    let args = m
        .job_unit(ID, "u", &job(Some("proj/app"), false), true, &[])
        .args;
    let home = m.home(USER);
    assert_eq!(args.last(), Some(&format!("{home}/proj/app")));
    assert!(
        args.contains(&format!("ReadWritePaths={home} /shared")),
        "{args:?}"
    );
}

#[test]
fn a_registries_job_keeps_the_proxy_and_writes_only_what_the_net_properties_and_the_log_need() {
    let m = vsock(&healthy_host());
    let home = m.home(USER);
    let net_props = [
        "NetworkNamespacePath=/run/netns/magnet-reg-x".to_string(),
        format!("ReadOnlyPaths={home}"),
        format!("ReadWritePaths={home}/proj"),
    ];
    let args = m
        .job_unit(ID, "u", &job(Some("proj"), true), true, &net_props)
        .args;
    for arg in net_props.iter().cloned().chain([
        format!("ReadWritePaths=-{home}/.magnet-programs"),
        "RuntimeMaxSec=1800".into(),
        "IPAddressDeny=any".into(),
    ]) {
        assert!(args.contains(&arg), "missing {arg}\n{args:?}");
    }
    assert!(
        args.iter()
            .any(|a| a.starts_with("Environment=HTTP_PROXY=")),
        "{args:?}"
    );
    let home_wide = |a: &String| *a == format!("ReadWritePaths={home}") || a.contains("/shared");
    assert!(!args.iter().any(home_wide), "{args:?}");
    for banned in ["PrivateNetwork", "DISPLAY", "XAUTHORITY"] {
        assert!(
            !args.iter().any(|a| a.contains(banned)),
            "{banned} in {args:?}"
        );
    }
}

#[tokio::test]
async fn run_caps_the_agent_slice_starts_the_unit_and_answers_as_a_job() {
    let host = healthy_host();
    let (m, before) = vsock_running(&host).await;
    let out = m.agent_input(AGENT, 3, KIND, &job_args()).await.unwrap();
    let log = format!("{}/.magnet-programs/build.log", m.home(USER));
    let expected =
        json!({"name": "build", "running": true, "job": true, "minutes": 30, "log": log});
    assert_eq!(json_of(&out), expected);
    let lines = &host.lines()[before..];
    assert_eq!(lines.len(), 3, "{lines:?}");
    assert!(lines[0].starts_with(LIST));
    assert_eq!(
        lines[1],
        format!("systemctl set-property --runtime magnet_agent_{ID}.slice TasksMax=1024")
    );
    assert!(lines[2].starts_with(&format!("systemd-run --unit=magnet-prog-{ID}-")));
    assert!(lines[2].contains("-build "), "{}", lines[2]);
    assert!(lines[2].contains("--description=job build"), "{}", lines[2]);
    assert!(lines[2].contains("RuntimeMaxSec=1800"), "{}", lines[2]);
}

#[tokio::test]
async fn a_registries_run_makes_the_log_folder_as_the_agent_and_refuses_a_planted_symlink() {
    let host = healthy_host();
    let (m, before) = vsock_running(&host).await;
    let home = m.home(USER);
    std::fs::create_dir_all(format!("{home}/proj")).unwrap();
    let log_dir = format!("{home}/.magnet-programs");
    std::os::unix::fs::symlink(format!("{home}/proj"), &log_dir).unwrap();
    let args = strings(&["build", "npm ci", "30", "proj", "registries"]);
    let err = m.agent_input(AGENT, 3, KIND, &args).await;
    let refused = "the log folder is not a directory of the agent";
    assert_eq!(err, Err(DesktopError::InvalidArgument(refused.into())));
    let made = format!(
        "setpriv --reuid={USER} --regid={USER} --clear-groups --no-new-privs -- mkdir -p -m 700 -- {log_dir}"
    );
    let lines = &host.lines()[before..];
    assert!(lines.contains(&made), "{lines:?}");
    assert!(!started(&host), "{lines:?}");
}

#[tokio::test]
async fn a_folder_that_is_missing_a_symlink_or_not_the_agents_is_refused_before_any_stop() {
    let host = healthy_host();
    let (m, before) = vsock_running(&host).await;
    let home = m.home(USER);
    std::fs::create_dir_all(format!("{home}/proj")).unwrap();
    std::os::unix::fs::symlink(format!("{home}/proj"), format!("{home}/link")).unwrap();
    host.reply(LIST, 0, &job_line("build", "active", "exited"));
    for cwd in ["missing", "link", "link/sub"] {
        let args = strings(&["build", "make", "30", cwd, ""]);
        let err = m.agent_input(AGENT, 3, KIND, &args).await;
        let refused = "the folder is not a directory of the agent";
        assert_eq!(err, Err(DesktopError::InvalidArgument(refused.into())));
    }
    assert_eq!(host.lines().len(), before, "nothing listed or stopped");

    let owner = std::fs::metadata(&home).unwrap().uid();
    assert!(is_dir_of(&home, "proj", owner));
    assert!(!is_dir_of(&home, "proj", owner + 1), "another uid's folder");
    let args = strings(&["build", "make", "30", "proj", ""]);
    m.agent_input(AGENT, 3, KIND, &args).await.unwrap();
    assert!(started(&host));
}

#[tokio::test]
async fn a_sixth_running_program_or_job_and_a_running_name_are_refused() {
    let host = healthy_host();
    let (m, _) = vsock_running(&host).await;
    let full = [
        listing(MAX_PROGRAMS_PER_AGENT - 1, 0),
        job_line("lint", "active", "running"),
    ];
    host.reply(LIST, 0, &full.concat());
    let err = m.agent_input(AGENT, 3, KIND, &job_args()).await;
    assert!(matches!(err, Err(DesktopError::InvalidArgument(m)) if m.contains("at most 5")));
    let program = m
        .agent_input(AGENT, 3, "start_program", &strings(&["web", "serve"]))
        .await;
    assert!(
        matches!(program, Err(DesktopError::InvalidArgument(m)) if m.contains("at most 5")),
        "a job counts toward the cap of programs"
    );

    for line in [
        job_line("build", "active", "running"),
        unit_line(ID, RANDOM, "build", "active", "running"),
    ] {
        host.reply(LIST, 0, &line);
        let err = m.agent_input(AGENT, 3, KIND, &job_args()).await;
        let running = DesktopError::InvalidArgument("program build is already running".into());
        assert_eq!(err, Err(running));
    }
    assert!(!started(&host));
}

#[tokio::test]
async fn a_folder_that_names_the_home_itself_is_refused_before_the_host() {
    let host = healthy_host();
    let (m, before) = vsock_running(&host).await;
    for cwd in [".", "./", "./."] {
        for net in ["", "registries"] {
            let args = strings(&["build", "make", "30", cwd, net]);
            let err = m.agent_input(AGENT, 3, KIND, &args).await;
            let malformed = DesktopError::InvalidArgument("malformed input arguments".into());
            assert_eq!(err, Err(malformed), "{cwd:?} {net:?}");
        }
    }
    assert_eq!(host.lines().len(), before, "no unit and nothing else ran");
}

#[tokio::test]
async fn run_is_refused_on_the_tcp_transport() {
    let host = healthy_host();
    let (tcp, before) = running(&host).await;
    let err = tcp.agent_input(AGENT, 3, KIND, &job_args()).await;
    assert!(matches!(err, Err(DesktopError::Policy(_))), "{err:?}");
    assert_eq!(host.lines().len(), before);
}

#[tokio::test]
async fn an_exited_job_line_is_a_finished_program_and_only_the_job_is_marked_in_the_list() {
    let host = healthy_host();
    let m = vsock(&host);
    let units = [
        unit_line(ID, RANDOM, "web", "active", "running"),
        job_line("build", "active", "exited"),
        // A program cannot pass for a job by its name.
        unit_line(ID, RANDOM, "job", "active", "running"),
    ];
    host.reply(LIST, 0, &units.concat());
    let loaded = m.loaded_programs(ID).await.unwrap();
    let build = loaded.iter().find(|p| p.name == "build").unwrap();
    assert_eq!(build.state, State::Exited);

    let list = m.agent_input(AGENT, 3, "list_programs", &[]).await.unwrap();
    let expected = json!({"programs": [
        {"name": "web", "state": "running"},
        {"name": "build", "state": "exited", "job": true},
        {"name": "job", "state": "running"},
    ]});
    assert_eq!(json_of(&list), expected);
}

#[tokio::test]
async fn keep_program_awake_on_a_job_is_refused_and_a_program_is_answered() {
    let host = healthy_host();
    let m = vsock(&host);
    let units = [
        unit_line(ID, RANDOM, "web", "active", "running"),
        job_line("build", "active", "running"),
    ];
    host.reply(LIST, 0, &units.concat());
    let awake = |name: &str| strings(&[name, "30"]);
    let err = m
        .agent_input(AGENT, 3, "keep_program_awake", &awake("build"))
        .await;
    let refused = DesktopError::InvalidArgument("job_not_extendable".into());
    assert_eq!(err, Err(refused));
    let out = m
        .agent_input(AGENT, 3, "keep_program_awake", &awake("web"))
        .await;
    assert_eq!(
        json_of(&out.unwrap()),
        json!({"name": "web", "running": true})
    );
}

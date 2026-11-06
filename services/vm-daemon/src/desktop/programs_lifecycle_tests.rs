//! Tests of when a program ends: the namespace's init, a runtime stop racing a start, and what the
//! runtime is told about running programs. Orphans need a real PID namespace, so the reaping itself
//! is proved on the image, in `tests/image_input/programs_lifecycle.rs`. Also the program's own
//! display: its unit, and its wrapper run against a stand-in Xvfb (the real one is not on the host).

use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use tokio::sync::{Notify, Semaphore};

use super::programs::parse_start;
use super::programs_tests::{
    start_args, unit_line, vsock, vsock_on, vsock_running, Vsock, ID, LIST, RANDOM,
};
use super::programs_unit::{Screen, DISPLAY_WRAPPER, NAMESPACE_INIT, PROGRAM_WRAPPER};
use super::session_tests::{healthy_host, strings, AGENT, USER};
use crate::error::DesktopError;
use crate::host::{Cmd, FakeHost, Host, HostError, Limited, Limits, Output};

/// A host with systemd's view of units: `systemd-run` loads one once a permit is free, `stop`
/// unloads it, and `list-units` says what is loaded.
struct UnitHost {
    loaded: Mutex<Vec<String>>,
    lines: Mutex<Vec<String>>,
    entered: Notify,
    permits: Semaphore,
}

impl UnitHost {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            loaded: Mutex::default(),
            lines: Mutex::default(),
            entered: Notify::new(),
            permits: Semaphore::new(0),
        })
    }

    fn listings(&self) -> usize {
        let lines = self.lines.lock().unwrap();
        lines.iter().filter(|l| l.contains("list-units")).count()
    }

    fn loaded(&self) -> Vec<String> {
        self.loaded.lock().unwrap().clone()
    }

    async fn launch(&self, cmd: &Cmd) {
        self.entered.notify_one();
        self.permits.acquire().await.unwrap().forget();
        let unit = cmd.args[0].strip_prefix("--unit=").unwrap();
        self.loaded.lock().unwrap().push(format!("{unit}.service"));
    }

    fn listing(&self) -> String {
        let loaded = self.loaded.lock().unwrap();
        let lines = loaded.iter().map(|unit| {
            [
                unit,
                " loaded active running x
",
            ]
        });
        lines.flatten().collect()
    }
}

#[async_trait]
impl Host for UnitHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        self.lines.lock().unwrap().push(cmd.line());
        let mut stdout = String::new();
        match (cmd.program.as_str(), cmd.args[0].as_str()) {
            ("systemd-run", _) => self.launch(cmd).await,
            ("systemctl", "list-units") => stdout = self.listing(),
            ("systemctl", "stop") => self.loaded.lock().unwrap().retain(|u| *u != cmd.args[1]),
            _ => {}
        }
        Ok(Output { status: 0, stdout })
    }

    async fn run_limited(&self, _cmd: &Cmd, _limits: &Limits) -> Result<Limited, HostError> {
        unreachable!("a start and a stop run no bounded command")
    }

    fn exists(&self, _path: &str) -> bool {
        false
    }
}

async fn start(m: &Vsock) {
    let program = parse_start(&start_args()).unwrap();
    m.start_program(ID, &program).await.unwrap();
}

fn unit_host() -> (Arc<UnitHost>, Arc<Vsock>) {
    let host = UnitHost::new();
    let m = Arc::new(vsock_on(host.clone()));
    (host, m)
}

#[tokio::test]
async fn a_stop_during_a_start_waits_for_it_and_then_stops_its_unit() {
    let (host, m) = unit_host();
    let starting = m.clone();
    let start_task = tokio::spawn(async move { start(&starting).await });
    host.entered.notified().await;
    let listed_by_start = host.listings();

    let stopping = m.clone();
    let stop_task = tokio::spawn(async move { stopping.stop_all_programs(AGENT).await });
    for _ in 0..100 {
        tokio::task::yield_now().await;
    }
    assert_eq!(host.listings(), listed_by_start, "the stop ran mid-start");
    assert!(!stop_task.is_finished());

    host.permits.add_permits(1);
    start_task.await.unwrap();
    stop_task.await.unwrap().unwrap();
    assert_eq!(host.loaded(), Vec::<String>::new(), "the program survived");
}

#[tokio::test]
async fn a_stop_after_a_start_stops_it_and_one_before_leaves_the_later_start_alone() {
    let (host, m) = unit_host();
    host.permits.add_permits(2);
    m.stop_all_programs(AGENT).await.unwrap();
    start(&m).await;
    assert_eq!(host.loaded().len(), 1, "a start after the stop runs");
    m.stop_all_programs(AGENT).await.unwrap();
    assert_eq!(host.loaded(), Vec::<String>::new());
}

#[tokio::test]
async fn running_programs_are_reported_with_only_a_listing_and_no_desktop() {
    let host = healthy_host();
    let m = vsock(&host);
    assert!(!m.agent_has_running_programs(AGENT).await.unwrap());
    for (active, sub, running) in [
        ("active", "exited", false),
        ("failed", "failed", false),
        ("inactive", "dead", false),
        ("active", "running", true),
        ("deactivating", "stop-sigterm", true),
    ] {
        host.reply(LIST, 0, &unit_line(ID, RANDOM, "web", active, sub));
        let seen = m.agent_has_running_programs(AGENT).await.unwrap();
        assert_eq!(seen, running, "{active} {sub}");
    }
    let lines = host.lines();
    assert!(lines.iter().all(|l| l.starts_with(LIST)), "{lines:?}");
}

#[tokio::test]
async fn a_failed_listing_or_a_bad_agent_is_an_error_not_a_no() {
    let host = Arc::new(FakeHost::new());
    let m = vsock(&host);
    host.reply(LIST, 1, "");
    let err = m.agent_has_running_programs(AGENT).await;
    assert!(matches!(err, Err(DesktopError::CommandFailed { .. })));
    let bad = m.agent_has_running_programs("bad").await;
    assert!(matches!(bad, Err(DesktopError::InvalidArgument(_))));
}

/// The exit code of the real init running `argv`.
fn init_status(argv: &[&str]) -> Option<i32> {
    let init = Command::new("/usr/bin/perl")
        .args(["-e", NAMESPACE_INIT, "--"])
        .args(argv)
        .status();
    init.unwrap().code()
}

#[test]
fn the_init_passes_on_how_the_wrapper_ended() {
    assert_eq!(init_status(&["/bin/sh", "-c", "exit 0"]), Some(0));
    assert_eq!(init_status(&["/bin/sh", "-c", "exit 7"]), Some(7));
    assert_eq!(init_status(&["/bin/sh", "-c", "kill -9 $$"]), Some(137));
    assert_eq!(init_status(&["/no/such/wrapper"]), Some(127));
}

#[test]
fn a_display_program_keeps_the_sandbox_and_gets_only_its_own_tcp_display() {
    let m = vsock(&healthy_host());
    let plain = m.program_unit(ID, "u", "web", "serve", false).args;
    let shown = m
        .program_unit_on(ID, "u", "web", "serve", false, Screen::Own)
        .args;
    let props = |args: &[String]| args[..args.iter().position(|a| a == "--").unwrap()].to_vec();
    // No AF_UNIX, no run directory (the desktop's cookie), no desktop DISPLAY or XAUTHORITY.
    assert_eq!(props(&shown), props(&plain), "the sandbox is the same");
    let init = shown.iter().position(|a| a == "/usr/bin/perl").unwrap();
    let escaped = |s: &str| s.replace('$', "$$");
    let runner = [
        "/bin/sh".to_string(),
        "-c".into(),
        escaped(DISPLAY_WRAPPER),
        "display".into(),
        escaped(PROGRAM_WRAPPER),
        "35000".into(),
        "8000".into(),
    ];
    assert_eq!(shown[init + 4..init + 11], runner);
    assert_eq!(
        shown[init + 11..],
        plain[init + 8..],
        "the log wrapper's arguments follow"
    );
    assert!(!DISPLAY_WRAPPER.contains("X11-unix") && !DISPLAY_WRAPPER.contains("nolisten tcp"));
}

#[tokio::test]
async fn only_a_start_that_asks_for_a_display_gets_one() {
    let host = healthy_host();
    let (m, _) = vsock_running(&host).await;
    let mut args = start_args();
    args.push("true".into());
    m.agent_input(AGENT, 3, "start_program", &args)
        .await
        .unwrap();
    assert!(host.lines().pop().unwrap().contains("Xvfb"));
    m.agent_input(AGENT, 3, "start_program", &start_args())
        .await
        .unwrap();
    assert!(!host.lines().pop().unwrap().contains("Xvfb"));
}

#[tokio::test]
async fn a_desktop_program_gets_the_desktop_display_and_cookie_and_keeps_the_rest() {
    let host = healthy_host();
    let (m, _) = vsock_running(&host).await;
    let args = strings(&["app", "electron .", "desktop"]);
    m.agent_input(AGENT, 3, "start_program", &args)
        .await
        .unwrap();
    let unit = host.lines().pop().unwrap();
    for wanted in [
        format!("--slice=magnet_agent_{ID}.slice "),
        "Environment=DISPLAY=:3 ".into(),
        format!("Environment=XAUTHORITY=/run/magnet/{USER}/Xauthority "),
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 ".into(),
        "MemoryMax=1024M ".into(),
        "TasksMax=128 ".into(),
        "OOMScoreAdjust=500 ".into(),
        "IPAddressDeny=any ".into(),
        "NoNewPrivileges=yes ".into(),
        "--bounding-set=-all ".into(),
        format!("ReadWritePaths={} ", m.home(USER)),
    ] {
        assert!(unit.contains(&wanted), "missing {wanted}in {unit}");
    }
    for banned in [
        "InaccessiblePaths=",
        "-programs.slice",
        "MemoryMax=768M",
        "Xvfb",
    ] {
        assert!(!unit.contains(banned), "{banned} in {unit}");
    }
    m.agent_input(AGENT, 3, "start_program", &start_args())
        .await
        .unwrap();
    let plain = host.lines().pop().unwrap();
    assert!(plain.contains("InaccessiblePaths=") && !plain.contains("DISPLAY="));
}

#[tokio::test]
async fn a_desktop_start_without_a_desktop_is_refused_before_systemd_run() {
    let host = healthy_host();
    let m = vsock(&host);
    let program = parse_start(&strings(&["app", "x", "desktop"])).unwrap();
    let err = m.start_program(ID, &program).await;
    assert!(matches!(err, Err(DesktopError::Policy(_))), "{err:?}");
    assert!(!host.lines().iter().any(|l| l.starts_with("systemd-run")));
}

/// Runs the real display wrapper over the real log wrapper, with a stand-in `Xvfb` that records
/// its arguments and pid, then announces its display or, with `fail`, exits at once.
fn run_display_wrapper(command: &str, fail: bool) -> (Option<i32>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let fake = dir.path().join("Xvfb");
    let server = r#"echo "$$ $*" >>"$XVFB_CALLS"; [ -z "$XVFB_FAIL" ] || exit 1
printf '%s\n' "${1#:}" >&5; exec sleep 600"#;
    std::fs::write(&fake, format!("#!/bin/sh\n{server}\n")).unwrap();
    Command::new("chmod")
        .arg("755")
        .arg(&fake)
        .status()
        .unwrap();
    let path = format!(
        "{}:{}",
        dir.path().display(),
        std::env::var("PATH").unwrap()
    );
    let mut wrapper = Command::new("/bin/sh");
    wrapper.args([
        "-c",
        DISPLAY_WRAPPER,
        "display",
        PROGRAM_WRAPPER,
        "35000",
        "8000",
        command,
    ]);
    wrapper
        .arg(dir.path().join("logs"))
        .arg(dir.path().join("logs/web.log"));
    wrapper
        .arg("4096")
        .arg(dir.path())
        .env("PATH", path)
        .env("TMPDIR", dir.path());
    wrapper.env("XVFB_CALLS", dir.path().join("calls"));
    if fail {
        wrapper.env("XVFB_FAIL", "1");
    }
    (wrapper.status().unwrap().code(), dir)
}

fn read(dir: &Path, name: &str) -> String {
    std::fs::read_to_string(dir.join(name)).unwrap()
}

#[test]
fn the_program_runs_on_its_own_tcp_display_which_stops_with_it() {
    let command = r#"echo "$DISPLAY"; od -An -tx1 -N2 "$XAUTHORITY"; exit 7"#;
    let (status, dir) = run_display_wrapper(command, false);
    assert_eq!(status, Some(7), "the program's status passes through");
    let log = read(dir.path(), "logs/web.log");
    let mut lines = log.lines();
    let number: u16 = lines
        .next()
        .unwrap()
        .strip_prefix("127.0.0.1:")
        .unwrap()
        .parse()
        .unwrap();
    assert!(
        (35_000..43_000).contains(&number),
        "port {} is a program port",
        6_000 + number
    );
    assert_eq!(
        lines.next().unwrap().trim(),
        "ff ff",
        "a wildcard cookie entry"
    );
    let calls = read(dir.path(), "calls");
    let (pid, args) = calls.trim().split_once(' ').unwrap();
    assert!(args.starts_with(&format!(
        ":{number} -screen 0 1280x800x24 -listen tcp -nolisten unix"
    )));
    assert!(
        args.contains(" -auth ") && args.ends_with(" -displayfd 5"),
        "{args}"
    );
    assert!(
        !Path::new(&format!("/proc/{pid}")).exists(),
        "the display outlived the program"
    );
}

#[test]
fn a_display_that_never_starts_is_retried_then_said_in_the_log() {
    let (status, dir) = run_display_wrapper("echo ran", true);
    assert_eq!(status, Some(1));
    assert_eq!(read(dir.path(), "calls").lines().count(), 8);
    assert_eq!(
        read(dir.path(), "logs/web.log"),
        "the display did not start\n"
    );
}

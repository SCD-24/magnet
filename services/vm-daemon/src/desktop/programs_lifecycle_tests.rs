//! Tests of when a program ends: the namespace's init, a runtime stop racing a start, and what the
//! runtime is told about running programs. Orphans need a real PID namespace, so the reaping itself
//! is proved on the image, in `tests/image_input/programs_lifecycle.rs`.

use std::process::Command;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use tokio::sync::{Notify, Semaphore};

use super::programs::parse_start;
use super::programs_tests::{start_args, unit_line, vsock, vsock_on, Vsock, ID, LIST, RANDOM};
use super::programs_unit::NAMESPACE_INIT;
use super::session_tests::{healthy_host, AGENT};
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

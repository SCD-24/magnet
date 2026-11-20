//! Tests of the verify runs on a `FakeHost`: no unit is started and nothing leaves the temp dir.
//! The validation, the builders, the wrapper script and the daemon start are tested in
//! `verify_units_tests.rs`.

use std::fs;
use std::os::unix::fs::MetadataExt;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{StartVerifyRequest, VerifyCheck, VerifyCommand, VerifyState};

use super::super::session::{DesktopConfig, DesktopManager};
use super::super::session_tests::{strings, AGENT};
use super::caches::Places;
use super::{write_status, Status};
use crate::error::DesktopError;
use crate::host::{Cmd, FakeHost, Host, HostError, Limited, LimitedReply, Limits, Output};
use crate::transport::Transport;

pub(super) const ID: &str = "01arz3ndektsv4rrffq69g5faw";
pub(super) const RUN: &str = "01bx5zzkbkactav9wevgemmv00";
pub(super) const SHA: &str = "0123456789abcdef0123456789abcdef01234567";
const NETNS: &str = "NetworkNamespacePath=/run/netns/magnet-reg-01arz3ndektsv4rrffq69g5faw";
pub(super) const NO_LINES: [&str; 0] = [];

/// The `n`th run id, as a request carries it.
pub(super) fn run_id(n: usize) -> String {
    format!("01BX5ZZKBKACTAV9WEVGEMMV{n:02}")
}

pub(super) fn check(id: &str, command: &str, timeout_s: u32) -> VerifyCheck {
    let (id, command) = (id.to_string(), command.to_string());
    VerifyCheck {
        id,
        command,
        timeout_s,
        ..Default::default()
    }
}

pub(super) fn request(n: usize) -> StartVerifyRequest {
    StartVerifyRequest {
        agent_id: AGENT.into(),
        run_id: run_id(n),
        repo_path: "~/proj".into(),
        commit_sha: SHA.into(),
        setup: None,
        checks: vec![
            check("lint", "make lint", 60),
            check("test", "echo $HOME", 90),
        ],
        cache_key: "k1".into(),
        ..Default::default()
    }
}

pub(super) fn with_setup(n: usize) -> StartVerifyRequest {
    let (command, timeout_s) = ("npm ci".to_string(), 300);
    let setup = Some(VerifyCommand {
        command,
        timeout_s,
        ..Default::default()
    });
    StartVerifyRequest {
        setup,
        ..request(n)
    }
}

pub(super) fn invalid(message: &str) -> DesktopError {
    DesktopError::InvalidArgument(message.into())
}

/// The command line of the unit of `step` of the first run, up to its name.
pub(super) fn unit_line(step: &str) -> String {
    format!("systemd-run --unit=magnet-verify-{RUN}-{step}")
}

pub(super) fn reply(status: i32, stdout: &str, hangs: bool) -> LimitedReply {
    let (stdout, stderr) = (stdout.as_bytes().to_vec(), Vec::new());
    LimitedReply {
        status,
        stdout,
        stderr,
        hangs,
    }
}

/// A `FakeHost` whose unit of one step takes `delay` of the paused clock to end.
struct SlowHost {
    fake: Arc<FakeHost>,
    slow: String,
    delay: Duration,
}

#[async_trait]
impl Host for SlowHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        self.fake.run(cmd).await
    }

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        let out = self.fake.run_limited(cmd, limits).await;
        if cmd.line().starts_with(&self.slow) {
            tokio::time::sleep(self.delay).await;
        }
        out
    }

    fn exists(&self, path: &str) -> bool {
        self.fake.exists(path)
    }
}

/// A manager over a temp dir holding the home root (with the agent's folder `proj`) and the
/// status root, and the uid that owns what the test creates.
pub(super) struct Fixture {
    pub(super) host: Arc<FakeHost>,
    pub(super) manager: DesktopManager,
    pub(super) home: String,
    pub(super) uid: u32,
    pub(super) root: tempfile::TempDir,
}

pub(super) fn fixture(transport: Transport) -> Fixture {
    slow_fixture(transport, "no step", Duration::ZERO)
}

/// A fixture where the unit of `step` takes `delay`.
fn slow_fixture(transport: Transport, step: &str, delay: Duration) -> Fixture {
    let slow = unit_line(step);
    host_fixture(transport, |fake| Arc::new(SlowHost { fake, slow, delay }))
}

/// A fixture whose manager runs its commands on the host `wrap` makes of the fake one.
pub(super) fn host_fixture(
    transport: Transport,
    wrap: impl FnOnce(Arc<FakeHost>) -> Arc<dyn Host>,
) -> Fixture {
    let root = tempfile::tempdir().unwrap();
    let home_root = root.path().join("home").to_str().unwrap().to_string();
    let cfg = DesktopConfig {
        home_root,
        transport,
        ..DesktopConfig::default()
    };
    let host = Arc::new(FakeHost::new());
    let mut manager = DesktopManager::new(wrap(host.clone()), cfg);
    manager.verify.status_root = Some(root.path().join("status"));
    let home = manager.home(&format!("agent-{ID}"));
    fs::create_dir_all(format!("{home}/proj")).unwrap();
    let uid = fs::metadata(&home).unwrap().uid();
    Fixture {
        host,
        manager,
        home,
        uid,
        root,
    }
}

impl Fixture {
    /// `start_verify` past the home's owner (a temp dir is not an agent's) and the namespace.
    fn start(&self, req: StartVerifyRequest) -> Option<VerifyState> {
        let spec = DesktopManager::verify_spec(req).unwrap();
        let repo = self.manager.agent_repo(&spec, self.uid).unwrap();
        self.manager.enqueue(spec, repo, vec![NETNS.to_string()])
    }

    /// Lets the worker finish every accepted run that waits for nothing.
    pub(super) async fn settle(&self) {
        while self.manager.verify.shared.lock().active.is_some() {
            tokio::task::yield_now().await;
        }
    }

    pub(super) async fn get(&self, n: usize) -> Status {
        self.manager.get_verify(&run_id(n)).await.unwrap()
    }

    /// The step of every verify unit started so far, in order.
    pub(super) fn steps(&self) -> Vec<String> {
        let prefix = format!("--unit=magnet-verify-{RUN}-");
        let calls = self.host.calls().into_iter();
        let units = calls.filter(|c| c.program == "systemd-run");
        let step = |c: Cmd| c.args[0].strip_prefix(&prefix).unwrap().to_string();
        units.map(step).collect()
    }
}

#[tokio::test]
async fn a_run_builds_the_tree_then_runs_the_setup_and_every_check_once() {
    let f = fixture(Transport::Vsock);
    let lint = unit_line("check-lint");
    f.host.reply_limited(&lint, reply(2, "boom\n", false));
    let running = Some(VerifyState::Running);
    assert_eq!(f.start(with_setup(0)), running);
    assert_eq!(
        f.start(with_setup(0)),
        running,
        "a known run starts nothing"
    );
    f.settle().await;

    let p = Places::new(&f.manager.cfg.home_root, ID, "k1", SHA, RUN);
    let lines = f.host.lines();
    let (stage, tree, stores) = (p.stage(), p.tree(), p.stores().join(" "));
    let (d, b, home, tmp) = (&p.deps, &p.build, p.home(), p.tmp());
    let owned = format!("{d} {b} {stores} {stage} {tree} {home} {tmp}");
    let roots = [&p.base, &p.agent_dir, &p.key_dir, &p.commit_dir, &p.store].map(String::as_str);
    let caps = "MemoryMax=2G MemorySwapMax=0 TasksMax=512 CPUQuota=200%";
    let first = strings(&[
        &format!("systemctl set-property --runtime magnet_verify.slice {caps}"),
        &format!("install -d -m 0711 -o root -g root -- {}", roots.join(" ")),
        &format!("install -d -m 0700 -o magnet-verify -g magnet-verify -- {owned}"),
    ]);
    assert_eq!(lines[..3], first[..]);
    let steps = "init fetch checkout setup check-lint check-test";
    assert_eq!(f.steps(), steps.split(' ').collect::<Vec<_>>());
    assert!(lines[6].contains(NETNS), "{}", lines[6]);
    let removed = format!("rm -rf --one-file-system -- {}", p.run);
    assert_eq!(lines[9..], [removed]);
    // The daemon's own deadline is past a command's limit, which the unit enforces itself.
    let limits = f.host.limits();
    let deadlines: Vec<u64> = limits.iter().map(|l| l.timeout.as_secs()).collect();
    assert_eq!(deadlines, [120, 120, 120, 310, 70, 100]);

    // The final status left the memory: this is what status.json holds.
    assert!(f.manager.verify.shared.lock().runs.is_empty());
    let status = f.get(0).await;
    assert_eq!(status.state(), VerifyState::Done);
    assert_eq!((status.stopped, status.error.as_str()), (false, ""));
    let setup = status.setup.unwrap();
    assert_eq!((setup.id.as_str(), setup.ran), ("setup", true));
    let lint = &status.results[0];
    assert_eq!((lint.id.as_str(), lint.exit_code), ("lint", 2));
    assert_eq!((lint.output_tail.as_str(), lint.duration_ms), ("boom\n", 0));
    assert!(lint.ran && !lint.timed_out);
    let test = &status.results[1];
    assert_eq!(
        (test.id.as_str(), test.ran, test.exit_code),
        ("test", true, 0)
    );
    assert_eq!(f.start(with_setup(0)), Some(VerifyState::Done));
    assert_eq!(f.host.lines().len(), 10);
}

#[tokio::test]
async fn one_run_at_a_time_and_at_most_eight_wait() {
    let f = fixture(Transport::Vsock);
    assert_eq!(f.start(request(0)), Some(VerifyState::Running));
    for n in 1..=8 {
        assert_eq!(f.start(request(n)), Some(VerifyState::Queued), "{n}");
    }
    assert_eq!(f.start(request(9)), None);
    assert_eq!(f.get(8).await.state(), VerifyState::Queued);
    let queued = crate::api_verify::start_verify(&f.manager, request(8)).await;
    assert_eq!(queued.unwrap().into_inner().state(), VerifyState::Queued);
    f.settle().await;
    for n in 0..=8 {
        assert_eq!(f.get(n).await.state(), VerifyState::Done, "{n}");
    }
    assert_eq!(f.get(9).await.state(), VerifyState::Unknown);
    assert_eq!(f.start(request(9)), Some(VerifyState::Running));
}

#[tokio::test]
async fn a_failed_tree_step_or_setup_ends_the_run_with_no_check() {
    let f = fixture(Transport::Vsock);
    f.host
        .reply_limited(&unit_line("fetch"), reply(128, "", false));
    f.start(request(0));
    f.settle().await;
    let status = f.get(0).await;
    assert_eq!(status.state(), VerifyState::Done);
    assert_eq!(status.error, "verify_tree_failed");
    assert!(status.results.iter().all(|r| !r.ran), "{status:?}");
    assert_eq!(f.steps(), ["init", "fetch"]);
    let last = f.host.lines().pop().unwrap();
    assert!(last.starts_with("rm -rf --one-file-system -- "), "{last}");

    let f = fixture(Transport::Vsock);
    f.host
        .reply_limited(&unit_line("setup"), reply(0, "", true));
    f.start(with_setup(0));
    f.settle().await;
    let status = f.get(0).await;
    let setup = status.setup.clone().unwrap();
    assert_eq!(
        (setup.ran, setup.timed_out, setup.exit_code),
        (true, true, -1)
    );
    assert_eq!(
        (status.state(), status.error.as_str()),
        (VerifyState::Done, "")
    );
    assert!(status.results.iter().all(|r| !r.ran), "{status:?}");
    assert_eq!(f.steps(), ["init", "fetch", "checkout", "setup"]);
    let stop = format!("systemctl stop magnet-verify-{RUN}-setup.service");
    assert!(f.host.lines().contains(&stop), "{:?}", f.host.lines());
}

#[tokio::test(start_paused = true)]
async fn a_check_that_takes_its_limit_is_timed_out_and_keeps_its_output() {
    let f = slow_fixture(Transport::Vsock, "check-lint", Duration::from_secs(60));
    f.host
        .reply_limited(&unit_line("check-lint"), reply(124, "partial\n", false));
    f.start(request(0));
    tokio::time::sleep(Duration::from_secs(61)).await;
    f.settle().await;
    let status = f.get(0).await;
    let lint = &status.results[0];
    assert_eq!((lint.timed_out, lint.duration_ms), (true, 60_000));
    assert_eq!(
        (lint.output_tail.as_str(), lint.exit_code),
        ("partial\n", 124)
    );
    let test = &status.results[1];
    assert!(lint.ran && test.ran && !test.timed_out, "{status:?}");
    // The unit ended by itself, so the daemon stopped nothing.
    let stops = |l: &String| l.starts_with("systemctl stop");
    assert!(!f.host.lines().iter().any(stops), "{:?}", f.host.lines());
}

#[tokio::test]
async fn a_stopped_run_is_done_and_runs_nothing_more() {
    let f = fixture(Transport::Vsock);
    f.start(request(0));
    f.start(request(1));
    f.manager.stop_verify(&run_id(1)).await.unwrap();
    assert_eq!(f.host.lines(), NO_LINES, "a waiting run has no unit");
    f.manager.stop_verify(&run_id(0)).await.unwrap();
    let stop_all = format!("systemctl stop magnet-verify-{RUN}-*.service");
    assert_eq!(f.host.lines(), [stop_all]);
    f.settle().await;
    for n in [0, 1] {
        let status = f.get(n).await;
        assert_eq!((status.state(), status.stopped), (VerifyState::Done, true));
        assert_eq!(status.results.len(), 2);
        assert!(status.results.iter().all(|r| !r.ran), "{status:?}");
    }
    assert_eq!(f.steps(), NO_LINES);
    // An unknown or finished run is left alone.
    f.manager.stop_verify(&run_id(0)).await.unwrap();
    f.manager.stop_verify(&run_id(7)).await.unwrap();
    let stops = |l: &&String| l.starts_with("systemctl stop");
    assert_eq!(f.host.lines().iter().filter(stops).count(), 1);
    assert_eq!(f.get(7).await.state(), VerifyState::Unknown);
}

#[tokio::test(start_paused = true)]
async fn a_stop_while_a_unit_runs_stops_that_unit_by_name_and_ends_the_run_at_once() {
    let f = slow_fixture(Transport::Vsock, "check-lint", Duration::from_secs(3600));
    f.start(request(0));
    while f.steps().last().map(String::as_str) != Some("check-lint") {
        tokio::task::yield_now().await;
    }
    let before = tokio::time::Instant::now();
    f.manager.stop_verify(&run_id(0)).await.unwrap();
    f.settle().await;
    assert_eq!(
        before.elapsed(),
        Duration::ZERO,
        "nothing waited for the unit"
    );
    let lines = f.host.lines();
    let exact = format!("systemctl stop magnet-verify-{RUN}-check-lint.service");
    assert!(lines.contains(&exact), "{lines:?}");
    assert_eq!(
        f.steps().last().unwrap(),
        "check-lint",
        "no later check ran"
    );
    let status = f.get(0).await;
    assert_eq!((status.state(), status.stopped), (VerifyState::Done, true));
    assert!(status.results.iter().all(|r| !r.ran), "{status:?}");
}

#[tokio::test]
async fn a_run_the_daemon_restarted_under_is_lost_and_one_it_never_saw_is_unknown() {
    let f = fixture(Transport::Vsock);
    let root = f.root.path().join("status");
    for (n, state) in [(1, VerifyState::Queued), (2, VerifyState::Running)] {
        let mut status = Status::default();
        status.set_state(state);
        write_status(&root, &run_id(n).to_ascii_lowercase(), &status).unwrap();
        assert_eq!(f.get(n).await.state(), VerifyState::Lost);
        let again = f.start(request(n));
        assert_eq!(
            again,
            Some(VerifyState::Lost),
            "a lost run is not started again"
        );
    }
    assert_eq!(f.get(3).await.state(), VerifyState::Unknown);
    let err = f.manager.get_verify("nope").await.unwrap_err();
    assert_eq!(err, invalid("run_id must be a ULID"));
}

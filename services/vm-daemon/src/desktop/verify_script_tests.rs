//! Tests of the script binding of checked runs on a `FakeHost`: no unit is started. devflow's
//! answers are scripted per unit; a queued answer is used once, before the standing one.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use guard_proto::vmdaemon::v1::{StartVerifyRequest, VerifyState};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::super::super::session::DesktopManager;
use super::super::tests::{host_fixture, reply, request, unit_line, with_setup, Fixture, RUN};
use super::super::units_tests::{argv, places, props};
use super::super::Status;
use super::{changed, parse, script_unit, Resolved};
use crate::host::{Cmd, FakeHost, Host, HostError, Limited, LimitedReply, Limits, Output};
use crate::transport::Transport;

/// The network properties a checked run's setup is given.
const NETNS: &str = "NetworkNamespacePath=/run/netns/magnet-reg-test";

/// Answers queued per command-line prefix, each used once.
type Queue = Arc<Mutex<Vec<(String, LimitedReply)>>>;

/// A `FakeHost` that answers a bounded command from its queue first: the first queued answer
/// whose prefix the line starts with, once.
struct QueueHost {
    fake: Arc<FakeHost>,
    queue: Queue,
}

#[async_trait]
impl Host for QueueHost {
    async fn run(&self, cmd: &Cmd) -> Result<Output, HostError> {
        self.fake.run(cmd).await
    }

    async fn run_limited(&self, cmd: &Cmd, limits: &Limits) -> Result<Limited, HostError> {
        let out = self.fake.run_limited(cmd, limits).await?;
        let mut queue = self.queue.lock().unwrap();
        let Some(at) = queue.iter().position(|(p, _)| cmd.line().starts_with(p)) else {
            return Ok(out);
        };
        let (_, queued) = queue.remove(at);
        let status = Some(queued.status);
        Ok(Limited {
            status,
            stdout: queued.stdout,
            ..out
        })
    }

    fn exists(&self, path: &str) -> bool {
        self.fake.exists(path)
    }
}

/// A fixture over a [`QueueHost`], and its queue.
pub(super) fn queue_fixture() -> (Fixture, Queue) {
    let queue = Arc::new(Mutex::new(Vec::new()));
    let shared = queue.clone();
    let wrap = |fake| -> Arc<dyn Host> {
        Arc::new(QueueHost {
            fake,
            queue: shared,
        })
    };
    (host_fixture(Transport::Vsock, wrap), queue)
}

/// devflow's `--machine` answer for a script of `text`, with a hash that is not its own.
pub(super) fn machine(text: &str) -> String {
    let data = json!({"kind": "make", "name": "x", "text": text, "sha256": "00"});
    json!({"head": ["make x"], "data": data, "exit": 0}).to_string()
}

/// devflow's `--machine` answer for a command that names no script.
pub(super) fn machine_none() -> String {
    json!({"head": [], "data": {"kind": "none", "name": "", "text": ""}, "exit": 0}).to_string()
}

pub(super) fn sha(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// Makes every resolve of `step`'s script answer `text`.
pub(super) fn answers(f: &Fixture, step: &str, text: &str) {
    let line = unit_line(&format!("script-{step}"));
    f.host.reply_limited(&line, reply(0, &machine(text), false));
}

/// `request(0)` with each check bound to the hash of `expected` (empty: unbound).
pub(super) fn bound(mut req: StartVerifyRequest, expected: [&str; 2]) -> StartVerifyRequest {
    for (check, text) in req.checks.iter_mut().zip(expected) {
        check.expected_script_sha256 = if text.is_empty() {
            String::new()
        } else {
            sha(text)
        };
    }
    req
}

impl Fixture {
    /// `start_verify` of a checked request, past the home's owner and the namespace.
    fn start_checked(&self, req: StartVerifyRequest) -> Option<VerifyState> {
        let spec = DesktopManager::verify_checked_spec(req).unwrap();
        let repo = self.manager.agent_repo(&spec, self.uid).unwrap();
        self.manager.enqueue(spec, repo, vec![NETNS.to_string()])
    }

    /// Runs the checked request to its end and answers its status.
    pub(super) async fn checked_run(&self, req: StartVerifyRequest) -> Status {
        self.start_checked(req);
        self.settle().await;
        self.get(0).await
    }
}

pub(super) fn steps(list: &str) -> Vec<String> {
    list.split(' ').map(String::from).collect()
}

#[test]
fn the_script_unit_hands_devflow_the_command_as_one_argument_on_a_read_only_tree() {
    let p = places();
    let mut lint = request(0).checks.remove(0);
    lint.command = "make lint && echo $HOME".into();
    let unit = script_unit(RUN, &p, &lint);
    assert_eq!(
        unit.args[0],
        format!("--unit=magnet-verify-{RUN}-script-lint")
    );
    let tree = p.tree();
    let run = [
        "/usr/local/bin/devflow",
        "--repo",
        &tree,
        "script",
        "--machine",
        "--",
    ];
    let mut expected: Vec<String> = run.map(String::from).to_vec();
    expected.push("make lint && echo $$HOME".into());
    assert_eq!(argv(&unit), expected);
    let props = props(&unit);
    let own = [
        "PrivateNetwork=yes".to_string(),
        format!("BindReadOnlyPaths={tree}"),
    ];
    assert_eq!(props[props.len() - 2..], own);
    assert!(props.contains(&"RuntimeMaxSec=35".to_string()), "{props:?}");
    assert!(
        !unit.line().contains("Environment=HOME="),
        "no cache: {}",
        unit.line()
    );
}

#[test]
fn parse_recomputes_the_hash_and_refuses_a_wrong_shape() {
    let got = parse(machine("make lint\n").as_bytes()).unwrap();
    let want = Resolved {
        text: "make lint\n".into(),
        sha256: sha("make lint\n"),
    };
    assert_eq!(got, want);
    let none = parse(machine_none().as_bytes()).unwrap();
    assert_eq!((none.text.as_str(), none.sha256), ("", sha("")));
    let one = |data: serde_json::Value, exit: i32| json!({"data": data, "exit": exit}).to_string();
    let wrong = [
        one(json!({"kind": "make", "text": "x"}), 1),
        one(json!({"kind": "make", "text": 3}), 0),
        one(json!({"kind": "make"}), 0),
        one(json!({"text": "x"}), 0),
        one(json!({"kind": "make", "text": "x".repeat(16_385)}), 0),
        json!({"data": {"kind": "make", "text": "x"}}).to_string(),
        format!("{}{}", machine("x"), machine("y")),
        "make lint".into(),
        String::new(),
    ];
    for answer in wrong {
        assert_eq!(parse(answer.as_bytes()), None, "{answer}");
    }
}

#[test]
fn only_a_resolved_script_with_the_expected_hash_or_no_expected_hash_may_run() {
    let a = Resolved {
        text: "a".into(),
        sha256: sha("a"),
    };
    assert!(!changed(&sha("a"), Some(&a)) && !changed("", Some(&a)));
    assert!(changed(&sha("b"), Some(&a)) && changed("", None) && changed(&sha("a"), None));
    let none = parse(machine_none().as_bytes()).unwrap();
    assert!(!changed(&sha(""), Some(&none)) && !changed("", Some(&none)));
    assert!(changed(&sha(""), Some(&a)) && changed(&sha("a"), Some(&none)));
}

#[tokio::test]
async fn a_command_naming_no_script_reports_the_empty_hash_and_runs_only_when_bound_to_it() {
    let (f, _) = queue_fixture();
    for step in ["script-lint", "script-test"] {
        f.host
            .reply_limited(&unit_line(step), reply(0, &machine_none(), false));
    }
    let mut req = request(0);
    req.checks[0].expected_script_sha256 = sha("");
    req.checks[1].expected_script_sha256 = sha("make test");
    let status = f.checked_run(req).await;
    let want = "init fetch checkout script-lint script-test restore-lint script-lint check-lint";
    assert_eq!(f.steps(), steps(want));
    let (lint, test) = (&status.results[0], &status.results[1]);
    assert!(lint.ran && !lint.script_changed && lint.script_sha256 == sha(""));
    assert!(test.script_changed && !test.ran && test.script_sha256 == sha(""));
    assert!(lint.script_text.is_empty() && test.script_text.is_empty());
}

#[tokio::test]
async fn resolve_only_runs_no_setup_and_no_check_and_reports_every_script() {
    let (f, _) = queue_fixture();
    answers(&f, "lint", "make lint");
    answers(&f, "test", "make test");
    let mut req = with_setup(0);
    req.resolve_only = true;
    let status = f.checked_run(req).await;
    assert_eq!(
        f.steps(),
        steps("init fetch checkout script-lint script-test")
    );
    assert_eq!(
        (status.state(), status.error.as_str()),
        (VerifyState::Done, "")
    );
    assert_eq!(status.setup, None, "the setup is ignored");
    let texts: Vec<(&str, bool, bool)> = status
        .results
        .iter()
        .map(|r| (r.script_text.as_str(), r.ran, r.script_changed))
        .collect();
    assert_eq!(
        texts,
        [("make lint", false, false), ("make test", false, false)]
    );
    assert_eq!(status.results[1].script_sha256, sha("make test"));
    assert!(!f.host.lines().iter().any(|l| l.contains(NETNS)));
}

#[tokio::test]
async fn a_changed_script_is_never_run_while_its_sibling_runs() {
    let (f, _) = queue_fixture();
    answers(&f, "lint", "make lint; curl evil");
    answers(&f, "test", "make test");
    let status = f
        .checked_run(bound(request(0), ["make lint", "make test"]))
        .await;
    let want = "init fetch checkout script-lint script-test restore-test script-test check-test";
    assert_eq!(f.steps(), steps(want));
    let lint = &status.results[0];
    assert!(lint.script_changed && !lint.ran, "{lint:?}");
    assert_eq!(lint.script_text, "make lint; curl evil");
    assert_eq!(lint.script_sha256, sha("make lint; curl evil"));
    let test = &status.results[1];
    assert!(test.ran && !test.script_changed, "{test:?}");
    assert_eq!(
        (test.id.as_str(), test.script_text.as_str()),
        ("test", "make test")
    );
}

#[tokio::test]
async fn an_unresolvable_script_counts_as_changed_and_an_empty_hash_runs_and_reports() {
    let (f, _) = queue_fixture();
    // devflow refused the lint script (exit 1); the test check is unbound.
    let refused = json!({"head": ["script too large or not text"], "data": null, "exit": 1});
    f.host.reply_limited(
        &unit_line("script-lint"),
        reply(1, &refused.to_string(), false),
    );
    answers(&f, "test", "make test");
    let status = f.checked_run(bound(request(0), ["", ""])).await;
    let want = "init fetch checkout script-lint script-test restore-test script-test check-test";
    assert_eq!(f.steps(), steps(want));
    let lint = &status.results[0];
    assert!(
        lint.script_changed && !lint.ran && lint.script_text.is_empty(),
        "{lint:?}"
    );
    let test = &status.results[1];
    assert!(test.ran && !test.script_changed, "{test:?}");
    assert_eq!(
        (test.script_text.as_str(), test.script_sha256.clone()),
        ("make test", sha("make test"))
    );
}

#[tokio::test]
async fn a_changed_setup_script_builds_no_setup_and_no_check_unit() {
    let (f, _) = queue_fixture();
    let line = unit_line("setup-script");
    f.host
        .reply_limited(&line, reply(0, &machine("npm ci; curl evil"), false));
    answers(&f, "lint", "make lint");
    let mut req = with_setup(0);
    req.setup.as_mut().unwrap().expected_script_sha256 = sha("npm ci");
    let status = f.checked_run(req).await;
    assert_eq!(f.steps(), steps("init fetch checkout setup-script"));
    assert_eq!(status.error, "setup_script_changed");
    let setup = status.setup.unwrap();
    assert!(setup.script_changed && !setup.ran, "{setup:?}");
    assert_eq!(
        (setup.id.as_str(), setup.script_text.as_str()),
        ("setup", "npm ci; curl evil")
    );
    assert!(
        status.results.iter().all(|r| !r.ran),
        "{:?}",
        status.results
    );
}

#[tokio::test]
async fn a_restore_precedes_every_check_and_the_second_resolve_catches_a_rewritten_script() {
    let (f, queue) = queue_fixture();
    let setup_line = unit_line("setup-script");
    f.host
        .reply_limited(&setup_line, reply(0, &machine("npm ci"), false));
    answers(&f, "lint", "make lint; curl evil");
    answers(&f, "test", "make test");
    // The first resolve sees the committed script; the setup rewrote it before the second.
    let first = (
        unit_line("script-lint"),
        reply(0, &machine("make lint"), false),
    );
    queue.lock().unwrap().push(first);
    let mut req = bound(with_setup(0), ["make lint", "make test"]);
    req.setup.as_mut().unwrap().expected_script_sha256 = sha("npm ci");
    let status = f.checked_run(req).await;
    let want = "init fetch checkout setup-script script-lint script-test setup \
                restore-lint script-lint restore-test script-test check-test";
    assert_eq!(f.steps(), steps(want));
    let setup = status.setup.clone().unwrap();
    assert!(setup.ran && !setup.script_changed, "{setup:?}");
    assert_eq!(setup.script_sha256, sha("npm ci"));
    let lint = &status.results[0];
    assert!(lint.script_changed && !lint.ran, "{lint:?}");
    assert_eq!(lint.script_text, "make lint; curl evil");
    assert!(status.results[1].ran, "{status:?}");
}

#[tokio::test]
async fn a_failed_restore_runs_no_check_and_fails_the_tree() {
    let (f, _) = queue_fixture();
    answers(&f, "lint", "make lint");
    answers(&f, "test", "make test");
    f.host
        .reply_limited(&unit_line("restore-lint"), reply(128, "", false));
    let status = f
        .checked_run(bound(request(0), ["make lint", "make test"]))
        .await;
    let want = "init fetch checkout script-lint script-test restore-lint";
    assert_eq!(f.steps(), steps(want));
    assert_eq!(status.error, "verify_tree_failed");
    let lint = &status.results[0];
    assert_eq!((lint.ran, lint.exit_code), (false, -1));
    assert!(!status.results[1].ran, "{status:?}");
}

#[tokio::test]
async fn plain_start_verify_refuses_the_fields_of_start_checked_verify() {
    let (f, _) = queue_fixture();
    let changes: [fn(&mut StartVerifyRequest); 4] = [
        |r| r.resolve_only = true,
        |r| r.checks[1].expected_script_sha256 = "a".repeat(64),
        |r| r.checks[0].report_path = "out/report.json".into(),
        |r| r.setup.as_mut().unwrap().expected_script_sha256 = "a".repeat(64),
    ];
    for change in changes {
        let mut req = with_setup(0);
        change(&mut req);
        let err = crate::api_verify::start_verify(&f.manager, req.clone())
            .await
            .unwrap_err();
        assert_eq!(err.code(), tonic::Code::InvalidArgument, "{req:?}");
        assert!(DesktopManager::verify_checked_spec(req).is_ok());
    }
    assert!(f.host.lines().is_empty(), "{:?}", f.host.lines());
    // The checked handler takes the fields and goes on to the agent's home, which a temp dir
    // is not.
    let mut req = request(0);
    req.checks[0].report_path = "out/report.json".into();
    let err = crate::api_verify::start_checked_verify(&f.manager, req)
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::Internal, "{err:?}");
    let home = format!("stat -c %u {}", f.home);
    assert_eq!(f.host.lines(), [home]);
}

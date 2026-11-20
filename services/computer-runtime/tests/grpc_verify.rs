//! The verify RPCs over a real mTLS gRPC channel: only the Agent Runtime may call them, each
//! validates its fields and the agent's owner, start and repo facts wake the VM and get and stop
//! never do, an outdated image is refused, only the daemon's checked start is ever called, and a
//! driver refusal maps to the contract's messages (the full table and the wake budget are unit
//! tests of `lifecycle/verify.rs`).
mod common;

use std::sync::Arc;

use common::grpc::{spawn, Env, OTHER_AGENT, OTHER_USER};
use common::{shared, Fixture, AGENT, IMAGE, T0, USER};
use computer_runtime::api::ComputerService;
use computer_runtime::desktop::{
    FakeDesktopDriver, RepoFacts, RepoFactsCall, RepoFactsRequest, VerifyCall, VerifyCheck,
    VerifyResult, VerifySpec, VerifyState, VerifyStatus,
};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmState;
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::{
    GetRepoFactsRequest, GetVerifyRunRequest, StartVerifyRunRequest, StopVerifyRunRequest,
    VerifyRunCheck, VerifyRunSetup, VerifyRunState,
};
use sha2::{Digest, Sha256};
use tonic::transport::Channel;
use tonic::{Code, Status};

/// A target image the VM started on `IMAGE` is off.
const TARGET: &str = "img-2";
const RUNTIME: &str = "spiffe://magnet.local/agent-runtime";
const RUN: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const COMMIT: &str = "0123456789abcdef0123456789abcdef01234567";
const SEED: &str = "seed-1";

/// The fixture behind the served service, and the fake daemon the service calls.
struct Fx {
    f: Fixture,
    desktops: Arc<FakeDesktopDriver>,
}

/// Serves the service over a lifecycle with the target image `image` and a fake daemon the test
/// keeps; its stores are the fixture's, so `fixture.f.lifecycle` (target `IMAGE`) shares its VMs.
async fn serve(image: &str) -> Env<Fx> {
    let f = Fixture::new();
    f.store.add_agent(OTHER_USER, OTHER_AGENT);
    let desktops = Arc::new(FakeDesktopDriver::new());
    let (store, driver, clock) = (f.store.clone(), f.driver.clone(), f.clock.clone());
    let lifecycle = Lifecycle::new(store, driver, clock, image.into())
        .with_settings(f.store.clone())
        .with_desktops(desktops.clone());
    let service = ComputerService::new(Arc::new(lifecycle));
    spawn(service, Fx { f, desktops }).await
}

fn hash(c: char) -> String {
    c.to_string().repeat(64)
}

#[rustfmt::skip]
fn check(id: &str) -> VerifyRunCheck {
    VerifyRunCheck {
        id: id.into(), command: "make test".into(), timeout_s: 300,
        expected_script_sha256: hash('b'), report_path: "out/report.json".into(),
    }
}

#[rustfmt::skip]
fn setup(command: &str, timeout_s: u32, hash: &str) -> VerifyRunSetup {
    VerifyRunSetup { command: command.into(), timeout_s, expected_script_sha256: hash.into() }
}

#[rustfmt::skip]
fn start() -> StartVerifyRunRequest {
    StartVerifyRunRequest {
        user_id: USER.into(), agent_id: AGENT.into(), run_id: RUN.into(),
        repo_path: "~/repo".into(), commit_sha: COMMIT.into(),
        setup: Some(setup("make deps", 600, &hash('a'))), checks: vec![check("unit")],
        cache_seed: SEED.into(), resolve_only: false,
    }
}

#[rustfmt::skip]
fn get() -> GetVerifyRunRequest {
    GetVerifyRunRequest { user_id: USER.into(), agent_id: AGENT.into(), run_id: RUN.into() }
}

#[rustfmt::skip]
fn stop() -> StopVerifyRunRequest {
    StopVerifyRunRequest { user_id: USER.into(), agent_id: AGENT.into(), run_id: RUN.into() }
}

#[rustfmt::skip]
fn facts() -> GetRepoFactsRequest {
    GetRepoFactsRequest {
        user_id: USER.into(), agent_id: AGENT.into(), repo_path: "~/repo".into(),
        branch: "feature/x".into(), base_sha: COMMIT.into(), base_ref: "origin/main".into(),
        want_changes: true, want_secrets: true, ancestor_shas: vec![COMMIT.into(), hash('c')],
    }
}

/// The cache key a run seeded `SEED` gets under the target image `image`.
fn key_for(image: &str) -> String {
    hex::encode(Sha256::digest(format!("{SEED}\n{image}")))[..32].to_string()
}

/// The spec the driver must receive for `start()` under the target image `image`.
#[rustfmt::skip]
fn spec_for(image: &str) -> VerifySpec {
    let check = VerifyCheck {
        id: "unit".into(), command: "make test".into(), timeout_s: 300,
        expected_script_sha256: hash('b'), report_path: "out/report.json".into(),
    };
    VerifySpec {
        agent_id: AGENT.into(), run_id: RUN.into(), repo_path: "~/repo".into(),
        commit_sha: COMMIT.into(), setup: Some(("make deps".into(), 600)),
        expected_script_sha256: hash('a'), resolve_only: false, checks: vec![check],
        cache_key: key_for(image),
    }
}

/// The code and message of `answer`; `OK` and no message for an answer.
fn refusal<T>(answer: Result<T, Status>) -> (Code, String) {
    let refused = answer.err().map(|s| (s.code(), s.message().to_owned()));
    refused.unwrap_or((Code::Ok, String::new()))
}

/// What start, get, stop and repo facts answer `c`, in that order.
async fn answers(c: &mut ComputerClient<Channel>) -> [(Code, String); 4] {
    [
        refusal(c.start_verify_run(start()).await),
        refusal(c.get_verify_run(get()).await),
        refusal(c.stop_verify_run(stop()).await),
        refusal(c.get_repo_facts(facts()).await),
    ]
}

/// `(code, message)` for each of the four RPCs.
fn each(code: Code, message: &str) -> [(Code, String); 4] {
    [(); 4].map(|()| (code, message.to_owned()))
}

/// The state of `USER`'s shared VM.
fn state(env: &Env<Fx>) -> VmState {
    env.fixture.f.store.rows()[0].state
}

/// Asserts the fake daemon saw no verify and no repo-facts call, and, unless `vms`, that no VM
/// was made.
fn assert_untouched(env: &Env<Fx>, vms: bool) {
    assert_eq!(env.fixture.desktops.verify_calls(), vec![]);
    assert_eq!(env.fixture.desktops.repo_facts_calls(), vec![]);
    assert_eq!(env.fixture.f.store.rows().is_empty(), !vms, "vms");
}

#[tokio::test]
async fn the_agent_runtime_reaches_the_daemon_with_every_field_and_get_counts_as_activity() {
    let env = serve(IMAGE).await;
    let (f, desktops) = (&env.fixture.f, &env.fixture.desktops);
    let mut rt = env.client(RUNTIME);

    let started = rt.start_verify_run(start()).await.unwrap().into_inner();
    assert_eq!(started.state, VerifyRunState::Queued as i32);
    let (vm_id, spec) = (f.store.rows()[0].id.clone(), spec_for(IMAGE));
    #[rustfmt::skip]
    let checked = VerifyCall::StartChecked { vm_id: vm_id.clone(), spec };
    assert_eq!(desktops.verify_calls(), vec![checked]);

    #[rustfmt::skip]
    let result = VerifyResult { id: "unit".into(), exit_code: 1, report: b"{}".to_vec(), ..Default::default() };
    #[rustfmt::skip]
    desktops.set_verify_status(RUN, VerifyStatus { state: VerifyState::Running, setup: None, results: vec![result], stopped: true, error: "e".into() });
    f.clock.advance(100);
    let run = rt.get_verify_run(get()).await.unwrap().into_inner();
    let (r, state) = (&run.results[0], VerifyRunState::Running as i32);
    #[rustfmt::skip]
    assert_eq!((run.state, run.stopped, run.error.as_str(), r.id.as_str(), r.exit_code, &r.report[..]), (state, true, "e", "unit", 1, &b"{}"[..]));
    assert_eq!(f.store.rows()[0].last_active_at, T0 + 100, "get");

    rt.stop_verify_run(stop()).await.unwrap();
    let stopped = &desktops.verify_calls()[2];
    assert!(matches!(stopped, VerifyCall::Stop { run_id, .. } if run_id == RUN));

    #[rustfmt::skip]
    desktops.set_repo_facts(RepoFacts { head_sha: COMMIT.into(), ancestors: vec![true, false], ..RepoFacts::default() });
    let read = rt.get_repo_facts(facts()).await.unwrap().into_inner();
    let read = (read.head_sha.as_str(), read.ancestors);
    assert_eq!(read, (COMMIT, vec![true, false]));
    #[rustfmt::skip]
    let request = RepoFactsRequest {
        agent_id: AGENT.into(), repo_path: "~/repo".into(), branch: "feature/x".into(),
        base_sha: COMMIT.into(), base_ref: "origin/main".into(), want_changes: true,
        want_secrets: true, ancestor_shas: vec![COMMIT.into(), hash('c')],
    };
    let call = RepoFactsCall { vm_id, request };
    assert_eq!(desktops.repo_facts_calls(), vec![call]);
}

#[tokio::test]
async fn a_sleeping_vm_is_woken_for_start_and_repo_facts_and_never_for_get_and_stop() {
    let env = serve(IMAGE).await;
    let (f, desktops) = (&env.fixture.f, &env.fixture.desktops);
    let mut rt = env.client(RUNTIME);
    let lost = rt.get_verify_run(get()).await.unwrap().into_inner();
    assert_eq!(lost.state, VerifyRunState::Lost as i32, "no vm at all");
    let key = shared(USER);
    f.lifecycle.ensure_running(&key).await.unwrap();
    f.lifecycle.sleep(&key).await.unwrap();

    let lost = rt.get_verify_run(get()).await.unwrap().into_inner();
    assert_eq!(lost.state, VerifyRunState::Lost as i32);
    rt.stop_verify_run(stop()).await.unwrap();
    assert_eq!(state(&env), VmState::Paused, "get or stop woke the vm");
    assert_untouched(&env, true);

    rt.start_verify_run(start()).await.unwrap();
    assert_eq!(state(&env), VmState::Running);
    f.lifecycle.sleep(&key).await.unwrap();
    rt.get_repo_facts(facts()).await.unwrap();
    assert_eq!(state(&env), VmState::Running);
    let calls = (
        desktops.verify_calls().len(),
        desktops.repo_facts_calls().len(),
    );
    assert_eq!(calls, (1, 1));
}

#[tokio::test]
async fn a_running_vm_off_the_target_image_is_refused_before_the_daemon() {
    let env = serve(TARGET).await;
    // Started on `IMAGE` by the fixture's lifecycle; the served one targets `TARGET`.
    env.fixture
        .f
        .lifecycle
        .ensure_running(&shared(USER))
        .await
        .unwrap();
    let mut rt = env.client(RUNTIME);
    let outdated = (Code::FailedPrecondition, "vm_image_outdated".to_owned());
    assert_eq!(refusal(rt.start_verify_run(start()).await), outdated);
    assert_eq!(refusal(rt.get_repo_facts(facts()).await), outdated);
    assert_untouched(&env, true);
}

#[tokio::test]
async fn another_target_image_gives_another_cache_key() {
    let env = serve(TARGET).await;
    env.client(RUNTIME).start_verify_run(start()).await.unwrap();
    let calls = env.fixture.desktops.verify_calls();
    let [VerifyCall::StartChecked { spec, .. }] = calls.as_slice() else {
        panic!("{calls:?}");
    };
    assert_eq!(spec.cache_key, key_for(TARGET));
    assert_ne!(spec.cache_key, key_for(IMAGE));
}

#[tokio::test]
async fn a_driver_refusal_reaches_the_caller_and_the_plain_start_is_never_called() {
    let env = serve(IMAGE).await;
    let desktops = &env.fixture.desktops;
    let mut rt = env.client(RUNTIME);
    #[rustfmt::skip]
    let cases = [
        (Code::ResourceExhausted, "verify_queue_full", (Code::ResourceExhausted, "verify_queue_full")),
        (Code::InvalidArgument, "malformed ~/private", (Code::InvalidArgument, "verify_invalid_argument")),
        (Code::FailedPrecondition, "repo_no_git", (Code::FailedPrecondition, "repo_no_git")),
        (Code::DeadlineExceeded, "late", (Code::DeadlineExceeded, "verify_timed_out")),
    ];
    for (code, message, (want, text)) in cases {
        let daemon = format!("vm-daemon: {code}: {message}");
        desktops.fail_verify(Some(&daemon));
        desktops.fail_repo_facts(Some(&daemon));
        assert_eq!(answers(&mut rt).await, each(want, text), "{daemon}");
    }

    // The VM runs the target image, so only the daemon's answer tells it is outdated.
    desktops.fail_verify(Some(&format!("vm-daemon: {}: ", Code::Unimplemented)));
    #[rustfmt::skip]
    let resolve = StartVerifyRunRequest { resolve_only: true, ..start() };
    let outdated = (Code::FailedPrecondition, "vm_image_outdated".to_owned());
    for request in [start(), resolve] {
        assert_eq!(refusal(rt.start_verify_run(request).await), outdated);
    }
    let calls = desktops.verify_calls();
    let plain = |c: &VerifyCall| matches!(c, VerifyCall::Start { .. });
    assert!(
        !calls.iter().any(plain),
        "the plain start was called: {calls:?}"
    );
    let last = calls.last();
    assert!(matches!(last, Some(VerifyCall::StartChecked { spec, .. }) if spec.resolve_only));
}

#[tokio::test]
async fn every_other_caller_and_another_users_agent_are_refused_and_nothing_is_called() {
    let env = serve(IMAGE).await;
    let denied = each(Code::PermissionDenied, "caller_not_allowed");
    for uri in ["platform-api", "agent-worker"].map(|w| format!("spiffe://magnet.local/{w}")) {
        assert_eq!(answers(&mut env.client(&uri)).await, denied, "{uri}");
    }
    assert_untouched(&env, false);

    // `place` alone would put this agent on `USER`'s shared VM; `agent_exists` refuses it.
    let mut rt = env.client(RUNTIME);
    let agent_id = || OTHER_AGENT.to_owned();
    #[rustfmt::skip]
    let refused = [
        refusal(rt.start_verify_run(StartVerifyRunRequest { agent_id: agent_id(), ..start() }).await),
        refusal(rt.get_verify_run(GetVerifyRunRequest { agent_id: agent_id(), ..get() }).await),
        refusal(rt.stop_verify_run(StopVerifyRunRequest { agent_id: agent_id(), ..stop() }).await),
        refusal(rt.get_repo_facts(GetRepoFactsRequest { agent_id: agent_id(), ..facts() }).await),
    ];
    assert_eq!(refused, each(Code::PermissionDenied, "agent_not_owned"));
    assert_untouched(&env, false);
}

/// Asserts `answer` is `INVALID_ARGUMENT` naming `field`.
fn assert_names<T>(answer: Result<T, Status>, field: &str, case: &str) {
    let (code, message) = refusal(answer);
    assert_eq!(code, Code::InvalidArgument, "{case} {field}");
    assert!(message.starts_with(field), "{case} {field}: {message}");
}

/// The checks of `start()` with its one check changed by `change`.
fn with(change: fn(&mut VerifyRunCheck)) -> Vec<VerifyRunCheck> {
    let mut c = check("unit");
    change(&mut c);
    vec![c]
}

#[tokio::test]
async fn each_bad_field_is_an_invalid_argument_naming_it() {
    let env = serve(IMAGE).await;
    let mut rt = env.client(RUNTIME);
    let s = |text: &str| text.to_owned();
    let (st, f) = (start, facts);
    let checks = |n: usize| (0..n).map(|n| check(&format!("c{n}"))).collect::<Vec<_>>();
    #[rustfmt::skip]
    let starts = [
        ("user_id", StartVerifyRunRequest { user_id: s("nope"), ..st() }),
        ("agent_id", StartVerifyRunRequest { agent_id: s(""), ..st() }),
        ("run_id", StartVerifyRunRequest { run_id: s("run"), ..st() }),
        ("repo_path", StartVerifyRunRequest { repo_path: s("/etc"), ..st() }),
        ("commit_sha", StartVerifyRunRequest { commit_sha: s(""), ..st() }),
        ("commit_sha", StartVerifyRunRequest { commit_sha: COMMIT.to_uppercase(), ..st() }),
        ("setup.command", StartVerifyRunRequest { setup: Some(setup("", 1, "")), ..st() }),
        ("setup.command", StartVerifyRunRequest { setup: Some(setup(&"x".repeat(4097), 1, "")), ..st() }),
        ("setup.timeout_s", StartVerifyRunRequest { setup: Some(setup("x", 7201, "")), ..st() }),
        ("setup.expected_script_sha256", StartVerifyRunRequest { setup: Some(setup("x", 1, "abc")), ..st() }),
        ("checks", StartVerifyRunRequest { checks: vec![], ..st() }),
        ("checks", StartVerifyRunRequest { checks: checks(17), ..st() }),
        ("checks", StartVerifyRunRequest { checks: vec![check("unit"); 2], ..st() }),
        ("checks.id", StartVerifyRunRequest { checks: vec![check("Unit")], ..st() }),
        ("checks.id", StartVerifyRunRequest { checks: vec![check(&"a".repeat(33))], ..st() }),
        ("checks.command", StartVerifyRunRequest { checks: with(|c| c.command = "a\0b".into()), ..st() }),
        ("checks.timeout_s", StartVerifyRunRequest { checks: with(|c| c.timeout_s = 0), ..st() }),
        ("checks.expected_script_sha256", StartVerifyRunRequest { checks: with(|c| c.expected_script_sha256 = COMMIT.into()), ..st() }),
        ("checks.report_path", StartVerifyRunRequest { checks: with(|c| c.report_path = "/etc/passwd".into()), ..st() }),
        ("checks.report_path", StartVerifyRunRequest { checks: with(|c| c.report_path = "a/../../b".into()), ..st() }),
        ("checks.report_path", StartVerifyRunRequest { checks: with(|c| c.report_path = "a\\b".into()), ..st() }),
        ("checks.report_path", StartVerifyRunRequest { checks: with(|c| c.report_path = "x".repeat(301)), ..st() }),
        ("cache_seed", StartVerifyRunRequest { cache_seed: s(""), ..st() }),
        ("cache_seed", StartVerifyRunRequest { cache_seed: s("a b"), ..st() }),
        ("cache_seed", StartVerifyRunRequest { cache_seed: "a".repeat(129), ..st() }),
    ];
    for (field, request) in starts {
        assert_names(rt.start_verify_run(request).await, field, "start");
    }
    #[rustfmt::skip]
    let (bad_get, bad_stop) = (GetVerifyRunRequest { run_id: s(""), ..get() }, StopVerifyRunRequest { user_id: s(""), ..stop() });
    assert_names(rt.get_verify_run(bad_get).await, "run_id", "get");
    assert_names(rt.stop_verify_run(bad_stop).await, "user_id", "stop");

    #[rustfmt::skip]
    let reads = [
        ("repo_path", GetRepoFactsRequest { repo_path: s(""), ..f() }),
        ("branch", GetRepoFactsRequest { branch: s("-x"), ..f() }),
        ("branch", GetRepoFactsRequest { branch: s("a..b"), ..f() }),
        ("base_ref", GetRepoFactsRequest { base_ref: s("main.lock"), ..f() }),
        ("base_ref", GetRepoFactsRequest { base_ref: s("a//b"), ..f() }),
        ("base_sha", GetRepoFactsRequest { base_sha: s("abc"), ..f() }),
        ("ancestor_shas", GetRepoFactsRequest { ancestor_shas: vec![s("")], ..f() }),
        ("ancestor_shas", GetRepoFactsRequest { ancestor_shas: vec![s(COMMIT); 65], ..f() }),
    ];
    for (field, request) in reads {
        assert_names(rt.get_repo_facts(request).await, field, "repo facts");
    }
    assert_untouched(&env, false);

    // The bounds themselves are accepted.
    #[rustfmt::skip]
    let (edge_start, edge_facts) = (
        StartVerifyRunRequest { setup: Some(setup(&"x".repeat(4096), 7200, "")), checks: checks(16), cache_seed: "A-z_9".repeat(25) + "abc", ..st() },
        GetRepoFactsRequest { branch: s(""), base_sha: s(""), ancestor_shas: vec![s(COMMIT); 64], ..f() },
    );
    rt.start_verify_run(edge_start).await.unwrap();
    rt.get_repo_facts(edge_facts).await.unwrap();
}

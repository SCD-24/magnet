//! The sub-agent workspace RPCs over a real mTLS gRPC channel: only the Agent Runtime may call
//! them, each validates its fields and the agent's owner, prepare and merge wake the VM and finish
//! never does, an outdated image is refused, and a driver refusal maps to the contract's messages.
mod common;

use std::sync::Arc;

use common::grpc::{spawn, Env, OTHER_AGENT, OTHER_USER};
use common::{shared, Fixture, AGENT, IMAGE, T0, USER};
use computer_runtime::api::ComputerService;
use computer_runtime::desktop::{FakeDesktopDriver, WorkspaceCall, FAKE_BASE_SHA};
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmState;
use guard_proto::computer::v1::computer_client::ComputerClient;
use guard_proto::computer::v1::{
    FinishSubAgentWorkspaceRequest, MergeSubAgentWorkspacesRequest,
    PrepareSubAgentWorkspaceRequest, SubAgentMergeBranch, SubAgentMergeOutcome,
    SubAgentMergeTarget,
};
use tonic::transport::Channel;
use tonic::{Code, Status};

/// A sub-agent of `AGENT`.
const SUB: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
/// A target image the VM started on `IMAGE` is off.
const TARGET: &str = "img-2";
const RUNTIME: &str = "spiffe://magnet.local/agent-runtime";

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
    let lifecycle = Lifecycle::new(
        f.store.clone(),
        f.driver.clone(),
        f.clock.clone(),
        image.into(),
    )
    .with_settings(f.store.clone())
    .with_desktops(desktops.clone());
    let service = ComputerService::new(Arc::new(lifecycle));
    spawn(service, Fx { f, desktops }).await
}

fn prepare() -> PrepareSubAgentWorkspaceRequest {
    PrepareSubAgentWorkspaceRequest {
        user_id: USER.into(),
        agent_id: AGENT.into(),
        sub_agent_id: SUB.into(),
        repo_path: "~/repo".into(),
        base_ref: "main".into(),
        request_id: "req-1".into(),
    }
}

fn finish() -> FinishSubAgentWorkspaceRequest {
    FinishSubAgentWorkspaceRequest {
        user_id: USER.into(),
        agent_id: AGENT.into(),
        sub_agent_id: SUB.into(),
        base_sha: FAKE_BASE_SHA.into(),
        repo_path: "~/repo".into(),
    }
}

fn branch(sub_agent_id: &str) -> SubAgentMergeBranch {
    SubAgentMergeBranch {
        sub_agent_id: sub_agent_id.into(),
        head_sha: String::new(),
    }
}

fn merge() -> MergeSubAgentWorkspacesRequest {
    MergeSubAgentWorkspacesRequest {
        user_id: USER.into(),
        agent_id: AGENT.into(),
        repo_path: "~/repo".into(),
        target_branch: "main".into(),
        branches: vec![branch(SUB)],
        request_id: "req-2".into(),
    }
}

/// The code and message of `answer`; `OK` and no message for an answer.
fn refusal<T>(answer: Result<T, Status>) -> (Code, String) {
    answer.map_or_else(
        |s| (s.code(), s.message().to_owned()),
        |_| (Code::Ok, String::new()),
    )
}

/// What prepare, finish and merge answer `c`, in that order.
async fn answers(c: &mut ComputerClient<Channel>) -> [(Code, String); 3] {
    [
        refusal(c.prepare_sub_agent_workspace(prepare()).await),
        refusal(c.finish_sub_agent_workspace(finish()).await),
        refusal(c.merge_sub_agent_workspaces(merge()).await),
    ]
}

/// `refused` for each of the three RPCs.
fn each(code: Code, message: &str) -> [(Code, String); 3] {
    [(); 3].map(|()| (code, message.to_owned()))
}

/// The state of `USER`'s shared VM.
fn state(env: &Env<Fx>) -> VmState {
    env.fixture.f.store.rows()[0].state
}

#[tokio::test]
async fn the_agent_runtime_reaches_the_daemon_and_each_call_counts_as_activity() {
    let env = serve(IMAGE).await;
    let (f, desktops) = (&env.fixture.f, &env.fixture.desktops);
    let mut rt = env.client(RUNTIME);

    let made = rt.prepare_sub_agent_workspace(prepare()).await.unwrap();
    let made = made.into_inner();
    assert_eq!(
        (made.path.as_str(), made.kind.as_str()),
        ("~/.sub-agents/01ARZ3NDEKTSV4RRFFQ69G5FAX", "worktree")
    );
    assert_eq!(
        (made.branch.as_str(), made.base_sha.as_str()),
        ("sub/01ARZ3NDEKTSV4RRFFQ69G5FAX", FAKE_BASE_SHA)
    );
    let vm = f.store.rows().remove(0);
    assert_eq!((vm.state, vm.last_active_at), (VmState::Running, T0));

    f.clock.advance(100);
    let done = rt.finish_sub_agent_workspace(finish()).await.unwrap();
    assert!(!done.into_inner().kept);
    assert_eq!(f.store.rows()[0].last_active_at, T0 + 100, "finish");

    f.clock.advance(100);
    let merged = rt.merge_sub_agent_workspaces(merge()).await.unwrap();
    let merged = merged.into_inner();
    assert_eq!(merged.target, SubAgentMergeTarget::Updated as i32);
    assert_eq!(merged.results.len(), 1);
    assert_eq!(merged.results[0].sub_agent_id, SUB);
    let outcome = SubAgentMergeOutcome::Merged as i32;
    assert_eq!(merged.results[0].outcome, outcome);
    assert_eq!(f.store.rows()[0].last_active_at, T0 + 200, "merge");

    let calls = desktops.workspace_calls();
    let [WorkspaceCall::Prepare { vm_id, request }, WorkspaceCall::Finish {
        agent_id,
        sub_agent_id,
        repo_path,
        base_sha,
        ..
    }, WorkspaceCall::Merge {
        request: merged, ..
    }] = calls.as_slice()
    else {
        panic!("{calls:?}");
    };
    assert_eq!(vm_id, &vm.id);
    assert_eq!(
        (request.agent_id.as_str(), request.sub_agent_id.as_str()),
        (AGENT, SUB)
    );
    assert_eq!(request.repo_path.as_deref(), Some("~/repo"));
    assert_eq!((agent_id.as_str(), sub_agent_id.as_str()), (AGENT, SUB));
    assert_eq!(
        (repo_path.as_deref(), base_sha.as_str()),
        (Some("~/repo"), FAKE_BASE_SHA)
    );
    assert_eq!(
        (merged.agent_id.as_str(), merged.target_branch.as_str()),
        (AGENT, "main")
    );
    assert_eq!(merged.branches[0].sub_agent_id, SUB);
}

#[tokio::test]
async fn a_sleeping_vm_is_woken_for_prepare_and_merge_and_never_for_finish() {
    let env = serve(IMAGE).await;
    let (f, desktops) = (&env.fixture.f, &env.fixture.desktops);
    let mut rt = env.client(RUNTIME);
    let key = shared(USER);
    f.lifecycle.ensure_running(&key).await.unwrap();
    f.lifecycle.sleep(&key).await.unwrap();

    let asleep = refusal(rt.finish_sub_agent_workspace(finish()).await);
    assert_eq!(asleep, (Code::FailedPrecondition, "vm_not_running".into()));
    assert_eq!(state(&env), VmState::Paused, "finish woke the vm");
    assert_eq!(desktops.workspace_calls(), vec![]);

    rt.prepare_sub_agent_workspace(prepare()).await.unwrap();
    assert_eq!(state(&env), VmState::Running);
    f.lifecycle.sleep(&key).await.unwrap();
    rt.merge_sub_agent_workspaces(merge()).await.unwrap();
    assert_eq!(state(&env), VmState::Running);
    assert_eq!(desktops.workspace_calls().len(), 2);
}

#[tokio::test]
async fn a_running_vm_off_the_target_image_is_refused_before_the_daemon() {
    let env = serve(TARGET).await;
    let f = &env.fixture.f;
    // Started on `IMAGE` by the fixture's lifecycle; the served one targets `TARGET`.
    f.lifecycle.ensure_running(&shared(USER)).await.unwrap();

    let refused = answers(&mut env.client(RUNTIME)).await;
    assert_eq!(refused, each(Code::FailedPrecondition, "vm_image_outdated"));
    assert_eq!(env.fixture.desktops.workspace_calls(), vec![]);
    assert_eq!(state(&env), VmState::Running);
}

#[tokio::test]
async fn a_daemon_refusal_and_a_daemon_without_the_rpc_map_to_the_contracts_messages() {
    let env = serve(IMAGE).await;
    let desktops = &env.fixture.desktops;
    let mut rt = env.client(RUNTIME);
    let daemon = |code: Code, message: &str| format!("vm-daemon: {code}: {message}");

    desktops.fail_workspaces(Some(&daemon(Code::FailedPrecondition, "workspace_no_git")));
    let no_git = answers(&mut rt).await;
    assert_eq!(no_git, each(Code::FailedPrecondition, "workspace_no_git"));

    desktops.fail_workspaces(Some(&daemon(Code::Unimplemented, "")));
    let outdated = answers(&mut rt).await;
    assert_eq!(
        outdated,
        each(Code::FailedPrecondition, "vm_image_outdated")
    );

    desktops.fail_workspaces(Some(&daemon(Code::InvalidArgument, "bad ref ~/private")));
    let invalid = answers(&mut rt).await;
    assert_eq!(
        invalid,
        each(Code::InvalidArgument, "workspace_invalid_argument")
    );
}

#[tokio::test]
async fn every_other_caller_is_refused_and_nothing_is_called() {
    let env = serve(IMAGE).await;
    for uri in [
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/agent-worker",
    ] {
        let refused = answers(&mut env.client(uri)).await;
        let denied = each(Code::PermissionDenied, "caller_not_allowed");
        assert_eq!(refused, denied, "{uri}");
    }
    assert_eq!(env.fixture.desktops.workspace_calls(), vec![]);
    assert_eq!(
        env.fixture.f.store.rows().len(),
        0,
        "a refused call woke a vm"
    );
}

#[tokio::test]
async fn an_agent_of_another_user_is_refused_and_nothing_is_called() {
    let env = serve(IMAGE).await;
    let mut rt = env.client(RUNTIME);
    let agent_id = || OTHER_AGENT.to_owned();
    let refused = [
        refusal(
            rt.prepare_sub_agent_workspace(PrepareSubAgentWorkspaceRequest {
                agent_id: agent_id(),
                ..prepare()
            })
            .await,
        ),
        refusal(
            rt.finish_sub_agent_workspace(FinishSubAgentWorkspaceRequest {
                agent_id: agent_id(),
                ..finish()
            })
            .await,
        ),
        refusal(
            rt.merge_sub_agent_workspaces(MergeSubAgentWorkspacesRequest {
                agent_id: agent_id(),
                ..merge()
            })
            .await,
        ),
    ];
    assert_eq!(refused, each(Code::PermissionDenied, "agent_not_owned"));
    assert_eq!(env.fixture.desktops.workspace_calls(), vec![]);
    assert_eq!(
        env.fixture.f.store.rows().len(),
        0,
        "a refused call woke a vm"
    );
}

/// Asserts `answer` is `INVALID_ARGUMENT` naming `field`.
fn assert_names<T>(answer: Result<T, Status>, field: &str, case: &str) {
    let (code, message) = refusal(answer);
    assert_eq!(code, Code::InvalidArgument, "{case}");
    assert!(message.starts_with(field), "{case}: {message}");
}

#[tokio::test]
async fn each_bad_field_is_an_invalid_argument_naming_it() {
    let env = serve(IMAGE).await;
    let mut rt = env.client(RUNTIME);
    let s = |text: &str| text.to_owned();
    let (p, fi, m) = (prepare, finish, merge);

    #[rustfmt::skip]
    let prepares = [
        ("user_id", PrepareSubAgentWorkspaceRequest { user_id: s("nope"), ..p() }),
        ("agent_id", PrepareSubAgentWorkspaceRequest { agent_id: s(""), ..p() }),
        ("sub_agent_id", PrepareSubAgentWorkspaceRequest { sub_agent_id: s("sub"), ..p() }),
        ("request_id", PrepareSubAgentWorkspaceRequest { request_id: s(""), ..p() }),
        ("request_id", PrepareSubAgentWorkspaceRequest { request_id: "a".repeat(65), ..p() }),
        ("request_id", PrepareSubAgentWorkspaceRequest { request_id: s("a/b"), ..p() }),
        ("repo_path", PrepareSubAgentWorkspaceRequest { repo_path: s("/etc"), ..p() }),
    ];
    for (field, request) in prepares {
        let case = format!("prepare {request:?}");
        assert_names(rt.prepare_sub_agent_workspace(request).await, field, &case);
    }

    #[rustfmt::skip]
    let finishes = [
        ("user_id", FinishSubAgentWorkspaceRequest { user_id: s(""), ..fi() }),
        ("agent_id", FinishSubAgentWorkspaceRequest { agent_id: s("nope"), ..fi() }),
        ("sub_agent_id", FinishSubAgentWorkspaceRequest { sub_agent_id: s(""), ..fi() }),
        ("repo_path", FinishSubAgentWorkspaceRequest { repo_path: s("repo"), ..fi() }),
        ("base_sha", FinishSubAgentWorkspaceRequest { base_sha: s("abc"), ..fi() }),
        ("base_sha", FinishSubAgentWorkspaceRequest { base_sha: "g".repeat(40), ..fi() }),
    ];
    for (field, request) in finishes {
        let case = format!("finish {request:?}");
        assert_names(rt.finish_sub_agent_workspace(request).await, field, &case);
    }

    let head = |head_sha: &str| SubAgentMergeBranch {
        head_sha: head_sha.into(),
        ..branch(SUB)
    };
    let many = (0..17).map(|n| branch(&format!("01ARZ3NDEKTSV4RRFFQ69G5F{n:02}")));
    #[rustfmt::skip]
    let merges = [
        ("user_id", MergeSubAgentWorkspacesRequest { user_id: s("nope"), ..m() }),
        ("agent_id", MergeSubAgentWorkspacesRequest { agent_id: s(""), ..m() }),
        ("request_id", MergeSubAgentWorkspacesRequest { request_id: s("a b"), ..m() }),
        ("repo_path", MergeSubAgentWorkspacesRequest { repo_path: s(""), ..m() }),
        ("repo_path", MergeSubAgentWorkspacesRequest { repo_path: s("/repo"), ..m() }),
        ("target_branch", MergeSubAgentWorkspacesRequest { target_branch: s(""), ..m() }),
        ("branches", MergeSubAgentWorkspacesRequest { branches: vec![], ..m() }),
        ("branches", MergeSubAgentWorkspacesRequest { branches: many.collect(), ..m() }),
        ("branches", MergeSubAgentWorkspacesRequest { branches: vec![branch(SUB); 2], ..m() }),
        ("sub_agent_id", MergeSubAgentWorkspacesRequest { branches: vec![branch("x")], ..m() }),
        ("head_sha", MergeSubAgentWorkspacesRequest { branches: vec![head("abc")], ..m() }),
    ];
    for (field, request) in merges {
        let case = format!("merge {request:?}");
        assert_names(rt.merge_sub_agent_workspaces(request).await, field, &case);
    }

    let sha256 = "a".repeat(64);
    let long = MergeSubAgentWorkspacesRequest {
        branches: vec![head(&sha256)],
        ..m()
    };
    rt.merge_sub_agent_workspaces(long).await.unwrap();
    assert_eq!(env.fixture.desktops.workspace_calls().len(), 1);
}

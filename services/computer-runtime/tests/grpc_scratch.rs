//! `ClearTaskScratch` over a real mTLS gRPC channel: only the Agent Runtime may call it, its ids
//! are checked, a RUNNING VM's daemon clears at once, and a sleeping VM is never woken for it: the
//! clear is queued and delivered once the VM is RUNNING again, kept while the daemon fails.
mod common;

use std::sync::Arc;

use common::grpc::{spawn, Env, OTHER_AGENT, OTHER_USER};
use common::{shared, Fixture, AGENT, USER};
use computer_runtime::api::ComputerService;
use computer_runtime::desktop::FakeDesktopDriver;
use computer_runtime::lifecycle::Lifecycle;
use computer_runtime::machine::VmState;
use computer_runtime::memory::MemScratchClears;
use computer_runtime::store::{ScratchClear, VmRow};
use guard_proto::computer::v1::{ClearTaskScratchRequest, ScratchClearOutcome};
use tonic::{Code, Status};

const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAY";
const RUNTIME: &str = "spiffe://magnet.local/agent-runtime";

/// The fixture behind the served service: its lifecycle, fake daemon and queued clears.
struct Fx {
    f: Fixture,
    lifecycle: Arc<Lifecycle>,
    desktops: Arc<FakeDesktopDriver>,
    clears: Arc<MemScratchClears>,
}

async fn serve() -> Env<Fx> {
    let f = Fixture::new();
    f.store.add_agent(OTHER_USER, OTHER_AGENT);
    let desktops = Arc::new(FakeDesktopDriver::new());
    let clears = Arc::new(MemScratchClears::new());
    let lifecycle = Lifecycle::new(
        f.store.clone(),
        f.driver.clone(),
        f.clock.clone(),
        "img-1".into(),
    )
    .with_settings(f.store.clone())
    .with_desktops(desktops.clone())
    .with_scratch_clears(clears.clone());
    let lifecycle = Arc::new(lifecycle);
    let service = ComputerService::new(lifecycle.clone());
    let fx = Fx {
        f,
        lifecycle,
        desktops,
        clears,
    };
    spawn(service, fx).await
}

fn request(user_id: &str, agent_id: &str, task_id: &str) -> ClearTaskScratchRequest {
    ClearTaskScratchRequest {
        user_id: user_id.into(),
        agent_id: agent_id.into(),
        task_id: task_id.into(),
    }
}

/// What `ClearTaskScratch` of `AGENT`'s `TASK` answers the caller `uri`.
async fn clear(env: &Env<Fx>, uri: &str) -> Result<ScratchClearOutcome, Status> {
    let answer = env
        .client(uri)
        .clear_task_scratch(request(USER, AGENT, TASK))
        .await?;
    Ok(answer.into_inner().outcome())
}

/// How many clears the fake daemon was asked for.
fn daemon_clears(fx: &Fx) -> usize {
    let calls = fx.desktops.calls().into_iter();
    calls.filter(|c| c.op == "clear_task_scratch").count()
}

/// The clear of `AGENT`'s `TASK` queued for `vm_id`.
fn queued(vm_id: &str) -> ScratchClear {
    ScratchClear {
        user_id: USER.into(),
        vm_id: vm_id.into(),
        agent_id: AGENT.into(),
        task_id: TASK.into(),
    }
}

/// `USER`'s shared VM, PAUSED.
async fn sleeping(fx: &Fx) -> String {
    fx.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    let vm = fx.lifecycle.sleep(&shared(USER)).await.unwrap();
    assert_eq!(vm.state, VmState::Paused);
    vm.id
}

#[tokio::test]
async fn only_the_agent_runtime_gets_past_the_caller_check() {
    let env = serve().await;
    for uri in [
        "spiffe://magnet.local/platform-api",
        "spiffe://magnet.local/agent-worker",
        "spiffe://magnet.local/vm/01ARZ3NDEKTSV4RRFFQ69G5FAX",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ] {
        let status = clear(&env, uri).await.unwrap_err();
        assert_eq!(status.code(), Code::PermissionDenied, "{uri}");
    }
    assert_eq!(env.fixture.f.store.rows(), Vec::<VmRow>::new());
    assert_eq!(env.fixture.clears.rows(), Vec::<ScratchClear>::new());
}

#[tokio::test]
async fn ids_that_are_not_ulids_and_another_user_s_agent_are_refused() {
    let env = serve().await;
    let mut c = env.client(RUNTIME);
    let lower = TASK.to_ascii_lowercase();
    for (user, agent, task) in [
        (USER, AGENT, "../scratch"),
        (USER, AGENT, lower.as_str()),
        (USER, AGENT, ""),
        (USER, "nope", TASK),
        ("nope", AGENT, TASK),
    ] {
        let status = c.clear_task_scratch(request(user, agent, task)).await;
        assert_eq!(status.unwrap_err().code(), Code::InvalidArgument, "{task}");
    }
    let status = c.clear_task_scratch(request(USER, OTHER_AGENT, TASK)).await;
    let status = status.unwrap_err();
    assert_eq!(
        (status.code(), status.message()),
        (Code::PermissionDenied, "agent_not_owned")
    );
    assert_eq!(env.fixture.clears.rows(), Vec::<ScratchClear>::new());
}

#[tokio::test]
async fn an_agent_with_no_vm_has_nothing_to_clear_and_gets_none() {
    let env = serve().await;
    assert_eq!(
        clear(&env, RUNTIME).await.unwrap(),
        ScratchClearOutcome::NoVm
    );
    assert_eq!(env.fixture.f.store.rows(), Vec::<VmRow>::new());
    assert_eq!(env.fixture.clears.rows(), Vec::<ScratchClear>::new());
}

#[tokio::test]
async fn a_running_vm_s_daemon_clears_at_once_and_nothing_stays_queued() {
    let env = serve().await;
    let fx = &env.fixture;
    fx.lifecycle.ensure_running(&shared(USER)).await.unwrap();

    assert_eq!(
        clear(&env, RUNTIME).await.unwrap(),
        ScratchClearOutcome::Cleared
    );
    assert_eq!(daemon_clears(fx), 1);
    assert_eq!(fx.clears.rows(), Vec::<ScratchClear>::new());
}

#[tokio::test]
async fn a_sleeping_vm_is_not_woken_and_gets_the_clear_when_it_next_runs() {
    let env = serve().await;
    let fx = &env.fixture;
    let vm_id = sleeping(fx).await;

    assert_eq!(
        clear(&env, RUNTIME).await.unwrap(),
        ScratchClearOutcome::Queued
    );
    assert_eq!(
        clear(&env, RUNTIME).await.unwrap(),
        ScratchClearOutcome::Queued
    );
    assert_eq!(fx.f.store.rows()[0].state, VmState::Paused);
    assert_eq!(
        (daemon_clears(fx), fx.clears.rows()),
        (0, vec![queued(&vm_id)])
    );

    fx.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    fx.lifecycle.scratch_clears_delivered().await;
    assert_eq!(daemon_clears(fx), 1);
    assert_eq!(fx.clears.rows(), Vec::<ScratchClear>::new());
}

#[tokio::test]
async fn a_daemon_that_fails_never_holds_up_the_wake_and_the_clear_is_kept() {
    let env = serve().await;
    let fx = &env.fixture;
    let vm_id = sleeping(fx).await;
    clear(&env, RUNTIME).await.unwrap();
    // As a daemon image without the RPC answers: an error.
    fx.desktops.fail_on("clear_task_scratch");

    let woke = fx.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    fx.lifecycle.scratch_clears_delivered().await;
    assert_eq!(woke.state, VmState::Running);
    assert_eq!(
        (daemon_clears(fx), fx.clears.rows()),
        (1, vec![queued(&vm_id)])
    );

    assert_eq!(
        clear(&env, RUNTIME).await.unwrap(),
        ScratchClearOutcome::Queued
    );
    assert_eq!(fx.clears.rows(), [queued(&vm_id)]);
}

#[tokio::test]
async fn a_folder_the_daemon_refuses_is_reported_and_forgotten() {
    let env = serve().await;
    let fx = &env.fixture;
    fx.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    fx.desktops.fail_on("scratch_refused");

    let status = clear(&env, RUNTIME).await.unwrap_err();
    assert_eq!(
        (status.code(), status.message()),
        (Code::FailedPrecondition, "scratch_refused")
    );
    assert_eq!(fx.clears.rows(), Vec::<ScratchClear>::new());
}

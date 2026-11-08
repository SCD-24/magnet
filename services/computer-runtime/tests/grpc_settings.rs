//! `GetComputerSettings` over a real mTLS gRPC channel: only the Platform API gets the
//! daemon-backed `programs_running`; any other caller's read neither dials the daemon nor writes.
//! `UpdateComputerSettings` never dials the daemon, and a committed save always answers.
mod common;

use common::grpc::{ensure, serve_actions, update, AGENT2};
use common::{AGENT, T0, USER};
use computer_runtime::programs::ProgramStore;
use guard_proto::computer::v1::{GetComputerSettingsRequest, UpdateComputerSettingsRequest};

const ASKED: &str = "has_running_programs";

type ActionsEnv = common::grpc::Env<common::actions::Env<common::Fixture>>;

/// How many times the daemon was asked about programs.
fn asked(e: &ActionsEnv) -> usize {
    let calls = e.fixture.desktops.calls();
    calls.iter().filter(|c| c.op == ASKED).count()
}

fn get_settings() -> GetComputerSettingsRequest {
    GetComputerSettingsRequest {
        user_id: USER.into(),
        agent_id: AGENT.into(),
    }
}

#[tokio::test]
async fn only_the_platform_api_has_the_daemon_asked_about_programs() {
    let env = serve_actions(None).await;
    let mut api = env.client("spiffe://magnet.local/platform-api");
    let mut rt = env.client("spiffe://magnet.local/agent-runtime");
    let vm_id = api
        .ensure_running(ensure(USER, AGENT))
        .await
        .unwrap()
        .into_inner()
        .vm_id;
    let vm = env.fixture.f.store.rows().remove(0);
    let programs = &env.fixture.programs;
    programs.record_owner(&vm, AGENT, T0, T0).await.unwrap();
    programs.end_start(&vm, AGENT).await.unwrap();

    let got = rt.get_computer_settings(get_settings()).await.unwrap();
    let got = got.into_inner();
    assert_eq!((got.agents_on_vm, got.programs_running), (1, false));
    assert_eq!(asked(&env), 0, "the Agent Runtime's read dials no daemon");
    assert_eq!(
        programs.owners(&vm).await.unwrap().len(),
        1,
        "no row dropped"
    );

    env.fixture.desktops.run_program(&vm_id, AGENT, "web");
    let got = api.get_computer_settings(get_settings()).await.unwrap();
    assert!(got.into_inner().programs_running);
    assert_eq!(asked(&env), 1);
}

/// A save that committed answers the saved settings: the daemon is not asked (the GET says whether
/// programs run), and a view that cannot be read leaves out what it would add.
#[tokio::test]
async fn a_committed_save_answers_its_settings_without_the_daemon_or_the_view() {
    let env = serve_actions(None).await;
    let mut api = env.client("spiffe://magnet.local/platform-api");
    let vm_id = api
        .ensure_running(ensure(USER, AGENT))
        .await
        .unwrap()
        .into_inner()
        .vm_id;
    let vm = env.fixture.f.store.rows().remove(0);
    let programs = &env.fixture.programs;
    programs.record_owner(&vm, AGENT, T0, T0).await.unwrap();
    programs.end_start(&vm, AGENT).await.unwrap();
    env.fixture.desktops.run_program(&vm_id, AGENT, "web");

    let saved = api
        .update_computer_settings(update(USER, AGENT, (false, false), 0))
        .await
        .unwrap()
        .into_inner();
    assert_eq!((saved.version, saved.agents_on_vm), (1, 1));
    assert!(!saved.programs_running);
    assert_eq!(asked(&env), 0, "the save dials no daemon");

    programs.fail_owners(true);
    let saved = api
        .update_computer_settings(update(USER, AGENT, (false, false), 1))
        .await
        .unwrap()
        .into_inner();
    assert_eq!((saved.version, saved.agents_on_vm), (2, 0));
    assert!(!saved.programs_running);
}

/// `root_enabled` is off by default, saved per agent, and a save that omits it clears it.
#[tokio::test]
async fn root_enabled_round_trips_per_agent_and_a_save_replaces_it() {
    let env = serve_actions(None).await;
    let mut api = env.client("spiffe://magnet.local/platform-api");
    let root = |on, expected_version| UpdateComputerSettingsRequest {
        root_enabled: on,
        ..update(USER, AGENT, (false, false), expected_version)
    };
    let get = |agent: &str| GetComputerSettingsRequest {
        agent_id: agent.into(),
        ..get_settings()
    };
    let got = api.get_computer_settings(get(AGENT)).await.unwrap();
    assert!(!got.into_inner().root_enabled);

    let saved = api.update_computer_settings(root(true, 0)).await.unwrap();
    assert!(saved.into_inner().root_enabled);
    let got = api.get_computer_settings(get(AGENT)).await.unwrap();
    assert!(got.into_inner().root_enabled);
    let other = api.get_computer_settings(get(AGENT2)).await.unwrap();
    assert!(!other.into_inner().root_enabled, "per agent");

    let cleared = api.update_computer_settings(root(false, 1)).await.unwrap();
    assert!(!cleared.into_inner().root_enabled);
    let got = api.get_computer_settings(get(AGENT)).await.unwrap();
    assert!(!got.into_inner().root_enabled);
}

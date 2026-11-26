//! The `Computer` service over a real mTLS gRPC channel (in-memory store and driver).
mod common;

use common::grpc::{ensure, serve, status, update, AGENT2, OTHER_AGENT, OTHER_USER};
use common::{AGENT, USER};
use computer_runtime::machine::VmKind as RowKind;
use guard_proto::computer::v1::{
    ComputerSettings, GetComputerSettingsRequest, ResetRequest, RestartToApplyRequest, RestorePath,
    SleepRequest, UpdateComputerSettingsRequest, VmKind, VmState,
};
use tonic::Code;

/// An agent nobody owns.
const STRANGER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

fn sleep(agent: &str) -> SleepRequest {
    SleepRequest {
        user_id: USER.into(),
        agent_id: agent.into(),
    }
}

fn get_settings(user: &str, agent: &str) -> GetComputerSettingsRequest {
    GetComputerSettingsRequest {
        user_id: user.into(),
        agent_id: agent.into(),
    }
}

#[tokio::test]
async fn platform_api_and_agent_runtime_drive_the_lifecycle() {
    let env = serve().await;
    let mut api = env.api();
    let mut rt = env.client("spiffe://magnet.local/agent-runtime");

    let ensured = api
        .ensure_running(ensure(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(ensured.state, VmState::Running as i32);
    assert_eq!(ensured.eta_seconds, 0);
    assert_eq!(ensured.version, 2);

    let st = rt
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(st.vm_id, ensured.vm_id);
    assert_eq!(st.kind, VmKind::Shared as i32);
    assert_eq!(st.restore_path, RestorePath::None as i32);
    assert!(st.shared_enabled, "a shared VM always has /shared");

    let slept = rt.sleep(sleep(AGENT)).await.unwrap().into_inner();
    assert_eq!(slept.state, VmState::Paused as i32);
    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(st.restore_path, RestorePath::Resume as i32);
    assert!(st.eta_seconds > 0);

    let reset = api
        .reset(ResetRequest {
            user_id: USER.into(),
            agent_id: AGENT.into(),
        })
        .await
        .unwrap()
        .into_inner();
    assert_eq!(reset.state, VmState::Running as i32);
    assert_eq!(env.fixture.driver.count("reset"), 1);
}

#[tokio::test]
async fn eta_follows_the_restore_path() {
    let env = serve().await;
    let mut api = env.api();
    api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    api.sleep(sleep(AGENT)).await.unwrap();
    let paused = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    api.sleep(sleep(AGENT)).await.unwrap();
    let hibernated = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(hibernated.restore_path, RestorePath::Restore as i32);
    assert!(hibernated.eta_seconds > paused.eta_seconds);
}

#[tokio::test]
async fn other_callers_get_permission_denied_on_every_rpc() {
    let env = serve().await;
    for uri in [
        "spiffe://magnet.local/egress-proxy",
        "spiffe://magnet.local/policy-guard",
        "spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAW",
    ] {
        let mut c = env.client(uri);
        let codes = [
            c.ensure_running(ensure(USER, AGENT))
                .await
                .unwrap_err()
                .code(),
            c.get_status(status(USER, AGENT)).await.unwrap_err().code(),
            c.sleep(sleep(AGENT)).await.unwrap_err().code(),
            c.reset(ResetRequest {
                user_id: USER.into(),
                agent_id: AGENT.into(),
            })
            .await
            .unwrap_err()
            .code(),
            c.get_computer_settings(get_settings(USER, AGENT))
                .await
                .unwrap_err()
                .code(),
            c.update_computer_settings(update(USER, AGENT, (true, false), 0))
                .await
                .unwrap_err()
                .code(),
        ];
        assert_eq!(codes, [Code::PermissionDenied; 6], "{uri}");
    }
    assert_eq!(env.fixture.store.rows(), vec![]);
    assert_eq!(env.fixture.store.settings_events(), vec![]);
    assert_eq!(env.fixture.driver.calls().len(), 0);
}

#[tokio::test]
async fn errors_map_to_grpc_codes() {
    let env = serve().await;
    let mut api = env.api();
    let missing = api.get_status(status(USER, AGENT)).await.unwrap_err();
    assert_eq!(missing.code(), Code::NotFound);

    for bad in [
        ensure(USER, ""),
        ensure(USER, "nope"),
        ensure("nope", AGENT),
    ] {
        let err = api.ensure_running(bad).await.unwrap_err();
        assert_eq!(err.code(), Code::InvalidArgument);
    }
    let err = api
        .get_computer_settings(get_settings(USER, ""))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    let err = api
        .update_computer_settings(update(USER, AGENT, (true, false), -1))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);

    api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    api.sleep(sleep(AGENT)).await.unwrap();
    api.sleep(sleep(AGENT)).await.unwrap();
    let illegal = api.sleep(sleep(AGENT)).await.unwrap_err();
    assert_eq!(illegal.code(), Code::FailedPrecondition);
}

/// `authorize` lets the Platform API and the Agent Runtime through; only the Platform API may save
/// settings or restart a VM.
#[tokio::test]
async fn only_the_platform_api_may_save_settings_or_restart_a_vm() {
    let env = serve().await;
    let restart = || RestartToApplyRequest {
        user_id: USER.into(),
        agent_id: AGENT.into(),
        confirm_stop_programs: true,
        fresh_system_disk: false,
    };
    for uri in [
        "spiffe://magnet.local/agent-worker",
        "spiffe://magnet.local/agent-runtime",
    ] {
        let mut c = env.client(uri);
        let saved = c
            .update_computer_settings(update(USER, AGENT, (true, false), 0))
            .await
            .unwrap_err();
        // The root switch is the one the Platform API guards with a step-up: a caller that
        // reaches this RPC directly must not skip that check (#948).
        let rooted = c
            .update_computer_settings(UpdateComputerSettingsRequest {
                root_enabled: true,
                ..update(USER, AGENT, (false, false), 0)
            })
            .await
            .unwrap_err();
        let restarted = c.restart_to_apply(restart()).await.unwrap_err();
        for refused in [saved, rooted, restarted] {
            assert_eq!(
                (refused.code(), refused.message()),
                (Code::PermissionDenied, "caller_not_allowed"),
                "{uri}"
            );
        }
    }
    assert_eq!(env.fixture.store.settings_events(), vec![]);

    let refused = env.api().restart_to_apply(restart()).await.unwrap_err();
    assert_eq!(refused.code(), Code::NotFound, "past the caller check");
    assert_eq!(env.fixture.driver.calls().len(), 0);
}

#[tokio::test]
async fn a_saved_size_comes_back_with_the_limits_and_a_refused_one_says_why() {
    let env = serve().await;
    let mut api = env.api();
    let saved = api
        .update_computer_settings(UpdateComputerSettingsRequest {
            vcpus: Some(4),
            workspace_gib: Some(20),
            ..update(USER, AGENT, (true, false), 0)
        })
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        (saved.vcpus, saved.mem_mib, saved.workspace_gib),
        (Some(4), None, Some(20))
    );
    assert_eq!((saved.max_vcpus, saved.default_vcpus), (8, 2));
    assert_eq!(saved.size_failure_reason, None);

    api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    let got = api
        .get_computer_settings(get_settings(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        (
            got.booted_vcpus,
            got.booted_mem_mib,
            got.booted_workspace_gib
        ),
        (Some(4), Some(2048), Some(20))
    );
    assert_eq!((got.agents_on_vm, got.programs_running), (1, false));

    let refused = api
        .update_computer_settings(UpdateComputerSettingsRequest {
            vcpus: Some(9),
            ..update(USER, AGENT, (true, false), 1)
        })
        .await
        .unwrap_err();
    assert_eq!(
        (refused.code(), refused.message()),
        (Code::InvalidArgument, "size_above_cap")
    );

    let restarted = api
        .restart_to_apply(RestartToApplyRequest {
            user_id: USER.into(),
            agent_id: AGENT.into(),
            confirm_stop_programs: false,
            fresh_system_disk: false,
        })
        .await
        .unwrap()
        .into_inner();
    assert_eq!(restarted.vm_id, got_vm_id(&env));
    assert_eq!(
        restarted.state,
        VmState::Starting as i32,
        "answered once claimed"
    );
}

fn got_vm_id(env: &common::grpc::Env) -> String {
    env.fixture.store.rows()[0].id.clone()
}

#[tokio::test]
async fn an_agent_that_never_saved_settings_gets_the_users_shared_vm() {
    let env = serve().await;
    let mut api = env.api();
    let defaults = api
        .get_computer_settings(get_settings(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        defaults,
        ComputerSettings {
            isolated: false,
            shared_enabled: false,
            version: 0,
            default_vcpus: 2,
            default_mem_mib: 2048,
            default_workspace_gib: 10,
            max_vcpus: 8,
            max_mem_mib: 16_384,
            max_workspace_gib: 100,
            ..ComputerSettings::default()
        }
    );
    let a = api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    let b = api.ensure_running(ensure(USER, AGENT2)).await.unwrap();
    assert_eq!(a.into_inner().vm_id, b.into_inner().vm_id, "one shared VM");
    let rows = env.fixture.store.rows();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (rows[0].kind, rows[0].agent_id.clone()),
        (RowKind::Shared, None)
    );
    let st = api
        .get_status(status(USER, AGENT2))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(st.kind, VmKind::Shared as i32);
    assert_eq!(st.agent_id, "");
}

#[tokio::test]
async fn isolated_settings_place_the_agent_in_a_vm_of_its_own() {
    let env = serve().await;
    let mut api = env.api();
    let saved = api
        .update_computer_settings(update(USER, AGENT, (true, false), 0))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        (saved.isolated, saved.shared_enabled, saved.version),
        (true, false, 1)
    );
    let iso = api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    let shared = api.ensure_running(ensure(USER, AGENT2)).await.unwrap();
    assert_ne!(iso.into_inner().vm_id, shared.into_inner().vm_id);

    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(st.kind, VmKind::Isolated as i32);
    assert_eq!(st.agent_id, AGENT);
    assert!(
        !st.shared_enabled,
        "an isolated VM has no /shared by default"
    );
    assert_eq!(env.fixture.store.rows().len(), 2);
}

#[tokio::test]
async fn an_isolated_vm_has_shared_only_while_the_settings_say_so() {
    let env = serve().await;
    let mut api = env.api();
    api.update_computer_settings(update(USER, AGENT, (true, true), 0))
        .await
        .unwrap();
    api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert!(st.shared_enabled);

    // Turning it off is honoured at once, without a wake.
    api.update_computer_settings(update(USER, AGENT, (true, false), 1))
        .await
        .unwrap();
    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert!(!st.shared_enabled, "live setting, no wake needed");
    api.sleep(sleep(AGENT)).await.unwrap();
    api.ensure_running(ensure(USER, AGENT)).await.unwrap();
    let st = api
        .get_status(status(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(st.kind, VmKind::Isolated as i32);
    assert!(!st.shared_enabled, "applied on wake");
}

#[tokio::test]
async fn saving_settings_is_versioned_and_audited() {
    let env = serve().await;
    let mut api = env.api();
    let first = api
        .update_computer_settings(update(USER, AGENT, (true, false), 0))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(first.version, 1);
    for stale in [0, 2] {
        let err = api
            .update_computer_settings(update(USER, AGENT, (false, false), stale))
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::Aborted, "expected_version {stale}");
        assert_eq!(err.message(), "version_conflict");
    }
    let current = api
        .get_computer_settings(get_settings(USER, AGENT))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(current, first, "a refused save changes nothing");
    let second = api
        .update_computer_settings(update(USER, AGENT, (false, true), 1))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(
        (second.isolated, second.shared_enabled, second.version),
        (false, true, 2)
    );

    let events = env.fixture.store.settings_events();
    assert_eq!(events.len(), 2, "one event per saved change");
    assert_eq!(events[1].agent_id, AGENT);
    assert_eq!(events[1].settings.version, 2);
}

#[tokio::test]
async fn callers_cannot_override_or_borrow_placement() {
    let env = serve().await;
    let mut api = env.api();
    // A user cannot save settings for an agent they do not own...
    for (user, agent) in [(USER, STRANGER), (USER, OTHER_AGENT), (OTHER_USER, AGENT)] {
        let err = api
            .update_computer_settings(update(user, agent, (true, true), 0))
            .await
            .unwrap_err();
        assert_eq!(err.code(), Code::PermissionDenied, "{user} {agent}");
    }
    assert_eq!(env.fixture.store.settings_events(), vec![]);

    // ...so another user's isolated agent cannot pull this user's desktop out of the shared VM.
    api.update_computer_settings(update(OTHER_USER, OTHER_AGENT, (true, true), 0))
        .await
        .unwrap();
    let borrowed = api
        .get_computer_settings(get_settings(USER, OTHER_AGENT))
        .await
        .unwrap()
        .into_inner();
    assert!(!borrowed.isolated, "settings are scoped to the user");
    api.ensure_running(ensure(USER, OTHER_AGENT)).await.unwrap();
    let rows = env.fixture.store.rows();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (rows[0].user_id.as_str(), rows[0].kind),
        (USER, RowKind::Shared)
    );
}

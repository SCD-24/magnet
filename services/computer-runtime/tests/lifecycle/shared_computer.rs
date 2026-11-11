//! `GetSharedComputer`: the user's shared VM, its agents, its programs and the shared agents
//! with root, read without waking or creating it.

use computer_runtime::machine::VmState;
use computer_runtime::programs::ProgramStore;
use computer_runtime::settings::Change;
use computer_runtime::store::VmStore;

use crate::common::actions::{env, Env};
use crate::common::{shared, Fixture, AGENT, T0, USER};

const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB0";
const ISOLATED_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB2";
const NO_ROOT_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB3";
const OTHER_USER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FB1";

/// Saves the settings of `agent` of `user`, which the store learns it owns.
async fn save(e: &Env<Fixture>, user: &str, agent: &str, isolated: bool, root_enabled: bool) {
    e.f.store.add_agent(user, agent);
    let change = Change {
        isolated,
        root_enabled,
        ..Change::default()
    };
    e.lifecycle
        .update_settings(user, agent, &change)
        .await
        .unwrap();
}

/// The user's shared VM as stored now.
async fn stored(e: &Env<Fixture>) -> computer_runtime::store::VmRow {
    e.f.store.get(&shared(USER)).await.unwrap().unwrap()
}

#[tokio::test]
async fn no_shared_vm_reads_as_empty_and_creates_none() {
    let e = env();
    save(&e, USER, AGENT, false, true).await;
    let view = e.lifecycle.shared_computer(USER).await.unwrap();
    assert_eq!(view.vm, None);
    assert!(view.agents.is_empty() && view.root_agents.is_empty());
    assert!(!view.programs_running);
    assert!(e.f.store.rows().is_empty(), "no VM was created");
    assert_eq!(e.f.driver.calls().len(), 0, "no driver call");
}

#[tokio::test]
async fn the_shared_vm_reports_its_state_agents_and_programs() {
    let e = env();
    let vm = e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    e.f.store.open_desktop(&vm, AGENT).await.unwrap();
    e.programs
        .record_owner(&vm, OTHER_AGENT, T0, T0)
        .await
        .unwrap();
    e.programs.end_start(&vm, OTHER_AGENT).await.unwrap();
    e.desktops.run_program(&vm.id, OTHER_AGENT, "web");
    let view = e.lifecycle.shared_computer(USER).await.unwrap();
    let row = view.vm.unwrap();
    assert_eq!((row.id, row.state), (vm.id, VmState::Running));
    assert_eq!(
        view.agents.into_iter().collect::<Vec<_>>(),
        [AGENT, OTHER_AGENT]
    );
    assert!(view.programs_running);
}

#[tokio::test]
async fn root_agents_are_the_users_shared_agents_with_root_on_the_vm_or_not() {
    let e = env();
    e.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    save(&e, USER, AGENT, false, true).await;
    save(&e, USER, OTHER_AGENT, false, true).await;
    save(&e, USER, ISOLATED_AGENT, true, true).await;
    save(&e, USER, NO_ROOT_AGENT, false, false).await;
    save(&e, OTHER_USER, OTHER_AGENT, false, true).await;
    let view = e.lifecycle.shared_computer(USER).await.unwrap();
    assert!(view.agents.is_empty(), "no agent is on the VM yet");
    assert!(!view.programs_running);
    assert_eq!(view.root_agents, [AGENT, OTHER_AGENT]);
}

#[tokio::test]
async fn a_sleeping_shared_vm_is_read_without_waking_it() {
    let e = env();
    let key = shared(USER);
    e.lifecycle.ensure_running(&key).await.unwrap();
    e.lifecycle.sleep(&key).await.unwrap();
    for asleep in [VmState::Paused, VmState::Hibernated] {
        let before = stored(&e).await;
        assert_eq!(before.state, asleep);
        let calls = e.f.driver.calls();
        let view = e.lifecycle.shared_computer(USER).await.unwrap();
        assert_eq!(view.vm.as_ref(), Some(&before));
        assert_eq!(stored(&e).await, before, "unchanged");
        assert_eq!(e.f.driver.calls(), calls, "no driver call");
        if asleep == VmState::Paused {
            e.lifecycle.sleep(&key).await.unwrap();
        }
    }
}

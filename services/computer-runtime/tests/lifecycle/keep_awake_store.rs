//! The in-memory keep-awake store: the shared store behaviour, the events it records and its
//! failure knobs.

use computer_runtime::keep_awake::{KeepAwakeStore, MemKeepAwake};
use computer_runtime::store::VmRow;

use crate::common::keep_awake::{behaves_as_a_keep_awake_store, row, ASKED_AT};
use crate::common::{shared, Fixture, AGENT, USER};

/// A second agent of `USER`, sorting after `AGENT`.
const OTHER_AGENT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
/// The task of every row.
const TASK: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAY";

/// A store over a fixture with `USER`'s shared VM RUNNING.
async fn running() -> (MemKeepAwake, VmRow) {
    let f = Fixture::new();
    let vm = f.lifecycle.ensure_running(&shared(USER)).await.unwrap();
    (MemKeepAwake::new(f.store.clone()), vm)
}

#[tokio::test]
async fn the_memory_store_behaves_as_a_keep_awake_store_and_records_each_ask() {
    let (store, vm) = running().await;
    behaves_as_a_keep_awake_store(&store, &vm, (AGENT, OTHER_AGENT), TASK).await;
    let events = store.events();
    assert_eq!(events.len(), 2);
    assert!(events
        .iter()
        .all(|e| e.notified_at == ASKED_AT && e.name == "web"));
}

#[tokio::test]
async fn failed_writes_and_reads_change_nothing() {
    let (store, vm) = running().await;
    let web = row(&vm, AGENT, "web", TASK);
    store.put_keep_awake(&web).await.unwrap();

    store.fail_writes(true);
    assert!(store
        .put_keep_awake(&row(&vm, AGENT, "api", TASK))
        .await
        .is_err());
    assert!(store
        .drop_keep_awake(USER, &vm.id, AGENT, "web")
        .await
        .is_err());
    assert!(store
        .drop_agent_keep_awake(USER, &vm.id, AGENT)
        .await
        .is_err());
    assert!(store.clear_vm_keep_awake(&vm).await.is_err());
    store.fail_writes(false);
    assert_eq!(store.rows(), std::slice::from_ref(&web));

    store.fail_events(true);
    assert!(store.mark_check_due(&web, ASKED_AT).await.is_err());
    assert_eq!(store.rows()[0].notified_at, 0, "the next scan asks again");
    assert_eq!(store.events(), []);

    store.fail_rows(true);
    assert!(store.keep_awake_rows(&vm).await.is_err());
}

#[tokio::test]
async fn another_users_rows_are_neither_listed_nor_dropped() {
    let (store, vm) = running().await;
    let theirs = row(&vm, AGENT, "web", TASK);
    store.put_keep_awake(&theirs).await.unwrap();
    let other = VmRow {
        user_id: AGENT.into(),
        ..vm.clone()
    };
    assert_eq!(store.keep_awake_rows(&other).await.unwrap(), []);
    store
        .drop_keep_awake(AGENT, &vm.id, AGENT, "web")
        .await
        .unwrap();
    store
        .drop_agent_keep_awake(AGENT, &vm.id, AGENT)
        .await
        .unwrap();
    assert_eq!(store.rows(), [theirs]);
}

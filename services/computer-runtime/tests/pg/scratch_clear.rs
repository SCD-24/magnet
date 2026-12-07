//! Queued task scratch clears against Postgres (migration 0318): one row per agent's task, listed
//! per VM oldest first, removed once delivered, and invisible to another user.

use computer_runtime::store::{ScratchClear, ScratchClearStore, VmRow};

use crate::common::pg::{env, seed, ulid, vms_undisturbed, Env};
use crate::common::shared;

/// A seeded user's RUNNING shared VM; returns `(user, agent, vm)`.
async fn running(e: &Env) -> (String, String, VmRow) {
    let (user, agent) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    (user, agent, vm)
}

fn clear(vm: &VmRow, agent: &str, task: &str) -> ScratchClear {
    ScratchClear {
        user_id: vm.user_id.clone(),
        vm_id: vm.id.clone(),
        agent_id: agent.into(),
        task_id: task.into(),
    }
}

async fn pending(e: &Env, user: &str, vm: &VmRow) -> Vec<ScratchClear> {
    e.store
        .pending_scratch_clears(user, &vm.id, 100)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_clear_is_owed_once_listed_oldest_first_and_removed() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent, vm) = running(&e).await;
    let (first, second) = (clear(&vm, &agent, &ulid()), clear(&vm, &agent, &ulid()));

    e.store.queue_scratch_clear(&first).await.unwrap();
    e.store.queue_scratch_clear(&second).await.unwrap();
    e.store.queue_scratch_clear(&first).await.unwrap();
    assert_eq!(
        pending(&e, &user, &vm).await,
        [first.clone(), second.clone()]
    );
    assert_eq!(
        e.store
            .pending_scratch_clears(&user, &vm.id, 1)
            .await
            .unwrap(),
        std::slice::from_ref(&first)
    );

    for _ in 0..2 {
        let forget = e.store.remove_scratch_clear(&user, &agent, &first.task_id);
        forget.await.unwrap();
    }
    assert_eq!(pending(&e, &user, &vm).await, [second]);
}

#[tokio::test]
async fn another_user_neither_sees_nor_removes_a_clear() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent, vm) = running(&e).await;
    let (other, _) = seed(&e.admin).await;
    let owed = clear(&vm, &agent, &ulid());
    e.store.queue_scratch_clear(&owed).await.unwrap();

    assert_eq!(pending(&e, &other, &vm).await, Vec::<ScratchClear>::new());
    let forget = e.store.remove_scratch_clear(&other, &agent, &owed.task_id);
    forget.await.unwrap();
    assert_eq!(pending(&e, &user, &vm).await, [owed]);
}

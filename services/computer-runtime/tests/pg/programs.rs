//! Program owners against Postgres: 0102's grants, 0102/0269's owner facts and the idle loop.

use computer_runtime::clock::Clock;
use computer_runtime::config::IdleTimers;
use computer_runtime::machine::{DeleteReason, VmState};
use computer_runtime::pg::PgStore;
use computer_runtime::programs::ProgramStore;
use computer_runtime::store::VmStore;
use sqlx::postgres::PgPool;

use crate::common::pg::{env, seed, sweeping_all_vms, ulid, vms_undisturbed};
use crate::common::{isolated, scoped, shared};

const SERVICE: &str = "computer_service";
const SHOULD_STOP: &str = "SELECT computer.agent_programs_should_stop($1::text)";
const UNFINISHED: &str = "SELECT computer.agent_has_unfinished_task($1::text)";
const SHOULD_STOP_SIG: &str = "computer.agent_programs_should_stop(text)";
const UNFINISHED_SIG: &str = "computer.agent_has_unfinished_task(text)";
const LIST_SIG: &str = "computer.list_program_vms(text, int)";
const HOLDING_SIG: &str = "computer.agent_wake_holding_task(text)";
const UNFINISHED_STATUSES: [&str; 5] = [
    "queued",
    "running",
    "awaiting_approval",
    "awaiting_control",
    "awaiting_delegations",
];
const TIMERS: IdleTimers = IdleTimers {
    pause_after: 600,
    hibernate_after: 7_200,
    archive_after: 2_592_000,
};

/// Whether `role` may read `column` of `table`.
async fn column_grant(pool: &PgPool, role: &str, table: &str, column: &str) -> bool {
    sqlx::query_scalar("SELECT has_column_privilege($1, $2, $3, 'SELECT')")
        .bind(role)
        .bind(table)
        .bind(column)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Whether `role` may execute `function`.
async fn may_execute(pool: &PgPool, role: &str, function: &str) -> bool {
    sqlx::query_scalar("SELECT has_function_privilege($1, $2, 'EXECUTE')")
        .bind(role)
        .bind(function)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The boolean `sql` answers for `agent` as `computer_service` under `user`.
async fn ask(pool: &PgPool, sql: &'static str, user: &str, agent: &str) -> bool {
    let mut tx = scoped(pool, SERVICE, user).await;
    sqlx::query_scalar(sql)
        .bind(agent)
        .fetch_one(&mut *tx)
        .await
        .unwrap()
}

/// The id and status of the task holding `agent`'s due wakes for `user`.
async fn holding(store: &PgStore, user: &str, agent: &str) -> Option<(String, String)> {
    let held = store.wake_holding_task(user, agent).await.unwrap();
    held.map(|t| (t.task_id, t.status))
}

async fn set_agent_status(pool: &PgPool, user: &str, agent: &str, status: &str) {
    let mut tx = scoped(pool, "registry_service", user).await;
    sqlx::query("UPDATE registry.agent SET status = $2 WHERE id = $1::text")
        .bind(agent)
        .bind(status)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

/// A task of `agent` in `status`; returns its id.
pub(crate) async fn add_task(pool: &PgPool, user: &str, agent: &str, status: &str) -> String {
    let id = ulid();
    let mut tx = scoped(pool, "runtime_service", user).await;
    sqlx::query(
        "INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode, \
         delegation_depth) VALUES ($1::text, $2::text, 'g', $3, 'w', $4::text, 'normal', 0)",
    )
    .bind(&id)
    .bind(agent)
    .bind(status)
    .bind(user)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

async fn set_task_status(pool: &PgPool, user: &str, task: &str, status: &str) {
    let mut tx = scoped(pool, "runtime_service", user).await;
    sqlx::query("UPDATE runtime.task SET status = $2 WHERE id = $1::text")
        .bind(task)
        .bind(status)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn computer_service_cannot_read_the_status_and_computer_owner_reads_only_that() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let mut tx = scoped(&e.admin, SERVICE, &user).await;
    let denied = sqlx::query("SELECT status FROM registry.agent")
        .fetch_all(&mut *tx)
        .await
        .unwrap_err();
    let code = denied
        .as_database_error()
        .and_then(sqlx::error::DatabaseError::code);
    assert_eq!(code.as_deref(), Some("42501"), "{denied}");
    drop(tx);

    let agent = "registry.agent";
    assert!(!column_grant(&e.admin, SERVICE, agent, "status").await);
    assert!(column_grant(&e.admin, "computer_owner", agent, "status").await);
    assert!(column_grant(&e.admin, "computer_owner", agent, "id").await);
    for other in ["owner_id", "active_definition_version", "archived_at"] {
        assert!(
            !column_grant(&e.admin, "computer_owner", agent, other).await,
            "{other}"
        );
    }
    let task = "runtime.task";
    assert!(!column_grant(&e.admin, SERVICE, task, "id").await);
    assert!(!column_grant(&e.admin, SERVICE, task, "status").await);
    assert!(!column_grant(&e.admin, SERVICE, task, "owner_agent_id").await);
    assert!(!column_grant(&e.admin, "computer_owner", task, "goal").await);
}

#[tokio::test]
async fn only_computer_service_may_call_the_functions() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    for function in [SHOULD_STOP_SIG, UNFINISHED_SIG, LIST_SIG, HOLDING_SIG] {
        assert!(may_execute(&e.admin, SERVICE, function).await, "{function}");
        for role in ["public", "registry_service", "runtime_service"] {
            let role = if role == "public" {
                "platform_api_reader"
            } else {
                role
            };
            assert!(
                !may_execute(&e.admin, role, function).await,
                "{role} {function}"
            );
        }
    }
}

#[tokio::test]
async fn should_stop_answers_only_a_boolean_and_only_for_the_callers_own_active_agent() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other_user, other_agent) = seed(&e.admin).await;
    let result: String = sqlx::query_scalar("SELECT pg_get_function_result($1::regprocedure)")
        .bind(SHOULD_STOP_SIG)
        .fetch_one(&e.admin)
        .await
        .unwrap();
    assert_eq!(result, "boolean");

    assert!(!ask(&e.admin, SHOULD_STOP, &user, &agent).await);
    set_agent_status(&e.admin, &user, &agent, "paused").await;
    assert!(
        !ask(&e.admin, SHOULD_STOP, &user, &agent).await,
        "paused is not stopped"
    );
    set_agent_status(&e.admin, &user, &agent, "archived").await;
    assert!(ask(&e.admin, SHOULD_STOP, &user, &agent).await);
    set_agent_status(&e.admin, &user, &agent, "active").await;
    assert!(
        ask(&e.admin, SHOULD_STOP, &user, &ulid()).await,
        "missing counts as stop"
    );

    // Another tenant's active agent answers exactly as an id that never existed, so a caller
    // cannot tell them apart and the function cannot list agents.
    let foreign = ask(&e.admin, SHOULD_STOP, &user, &other_agent).await;
    let missing = ask(&e.admin, SHOULD_STOP, &user, &ulid()).await;
    assert_eq!(foreign, missing);
    assert!(!ask(&e.admin, SHOULD_STOP, &other_user, &other_agent).await);
}

#[tokio::test]
async fn should_stop_without_a_tenant_is_an_error_and_never_a_stop() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (_, agent) = seed(&e.admin).await;
    let mut tx = e.admin.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE computer_service")
        .execute(&mut *tx)
        .await
        .unwrap();
    let answer: Result<bool, _> = sqlx::query_scalar(SHOULD_STOP)
        .bind(&agent)
        .fetch_one(&mut *tx)
        .await;
    assert!(answer.is_err(), "{answer:?}");
}

#[tokio::test]
async fn unfinished_counts_five_statuses_and_only_queued_or_running_hold_wakes() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other_user, _) = seed(&e.admin).await;
    assert!(!ask(&e.admin, UNFINISHED, &user, &agent).await);
    let task = add_task(&e.admin, &user, &agent, "completed").await;
    for done in ["completed", "failed", "cancelled"] {
        set_task_status(&e.admin, &user, &task, done).await;
        assert!(!ask(&e.admin, UNFINISHED, &user, &agent).await, "{done}");
        assert_eq!(holding(&e.store, &user, &agent).await, None, "{done}");
    }
    for status in UNFINISHED_STATUSES {
        set_task_status(&e.admin, &user, &task, status).await;
        assert!(ask(&e.admin, UNFINISHED, &user, &agent).await, "{status}");
        assert!(
            !ask(&e.admin, UNFINISHED, &other_user, &agent).await,
            "{status}"
        );
        let holds = ["queued", "running"].contains(&status);
        let expected = holds.then(|| (task.clone(), status.to_string()));
        assert_eq!(holding(&e.store, &user, &agent).await, expected);
        assert_eq!(holding(&e.store, &other_user, &agent).await, None);
    }
    set_task_status(&e.admin, &user, &task, "queued").await; // older, yet running comes first
    let first = add_task(&e.admin, &user, &agent, "running").await;
    let second = add_task(&e.admin, &user, &agent, "running").await;
    let expected = Some((first.min(second), "running".to_string()));
    assert_eq!(holding(&e.store, &user, &agent).await, expected);
}

#[tokio::test]
async fn owners_are_tenant_scoped_marked_forgotten_by_epoch_and_cleared() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (other_user, _) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    e.store.record_owner(&vm, &agent, 0, 0).await.unwrap();
    let read = e.store.owners(&vm).await.unwrap().remove(0);
    assert!(!read.stop_pending);
    assert_eq!(
        e.store.owned_by(&user, &agent).await.unwrap(),
        std::slice::from_ref(&read)
    );
    assert_eq!(e.store.owned_by(&other_user, &agent).await.unwrap(), []);

    e.store.mark_stop(&read).await.unwrap();
    e.store.record_owner(&vm, &agent, 0, 0).await.unwrap();
    let moved = e.store.owners(&vm).await.unwrap().remove(0);
    assert_ne!(moved.epoch, read.epoch);
    assert!(moved.stop_pending, "a start keeps the mark");
    e.store.forget_owner(&read).await.unwrap();
    assert_eq!(
        e.store.owners(&vm).await.unwrap().len(),
        1,
        "a raced stop forgets nothing"
    );
    e.store.forget_owner(&moved).await.unwrap();
    assert_eq!(e.store.owners(&vm).await.unwrap(), []);

    e.store.record_owner(&vm, &agent, 0, 0).await.unwrap();
    e.store.clear_vm(&vm, 0).await.unwrap();
    assert_eq!(e.store.owners(&vm).await.unwrap(), []);
}

#[tokio::test]
async fn open_starts_count_expire_and_outlast_a_cold_boot() {
    const NOW: i64 = 1_000;
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    let read = |until: i64| {
        let (store, vm) = (&e.store, &vm);
        async move {
            let owner = store.owners(vm).await.unwrap().remove(0);
            (owner.starts_open, owner.start_until == until)
        }
    };
    e.store
        .record_owner(&vm, &agent, NOW, NOW + 10)
        .await
        .unwrap();
    assert_eq!(read(NOW + 10).await, (1, true));
    e.store
        .record_owner(&vm, &agent, NOW, NOW + 20)
        .await
        .unwrap();
    assert_eq!(read(NOW + 20).await, (2, true), "two starts both count");
    e.store.end_start(&vm, &agent).await.unwrap();
    let owner = e.store.owners(&vm).await.unwrap().remove(0);
    assert!(owner.start_in_flight(NOW), "the other start is still open");
    assert!(!owner.start_in_flight(NOW + 20), "the mark expires");

    e.store.clear_vm(&vm, NOW).await.unwrap();
    assert_eq!(e.store.owners(&vm).await.unwrap().len(), 1, "it may land");
    let later = NOW + 30;
    e.store
        .record_owner(&vm, &agent, later, later + 10)
        .await
        .unwrap();
    assert_eq!(
        read(later + 10).await,
        (1, true),
        "the expired start is dropped"
    );
    e.store.end_start(&vm, &agent).await.unwrap();
    e.store.end_start(&vm, &agent).await.unwrap();
    assert_eq!(read(later + 10).await, (0, true), "the count stays at zero");
    e.store.clear_vm(&vm, later).await.unwrap();
    assert_eq!(e.store.owners(&vm).await.unwrap(), []);
}

#[tokio::test]
async fn the_scan_lists_only_running_vms_with_an_owner_page_by_page() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let (user_b, agent_b) = seed(&e.admin).await;
    let (user_c, _) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    let vm_b = e.lifecycle.ensure_running(&shared(&user_b)).await.unwrap();
    e.lifecycle.ensure_running(&shared(&user_c)).await.unwrap();
    e.store.record_owner(&vm, &agent, 0, 0).await.unwrap();
    e.store.record_owner(&vm_b, &agent_b, 0, 0).await.unwrap();

    let mut seen = Vec::new();
    let mut after = String::new();
    while let Some(next) = e.store.list_vms(&after, 1).await.unwrap().pop() {
        after.clone_from(&next.id);
        seen.push(next.id);
    }
    assert!(seen.contains(&vm.id) && seen.contains(&vm_b.id), "{seen:?}");
    assert!(seen.windows(2).all(|w| w[0] < w[1]), "{seen:?}");

    e.lifecycle.sleep(&shared(&user)).await.unwrap();
    let all = e.store.list_vms("", 1_000).await.unwrap();
    assert!(
        !all.iter().any(|v| v.id == vm.id),
        "a sleeping VM is not listed"
    );
    assert!(all.iter().any(|v| v.id == vm_b.id));
}

#[tokio::test]
async fn deleting_a_vm_removes_its_owners() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let vm = e
        .lifecycle
        .ensure_running(&isolated(&user, &agent))
        .await
        .unwrap();
    e.store.record_owner(&vm, &agent, 0, 0).await.unwrap();
    e.lifecycle
        .delete_own_computer(&user, &agent, DeleteReason::AgentDeleted)
        .await
        .unwrap();
    assert_eq!(e.store.owned_by(&user, &agent).await.unwrap(), []);
}

#[tokio::test]
async fn the_idle_loop_keeps_a_vm_awake_only_while_the_owners_task_is_unfinished() {
    let _guard = sweeping_all_vms().await;
    let Some(e) = env().await else { return };
    let (user, agent) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    // A start still in flight: the fake daemon runs no program, and this needs no answer from it.
    let until = e.clock.now_secs() + 2 * TIMERS.pause_after;
    e.store.record_owner(&vm, &agent, 0, until).await.unwrap();
    let task = add_task(&e.admin, &user, &agent, "running").await;
    e.clock.advance(TIMERS.pause_after);
    e.lifecycle.idle_tick(&TIMERS).await;
    let row = e.store.get(&shared(&user)).await.unwrap().unwrap();
    assert_eq!(row.state, VmState::Running);

    set_task_status(&e.admin, &user, &task, "completed").await;
    e.lifecycle.idle_tick(&TIMERS).await;
    let row = e.store.get(&shared(&user)).await.unwrap().unwrap();
    assert_eq!(row.state, VmState::Paused);
}

//! Keep-awake rows against Postgres (migration 0137): the shared store behaviour, tenant
//! isolation, the check-due event and its insert rule, and the cascade on VM delete.

use computer_runtime::clock::Clock;
use computer_runtime::desktop::ProgramLogMark;
use computer_runtime::keep_awake::{
    KeepAwakeRow, KeepAwakeStore, AUTO_RENEWED_EVENT, CHECK_DUE_EVENT,
};
use computer_runtime::machine::DeleteReason;
use computer_runtime::store::{VmRow, VmStore};
use serde_json::json;
use sqlx::PgPool;

use crate::common::keep_awake::{behaves_as_a_keep_awake_store, row, ASKED_AT, CHECK_AT};
use crate::common::pg::{env, read_events, seed, ulid, vms_undisturbed, Env};
use crate::common::{scoped, shared};

const SERVICE: &str = "computer_service";
const COUNT_ROWS: &str = "SELECT count(*) FROM computer.program_keep_awake WHERE vm_id = $1::text";
const INSERT_EVENT: &str = "INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, \
     source, trust) VALUES ($1::text, $2, '{}'::jsonb, now(), $3::text, $4, $5)";

/// A seeded user's RUNNING shared VM; returns `(user, agent, vm)`.
async fn running(e: &Env) -> (String, String, VmRow) {
    let (user, agent) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    (user, agent, vm)
}

/// Runs `sql` with binds `binds` as `computer_service` under `user`; the rows it touched, or the
/// SQLSTATE it failed with.
async fn as_service(
    pool: &PgPool,
    user: &str,
    sql: &'static str,
    binds: &[&str],
) -> Result<u64, String> {
    let mut tx = scoped(pool, SERVICE, user).await;
    let mut query = sqlx::query(sql);
    for bind in binds {
        query = query.bind(*bind);
    }
    let done = query.execute(&mut *tx).await;
    tx.rollback().await.unwrap();
    done.map(|r| r.rows_affected()).map_err(|e| {
        let code = e
            .as_database_error()
            .and_then(sqlx::error::DatabaseError::code);
        code.map_or_default(|c| c.to_string())
    })
}

#[tokio::test]
async fn the_postgres_store_behaves_as_a_keep_awake_store() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent, vm) = running(&e).await;
    let other = ulid();
    let (a, b) = if agent < other {
        (agent, other)
    } else {
        (other, agent)
    };
    behaves_as_a_keep_awake_store(&e.store, &vm, (&a, &b), &ulid()).await;
    let asked: Vec<(i64,)> = read_events(
        &e.admin,
        &user,
        "SELECT count(*) FROM event_log.event WHERE type = 'computer.keep_awake_check_due' \
         AND payload->>'vm_id' = $1",
        &vm.id,
    )
    .await;
    assert_eq!(asked, [(3,)]);
}

#[tokio::test]
async fn a_due_check_appends_one_system_event_with_the_contract_payload() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent, vm) = running(&e).await;
    let task = ulid();
    let web = row(&vm, &agent, "web", &task);
    e.store.put_keep_awake(&web).await.unwrap();
    assert!(e.store.mark_check_due(&web, ASKED_AT).await.unwrap());

    let rows: Vec<(serde_json::Value, String)> = read_events(
        &e.admin,
        &user,
        "SELECT payload, user_id::text FROM event_log.event WHERE type = $1 \
         AND source = 'computer-runtime' AND trust = 'system'",
        CHECK_DUE_EVENT,
    )
    .await;
    let expected = json!({
        "vm_id": vm.id, "agent_id": agent, "name": "web", "task_id": task, "check_at": CHECK_AT,
    });
    assert_eq!(rows, [(expected, user)]);
}

#[tokio::test]
async fn a_renewal_appends_one_system_event_even_when_two_scans_race() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent, vm) = running(&e).await;
    let task = ulid();
    let web = KeepAwakeRow {
        minutes: Some(30),
        ..row(&vm, &agent, "web", &task)
    };
    e.store.put_keep_awake(&web).await.unwrap();
    let mark = ProgramLogMark {
        size: 9,
        mtime_ns: 77,
    };
    let (a, b) = tokio::join!(
        e.store.auto_renew(&web, CHECK_AT + 1_800, mark),
        e.store.auto_renew(&web, CHECK_AT + 1_800, mark)
    );
    let renewed = [a.unwrap(), b.unwrap()];
    assert_eq!(renewed.iter().filter(|r| **r).count(), 1, "{renewed:?}");

    let rows: Vec<(serde_json::Value, String)> = read_events(
        &e.admin,
        &user,
        "SELECT payload, user_id::text FROM event_log.event WHERE type = $1 \
         AND source = 'computer-runtime' AND trust = 'system' AND agent_id IS NULL \
         AND task_id IS NULL",
        AUTO_RENEWED_EVENT,
    )
    .await;
    let expected = json!({
        "vm_id": vm.id, "agent_id": agent, "name": "web", "task_id": task,
        "previous_check_at": CHECK_AT, "check_at": CHECK_AT + 1_800, "renewals": 1,
    });
    assert_eq!(rows, [(expected, user)]);
}

#[tokio::test]
async fn another_tenant_can_neither_read_nor_write_the_rows() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, agent, vm) = running(&e).await;
    e.store
        .put_keep_awake(&row(&vm, &agent, "web", &ulid()))
        .await
        .unwrap();
    let (stranger, _) = seed(&e.admin).await;

    let id = vm.id.as_str();
    let mut tx = scoped(&e.admin, SERVICE, &stranger).await;
    let seen: i64 = sqlx::query_scalar(COUNT_ROWS)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(seen, 0);
    let update = "UPDATE computer.program_keep_awake SET check_at = 0 WHERE vm_id = $1::text";
    assert_eq!(as_service(&e.admin, &stranger, update, &[id]).await, Ok(0));
    let delete = "DELETE FROM computer.program_keep_awake WHERE vm_id = $1::text";
    assert_eq!(as_service(&e.admin, &stranger, delete, &[id]).await, Ok(0));
    let insert = "INSERT INTO computer.program_keep_awake \
         (vm_id, agent_id, user_id, name, task_id, check_at) \
         VALUES ($1::text, $2::text, $3::text, 'api', $2::text, 1)";
    let denied = as_service(&e.admin, &stranger, insert, &[id, &agent, &user]).await;
    assert_eq!(denied, Err("42501".into()));
    let mine = VmRow {
        user_id: stranger,
        ..vm.clone()
    };
    assert_eq!(e.store.keep_awake_rows(&mine).await.unwrap(), []);
    assert_eq!(e.store.keep_awake_rows(&vm).await.unwrap().len(), 1);
}

#[tokio::test]
async fn computer_service_may_append_the_check_due_type_only_as_a_system_event() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let insert = |kind: &'static str, source: &'static str, trust: &'static str| {
        let (pool, user) = (e.admin.clone(), user.clone());
        async move {
            as_service(
                &pool,
                &user,
                INSERT_EVENT,
                &[&ulid(), kind, &user, source, trust],
            )
            .await
        }
    };
    for kind in [CHECK_DUE_EVENT, AUTO_RENEWED_EVENT] {
        let ok = insert(kind, "computer-runtime", "system").await;
        assert_eq!(ok, Ok(1), "{kind}");
    }
    for (kind, source, trust) in [
        (CHECK_DUE_EVENT, "computer-runtime", "untrusted"),
        (CHECK_DUE_EVENT, "agent:a1", "system"),
        (AUTO_RENEWED_EVENT, "computer-runtime", "untrusted"),
        (AUTO_RENEWED_EVENT, "agent:a1", "system"),
        ("computer.keep_awake_unlisted", "computer-runtime", "system"),
    ] {
        let denied = insert(kind, source, trust).await;
        assert_eq!(denied, Err("42501".into()), "{kind} {source} {trust}");
    }
}

#[tokio::test]
async fn deleting_the_vm_deletes_its_rows() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (_, agent, vm) = running(&e).await;
    e.store
        .put_keep_awake(&row(&vm, &agent, "web", &ulid()))
        .await
        .unwrap();
    let now = e.clock.now_secs();
    let current = e.store.get(&shared(&vm.user_id)).await.unwrap().unwrap();
    assert!(e
        .store
        .delete_vm(&current, DeleteReason::AgentDeleted, now)
        .await
        .unwrap());
    let mut tx = scoped(&e.admin, SERVICE, &vm.user_id).await;
    let left: i64 = sqlx::query_scalar(COUNT_ROWS)
        .bind(&vm.id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(left, 0);
}

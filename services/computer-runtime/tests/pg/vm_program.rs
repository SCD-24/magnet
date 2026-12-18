//! Restartable programs against Postgres (migration 0158): the upsert that keeps the restart
//! counters, the capped rolling window, tenant isolation, and Policy Guard's read.

use computer_runtime::store::VmRow;
use computer_runtime::vm_programs::{VmProgram, VmProgramStore, RESTART_CAP, RESTART_WINDOW_S};
use serde_json::json;

use crate::common::pg::{env, read_events, seed, ulid, vms_undisturbed, Env};
use crate::common::{scoped, shared};

const COUNT_ROWS: &str = "SELECT count(*) FROM computer.vm_program WHERE vm_id = $1::text";

/// A seeded user's RUNNING shared VM; returns `(agent, vm)`.
async fn running(e: &Env) -> (String, VmRow) {
    let (user, agent) = seed(&e.admin).await;
    let vm = e.lifecycle.ensure_running(&shared(&user)).await.unwrap();
    (agent, vm)
}

fn program(vm: &VmRow, agent: &str, command: &str) -> VmProgram {
    VmProgram {
        vm_id: vm.id.clone(),
        agent_id: agent.into(),
        user_id: vm.user_id.clone(),
        name: "web".into(),
        command: command.into(),
        desktop: true,
        keep_awake_minutes: Some(30),
        args: json!({"args": ["web", command, "desktop"], "keep_awake_minutes": 30}),
        started_by_task_id: ulid(),
        decision_id: Some(ulid()),
        restart_count: 0,
        restarts_window_start: None,
    }
}

/// Rows of `vm` that `role` sees under `user`.
async fn count_as(e: &Env, role: &'static str, user: &str, vm: &VmRow) -> i64 {
    let mut tx = scoped(&e.admin, role, user).await;
    let seen = sqlx::query_scalar(COUNT_ROWS)
        .bind(&vm.id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    seen
}

#[tokio::test]
async fn a_rerecord_replaces_the_spec_and_keeps_the_restart_counters() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (agent, vm) = running(&e).await;
    let now = 1_700_000_000;
    e.store
        .record_program(&program(&vm, &agent, "a"))
        .await
        .unwrap();
    assert!(e.store.bump_restart(&vm, &agent, "web", now).await.unwrap());
    let again = VmProgram {
        decision_id: None,
        ..program(&vm, &agent, "b")
    };
    e.store.record_program(&again).await.unwrap();

    let expected = VmProgram {
        restart_count: 1,
        restarts_window_start: Some(now),
        ..again
    };
    assert_eq!(e.store.list_programs(&vm).await.unwrap(), [expected]);
    e.store.forget_program(&vm, &agent, "web").await.unwrap();
    assert_eq!(e.store.list_programs(&vm).await.unwrap(), []);
}

#[tokio::test]
async fn restarts_are_capped_per_rolling_window() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (agent, vm) = running(&e).await;
    let t0 = 1_700_000_000;
    e.store
        .record_program(&program(&vm, &agent, "a"))
        .await
        .unwrap();
    for i in 0..RESTART_CAP {
        let now = t0 + i64::from(i);
        assert!(e.store.bump_restart(&vm, &agent, "web", now).await.unwrap());
    }
    let late = t0 + RESTART_WINDOW_S - 1;
    assert!(!e
        .store
        .bump_restart(&vm, &agent, "web", late)
        .await
        .unwrap());
    let row = &e.store.list_programs(&vm).await.unwrap()[0];
    assert_eq!(
        (row.restart_count, row.restarts_window_start),
        (RESTART_CAP, Some(t0))
    );

    let next = t0 + RESTART_WINDOW_S;
    assert!(e
        .store
        .bump_restart(&vm, &agent, "web", next)
        .await
        .unwrap());
    let row = &e.store.list_programs(&vm).await.unwrap()[0];
    assert_eq!(
        (row.restart_count, row.restarts_window_start),
        (1, Some(next))
    );
    assert!(!e
        .store
        .bump_restart(&vm, &agent, "api", next)
        .await
        .unwrap());
}

#[tokio::test]
async fn another_tenant_can_neither_read_nor_write_the_rows() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (agent, vm) = running(&e).await;
    e.store
        .record_program(&program(&vm, &agent, "a"))
        .await
        .unwrap();
    let (stranger, _) = seed(&e.admin).await;
    assert_eq!(count_as(&e, "computer_service", &stranger, &vm).await, 0);

    let theirs = VmRow {
        user_id: stranger.clone(),
        ..vm.clone()
    };
    assert_eq!(e.store.list_programs(&theirs).await.unwrap(), []);
    assert!(!e
        .store
        .bump_restart(&theirs, &agent, "web", 1)
        .await
        .unwrap());
    e.store
        .forget_program(&theirs, &agent, "web")
        .await
        .unwrap();
    let forged = VmProgram {
        user_id: stranger,
        ..program(&vm, &agent, "evil")
    };
    assert!(e.store.record_program(&forged).await.is_err());
    let rows = e.store.list_programs(&vm).await.unwrap();
    assert_eq!((rows.len(), rows[0].command.as_str()), (1, "a"));
}

#[tokio::test]
async fn policy_guard_reads_its_tenants_rows_only() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (agent, vm) = running(&e).await;
    e.store
        .record_program(&program(&vm, &agent, "a"))
        .await
        .unwrap();
    let (stranger, _) = seed(&e.admin).await;
    assert_eq!(count_as(&e, "policy_owner", &vm.user_id, &vm).await, 1);
    assert_eq!(count_as(&e, "policy_owner", &stranger, &vm).await, 0);
}

#[tokio::test]
async fn a_fallback_event_is_appended_as_a_system_event_of_the_vms_user() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (_, vm) = running(&e).await;
    let payload = json!({
        "vm_id": vm.id, "reason": "identity_renewal", "kind": "shared", "agent_id": null,
    });
    e.store
        .append_restore_fell_back(&vm, &payload)
        .await
        .unwrap();

    let rows: Vec<(serde_json::Value,)> = read_events(
        &e.admin,
        &vm.user_id,
        "SELECT payload FROM event_log.event WHERE type = 'computer.restore_fell_back' \
         AND source = 'computer-runtime' AND trust = 'system' AND agent_id IS NULL \
         AND task_id IS NULL AND payload ->> 'vm_id' = $1",
        &vm.id,
    )
    .await;
    assert_eq!(rows, [(payload,)]);
}

#[tokio::test]
async fn computer_service_may_append_the_fell_back_type_only_as_a_system_event() {
    let _guard = vms_undisturbed().await;
    let Some(e) = env().await else { return };
    let (user, _) = seed(&e.admin).await;
    let insert = "INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, \
         source, trust) VALUES ($1::text, 'computer.restore_fell_back', $2, now(), $3::text, $4, $5)";
    let payload = json!({
        "vm_id": ulid(), "reason": "identity_renewal", "kind": "shared", "agent_id": null,
    });
    let append = |source: &'static str, trust: &'static str| {
        let (pool, user, payload) = (e.admin.clone(), user.clone(), payload.clone());
        async move {
            let mut tx = scoped(&pool, "computer_service", &user).await;
            let done = sqlx::query(insert)
                .bind(ulid())
                .bind(payload)
                .bind(&user)
                .bind(source)
                .bind(trust)
                .execute(&mut *tx)
                .await;
            tx.rollback().await.unwrap();
            done.map(|r| r.rows_affected()).map_err(|err| {
                let code = err.as_database_error();
                code.and_then(sqlx::error::DatabaseError::code)
                    .map_or_default(|c| c.to_string())
            })
        }
    };
    assert_eq!(append("computer-runtime", "system").await, Ok(1));
    for (source, trust) in [
        ("computer-runtime", "untrusted"),
        ("agent:a1", "system"),
        ("agent-runtime", "system"),
    ] {
        let denied = append(source, trust).await;
        assert_eq!(denied, Err("42501".into()), "{source} {trust}");
    }
}

//! `Store::recorded_program`: the Guard reads the Computer Runtime's `computer.vm_program` rows as
//! its own login, under the user's row-level security, by exact name and command (DB-gated on
//! `DATABASE_URL`).
mod common;

use common::{connect, Seed};
use policy_guard::store::{RecordedProgram, Store};

const NAME: &str = "web";
const COMMAND: &str = "python3 -m http.server";
const IMAGE: &str = "test-image";
const RESTARTS: i32 = 2;
/// Epoch seconds of the restart window's start.
const WINDOW_START: i64 = 1_800_000_000;

/// The recorded `start_program` arguments.
fn args() -> serde_json::Value {
    serde_json::json!({"name": NAME, "command": COMMAND, "keep_awake_minutes": 30})
}

/// A shared VM of `seed`'s user with `seed`'s agent's recorded `NAME` program, as the runtime
/// writes them; returns the VM id.
async fn seed_program(seed: &Seed) -> String {
    let vm = common::new_id();
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO computer.vm (id, user_id, kind, state, image_version) \
         VALUES ($1::text, $2::text, 'shared', 'running', $3)",
    )
    .bind(&vm)
    .bind(&seed.user)
    .bind(IMAGE)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO computer.vm_program (vm_id, agent_id, user_id, name, command, args, \
         started_by_task_id, restart_count, restarts_window_start) VALUES ($1::text, $2::text, \
         $3::text, $4, $5, $6, $7::text, $8, to_timestamp($9))",
    )
    .bind(&vm)
    .bind(&seed.agent)
    .bind(&seed.user)
    .bind(NAME)
    .bind(COMMAND)
    .bind(args())
    .bind(&seed.task)
    .bind(RESTARTS)
    .bind(WINDOW_START)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    vm
}

#[tokio::test]
async fn finds_only_the_agents_own_program_by_exact_name_and_command_under_rls() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let vm = seed_program(&seed).await;
    let store = Store::from_pool(pool);
    let (user, agent) = (seed.user.as_str(), seed.agent.as_str());
    let found = store.recorded_program(user, agent, NAME, COMMAND).await;
    let expected = RecordedProgram {
        user_id: seed.user.clone(),
        agent_id: seed.agent.clone(),
        name: NAME.into(),
        command: COMMAND.into(),
        desktop: false,
        args: args(),
        restart_count: RESTARTS,
        restarts_window_start: Some(WINDOW_START),
    };
    assert_eq!(found.unwrap(), Some(expected));
    let (other, stranger) = (seed.sibling().await, common::new_id());
    for (user, agent, name, command) in [
        (user, agent, NAME, "python3 -m http.server 9000"),
        (user, agent, "web2", COMMAND),
        (user, other.agent.as_str(), NAME, COMMAND),
        (stranger.as_str(), agent, NAME, COMMAND),
    ] {
        let found = store.recorded_program(user, agent, name, command).await;
        assert_eq!(found.unwrap(), None, "{user} {agent} {name} {command}");
    }
    seed.exec("DELETE FROM computer.vm WHERE id = $1::text", &vm)
        .await;
    seed.cleanup().await;
}

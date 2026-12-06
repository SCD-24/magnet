//! A write by an archived or purged agent is refused under the per-user lock (#1430 E1), so the
//! folder release of a permanent agent delete is final: nothing lands in `agents/<agent>/` after
//! it. The release runs after the agent is archived (and, in the platform API, under the same
//! lock), so every later write reads the agent as archived.
use computer_runtime::files::{FileStore, FileWrite};
use computer_runtime::shared::{Caller, NewFile, SharedError, SharedStore};

use super::*;

fn who(user: &str, agent: &str) -> Caller {
    Caller {
        user_id: user.into(),
        vm_id: ulid(),
        agent_id: agent.into(),
    }
}

fn write_of(agent: &str, name: &str) -> FileWrite {
    FileWrite {
        path: format!("agents/{agent}/{name}"),
        folder: format!("agents/{agent}/"),
        object_key: format!("shared/{}", ulid()),
        sha256: "cd".repeat(32),
        size_bytes: 4,
        content_type: "text/plain".into(),
        expected_version: None,
        folder_quota: 1_000_000,
        user_quota: 1_000_000,
    }
}

fn new_file(path: &str) -> NewFile {
    NewFile {
        path: path.into(),
        sha256: "cd".repeat(32),
        size_bytes: 4,
        content_type: "text/plain".into(),
    }
}

/// Runs `sql` (`$1` the user, `$2` the agent) as the plain login under the user's tenant.
async fn as_tenant(e: &Env, user: &str, agent: &str, sql: &'static str) {
    let mut tx = e.admin.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(sql)
        .bind(user)
        .bind(agent)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

async fn rows_under(e: &Env, user: &str, agent: &str) -> i64 {
    let mut tx = scoped(&e.admin, "computer_service", user).await;
    let n = sqlx::query_scalar(
        "SELECT count(*) FROM computer.shared_file \
         WHERE user_id = $1::text AND starts_with(path, $2::text)",
    )
    .bind(user)
    .bind(format!("agents/{agent}/"))
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    n
}

#[tokio::test]
async fn an_archived_agent_cannot_write_and_an_unarchived_one_can_again() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let agent = agents[0].clone();
    let me = who(&user, &agent);
    e.store
        .write(&me, &write_of(&agent, "a.txt"))
        .await
        .unwrap();

    as_tenant(
        &e,
        &user,
        &agent,
        "UPDATE registry.agent SET status = 'archived' WHERE id = $2::text AND owner_id = $1::text",
    )
    .await;
    let err = e.store.write(&me, &write_of(&agent, "late.txt")).await;
    assert_eq!(err.unwrap_err(), SharedError::Denied);
    assert_eq!(
        rows_under(&e, &user, &agent).await,
        1,
        "the late write left no row"
    );
    // Overwriting an existing file is a write too.
    let err = e.store.write(&me, &write_of(&agent, "a.txt")).await;
    assert_eq!(err.unwrap_err(), SharedError::Denied);

    as_tenant(
        &e,
        &user,
        &agent,
        "UPDATE registry.agent SET status = 'active' WHERE id = $2::text AND owner_id = $1::text",
    )
    .await;
    e.store
        .write(&me, &write_of(&agent, "back.txt"))
        .await
        .unwrap();
    assert_eq!(rows_under(&e, &user, &agent).await, 2);
}

#[tokio::test]
async fn a_purged_agent_cannot_write_through_any_path() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let agent = agents[0].clone();
    let me = who(&user, &agent);
    e.file_row(
        &user,
        &format!("agents/{agent}/seed.txt"),
        &format!("shared/{user}/{}", ulid()),
    )
    .await;
    as_tenant(
        &e,
        &user,
        &agent,
        "DELETE FROM registry.agent WHERE id = $2::text AND owner_id = $1::text",
    )
    .await;

    let err = e.store.write(&me, &write_of(&agent, "late.txt")).await;
    assert_eq!(err.unwrap_err(), SharedError::Denied, "the files tool");
    let moved = e
        .store
        .rename(
            &me,
            &format!("agents/{agent}/seed.txt"),
            &format!("agents/{agent}/moved.txt"),
            None,
        )
        .await;
    assert_eq!(moved.unwrap_err(), SharedError::Denied, "a VM move");
    let commit = e
        .store
        .commit(
            &me,
            &new_file(&format!("agents/{agent}/vm.txt")),
            None,
            1_000_000,
            e.objects.as_ref(),
            e.clock.now_secs(),
        )
        .await;
    assert_eq!(commit.unwrap_err(), SharedError::Denied, "a VM commit");
    assert_eq!(
        rows_under(&e, &user, &agent).await,
        1,
        "only the seeded row is left"
    );
}

#[tokio::test]
async fn an_archived_agent_of_another_user_does_not_change_this_users_writes() {
    let Some(e) = env().await else { return };
    let (user, agents) = seed(&e.admin, 1).await;
    let (other, others) = seed(&e.admin, 1).await;
    as_tenant(
        &e,
        &other,
        &others[0],
        "UPDATE registry.agent SET status = 'archived' WHERE id = $2::text AND owner_id = $1::text",
    )
    .await;
    // The caller names an agent id of someone else's archived agent: it reads as missing for this
    // tenant (row-level security), the same refusal as an id that never existed.
    let err = e
        .store
        .write(&who(&user, &others[0]), &write_of(&others[0], "x.txt"))
        .await;
    assert_eq!(err.unwrap_err(), SharedError::Denied);
    e.store
        .write(&who(&user, &agents[0]), &write_of(&agents[0], "ok.txt"))
        .await
        .unwrap();
}

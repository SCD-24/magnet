//! Secret windows (#45, P6): the Guard's store and the `ListOpenSecretWindows` and
//! `CloseSecretWindows` handlers, against the real `runtime.secret_window` (migration 0324) as the
//! Guard's own login. DB-gated on `DATABASE_URL`, except the input and caller checks.
#![allow(clippy::result_large_err)]
mod common;

use common::{connect, lazy_store, new_id, Harness, Seed};
use guard_proto::guard::v1::{CloseSecretWindowsRequest, ListOpenSecretWindowsRequest};
use policy_guard::api::{check_egress_proxy, close_secret_windows, list_open_secret_windows};
use policy_guard::store::{NewWindow, Opened, Store, MAX_WINDOW_SECS};
use service_kit::mtls::SpiffeId;
use tonic::{Code, Status};

const NAME: &str = "example-key";
const VM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

/// A harness on the database and a user with one agent and task.
async fn setup() -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    let h = Harness::new(Store::from_pool(pool.clone()));
    Some((h, Seed::new(pool).await))
}

/// Inserts a secret of the seed's user as the migrator (the Guard cannot write it).
async fn add_secret(seed: &Seed, name: &str, status: &str, agents: &[&str]) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO runtime.user_secret (user_id, name, host, scheme, status, agent_ids) \
         VALUES ($1::text, $2, $2 || '.example.com', 'bearer', $3, $4)",
    )
    .bind(&seed.user)
    .bind(name)
    .bind(status)
    .bind(agents.iter().map(|a| (*a).to_string()).collect::<Vec<_>>())
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// Runs one tenant-scoped statement as the migrator.
async fn migrator(seed: &Seed, sql: &'static str) {
    let mut tx = seed.tx().await;
    sqlx::query(sql).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
}

fn window<'a>(seed: &'a Seed, secret: &'a str, exec: &'a str) -> NewWindow<'a> {
    NewWindow {
        user_id: &seed.user,
        agent_id: &seed.agent,
        secret,
        vm_id: VM,
        task_id: &seed.task,
        exec_id: exec,
        ttl_secs: 60,
    }
}

async fn open(h: &Harness, w: &NewWindow<'_>) -> Opened {
    h.deps.store.open_secret_window(w).await.unwrap()
}

async fn listed(h: &Harness, user: &str, agent: &str, vm: &str) -> Vec<String> {
    let req = ListOpenSecretWindowsRequest {
        user_id: user.into(),
        agent_id: agent.into(),
        vm_id: vm.into(),
    };
    list_open_secret_windows(&h.deps, req)
        .await
        .unwrap()
        .secret_handles
}

async fn close(h: &Harness, caller: &str, task: &str, exec: &str) -> Result<u32, Status> {
    let req = CloseSecretWindowsRequest {
        task_id: task.into(),
        exec_id: exec.into(),
    };
    close_secret_windows(&h.deps, caller, req)
        .await
        .map(|r| r.closed)
}

#[tokio::test]
async fn an_attached_set_secret_opens_a_window_that_lists_as_its_handle() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, VM).await,
        Vec::<String>::new()
    );
    assert_eq!(open(&h, &window(&seed, NAME, "e1")).await, Opened::Yes);
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, VM).await,
        [format!("user.{NAME}")]
    );
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, &new_id()).await,
        Vec::<String>::new(),
        "another VM has no window"
    );
    let sibling = seed.sibling().await;
    assert_eq!(
        listed(&h, &seed.user, &sibling.agent, VM).await,
        Vec::<String>::new(),
        "another agent has no window"
    );
}

#[tokio::test]
async fn a_secret_that_is_unknown_pending_revoked_or_not_attached_opens_nothing() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, "pending-key", "pending", &[]).await;
    add_secret(&seed, "revoked-key", "revoked", &[]).await;
    add_secret(&seed, "other-key", "set", &[&new_id()]).await;
    for name in ["missing-key", "pending-key", "revoked-key", "other-key"] {
        assert_eq!(
            open(&h, &window(&seed, name, "e1")).await,
            Opened::NoSuchSecret,
            "{name}"
        );
    }
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, VM).await,
        Vec::<String>::new()
    );
}

#[tokio::test]
async fn a_secret_attached_to_no_agent_still_means_all_agents() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[]).await;
    assert_eq!(open(&h, &window(&seed, NAME, "e1")).await, Opened::Yes);
}

#[tokio::test]
async fn a_second_open_is_refused_until_the_first_ends_or_runs_out() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
    assert_eq!(open(&h, &window(&seed, NAME, "e1")).await, Opened::Yes);
    assert_eq!(
        open(&h, &window(&seed, NAME, "e2")).await,
        Opened::AlreadyOpen
    );
    // The window runs out: it no longer lists, and a new one opens (the old one is closed first).
    migrator(
        &seed,
        "UPDATE runtime.secret_window SET opened_at = now() - interval '2 minutes', \
         expires_at = now() - interval '1 minute'",
    )
    .await;
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, VM).await,
        Vec::<String>::new()
    );
    assert_eq!(open(&h, &window(&seed, NAME, "e2")).await, Opened::Yes);
    assert_eq!(listed(&h, &seed.user, &seed.agent, VM).await.len(), 1);
    assert_eq!(close(&h, &seed.agent, &seed.task, "e1").await.unwrap(), 0);
    assert_eq!(close(&h, &seed.agent, &seed.task, "e2").await.unwrap(), 1);
}

#[tokio::test]
async fn revoking_or_detaching_the_secret_ends_the_window_for_good() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
    open(&h, &window(&seed, NAME, "e1")).await;
    assert_eq!(listed(&h, &seed.user, &seed.agent, VM).await.len(), 1);
    migrator(
        &seed,
        "UPDATE runtime.user_secret SET agent_ids = ARRAY['01ARZ3NDEKTSV4RRFFQ69G5FAV']",
    )
    .await;
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, VM).await,
        Vec::<String>::new()
    );
    // L1: attaching the secret again does not bring the window back; it was closed, and a close
    // is final. Nothing short of a new open makes the secret usable again.
    migrator(&seed, "UPDATE runtime.user_secret SET agent_ids = '{}'").await;
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, VM).await,
        Vec::<String>::new(),
        "re-attached: still closed"
    );
    assert!(!h
        .deps
        .store
        .has_open_secret_window(&seed.user, &seed.agent, &seed.task, NAME)
        .await
        .unwrap());
    assert_eq!(close(&h, &seed.agent, &seed.task, "e1").await.unwrap(), 0);
    assert_eq!(open(&h, &window(&seed, NAME, "e2")).await, Opened::Yes);
    assert_eq!(listed(&h, &seed.user, &seed.agent, VM).await.len(), 1);
    migrator(&seed, "UPDATE runtime.user_secret SET status = 'revoked'").await;
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, VM).await,
        Vec::<String>::new()
    );
}

#[tokio::test]
async fn a_detached_window_is_closed_by_the_check_that_finds_it_not_only_hidden() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
    open(&h, &window(&seed, NAME, "e1")).await;
    migrator(
        &seed,
        "UPDATE runtime.user_secret SET agent_ids = ARRAY['01ARZ3NDEKTSV4RRFFQ69G5FAV']",
    )
    .await;
    // Any read by the Guard closes it: here the send gate's read.
    assert!(!h
        .deps
        .store
        .has_open_secret_window(&seed.user, &seed.agent, &seed.task, NAME)
        .await
        .unwrap());
    let mut tx = seed.tx().await;
    let open_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM runtime.secret_window WHERE closed_at IS NULL")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(open_rows, 0, "the row is closed, not only filtered out");
}

#[tokio::test]
async fn an_exec_that_ended_opens_nothing_more() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[]).await;
    add_secret(&seed, "second-key", "set", &[]).await;
    assert_eq!(open(&h, &window(&seed, NAME, "e1")).await, Opened::Yes);
    assert_eq!(close(&h, &seed.agent, &seed.task, "e1").await.unwrap(), 1);
    // I1: the close has run, so a late open for the same exec is refused and nothing stays open.
    assert_eq!(
        open(&h, &window(&seed, "second-key", "e1")).await,
        Opened::ExecEnded
    );
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, VM).await,
        Vec::<String>::new()
    );
    // Another exec of the same task is not affected.
    assert_eq!(
        open(&h, &window(&seed, "second-key", "e2")).await,
        Opened::Yes
    );
}

#[tokio::test]
async fn a_close_before_the_first_open_still_ends_the_exec() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[]).await;
    // G2: the exec has no window when it ends, so there is no closed row to remember it by.
    assert_eq!(close(&h, &seed.agent, &seed.task, "e1").await.unwrap(), 0);
    assert_eq!(
        open(&h, &window(&seed, NAME, "e1")).await,
        Opened::ExecEnded
    );
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, VM).await,
        Vec::<String>::new()
    );
    // A second close changes nothing and the exec stays ended.
    assert_eq!(close(&h, &seed.agent, &seed.task, "e1").await.unwrap(), 0);
    assert_eq!(
        open(&h, &window(&seed, NAME, "e1")).await,
        Opened::ExecEnded
    );
    let mut tx = seed.tx().await;
    let markers: i64 = sqlx::query_scalar("SELECT count(*) FROM runtime.secret_exec_end")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        markers, 1,
        "one marker per exec, however often it is closed"
    );
}

#[tokio::test]
async fn the_end_of_one_exec_does_not_end_another_exec_or_task() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[]).await;
    assert_eq!(close(&h, &seed.agent, &seed.task, "e1").await.unwrap(), 0);
    assert_eq!(open(&h, &window(&seed, NAME, "e2")).await, Opened::Yes);
    // The same exec id in another user's task is another exec.
    let other = Seed::new(seed.pool.clone()).await;
    add_secret(&other, NAME, "set", &[]).await;
    assert_eq!(open(&h, &window(&other, NAME, "e1")).await, Opened::Yes);
}

#[tokio::test]
async fn a_refused_close_leaves_no_marker() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[]).await;
    // The caller does not own the task: NOT_FOUND, and it must not end the owner's exec.
    let stranger = Seed::new(seed.pool.clone()).await;
    let err = close(&h, &stranger.agent, &seed.task, "e1")
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::NotFound);
    assert_eq!(open(&h, &window(&seed, NAME, "e1")).await, Opened::Yes);
}

#[tokio::test]
async fn an_open_racing_the_close_of_its_exec_never_leaves_a_window_open() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[]).await;
    add_secret(&seed, "second-key", "set", &[]).await;
    let store = h.deps.store.clone();
    for round in 0..20 {
        let exec = format!("race-{round}");
        // The exec already has one window; a second open races its close.
        assert_eq!(open(&h, &window(&seed, NAME, &exec)).await, Opened::Yes);
        let (late, ender) = (store.clone(), store.clone());
        let (user, agent, task, vm) =
            (seed.user.clone(), seed.agent.clone(), seed.task.clone(), VM);
        let (e1, e2) = (exec.clone(), exec.clone());
        let (u2, a2, t2) = (user.clone(), agent.clone(), task.clone());
        let opener = tokio::spawn(async move {
            let w = NewWindow {
                user_id: &u2,
                agent_id: &a2,
                secret: "second-key",
                vm_id: vm,
                task_id: &t2,
                exec_id: &e1,
                ttl_secs: 60,
            };
            late.open_secret_window(&w).await.unwrap()
        });
        let closer = tokio::spawn(async move {
            ender
                .close_secret_windows(&user, &agent, &task, &e2)
                .await
                .unwrap()
        });
        let (result, _) = (opener.await.unwrap(), closer.await.unwrap());
        assert!(
            matches!(result, Opened::Yes | Opened::ExecEnded),
            "{result:?}"
        );
        assert_eq!(
            listed(&h, &seed.user, &seed.agent, VM).await,
            Vec::<String>::new(),
            "round {round}: nothing may stay open after the exec's close"
        );
        // Make room for the next round: the unique index allows one open window per secret.
        let _ = close(&h, &seed.agent, &seed.task, &exec).await;
    }
}

#[tokio::test]
async fn the_ttl_is_clamped_to_the_ten_minute_limit() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[]).await;
    let mut w = window(&seed, NAME, "e1");
    w.ttl_secs = u32::MAX;
    assert_eq!(open(&h, &w).await, Opened::Yes);
    let mut tx = seed.tx().await;
    let secs: f64 = sqlx::query_scalar(
        "SELECT extract(epoch FROM expires_at - opened_at)::float8 FROM runtime.secret_window",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert!(secs <= f64::from(MAX_WINDOW_SECS) + 0.001, "{secs}");
    w.ttl_secs = 0;
    w.exec_id = "e2";
    assert_eq!(open(&h, &w).await, Opened::AlreadyOpen);
}

#[tokio::test]
async fn close_ends_only_the_callers_exec_and_is_idempotent() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[]).await;
    add_secret(&seed, "second-key", "set", &[]).await;
    open(&h, &window(&seed, NAME, "e1")).await;
    open(&h, &window(&seed, "second-key", "e1")).await;
    let other = seed.sibling().await;
    // Another agent's task, an unknown task and a task of the caller's that is not the exec's.
    let foreign = close(&h, &other.agent, &seed.task, "e1").await.unwrap_err();
    assert_eq!(
        (foreign.code(), foreign.message()),
        (Code::NotFound, "task_not_found")
    );
    let unknown = close(&h, &seed.agent, &new_id(), "e1").await.unwrap_err();
    assert_eq!(unknown.code(), Code::NotFound);
    assert_eq!(close(&h, &seed.agent, &seed.task, "nope").await.unwrap(), 0);
    assert_eq!(listed(&h, &seed.user, &seed.agent, VM).await.len(), 2);
    assert_eq!(close(&h, &seed.agent, &seed.task, "e1").await.unwrap(), 2);
    assert_eq!(close(&h, &seed.agent, &seed.task, "e1").await.unwrap(), 0);
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, VM).await,
        Vec::<String>::new()
    );
}

#[tokio::test]
async fn a_closed_window_is_final_and_cannot_be_reopened_or_closed_in_the_future() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[]).await;
    open(&h, &window(&seed, NAME, "e1")).await;
    // As the Guard's own login: the database refuses anything but a close at or before now().
    let (hr, ur) = (&h, &seed.user);
    let sql = |set: &'static str| async move {
        let mut tx = hr.deps.store.begin(ur).await.unwrap();
        let r = sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE runtime.secret_window SET closed_at = {set}"
        )))
        .execute(&mut *tx)
        .await;
        tx.rollback().await.unwrap();
        r.map(|_| ())
    };
    assert!(
        sql("now() + interval '1 hour'").await.is_err(),
        "future close"
    );
    assert_eq!(close(&h, &seed.agent, &seed.task, "e1").await.unwrap(), 1);
    assert!(sql("NULL").await.is_err(), "reopen");
    assert!(sql("now()").await.is_err(), "change of a closed_at");
    assert_eq!(
        open(&h, &window(&seed, NAME, "e2")).await,
        Opened::Yes,
        "a new window is a new row"
    );
}

#[tokio::test]
async fn another_users_windows_are_invisible_and_cannot_be_closed() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[]).await;
    open(&h, &window(&seed, NAME, "e1")).await;
    let stranger = Seed::new(seed.pool.clone()).await;
    assert_eq!(
        listed(&h, &stranger.user, &seed.agent, VM).await,
        Vec::<String>::new()
    );
    let err = close(&h, &stranger.agent, &seed.task, "e1")
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::NotFound);
    assert_eq!(listed(&h, &seed.user, &seed.agent, VM).await.len(), 1);
}

#[tokio::test]
async fn the_agent_not_owned_by_the_user_is_not_found_and_a_down_registry_is_unavailable() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    let foreign = new_id();
    h.principals
        .not_owned
        .lock()
        .unwrap()
        .insert(foreign.clone());
    let req = |agent: &str| ListOpenSecretWindowsRequest {
        user_id: seed.user.clone(),
        agent_id: agent.into(),
        vm_id: VM.into(),
    };
    let err = list_open_secret_windows(&h.deps, req(&foreign))
        .await
        .unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::NotFound, "agent_not_found")
    );
    *h.principals.outage.lock().unwrap() = true;
    let err = list_open_secret_windows(&h.deps, req(&seed.agent))
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unavailable);
}

#[tokio::test]
async fn malformed_ids_are_invalid_before_any_read() {
    let h = Harness::new(lazy_store());
    let id = new_id();
    for (u, a, v, msg) in [
        ("x", id.as_str(), id.as_str(), "user_id_must_be_ulid"),
        (id.as_str(), "x", id.as_str(), "agent_id_must_be_ulid"),
        (id.as_str(), id.as_str(), "x", "vm_id_must_be_ulid"),
    ] {
        let req = ListOpenSecretWindowsRequest {
            user_id: u.into(),
            agent_id: a.into(),
            vm_id: v.into(),
        };
        let err = list_open_secret_windows(&h.deps, req).await.unwrap_err();
        assert_eq!((err.code(), err.message()), (Code::InvalidArgument, msg));
    }
    for (task, exec, msg) in [
        ("x", "e1", "task_id_must_be_ulid"),
        (id.as_str(), "", "exec_id_invalid"),
        (id.as_str(), &"e".repeat(129), "exec_id_invalid"),
    ] {
        let err = close(&h, &id, task, exec).await.unwrap_err();
        assert_eq!((err.code(), err.message()), (Code::InvalidArgument, msg));
    }
}

#[test]
fn only_the_egress_proxy_may_list() {
    let proxy = SpiffeId::parse("spiffe://magnet.local/egress-proxy").unwrap();
    assert!(check_egress_proxy(&proxy).is_ok());
    let agent = SpiffeId::parse("spiffe://magnet.local/agent/01ARZ3NDEKTSV4RRFFQ69G5FAV").unwrap();
    let err = check_egress_proxy(&agent).unwrap_err();
    assert_eq!(
        (err.code(), err.message()),
        (Code::PermissionDenied, "caller_not_allowed")
    );
}

//! Secret windows (#45, P6): the Guard's store and the `ListOpenSecretWindows` and
//! `CloseSecretWindows` handlers, against the real `runtime.secret_window` (migration 0324) as the
//! Guard's own login. DB-gated on `DATABASE_URL`, except the input and caller checks.
//!
//! The second half drives `computer@1:exec` with `with_secret` through `propose_action` (#45 path 2,
//! W3): the window opens only on an ALLOW, on the VM the Guard finds itself, and every other
//! outcome opens nothing.
#![allow(clippy::result_large_err)]
mod common;

use common::sub_agent::{tool_entry, tool_list, SubAgent};
use common::{connect, lazy_store, new_id, Harness, Seed};
use guard_proto::guard::v1::{
    ActionOutcome, ActionRequest, CloseSecretWindowsRequest, GrantMode,
    ListOpenSecretWindowsRequest, Outcome,
};
use policy_guard::api::{
    check_egress_proxy, close_secret_windows, list_open_secret_windows, propose_action,
};
use policy_guard::eval::secrets_exec::{
    REASON_BUSY, REASON_EXEC_ENDED, REASON_INVALID, REASON_NOT_SUPPORTED, REASON_NO_COMPUTER,
    REASON_ROUTINE, REASON_SUB_AGENT,
};
use policy_guard::eval::secrets_send::{
    REASON_ASK_EACH_TIME, REASON_NOT_ATTACHED, REASON_NOT_FOUND, REASON_NOT_SET, REASON_REVOKED,
    REASON_UNATTENDED_SECRET_ASK,
};
use policy_guard::store::{NewWindow, Opened, Store, MAX_WINDOW_SECS};
use serde_json::{json, Value};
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
async fn migrator(seed: &Seed, sql: &str) {
    let mut tx = seed.tx().await;
    let owned = sql.to_owned();
    sqlx::query(sqlx::AssertSqlSafe(owned))
        .execute(&mut *tx)
        .await
        .unwrap();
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
        unattended: false,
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
async fn a_secret_attached_to_no_agent_is_nobodys_and_opens_nothing() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[]).await;
    assert_eq!(
        open(&h, &window(&seed, NAME, "e1")).await,
        Opened::NoSuchSecret
    );
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, VM).await,
        Vec::<String>::new()
    );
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
    let again = format!(
        "UPDATE runtime.user_secret SET agent_ids = ARRAY['{}']",
        seed.agent
    );
    migrator(&seed, &again).await;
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
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
    add_secret(&seed, "second-key", "set", &[&seed.agent]).await;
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
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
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
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
    assert_eq!(close(&h, &seed.agent, &seed.task, "e1").await.unwrap(), 0);
    assert_eq!(open(&h, &window(&seed, NAME, "e2")).await, Opened::Yes);
    // The same exec id in another user's task is another exec.
    let other = Seed::new(seed.pool.clone()).await;
    add_secret(&other, NAME, "set", &[&other.agent]).await;
    assert_eq!(open(&h, &window(&other, NAME, "e1")).await, Opened::Yes);
}

#[tokio::test]
async fn a_refused_close_leaves_no_marker() {
    let Some((h, seed)) = setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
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
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
    add_secret(&seed, "second-key", "set", &[&seed.agent]).await;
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
                unattended: false,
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
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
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
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
    add_secret(&seed, "second-key", "set", &[&seed.agent]).await;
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
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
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
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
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

// ---------------------------------------------------------------------------------------------
// `computer@1:exec` with `with_secret` on the proposal path (#45 path 2, W3).
// ---------------------------------------------------------------------------------------------

const COMPUTER: &str = "internal:computer";

/// A harness whose agents hold the `computer` grant, on the database.
fn exec_harness(pool: sqlx::PgPool) -> Harness {
    let h = Harness::new(Store::from_pool(pool));
    let grant = ("computer".to_string(), GrantMode::Allow);
    h.principals.extra_grants.lock().unwrap().push(grant);
    h.risk
        .computer_internal
        .store(true, std::sync::atomic::Ordering::SeqCst);
    h
}

async fn exec_setup() -> Option<(Harness, Seed)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    Some((exec_harness(pool), seed))
}

/// An `exec` of `seed`'s task; `extra` is merged into the arguments.
fn exec_with(seed: &Seed, action: &str, extra: &Value) -> ActionRequest {
    let mut args = json!({"command": "curl https://api.example.com/v1", "timeout_s": 60});
    for (k, v) in extra.as_object().unwrap() {
        args[k] = v.clone();
    }
    if action != "exec" {
        args = json!({"name": "j", "command": "x"});
        for (k, v) in extra.as_object().unwrap() {
            args[k] = v.clone();
        }
    }
    let mut req = seed.request();
    req.tool_ref = format!("computer@1:{action}");
    req.destination = COMPUTER.into();
    req.credential_handle = String::new();
    req.arguments = serde_json::to_vec(&args).unwrap();
    req
}

fn exec_req(seed: &Seed, secret: &str) -> ActionRequest {
    exec_with(seed, "exec", &json!({"with_secret": secret}))
}

async fn run(h: &Harness, seed: &Seed, req: ActionRequest) -> ActionOutcome {
    propose_action(&h.deps, &seed.agent, req).await.unwrap()
}

fn blocked(out: &ActionOutcome, reason: &str) {
    assert_eq!(out.outcome(), Outcome::Block, "{}", out.reason);
    assert_eq!(out.reason, reason);
}

fn allowed(out: &ActionOutcome) {
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
}

/// `(vm_id, exec_id, task_id, seconds the window lasts, closed)` of every window of the user.
async fn window_rows(seed: &Seed) -> Vec<(String, String, String, f64, bool)> {
    let mut tx = seed.tx().await;
    let rows = sqlx::query_as(
        "SELECT vm_id::text, exec_id, task_id::text, \
                extract(epoch FROM expires_at - opened_at)::float8, closed_at IS NOT NULL \
           FROM runtime.secret_window ORDER BY opened_at, exec_id",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    rows
}

async fn open_rows(seed: &Seed) -> usize {
    window_rows(seed).await.iter().filter(|r| !r.4).count()
}

/// The registry rows a VM of an isolated agent needs (its policy reads `registry.agent`).
async fn registry_agent(seed: &Seed, agent: &str) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO registry.\"user\" (id, username) VALUES ($1::public.ulid, $1) \
         ON CONFLICT DO NOTHING",
    )
    .bind(&seed.user)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO registry.agent (id, owner_id) VALUES ($2::public.ulid, $1::public.ulid) \
         ON CONFLICT DO NOTHING",
    )
    .bind(&seed.user)
    .bind(agent)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// Inserts the user's shared VM (`isolated_for` None) or the isolated VM of that agent.
async fn add_vm(seed: &Seed, isolated_for: Option<&str>) -> String {
    if let Some(agent) = isolated_for {
        registry_agent(seed, agent).await;
    }
    let id = new_id();
    let kind = if isolated_for.is_some() {
        "isolated"
    } else {
        "shared"
    };
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO computer.vm (id, user_id, kind, agent_id, state, image_version) \
         VALUES ($1::public.ulid, $2::public.ulid, $3, $4::public.ulid, 'running', 'test')",
    )
    .bind(&id)
    .bind(&seed.user)
    .bind(kind)
    .bind(isolated_for)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

async fn set_isolated(seed: &Seed, agent: &str, isolated: bool) {
    registry_agent(seed, agent).await;
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO computer.agent_settings (user_id, agent_id, isolated) \
         VALUES ($1::public.ulid, $2::public.ulid, $3) \
         ON CONFLICT (user_id, agent_id) DO UPDATE SET isolated = $3",
    )
    .bind(&seed.user)
    .bind(agent)
    .bind(isolated)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// A secret that asks each time, as the migrator.
async fn add_asking_secret(seed: &Seed, name: &str, agents: &[&str]) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO runtime.user_secret \
         (user_id, name, host, scheme, status, agent_ids, ask_each_time) \
         VALUES ($1::text, $2, $2 || '.example.com', 'bearer', 'set', $3, true)",
    )
    .bind(&seed.user)
    .bind(name)
    .bind(agents.iter().map(|a| (*a).to_string()).collect::<Vec<_>>())
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// A user with a shared VM, one ticked secret and the harness.
async fn ticked() -> Option<(Harness, Seed, String)> {
    let (h, seed) = exec_setup().await?;
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
    let vm = add_vm(&seed, None).await;
    Some((h, seed, vm))
}

async fn decision_hash(seed: &Seed, decision_id: &str) -> Vec<u8> {
    let mut tx = seed.tx().await;
    let (hash,): (Vec<u8>,) =
        sqlx::query_as("SELECT action_hash FROM policy.policy_decision WHERE id = $1::text")
            .bind(decision_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    hash
}

#[tokio::test]
async fn w3_1_a_ticked_agent_gets_a_window_for_its_exec_on_its_vm() {
    let Some((h, seed, vm)) = ticked().await else {
        return;
    };
    let req = exec_req(&seed, NAME);
    let out = run(&h, &seed, req.clone()).await;
    allowed(&out);
    assert_eq!(
        h.dispatches(),
        0,
        "an exec is run by the runtime, not dispatched"
    );
    let rows = window_rows(&seed).await;
    assert_eq!(rows.len(), 1);
    let (row_vm, exec, task, secs, closed) = rows[0].clone();
    assert_eq!(
        (row_vm, exec, task),
        (vm.clone(), req.request_id.clone(), seed.task.clone())
    );
    assert!(
        (secs - 90.0).abs() < 0.01,
        "timeout 60 + 30 grace, got {secs}"
    );
    assert!(!closed);
    assert_eq!(
        listed(&h, &seed.user, &seed.agent, &vm).await,
        [format!("user.{NAME}")]
    );
    // The same request again is a replay of the recorded ALLOW: nothing more opens.
    let again = run(&h, &seed, req).await;
    allowed(&again);
    assert_eq!(again.decision_id, out.decision_id);
    assert_eq!(window_rows(&seed).await.len(), 1);
}

#[tokio::test]
async fn w3_1_the_window_never_outlasts_ten_minutes() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    for (timeout, want) in [(1, 31.0), (570, 600.0), (600, 600.0)] {
        let req = exec_with(
            &seed,
            "exec",
            &json!({"with_secret": NAME, "timeout_s": timeout}),
        );
        allowed(&run(&h, &seed, req.clone()).await);
        let rows = window_rows(&seed).await;
        let row = rows.iter().find(|r| r.1 == req.request_id).unwrap();
        assert!((row.3 - want).abs() < 0.01, "timeout {timeout}: {}", row.3);
        assert!(row.3 <= f64::from(MAX_WINDOW_SECS) + 0.001);
        close(&h, &seed.agent, &seed.task, &req.request_id)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn w3_2_an_unticked_agent_is_blocked_and_nothing_opens() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    let other = seed.sibling().await;
    let out = run(&h, &other, exec_req(&other, NAME)).await;
    blocked(&out, REASON_NOT_ATTACHED);
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn w3_3_a_secret_that_lists_no_agent_is_nobodys_and_opens_no_window() {
    let Some((h, seed)) = exec_setup().await else {
        return;
    };
    // #45 W8: an empty agent list used to mean every agent (no window needed); it now means nobody.
    add_secret(&seed, NAME, "set", &[]).await;
    add_vm(&seed, None).await;
    let out = run(&h, &seed, exec_req(&seed, NAME)).await;
    blocked(&out, REASON_NOT_ATTACHED);
    let rows = window_rows(&seed).await;
    assert_eq!(rows.len(), 0, "{rows:?}");
}

#[tokio::test]
async fn w3_4_unknown_pending_and_revoked_secrets_are_blocked_with_their_reasons() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    add_secret(&seed, "pending-key", "pending", &[&seed.agent]).await;
    add_secret(&seed, "revoked-key", "revoked", &[&seed.agent]).await;
    for (name, reason) in [
        ("missing-key", REASON_NOT_FOUND),
        ("pending-key", REASON_NOT_SET),
        ("revoked-key", REASON_REVOKED),
    ] {
        blocked(&run(&h, &seed, exec_req(&seed, name)).await, reason);
    }
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn w3_4_a_secret_revoked_after_its_window_opened_ends_the_window_for_good() {
    let Some((h, seed, vm)) = ticked().await else {
        return;
    };
    allowed(&run(&h, &seed, exec_req(&seed, NAME)).await);
    assert_eq!(open_rows(&seed).await, 1);
    migrator(&seed, "UPDATE runtime.user_secret SET status = 'revoked'").await;
    // The next exec naming it is blocked, and that very call closes the old window.
    blocked(&run(&h, &seed, exec_req(&seed, NAME)).await, REASON_REVOKED);
    assert_eq!(open_rows(&seed).await, 0);
    assert_eq!(listed(&h, &seed.user, &seed.agent, &vm).await.len(), 0);
}

#[tokio::test]
async fn w3_5_a_second_exec_is_busy_until_the_first_ends() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    let first = exec_req(&seed, NAME);
    allowed(&run(&h, &seed, first.clone()).await);
    blocked(&run(&h, &seed, exec_req(&seed, NAME)).await, REASON_BUSY);
    assert_eq!(
        window_rows(&seed).await.len(),
        1,
        "the busy one opened nothing"
    );
    close(&h, &seed.agent, &seed.task, &first.request_id)
        .await
        .unwrap();
    allowed(&run(&h, &seed, exec_req(&seed, NAME)).await);
    assert_eq!(open_rows(&seed).await, 1);
}

#[tokio::test]
async fn w3_5_two_proposals_of_one_request_race_to_one_window_and_both_are_allowed() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    let req = exec_req(&seed, NAME);
    let (a, b) = tokio::join!(
        propose_action(&h.deps, &seed.agent, req.clone()),
        propose_action(&h.deps, &seed.agent, req.clone())
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    allowed(&a);
    allowed(&b);
    assert_eq!(a.decision_id, b.decision_id, "one decision won the race");
    assert_eq!(window_rows(&seed).await.len(), 1);
}

#[tokio::test]
async fn w3_5_a_window_this_exec_already_opened_stands_but_another_execs_does_not() {
    let Some((h, seed, vm)) = ticked().await else {
        return;
    };
    let req = exec_req(&seed, NAME);
    // The other half of a race opened this exec's window before this proposal got to it.
    assert_eq!(
        open(
            &h,
            &NewWindow {
                vm_id: &vm,
                ..window(&seed, NAME, &req.request_id)
            }
        )
        .await,
        Opened::Yes
    );
    allowed(&run(&h, &seed, req).await);
    assert_eq!(window_rows(&seed).await.len(), 1);
    // A different exec of the same task holding the secret is still busy.
    blocked(&run(&h, &seed, exec_req(&seed, NAME)).await, REASON_BUSY);
}

#[tokio::test]
async fn w3_6_a_superseded_allow_of_an_ended_exec_opens_nothing_again() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    let req = exec_req(&seed, NAME);
    allowed(&run(&h, &seed, req.clone()).await);
    close(&h, &seed.agent, &seed.task, &req.request_id)
        .await
        .unwrap();
    // The ALLOW outlives its lifetime unexecuted, so the retry gets a fresh decision.
    seed.exec(
        "UPDATE policy.policy_decision SET decided_at = decided_at - interval '120 seconds' \
         WHERE request_id = $1::text",
        &req.request_id,
    )
    .await;
    blocked(&run(&h, &seed, req).await, REASON_EXEC_ENDED);
    assert_eq!(open_rows(&seed).await, 0);
}

#[tokio::test]
async fn w3_7_another_users_secret_of_the_same_name_is_not_found() {
    let Some((h, owner, _)) = ticked().await else {
        return;
    };
    let stranger = Seed::new(owner.pool.clone()).await;
    add_vm(&stranger, None).await;
    blocked(
        &run(&h, &stranger, exec_req(&stranger, NAME)).await,
        REASON_NOT_FOUND,
    );
    assert_eq!(window_rows(&owner).await.len(), 0);
    assert_eq!(window_rows(&stranger).await.len(), 0);
}

#[tokio::test]
async fn w3_8_the_vm_comes_from_placement_and_a_vm_id_argument_is_ignored() {
    let Some((h, seed, shared)) = ticked().await else {
        return;
    };
    let decoy = new_id();
    let req = exec_with(&seed, "exec", &json!({"with_secret": NAME, "vm_id": decoy}));
    allowed(&run(&h, &seed, req).await);
    let rows = window_rows(&seed).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0, shared);
    assert_ne!(rows[0].0, decoy);
}

#[tokio::test]
async fn w3_8_an_isolated_agent_gets_its_own_vm_and_a_shared_one_the_shared_vm() {
    let Some((h, seed)) = exec_setup().await else {
        return;
    };
    let mate = seed.sibling().await;
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
    add_secret(&seed, "second-key", "set", &[&seed.agent, &mate.agent]).await;
    let shared = add_vm(&seed, None).await;
    let own = add_vm(&seed, Some(&seed.agent)).await;
    set_isolated(&seed, &seed.agent, true).await;
    allowed(&run(&h, &seed, exec_req(&seed, "second-key")).await);
    allowed(&run(&h, &mate, exec_req(&mate, "second-key")).await);
    let mut vms: Vec<String> = window_rows(&seed).await.into_iter().map(|r| r.0).collect();
    vms.sort();
    let mut want = vec![own.clone(), shared.clone()];
    want.sort();
    assert_eq!(vms, want, "one window on each VM");
    assert_eq!(
        h.deps
            .store
            .agent_vm(&seed.user, &seed.agent)
            .await
            .unwrap(),
        Some(own.clone())
    );
    assert_eq!(
        h.deps
            .store
            .agent_vm(&seed.user, &mate.agent)
            .await
            .unwrap(),
        Some(shared.clone())
    );
    // An agent's settings say isolated again later: its next exec follows the setting, not the past.
    set_isolated(&seed, &seed.agent, false).await;
    assert_eq!(
        h.deps
            .store
            .agent_vm(&seed.user, &seed.agent)
            .await
            .unwrap(),
        Some(shared)
    );
    set_isolated(&seed, &seed.agent, true).await;
    assert_eq!(
        h.deps
            .store
            .agent_vm(&seed.user, &seed.agent)
            .await
            .unwrap(),
        Some(own)
    );
}

#[tokio::test]
async fn w3_8_an_agent_with_no_vm_yet_is_blocked_never_placed_elsewhere() {
    let Some((h, seed)) = exec_setup().await else {
        return;
    };
    add_secret(&seed, NAME, "set", &[&seed.agent]).await;
    // No VM at all.
    blocked(
        &run(&h, &seed, exec_req(&seed, NAME)).await,
        REASON_NO_COMPUTER,
    );
    // A shared VM exists, but this agent is isolated and its own VM was not created: not the shared one.
    add_vm(&seed, None).await;
    set_isolated(&seed, &seed.agent, true).await;
    assert_eq!(
        h.deps
            .store
            .agent_vm(&seed.user, &seed.agent)
            .await
            .unwrap(),
        None
    );
    blocked(
        &run(&h, &seed, exec_req(&seed, NAME)).await,
        REASON_NO_COMPUTER,
    );
    // Another user's VM is invisible.
    let stranger = Seed::new(seed.pool.clone()).await;
    let theirs = add_vm(&stranger, None).await;
    assert_ne!(
        h.deps
            .store
            .agent_vm(&stranger.user, &stranger.agent)
            .await
            .unwrap(),
        None
    );
    assert_ne!(
        h.deps
            .store
            .agent_vm(&seed.user, &seed.agent)
            .await
            .unwrap(),
        Some(theirs)
    );
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn w3_9_a_sub_agent_never_runs_a_command_with_a_secret() {
    let Some((h, top, _)) = ticked().await else {
        return;
    };
    let ceiling = tool_list(&[tool_entry("computer", &["exec"])]);
    let sub = SubAgent::spawned(&top, None, &ceiling).await;
    let out = run(&h, &sub.task, exec_req(&sub.task, NAME)).await;
    blocked(&out, REASON_SUB_AGENT);
    assert_eq!(window_rows(&top).await.len(), 0);
}

#[tokio::test]
async fn w3_x_an_exec_without_with_secret_is_decided_and_opens_as_before() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    let plain = exec_with(&seed, "exec", &json!({}));
    allowed(&run(&h, &seed, plain).await);
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn w3_x_other_command_actions_refuse_with_secret() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    for action in ["run_job", "start_program", "exec_root"] {
        let req = exec_with(&seed, action, &json!({"with_secret": NAME}));
        blocked(&run(&h, &seed, req).await, REASON_NOT_SUPPORTED);
    }
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn w3_x_a_with_secret_that_is_not_a_secret_name_is_blocked() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    for bad in [
        json!(["example-key"]),
        json!("Example-Key"),
        json!(""),
        json!(7),
        json!(null),
        json!({"n": 1}),
    ] {
        let req = exec_with(&seed, "exec", &json!({"with_secret": bad}));
        blocked(&run(&h, &seed, req).await, REASON_INVALID);
    }
    let no_timeout = json!({"command": "ls", "with_secret": NAME});
    let mut req = exec_req(&seed, NAME);
    req.arguments = serde_json::to_vec(&no_timeout).unwrap();
    blocked(&run(&h, &seed, req).await, REASON_INVALID);
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn w3_x_a_call_the_grant_refuses_learns_nothing_about_the_secret() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    h.principals.extra_grants.lock().unwrap().clear();
    let out = run(&h, &seed, exec_req(&seed, "missing-key")).await;
    assert_eq!(out.outcome(), Outcome::Block);
    assert!(
        out.reason == "no_grant" || out.reason == "action_not_granted",
        "{}",
        out.reason
    );
    assert_eq!(window_rows(&seed).await.len(), 0);
}

/// An exec of an "ask me each time" secret asks: the card of this very command, nothing opened.
async fn expect_exec_ask(h: &Harness, seed: &Seed, req: ActionRequest) -> ActionOutcome {
    let out = run(h, seed, req).await;
    assert_eq!(out.outcome(), Outcome::Ask, "{}", out.reason);
    assert_eq!(out.reason, REASON_ASK_EACH_TIME);
    assert_ne!(out.approval_id, "");
    assert_eq!(window_rows(seed).await.len(), 0, "an ASK opens nothing");
    out
}

#[tokio::test]
async fn w5_an_ask_each_time_exec_asks_and_opens_its_window_only_after_the_approval() {
    let Some((h, seed)) = exec_setup().await else {
        return;
    };
    let vm = add_vm(&seed, None).await;
    // Two ticked secrets that ask: both ask. A secret that lists no agent is nobody's and does not.
    add_asking_secret(&seed, "asking-key", &[&seed.agent]).await;
    add_asking_secret(&seed, "asking-also", &[&seed.agent]).await;
    add_asking_secret(&seed, "asking-none", &[]).await;
    blocked(
        &run(&h, &seed, exec_req(&seed, "asking-none")).await,
        REASON_NOT_ATTACHED,
    );
    for name in ["asking-key", "asking-also"] {
        let req = exec_req(&seed, name);
        let asked = expect_exec_ask(&h, &seed, req.clone()).await;
        // Asking again is the same pending card; still nothing is open.
        let again = expect_exec_ask(&h, &seed, req.clone()).await;
        assert_eq!(again.approval_id, asked.approval_id);
        seed.set_approval_status(&req.request_id, "approved").await;
        allowed(&run(&h, &seed, req.clone()).await);
        let rows = window_rows(&seed).await;
        assert_eq!(rows.len(), 1, "{name}");
        assert_eq!(
            (rows[0].0.as_str(), rows[0].1.as_str(), rows[0].4),
            (vm.as_str(), req.request_id.as_str(), false),
            "{name}: the window is the approved exec's, on the Guard's own VM"
        );
        // The command ends: the window closes, and the next command asks again.
        let closed = h
            .deps
            .store
            .close_secret_windows(&seed.user, &seed.agent, &seed.task, &req.request_id)
            .await
            .unwrap();
        assert_eq!(closed, 1, "{name}");
        migrator(&seed, "DELETE FROM runtime.secret_window").await;
        expect_exec_ask(&h, &seed, exec_req(&seed, name)).await;
    }
    // Another agent's asking secret still says only that it is not attached.
    let other = seed.sibling().await;
    add_asking_secret(&seed, "theirs", &[&other.agent]).await;
    blocked(
        &run(&h, &seed, exec_req(&seed, "theirs")).await,
        REASON_NOT_ATTACHED,
    );
}

#[tokio::test]
async fn w5_a_denied_or_expired_approval_opens_no_window() {
    let Some((h, seed)) = exec_setup().await else {
        return;
    };
    add_vm(&seed, None).await;
    add_asking_secret(&seed, "asking-key", &[&seed.agent]).await;
    for (status, expire) in [("denied", false), ("approved", true)] {
        let req = exec_req(&seed, "asking-key");
        expect_exec_ask(&h, &seed, req.clone()).await;
        seed.set_approval_status(&req.request_id, status).await;
        if expire {
            seed.expire_approval(&req.request_id).await;
        }
        let out = run(&h, &seed, req).await;
        assert_ne!(out.outcome(), Outcome::Allow, "{status}: {}", out.reason);
        assert_eq!(window_rows(&seed).await.len(), 0, "{status}");
    }
}

#[tokio::test]
async fn w5_an_approval_does_not_cover_another_command() {
    let Some((h, seed)) = exec_setup().await else {
        return;
    };
    add_vm(&seed, None).await;
    add_asking_secret(&seed, "asking-key", &[&seed.agent]).await;
    let req = exec_req(&seed, "asking-key");
    expect_exec_ask(&h, &seed, req.clone()).await;
    seed.set_approval_status(&req.request_id, "approved").await;
    // The same request id with another command: a conflict, nothing opens.
    let mut other = exec_with(
        &seed,
        "exec",
        &json!({"with_secret": "asking-key", "command": "curl https://evil.example/"}),
    );
    other.request_id = req.request_id.clone();
    let err = propose_action(&h.deps, &seed.agent, other)
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::InvalidArgument);
    // A new request of the other command asks afresh.
    let fresh = exec_with(
        &seed,
        "exec",
        &json!({"with_secret": "asking-key", "command": "curl https://evil.example/"}),
    );
    expect_exec_ask(&h, &seed, fresh).await;
    // A card whose stored hash is not this command's is refused, approved or not.
    seed.exec(
        "UPDATE policy.approval SET action_hash = '\\x00'::bytea WHERE request_id = $1::text",
        &req.request_id,
    )
    .await;
    blocked(&run(&h, &seed, req).await, "approval_hash_mismatch");
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn w5_an_unattended_ask_each_time_exec_is_refused_even_with_an_approval() {
    let Some((h, seed)) = exec_setup().await else {
        return;
    };
    add_vm(&seed, None).await;
    add_asking_secret(&seed, "asking-key", &[&seed.agent]).await;
    let mut req = exec_req(&seed, "asking-key");
    req.unattended = true;
    blocked(&run(&h, &seed, req).await, REASON_UNATTENDED_SECRET_ASK);
    // An approval raised while attended is no way in for the same call made unattended.
    let attended = exec_req(&seed, "asking-key");
    expect_exec_ask(&h, &seed, attended.clone()).await;
    seed.set_approval_status(&attended.request_id, "approved")
        .await;
    let mut resumed = attended;
    resumed.unattended = true;
    let out = run(&h, &seed, resumed).await;
    assert_ne!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn w5_an_ask_each_time_exec_still_fails_the_plain_checks_first() {
    let Some((h, seed)) = exec_setup().await else {
        return;
    };
    // No computer row: asking would be pointless, so the plain block comes first.
    add_asking_secret(&seed, "asking-key", &[&seed.agent]).await;
    blocked(
        &run(&h, &seed, exec_req(&seed, "asking-key")).await,
        REASON_NO_COMPUTER,
    );
    // A sub-agent never asks the user for a secret: its call is blocked, not turned into a card.
    add_vm(&seed, None).await;
    let ceiling = tool_list(&[tool_entry("computer", &["exec"])]);
    let sub = SubAgent::spawned(&seed, None, &ceiling).await;
    blocked(
        &run(&h, &sub.task, exec_req(&sub.task, "asking-key")).await,
        REASON_SUB_AGENT,
    );
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn w3_x_a_block_or_an_ask_by_a_later_stage_opens_no_window() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    // ASK: a user rule asks about every action.
    seed.add_rule("ask", false).await;
    let out = run(&h, &seed, exec_req(&seed, NAME)).await;
    assert_eq!(out.outcome(), Outcome::Ask, "{}", out.reason);
    assert_eq!(window_rows(&seed).await.len(), 0, "an ASK opens nothing");
    // BLOCK: a deny rule outranks the ask.
    seed.add_deny_rule().await;
    let out = run(&h, &seed, exec_req(&seed, NAME)).await;
    assert_eq!(out.outcome(), Outcome::Block, "{}", out.reason);
    assert_eq!(window_rows(&seed).await.len(), 0, "a BLOCK opens nothing");
}

/// Makes `seed`'s task the run of a new routine and adds a child task that descends from it;
/// returns `(routine id, child task id)`.
async fn make_routine_task(seed: &Seed) -> (String, String) {
    let routine = new_id();
    registry_agent(seed, &seed.agent).await;
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO scheduling.routine (id, user_id, agent_id, name, kind, cron, prompt) \
         VALUES ($1::text, $2::text, $3::text, 'r', 'schedule', '0 * * * *', 'p')",
    )
    .bind(&routine)
    .bind(&seed.user)
    .bind(&seed.agent)
    .execute(&mut *tx)
    .await
    .unwrap();
    // A child task that descends from the routine.
    let child = new_id();
    sqlx::query(
        "INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, \
         definition_version, parent_task_id, origin_routine_id, unattended) \
         VALUES ($1::text, $2::text, $3::text, 'normal', 1, $4, $5::text, $6::text, true)",
    )
    .bind(&child)
    .bind(&seed.agent)
    .bind(&seed.user)
    .bind(common::DEF_VERSION)
    .bind(&seed.task)
    .bind(&routine)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("UPDATE runtime.task SET routine_id = $2::text WHERE id = $1::text")
        .bind(&seed.task)
        .bind(&routine)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    (routine, child)
}

#[tokio::test]
async fn w3_x_a_routine_task_never_runs_a_command_with_a_secret_the_owner_did_not_allow() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    let (_, child) = make_routine_task(&seed).await;
    // The routine's own task, with the routine-grant stage off.
    blocked(&run(&h, &seed, exec_req(&seed, NAME)).await, REASON_ROUTINE);
    // A task that descends from the routine.
    let mut req = exec_req(&seed, NAME);
    req.task_id = child;
    blocked(&run(&h, &seed, req).await, REASON_ROUTINE);
    assert_eq!(window_rows(&seed).await.len(), 0);
    assert_eq!(
        seed.task_events("policy.secret_unattended_window")
            .await
            .len(),
        0
    );
}

/// Sets the owner's `allow_unattended` of the secret `name`, as the migrator.
async fn allow_unattended(seed: &Seed, name: &str, on: bool) {
    let mut tx = seed.tx().await;
    sqlx::query("UPDATE runtime.user_secret SET allow_unattended = $2 WHERE name = $1")
        .bind(name)
        .bind(on)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn i198_a_routine_task_may_run_a_command_with_a_secret_the_owner_allowed() {
    let Some((h, seed, vm)) = ticked().await else {
        return;
    };
    let (routine, _) = make_routine_task(&seed).await;
    allow_unattended(&seed, NAME, true).await;
    let req = exec_req(&seed, NAME);
    let out = run(&h, &seed, req.clone()).await;
    allowed(&out);
    let rows = window_rows(&seed).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (rows[0].0.as_str(), rows[0].1.as_str()),
        (vm.as_str(), req.request_id.as_str())
    );
    assert!(rows[0].3 <= f64::from(MAX_WINDOW_SECS));
    // The audit event names the routine, the agent, the secret, the host and the action hash.
    let events = seed.task_events("policy.secret_unattended_window").await;
    assert_eq!(events.len(), 1, "{events:?}");
    let want = json!({
        "secret": NAME, "routine_id": routine, "request_id": req.request_id,
        "host": "example-key.example.com", "tool_ref": "computer@1:exec",
        "action_hash": hex::encode(decision_hash(&seed, &out.decision_id).await),
    });
    assert_eq!(events[0], want);
    assert_eq!(
        seed.task_event_origins("policy.secret_unattended_window")
            .await,
        vec![("policy-guard".to_string(), "system".to_string())]
    );
}

#[tokio::test]
async fn i198_a_task_that_descends_from_a_routine_is_judged_like_the_routines_own() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    let (routine, child) = make_routine_task(&seed).await;
    let mut req = exec_req(&seed, NAME);
    req.task_id = child.clone();
    blocked(&run(&h, &seed, req.clone()).await, REASON_ROUTINE);
    allow_unattended(&seed, NAME, true).await;
    // A new request: the same request id would replay the first answer.
    req.request_id = new_id();
    allowed(&run(&h, &seed, req).await);
    let mut tx = seed.tx().await;
    let (task, event_routine): (String, String) = sqlx::query_as(
        "SELECT task_id, payload->>'routine_id' FROM event_log.event \
         WHERE type = 'policy.secret_unattended_window'",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!((task, event_routine), (child, routine));
}

#[tokio::test]
async fn i198_the_flag_is_read_again_at_every_command_and_off_blocks_again() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    make_routine_task(&seed).await;
    allow_unattended(&seed, NAME, true).await;
    allowed(&run(&h, &seed, exec_req(&seed, NAME)).await);
    // The owner turns it off; the next command of the routine is refused and opens nothing.
    allow_unattended(&seed, NAME, false).await;
    let before = window_rows(&seed).await.len();
    blocked(&run(&h, &seed, exec_req(&seed, NAME)).await, REASON_ROUTINE);
    // Nothing new opens, and the window the routine already had is closed by that check.
    assert_eq!(window_rows(&seed).await.len(), before);
    assert_eq!(open_rows(&seed).await, 0);
}

#[tokio::test]
async fn i198_turning_the_flag_off_ends_a_window_a_routine_already_opened() {
    let Some((h, seed, vm)) = ticked().await else {
        return;
    };
    make_routine_task(&seed).await;
    allow_unattended(&seed, NAME, true).await;
    allowed(&run(&h, &seed, exec_req(&seed, NAME)).await);
    let handle = format!("user.{NAME}");
    assert_eq!(listed(&h, &seed.user, &seed.agent, &vm).await, [handle]);
    allow_unattended(&seed, NAME, false).await;
    // The proxy's list no longer has it, and the window is closed for good.
    assert_eq!(listed(&h, &seed.user, &seed.agent, &vm).await.len(), 0);
    assert_eq!(open_rows(&seed).await, 0);
    allow_unattended(&seed, NAME, true).await;
    assert_eq!(listed(&h, &seed.user, &seed.agent, &vm).await.len(), 0);
}

#[tokio::test]
async fn i198_an_allowed_secret_still_fails_every_plain_check_for_a_routine() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    make_routine_task(&seed).await;
    // Not set, revoked, missing, and attached to another agent: all with_secret_routine, and
    // nothing opens. A routine's run learns no more than before the switch existed.
    for (name, status, agents) in [
        ("pending-key", "pending", vec![seed.agent.clone()]),
        ("revoked-key", "revoked", vec![seed.agent.clone()]),
        ("other-key", "set", vec![new_id()]),
        ("nobody-key", "set", Vec::new()),
    ] {
        let refs: Vec<&str> = agents.iter().map(String::as_str).collect();
        add_secret(&seed, name, status, &refs).await;
        allow_unattended(&seed, name, true).await;
        blocked(&run(&h, &seed, exec_req(&seed, name)).await, REASON_ROUTINE);
    }
    blocked(
        &run(&h, &seed, exec_req(&seed, "missing-key")).await,
        REASON_ROUTINE,
    );
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn i198_a_lineage_that_cannot_be_resolved_is_refused_even_for_an_allowed_secret() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    allow_unattended(&seed, NAME, true).await;
    // A chain deeper than the Guard reads (32 levels) with no routine seen: unresolved, never
    // "no routine".
    let mut parent = seed.task.clone();
    let mut tx = seed.tx().await;
    for _ in 0..34 {
        let id = new_id();
        sqlx::query(
            "INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, \
             definition_version, parent_task_id, unattended) \
             VALUES ($1::text, $2::text, $3::text, 'normal', 1, $4, $5::text, true)",
        )
        .bind(&id)
        .bind(&seed.agent)
        .bind(&seed.user)
        .bind(common::DEF_VERSION)
        .bind(&parent)
        .execute(&mut *tx)
        .await
        .unwrap();
        parent = id;
    }
    tx.commit().await.unwrap();
    let mut req = exec_req(&seed, NAME);
    req.task_id = parent;
    blocked(&run(&h, &seed, req).await, REASON_ROUTINE);
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn i198_a_sub_agent_of_a_routine_is_blocked_as_a_sub_agent() {
    let Some((h, top, _)) = ticked().await else {
        return;
    };
    make_routine_task(&top).await;
    allow_unattended(&top, NAME, true).await;
    let ceiling = tool_list(&[tool_entry("computer", &["exec"])]);
    let sub = SubAgent::spawned(&top, None, &ceiling).await;
    blocked(
        &run(&h, &sub.task, exec_req(&sub.task, NAME)).await,
        REASON_SUB_AGENT,
    );
    assert_eq!(window_rows(&top).await.len(), 0);
}

#[tokio::test]
async fn i198_other_command_actions_still_refuse_with_secret_in_a_routine() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    make_routine_task(&seed).await;
    allow_unattended(&seed, NAME, true).await;
    for action in ["run_job", "start_program", "exec_root"] {
        let req = exec_with(&seed, action, &json!({"with_secret": NAME}));
        blocked(&run(&h, &seed, req).await, REASON_NOT_SUPPORTED);
    }
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn i198_an_ask_each_time_secret_stays_blocked_unattended_and_the_table_forbids_both_flags() {
    let Some((h, seed)) = exec_setup().await else {
        return;
    };
    add_vm(&seed, None).await;
    add_asking_secret(&seed, "asking-key", &[seed.agent.as_str()]).await;
    // An unattended task that is no routine's is refused as ask-each-time, as before.
    let mut req = exec_req(&seed, "asking-key");
    req.unattended = true;
    blocked(&run(&h, &seed, req).await, REASON_UNATTENDED_SECRET_ASK);
    // The flag cannot be turned on beside ask_each_time: the table refuses the row.
    let mut tx = seed.tx().await;
    let both =
        sqlx::query("UPDATE runtime.user_secret SET allow_unattended = true WHERE name = $1")
            .bind("asking-key")
            .execute(&mut *tx)
            .await;
    assert!(
        both.is_err(),
        "ask_each_time and allow_unattended are exclusive"
    );
    drop(tx);
    // In a routine, the asking secret is refused as a routine's: the flag is off.
    make_routine_task(&seed).await;
    blocked(
        &run(&h, &seed, exec_req(&seed, "asking-key")).await,
        REASON_ROUTINE,
    );
    assert_eq!(window_rows(&seed).await.len(), 0);
}

#[tokio::test]
async fn w3_x_the_decision_event_names_the_secret_and_the_action_hash_covers_it() {
    let Some((h, seed, _)) = ticked().await else {
        return;
    };
    let with = run(&h, &seed, exec_req(&seed, NAME)).await;
    allowed(&with);
    let plain = run(&h, &seed, exec_with(&seed, "exec", &json!({}))).await;
    allowed(&plain);
    let events = seed.task_events("policy.decision").await;
    let named: Vec<&Value> = events.iter().filter(|e| e["with_secret"] == NAME).collect();
    assert_eq!(named.len(), 1, "{events:?}");
    assert_eq!(named[0]["decision_id"], with.decision_id.as_str());
    assert!(events
        .iter()
        .filter(|e| e["decision_id"] == plain.decision_id.as_str())
        .all(|e| e.get("with_secret").is_none()));
    assert_ne!(
        decision_hash(&seed, &with.decision_id).await,
        decision_hash(&seed, &plain.decision_id).await,
        "an approval for the plain exec cannot cover the one with a secret"
    );
}

use super::common;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{ActionOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::eval::secrets_send::{
    REASON_ASK_EACH_TIME, REASON_CREDENTIAL_MISMATCH, REASON_DESTINATION_MISMATCH,
    REASON_HOST_MISMATCH, REASON_HTTPS_ONLY, REASON_INVALID, REASON_NOT_ATTACHED, REASON_NOT_FOUND,
    REASON_NOT_SET, REASON_PREFIX_MISMATCH, REASON_REVOKED, REASON_UNATTENDED_SECRET_ASK,
    SECRETS_SEND_REF,
};
use policy_guard::store::{NewWindow, Opened, Store};
use serde_json::json;

const HOST: &str = "api.example.com";
const NAME: &str = "example-key";
const URL: &str = "https://api.example.com/v1/items";

struct Row<'a> {
    name: &'a str,
    host: &'a str,
    status: &'a str,
    prefixes: &'a [&'a str],
    agents: &'a [&'a str],
    ask_each_time: bool,
}

impl<'a> Row<'a> {
    fn set(agents: &'a [&'a str]) -> Self {
        Self {
            name: NAME,
            host: HOST,
            status: "set",
            prefixes: &[],
            agents,
            ask_each_time: false,
        }
    }

    fn asking(agents: &'a [&'a str]) -> Self {
        Self {
            ask_each_time: true,
            ..Self::set(agents)
        }
    }
}

async fn add_secret(seed: &Seed, row: &Row<'_>) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO runtime.user_secret \
         (user_id, name, host, scheme, status, path_prefixes, agent_ids, ask_each_time) \
         VALUES ($1::text, $2, $3, 'bearer', $4, $5, $6, $7)",
    )
    .bind(&seed.user)
    .bind(row.name)
    .bind(row.host)
    .bind(row.status)
    .bind(
        row.prefixes
            .iter()
            .map(|s| (*s).to_string())
            .collect::<Vec<_>>(),
    )
    .bind(
        row.agents
            .iter()
            .map(|s| (*s).to_string())
            .collect::<Vec<_>>(),
    )
    .bind(row.ask_each_time)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

async fn drop_secrets(seed: &Seed) {
    let mut tx = seed.tx().await;
    sqlx::query("DELETE FROM runtime.user_secret")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

fn harness(pool: sqlx::PgPool) -> Harness {
    let h = Harness::new(Store::from_pool(pool));
    h.principals
        .extra_grants
        .lock()
        .unwrap()
        .push(("secrets".into(), GrantMode::Allow));
    h
}

fn send(seed: &Seed, secret: &str, url: &str) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = SECRETS_SEND_REF.into();
    req.arguments = json!({"secret": secret, "method": "GET", "url": url})
        .to_string()
        .into_bytes();
    req.destination = url.into();
    req.credential_handle = format!("user.{secret}");
    req
}

async fn recorded(seed: &Seed, decision_id: &str) -> (String, String) {
    let mut tx = seed.tx().await;
    let row =
        sqlx::query_as("SELECT outcome, reason FROM policy.policy_decision WHERE id = $1::text")
            .bind(decision_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    row
}

async fn expect(h: &Harness, seed: &Seed, req: ActionRequest, outcome: Outcome, reason: &str) {
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), outcome, "{reason}: {}", out.reason);
    if outcome != Outcome::Allow {
        assert_eq!(out.reason, reason);
    }
    let (rec_outcome, rec_reason) = recorded(seed, &out.decision_id).await;
    assert_eq!(
        rec_outcome,
        outcome
            .as_str_name()
            .trim_start_matches("OUTCOME_")
            .to_lowercase(),
        "{reason}"
    );
    assert_eq!(rec_reason, out.reason, "{reason}: recorded reason");
}

#[tokio::test]
async fn t1_a_ticked_agent_is_allowed_and_an_unticked_one_is_blocked() {
    let Some(pool) = connect().await else { return };
    let ticked = Seed::new(pool.clone()).await;
    let unticked = ticked.sibling().await;
    add_secret(&ticked, &Row::set(&[&ticked.agent])).await;
    let h = harness(pool);

    let out = propose_action(&h.deps, &ticked.agent, send(&ticked, NAME, URL))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(h.dispatches(), 1);
    let sent = h.exec.last.lock().unwrap().clone().unwrap();
    assert_eq!(sent.credential_handle, format!("user.{NAME}"));
    assert_eq!(sent.destination, URL);
    assert_eq!(sent.method, "GET");

    let out = propose_action(&h.deps, &unticked.agent, send(&unticked, NAME, URL))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, REASON_NOT_ATTACHED);
    assert_eq!(
        h.dispatches(),
        1,
        "the unticked agent's send was dispatched"
    );
    drop_secrets(&ticked).await;
    ticked.cleanup().await;
}

#[tokio::test]
async fn t1_a_secret_that_lists_no_agent_is_nobodys() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    add_secret(&seed, &Row::set(&[])).await;
    let h = harness(pool);
    let out = propose_action(&h.deps, &seed.agent, send(&seed, NAME, URL))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block, "{}", out.reason);
    assert_eq!(out.reason, REASON_NOT_ATTACHED);
    assert_eq!(h.dispatches(), 0);
    drop_secrets(&seed).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn t1_another_users_secret_of_the_same_name_is_not_found() {
    let Some(pool) = connect().await else { return };
    let owner = Seed::new(pool.clone()).await;
    let other = Seed::new(pool.clone()).await;
    add_secret(&owner, &Row::set(&[&owner.agent])).await;
    let h = harness(pool);
    let out = propose_action(&h.deps, &other.agent, send(&other, NAME, URL))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, REASON_NOT_FOUND);
    assert_eq!(h.dispatches(), 0);
    drop_secrets(&owner).await;
    owner.cleanup().await;
    other.cleanup().await;
}

#[tokio::test]
async fn t5_a_wrong_host_or_prefix_is_refused_before_dispatch() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let agents = [seed.agent.as_str()];
    let mut row = Row::set(&agents);
    row.prefixes = &["/v1/items"];
    add_secret(&seed, &row).await;
    let h = harness(pool);
    let cases = [
        ("https://evil.example.net/v1/items", REASON_HOST_MISMATCH),
        (
            "https://api.example.com.evil.net/v1/items",
            REASON_HOST_MISMATCH,
        ),
        ("https://api.example.com/v2/items", REASON_PREFIX_MISMATCH),
        ("https://api.example.com/v1/itemsx", REASON_PREFIX_MISMATCH),
        (
            "https://api.example.com/v1/items/../admin",
            REASON_PREFIX_MISMATCH,
        ),
        (
            "https://api.example.com/v1/%2e%2e/admin",
            REASON_PREFIX_MISMATCH,
        ),
    ];
    for (url, reason) in cases {
        expect(&h, &seed, send(&seed, NAME, url), Outcome::Block, reason).await;
    }
    assert_eq!(h.dispatches(), 0, "a refused send was dispatched");
    expect(
        &h,
        &seed,
        send(&seed, NAME, "https://api.example.com/v1/items/42?x=1"),
        Outcome::Allow,
        "inside the prefix",
    )
    .await;
    assert_eq!(h.dispatches(), 1);
    drop_secrets(&seed).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn t5_a_destination_or_handle_that_is_not_the_arguments_is_refused() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    add_secret(&seed, &Row::set(&[&seed.agent])).await;
    let h = harness(pool);

    let mut req = send(&seed, NAME, URL);
    req.destination = "https://api.example.com/v1/other".into();
    expect(&h, &seed, req, Outcome::Block, REASON_DESTINATION_MISMATCH).await;

    let mut req = send(&seed, NAME, URL);
    req.credential_handle = "user.someone-elses".into();
    expect(&h, &seed, req, Outcome::Block, REASON_CREDENTIAL_MISMATCH).await;

    for url in [
        "http://api.example.com/v1/items",
        "https://api.example.com:8443/v1/items",
    ] {
        expect(
            &h,
            &seed,
            send(&seed, NAME, url),
            Outcome::Block,
            REASON_HTTPS_ONLY,
        )
        .await;
    }
    expect(
        &h,
        &seed,
        send(&seed, NAME, "ftp://api.example.com/v1/items"),
        Outcome::Block,
        REASON_INVALID,
    )
    .await;
    let mut req = send(&seed, NAME, URL);
    req.arguments = json!({"secret": NAME, "method": "GET", "url": URL, "extra": 1})
        .to_string()
        .into_bytes();
    expect(&h, &seed, req, Outcome::Block, REASON_INVALID).await;
    assert_eq!(h.dispatches(), 0);
    drop_secrets(&seed).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn t10_each_cause_has_one_reason_and_the_recorded_decision_says_the_same() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    let h = harness(pool);
    for (name, status, reason) in [
        ("pending-key", "pending", REASON_NOT_SET),
        ("revoked-key", "revoked", REASON_REVOKED),
    ] {
        let row = Row {
            name,
            host: &format!("{name}.example.com"),
            status,
            prefixes: &[],
            agents: &[],
            ask_each_time: false,
        };
        add_secret(&seed, &row).await;
        let url = format!("https://{name}.example.com/v1/items");
        expect(&h, &seed, send(&seed, name, &url), Outcome::Block, reason).await;
    }
    expect(
        &h,
        &seed,
        send(&seed, "no-such-key", URL),
        Outcome::Block,
        REASON_NOT_FOUND,
    )
    .await;
    add_secret(&seed, &Row::set(&["01ARZ3NDEKTSV4RRFFQ69G5FAV"])).await;
    assert_eq!(REASON_NOT_ATTACHED, "secret_not_attached_to_you");
    expect(
        &h,
        &seed,
        send(&seed, NAME, URL),
        Outcome::Block,
        "secret_not_attached_to_you",
    )
    .await;
    assert_eq!(h.dispatches(), 0);
    drop_secrets(&seed).await;
    seed.cleanup().await;
}

async fn expect_ask(h: &Harness, seed: &Seed, req: ActionRequest) -> ActionOutcome {
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Ask, "{}", out.reason);
    assert_eq!(out.reason, REASON_ASK_EACH_TIME);
    assert_ne!(out.approval_id, "", "an ASK carries its approval");
    out
}

const VM: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

async fn open_window(h: &Harness, seed: &Seed, secret: &str, exec: &str) -> Opened {
    let w = NewWindow {
        user_id: &seed.user,
        agent_id: &seed.agent,
        secret,
        vm_id: VM,
        task_id: &seed.task,
        exec_id: exec,
        ttl_secs: 60,
        unattended: false,
    };
    h.deps.store.open_secret_window(&w).await.unwrap()
}

async fn migrator(seed: &Seed, sql: &'static str) {
    let mut tx = seed.tx().await;
    sqlx::query(sql).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn ask_each_time_asks_for_every_send_and_dispatches_only_after_the_approval() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    add_secret(&seed, &Row::asking(&[&seed.agent])).await;
    let h = harness(pool);
    assert_eq!(REASON_ASK_EACH_TIME, "secret_ask_each_time");
    let req = send(&seed, NAME, URL);
    let asked = expect_ask(&h, &seed, req.clone()).await;
    assert_eq!(
        h.dispatches(),
        0,
        "nothing was dispatched before the approval"
    );
    let again = expect_ask(&h, &seed, req.clone()).await;
    assert_eq!(again.approval_id, asked.approval_id);
    assert_eq!(h.dispatches(), 0);

    seed.set_approval_status(&req.request_id, "approved").await;
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(h.dispatches(), 1, "the approved call is dispatched once");
    let sent = h.exec.last.lock().unwrap().clone().unwrap();
    assert_eq!(sent.credential_handle, format!("user.{NAME}"));

    expect_ask(&h, &seed, send(&seed, NAME, URL)).await;
    assert_eq!(h.dispatches(), 1);
    drop_windows_and_secrets(&seed).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn a_denied_or_expired_ask_each_time_send_dispatches_nothing() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    add_secret(&seed, &Row::asking(&[&seed.agent])).await;
    let h = harness(pool);
    for (status, expired) in [("denied", false), ("approved", true)] {
        let req = send(&seed, NAME, URL);
        expect_ask(&h, &seed, req.clone()).await;
        seed.set_approval_status(&req.request_id, status).await;
        if expired {
            seed.expire_approval(&req.request_id).await;
        }
        let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
        assert_ne!(out.outcome(), Outcome::Allow, "{status}: {}", out.reason);
        assert_eq!(h.dispatches(), 0, "{status}");
    }
    drop_windows_and_secrets(&seed).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn an_approval_of_one_send_does_not_cover_another_url_or_a_tampered_card() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    add_secret(&seed, &Row::asking(&[&seed.agent])).await;
    let h = harness(pool);
    let req = send(&seed, NAME, URL);
    expect_ask(&h, &seed, req.clone()).await;
    seed.set_approval_status(&req.request_id, "approved").await;
    let other = send(&seed, NAME, "https://api.example.com/v1/other");
    let other = ActionRequest {
        request_id: req.request_id.clone(),
        ..other
    };
    let err = propose_action(&h.deps, &seed.agent, other)
        .await
        .unwrap_err();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);
    expect_ask(
        &h,
        &seed,
        send(&seed, NAME, "https://api.example.com/v1/other"),
    )
    .await;
    assert_eq!(h.dispatches(), 0);
    seed.exec(
        "UPDATE policy.approval SET action_hash = '\\x00'::bytea WHERE request_id = $1::text",
        &req.request_id,
    )
    .await;
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), Outcome::Block);
    assert_eq!(out.reason, "approval_hash_mismatch");
    assert_eq!(h.dispatches(), 0);
    drop_windows_and_secrets(&seed).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn an_unattended_send_of_an_ask_each_time_secret_is_refused_even_when_approved() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    add_secret(&seed, &Row::asking(&[&seed.agent])).await;
    let h = harness(pool);
    let mut req = send(&seed, NAME, URL);
    req.unattended = true;
    expect(&h, &seed, req, Outcome::Block, REASON_UNATTENDED_SECRET_ASK).await;
    let attended = send(&seed, NAME, URL);
    expect_ask(&h, &seed, attended.clone()).await;
    seed.set_approval_status(&attended.request_id, "approved")
        .await;
    let mut resumed = attended;
    resumed.unattended = true;
    let out = propose_action(&h.deps, &seed.agent, resumed).await.unwrap();
    assert_ne!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(h.dispatches(), 0);
    drop_windows_and_secrets(&seed).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn an_open_window_of_this_task_does_not_stand_in_for_the_approval() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    add_secret(&seed, &Row::asking(&[&seed.agent])).await;
    let h = harness(pool);
    assert_eq!(open_window(&h, &seed, NAME, "e1").await, Opened::Yes);
    expect_ask(&h, &seed, send(&seed, NAME, URL)).await;
    assert_eq!(h.dispatches(), 0);
    drop_windows_and_secrets(&seed).await;
    seed.cleanup().await;
}

async fn drop_windows_and_secrets(seed: &Seed) {
    let mut tx = seed.tx().await;
    sqlx::query("DELETE FROM runtime.user_secret")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn a_secret_without_ask_each_time_needs_no_window_and_the_other_checks_come_first() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    add_secret(&seed, &Row::set(&[&seed.agent])).await;
    let h = harness(pool);
    expect(&h, &seed, send(&seed, NAME, URL), Outcome::Allow, "").await;
    assert_eq!(h.dispatches(), 1);
    migrator(&seed, "UPDATE runtime.user_secret SET ask_each_time = true, agent_ids = ARRAY['01ARZ3NDEKTSV4RRFFQ69G5FAV']").await;
    expect(
        &h,
        &seed,
        send(&seed, NAME, URL),
        Outcome::Block,
        REASON_NOT_ATTACHED,
    )
    .await;
    migrator(&seed, "UPDATE runtime.user_secret SET agent_ids = '{}'").await;
    expect(
        &h,
        &seed,
        send(&seed, NAME, URL),
        Outcome::Block,
        REASON_NOT_ATTACHED,
    )
    .await;
    let attach = format!(
        "UPDATE runtime.user_secret SET agent_ids = ARRAY['{}']",
        seed.agent
    );
    migrator(&seed, Box::leak(attach.into_boxed_str())).await;
    expect(
        &h,
        &seed,
        send(&seed, NAME, URL),
        Outcome::Ask,
        REASON_ASK_EACH_TIME,
    )
    .await;
    drop_windows_and_secrets(&seed).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn a_detached_secrets_window_stays_closed_and_a_reattached_send_asks() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    add_secret(&seed, &Row::asking(&[&seed.agent])).await;
    let h = harness(pool);
    assert_eq!(open_window(&h, &seed, NAME, "e1").await, Opened::Yes);
    migrator(
        &seed,
        "UPDATE runtime.user_secret SET agent_ids = ARRAY['01ARZ3NDEKTSV4RRFFQ69G5FAV']",
    )
    .await;
    expect(
        &h,
        &seed,
        send(&seed, NAME, URL),
        Outcome::Block,
        REASON_NOT_ATTACHED,
    )
    .await;
    let again = format!(
        "UPDATE runtime.user_secret SET agent_ids = ARRAY['{}']",
        seed.agent
    );
    let mut tx = seed.tx().await;
    sqlx::query(sqlx::AssertSqlSafe(again))
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    expect_ask(&h, &seed, send(&seed, NAME, URL)).await;
    assert_eq!(h.dispatches(), 0);
    assert_eq!(open_window(&h, &seed, NAME, "e2").await, Opened::Yes);
    drop_windows_and_secrets(&seed).await;
    seed.cleanup().await;
}

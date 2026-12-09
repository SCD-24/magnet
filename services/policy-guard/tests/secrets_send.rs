//! `secrets@1:send` on the proposal path (#45 path 1), against the real `runtime.user_secret` rows
//! (DB-gated on `DATABASE_URL`; the risk registry, the executor and the judge are fakes): a ticked
//! agent is allowed and dispatched under the derived handle, an unticked one is blocked, a wrong
//! host or path prefix is refused before anything is dispatched, and every cause has one reason that
//! the recorded decision repeats.
mod common;

use common::{connect, Harness, Seed};
use guard_proto::guard::v1::{ActionRequest, GrantMode, Outcome};
use policy_guard::api::propose_action;
use policy_guard::eval::secrets_send::{
    REASON_CREDENTIAL_MISMATCH, REASON_DESTINATION_MISMATCH, REASON_HOST_MISMATCH,
    REASON_HTTPS_ONLY, REASON_INVALID, REASON_NOT_ATTACHED, REASON_NOT_FOUND, REASON_NOT_SET,
    REASON_PREFIX_MISMATCH, REASON_REVOKED, SECRETS_SEND_REF,
};
use policy_guard::store::Store;
use serde_json::json;

const HOST: &str = "api.example.com";
const NAME: &str = "example-key";
const URL: &str = "https://api.example.com/v1/items";

/// The seeded secret's columns that vary between tests.
struct Row<'a> {
    name: &'a str,
    host: &'a str,
    status: &'a str,
    prefixes: &'a [&'a str],
    agents: &'a [&'a str],
}

impl<'a> Row<'a> {
    fn set(agents: &'a [&'a str]) -> Self {
        Self {
            name: NAME,
            host: HOST,
            status: "set",
            prefixes: &[],
            agents,
        }
    }
}

/// Inserts a secret of `seed`'s user, as the migrator (the Guard's own login cannot write it).
async fn add_secret(seed: &Seed, row: &Row<'_>) {
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO runtime.user_secret \
         (user_id, name, host, scheme, status, path_prefixes, agent_ids) \
         VALUES ($1::text, $2, $3, 'bearer', $4, $5, $6)",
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
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// Removes the user's secrets (tenant-scoped, as the migrator).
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

/// A send of `secret` to `url`, with the destination and handle the worker proposes.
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

/// The recorded `(outcome, reason)` of `decision_id`.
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

/// Proposes `req` as `seed`'s agent and asserts the outcome and reason, and the recorded decision.
async fn expect(h: &Harness, seed: &Seed, req: ActionRequest, outcome: Outcome, reason: &str) {
    let out = propose_action(&h.deps, &seed.agent, req).await.unwrap();
    assert_eq!(out.outcome(), outcome, "{reason}: {}", out.reason);
    if outcome == Outcome::Block {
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
async fn t1_a_secret_that_lists_no_agent_is_open_to_every_agent() {
    let Some(pool) = connect().await else { return };
    let seed = Seed::new(pool.clone()).await;
    add_secret(&seed, &Row::set(&[])).await;
    let h = harness(pool);
    let out = propose_action(&h.deps, &seed.agent, send(&seed, NAME, URL))
        .await
        .unwrap();
    assert_eq!(out.outcome(), Outcome::Allow, "{}", out.reason);
    assert_eq!(h.dispatches(), 1);
    drop_secrets(&seed).await;
    seed.cleanup().await;
}

#[tokio::test]
async fn t1_another_users_secret_of_the_same_name_is_not_found() {
    let Some(pool) = connect().await else { return };
    let owner = Seed::new(pool.clone()).await;
    let other = Seed::new(pool.clone()).await;
    add_secret(&owner, &Row::set(&[])).await;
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
    let mut row = Row::set(&[]);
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
    add_secret(&seed, &Row::set(&[])).await;
    let h = harness(pool);

    let mut req = send(&seed, NAME, URL);
    req.destination = "https://api.example.com/v1/other".into();
    expect(&h, &seed, req, Outcome::Block, REASON_DESTINATION_MISMATCH).await;

    let mut req = send(&seed, NAME, URL);
    req.credential_handle = "user.someone-elses".into();
    expect(&h, &seed, req, Outcome::Block, REASON_CREDENTIAL_MISMATCH).await;

    // Plain HTTP and another port have their own reason; an unreadable URL and a non-object body
    // are not a send at all.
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
    // One code for "this agent is not ticked" in every layer: the Guard's reason is the wire string
    // the egress proxy refuses with, the proxy's VM log label and `secrets__list` give.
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

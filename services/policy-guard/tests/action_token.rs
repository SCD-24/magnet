//! The action token on every ALLOW of a runtime-executed tool: fresh, race loser, replay and
//! batch; none on messages, ASK or BLOCK; never persisted; UNAVAILABLE without a signing key.
//! DB-gated on `DATABASE_URL`, fake clients.
mod common;

use std::cell::RefCell;
use std::sync::Once;
use std::time::Duration;

use common::{connect, Harness, Seed};
use exec_token::{verify_action, ActionClaims, KeySet, AUDIENCE_AGENT_COMPUTER};
use guard_proto::guard::v1::action_result::Result as Item;
use guard_proto::guard::v1::{ActionBatch, ActionOutcome, ActionRequest, GrantMode, Outcome};
use policy_guard::api::{propose_action, propose_actions};
use policy_guard::eval::{action_hash, HashInput};
use policy_guard::store::{insert_decision, NewDecision, Store};
use policy_guard::token::{unix_now, Keyring, SharedKeyring};
use tracing_subscriber::fmt::MakeWriter;

/// The harness's `computer_decision_ttl_secs`.
const TTL_SECS: u64 = 60;
/// How long the racing proposal must still be waiting on the held insert.
const STILL_WAITING: Duration = Duration::from_millis(300);

async fn setup() -> Option<(Seed, Harness)> {
    let pool = connect().await?;
    let seed = Seed::new(pool.clone()).await;
    let h = Harness::new(Store::from_pool(pool));
    let mut grants = h.principals.extra_grants.lock().unwrap();
    grants.push(("computer".into(), GrantMode::Allow));
    grants.push(("files".into(), GrantMode::Allow));
    grants.push(("askme".into(), GrantMode::Approve));
    drop(grants);
    Some((seed, h))
}

fn files_request(seed: &Seed) -> ActionRequest {
    let mut req = seed.request();
    req.tool_ref = "files@1:write".into();
    req.destination = "internal:files".into();
    req.arguments = br#"{"content":"x","path":"a.txt"}"#.to_vec();
    req.credential_handle = String::new();
    req
}

/// The harness keyring's published keys as the verifier's key set.
fn verifier_keys(h: &Harness) -> KeySet {
    let mut keys = KeySet::new();
    for k in h.deps.keyring.current().key_set(unix_now()).keys {
        let secs = |t: Option<prost_types::Timestamp>| u64::try_from(t.unwrap().seconds).unwrap();
        assert!(keys.insert(&k.kid, &k.ed25519, secs(k.not_before), secs(k.not_after)));
    }
    keys
}

fn claims_of(h: &Harness, out: &ActionOutcome) -> ActionClaims {
    assert_ne!(out.execution_token, "", "ALLOW must carry an action token");
    verify_action(&out.execution_token, &verifier_keys(h), unix_now(), 0).unwrap()
}

fn hash_of(seed: &Seed, req: &ActionRequest) -> [u8; 32] {
    let input = HashInput {
        user_id: &seed.user,
        agent_id: &req.agent_id,
        task_id: &req.task_id,
        kind: "TOOL_CALL",
        tool_ref: &req.tool_ref,
        destination: &req.destination,
        credential_handle: &req.credential_handle,
    };
    action_hash(&input, &req.arguments).unwrap()
}

/// `decided_at` (unix seconds) of decision `id`, as the guard reads it.
async fn decided_at(seed: &Seed, id: &str) -> u64 {
    let mut tx = seed.tx().await;
    let (at,): (i64,) = sqlx::query_as(
        "SELECT extract(epoch FROM decided_at)::bigint FROM policy.policy_decision \
         WHERE id = $1::text",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    u64::try_from(at).unwrap()
}

/// Rows of this user containing `token` in decisions, events or execution tokens.
async fn rows_holding(seed: &Seed, token: &str) -> i64 {
    let mut tx = seed.tx().await;
    let (n,): (i64,) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM event_log.event WHERE strpos(payload::text, $1) > 0) \
         + (SELECT count(*) FROM policy.policy_decision d WHERE strpos(d::text, $1) > 0) \
         + (SELECT count(*) FROM policy.execution_token t WHERE strpos(t::text, $1) > 0)",
    )
    .bind(token)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    n
}

thread_local! {
    static LOG: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Writes log lines into the current thread's buffer (each test runs on its own thread).
#[derive(Clone, Copy)]
struct ThreadLog;

impl std::io::Write for ThreadLog {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        LOG.with(|l| l.borrow_mut().extend_from_slice(buf));
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for ThreadLog {
    type Writer = ThreadLog;
    fn make_writer(&'a self) -> Self::Writer {
        *self
    }
}

/// Installs one process-wide subscriber and clears this thread's buffer.
fn start_log_capture() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let sub = tracing_subscriber::fmt()
            .with_writer(ThreadLog)
            .with_ansi(false)
            .with_max_level(tracing::Level::TRACE)
            .finish();
        tracing::subscriber::set_global_default(sub).unwrap();
    });
    take_log();
}

fn take_log() -> String {
    LOG.with(|l| String::from_utf8_lossy(&std::mem::take(&mut *l.borrow_mut())).into_owned())
}

async fn propose(h: &Harness, seed: &Seed, req: &ActionRequest) -> ActionOutcome {
    propose_action(&h.deps, &seed.agent, req.clone())
        .await
        .unwrap()
}

#[tokio::test]
async fn fresh_computer_allow_carries_a_token_bound_to_the_request_and_decision() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    start_log_capture();
    let req = seed.computer_request();
    let out = propose(&h, &seed, &req).await;
    assert_eq!(out.outcome(), Outcome::Allow);
    let c = claims_of(&h, &out);
    assert!(!take_log().contains(&out.execution_token));
    assert_eq!(c.aud, AUDIENCE_AGENT_COMPUTER);
    assert_eq!(c.iss, "policy-guard");
    assert_eq!(
        (&c.sub, &c.uid, &c.tid, &c.rid),
        (&req.agent_id, &seed.user, &req.task_id, &req.request_id)
    );
    assert_eq!((&c.did, &c.tool), (&out.decision_id, &req.tool_ref));
    assert_eq!(c.ah, hex::encode(hash_of(&seed, &req)));
    assert_eq!(c.iat, decided_at(&seed, &out.decision_id).await);
    assert_eq!(c.exp - c.iat, TTL_SECS);
    assert_eq!(rows_holding(&seed, &out.execution_token).await, 0);
    assert_eq!(seed.count_rows("policy.execution_token").await, 0);
    seed.cleanup_with_executions().await;
}

#[tokio::test]
async fn files_allow_carries_a_token() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let req = files_request(&seed);
    let out = propose(&h, &seed, &req).await;
    assert_eq!(out.outcome(), Outcome::Allow);
    let c = claims_of(&h, &out);
    assert_eq!((&c.did, &c.tool), (&out.decision_id, &req.tool_ref));
    assert_eq!(seed.count_rows("policy.execution_token").await, 0);
    seed.cleanup_with_executions().await;
}

#[tokio::test]
async fn message_ask_and_block_carry_no_token() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let message = propose(
        &h,
        &seed,
        &seed.message_request(&seed.sibling().await.agent),
    )
    .await;
    assert_eq!(message.outcome(), Outcome::Allow, "{}", message.reason);
    assert_eq!(message.execution_token, "");
    let mut ask = seed.request();
    ask.tool_ref = "askme@1:send".into();
    let asked = propose(&h, &seed, &ask).await;
    assert_eq!(asked.outcome(), Outcome::Ask);
    assert_eq!(asked.execution_token, "");
    let mut stale = seed.computer_request();
    stale.definition_version = "999".into();
    let blocked = propose(&h, &seed, &stale).await;
    assert_eq!(blocked.outcome(), Outcome::Block);
    assert_eq!(blocked.execution_token, "");
    seed.cleanup_with_executions().await;
}

#[tokio::test]
async fn replay_carries_a_new_token_with_the_same_decision_and_expiry() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    start_log_capture();
    let req = seed.computer_request();
    let first = propose(&h, &seed, &req).await;
    let replayed = propose(&h, &seed, &req).await;
    let log = take_log();
    let (tokens, first, again) = (
        [&first.execution_token, &replayed.execution_token],
        claims_of(&h, &first),
        claims_of(&h, &replayed),
    );
    assert!(tokens.iter().all(|t| !log.contains(t.as_str())));
    assert_ne!(again.jti, first.jti);
    assert_eq!(
        (&again.did, again.iat, again.exp),
        (&first.did, first.iat, first.exp)
    );
    assert_eq!(seed.count_rows("policy.execution_token").await, 0);
    seed.cleanup_with_executions().await;
}

#[tokio::test]
async fn replay_after_execution_and_expiry_carries_an_expired_token() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let req = seed.computer_request();
    let first = propose(&h, &seed, &req).await;
    let mut tx = seed.tx().await;
    sqlx::query(
        "INSERT INTO computer.action_execution (decision_id, user_id, agent_id, status) \
         VALUES ($1::text, $2::text, $3::text, 'executed')",
    )
    .bind(&first.decision_id)
    .bind(&seed.user)
    .bind(&seed.agent)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    seed.exec(
        "UPDATE policy.policy_decision SET decided_at = decided_at - interval '120 seconds' \
         WHERE request_id = $1::text",
        &req.request_id,
    )
    .await;
    let again = propose(&h, &seed, &req).await;
    assert_eq!(again.decision_id, first.decision_id);
    let c = claims_of(&h, &again);
    assert_eq!(c.iat, decided_at(&seed, &first.decision_id).await);
    assert_eq!(c.exp - c.iat, TTL_SECS);
    assert!(c.exp < unix_now(), "a replay never extends the ALLOW");
    seed.cleanup_with_executions().await;
}

#[tokio::test]
async fn race_loser_gets_a_token_for_the_winners_decision() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let req = seed.computer_request();
    let hash = hash_of(&seed, &req);
    let winner = common::new_id();
    let mut held = h.deps.store.begin(&seed.user).await.unwrap();
    let row = NewDecision {
        id: &winner,
        user_id: &seed.user,
        agent_id: &req.agent_id,
        task_id: &req.task_id,
        request_id: &req.request_id,
        action_hash: &hash,
        outcome: "allow",
        stage: "grant",
        reason: "allowed",
        tool_ref: &req.tool_ref,
    };
    let winner_at = insert_decision(&mut held, &row).await.unwrap();
    let loser = propose_action(&h.deps, &seed.agent, req.clone());
    tokio::pin!(loser);
    assert!(
        tokio::time::timeout(STILL_WAITING, &mut loser)
            .await
            .is_err(),
        "the loser must wait on the held insert"
    );
    start_log_capture();
    held.commit().await.unwrap();
    let out = loser.await.unwrap();
    assert_eq!(out.decision_id, winner);
    let c = claims_of(&h, &out);
    assert!(!take_log().contains(&out.execution_token));
    assert_eq!(c.did, winner);
    assert_eq!(c.iat, u64::try_from(winner_at).unwrap());
    seed.cleanup_with_executions().await;
}

#[tokio::test]
async fn batch_allows_carry_tokens() {
    let Some((seed, h)) = setup().await else {
        return;
    };
    let actions = vec![seed.computer_request(), files_request(&seed)];
    let out = propose_actions(&h.deps, &seed.agent, ActionBatch { actions })
        .await
        .unwrap();
    for item in &out.results {
        let Some(Item::Outcome(o)) = item.result.as_ref() else {
            panic!("item failed");
        };
        assert_eq!(o.outcome(), Outcome::Allow);
        assert_eq!(claims_of(&h, o).did, o.decision_id);
    }
    assert_eq!(seed.count_rows("policy.execution_token").await, 0);
    seed.cleanup_with_executions().await;
}

#[tokio::test]
async fn no_signing_key_answers_unavailable_and_records_nothing() {
    let Some((seed, mut h)) = setup().await else {
        return;
    };
    h.deps.keyring = SharedKeyring::new(Keyring::new(vec![]));
    start_log_capture();
    let err = propose_action(&h.deps, &seed.agent, seed.computer_request())
        .await
        .unwrap_err();
    assert!(take_log().contains("action token mint failed"));
    assert_eq!(err.code(), tonic::Code::Unavailable);
    assert_eq!(err.message(), "signing_unavailable");
    assert_eq!(seed.count_rows("policy.policy_decision").await, 0);
    seed.cleanup_with_executions().await;
}
